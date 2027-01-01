import type { z } from "zod";
import type { Env } from "./types";
import { peerTickerSchema, type peerMembershipCreateSchema } from "./validation";
import { isUsEquityExchange, loadPeerTickerDetail, membershipConflictSql, type PeerTickerDetail } from "./peer-groups-service";
import { explicitFundName, peerKeys, resolveNewPeerEquity, supportedPeerTicker, type VerifiedEquity } from "./peer-symbol-resolver";

export const peerErrors = {
  INVALID_REQUEST: [400, "Invalid membership request."],
  INVALID_TICKER: [400, "Enter a valid ticker symbol."],
  PEER_GROUP_NOT_FOUND: [404, "The selected peer group no longer exists."],
  TICKER_NOT_FOUND: [404, "Ticker was not found in supported data sources."],
  TICKER_INELIGIBLE: [409, "This ticker is inactive or ineligible for peer membership."],
  TICKER_IDENTITY_CONFLICT: [409, "The ticker identity could not be matched safely."],
  TICKER_PROVIDER_UNAVAILABLE: [503, "Ticker verification is temporarily unavailable. Please retry later."],
  PEER_MEMBERSHIP_DB_ERROR: [500, "Could not verify or save the membership. Refresh and retry."],
} as const;

type Failure = keyof typeof peerErrors;
type Payload = z.infer<typeof peerMembershipCreateSchema>;
type Stored = {
  ticker: string; name: string; exchange: string | null; asset_class: string;
  is_active: number; deactivated_at: string | null;
};

const keyFilter = "ticker COLLATE NOCASE IN (?, ?)";
const groupFilter = "EXISTS (SELECT 1 FROM peer_groups WHERE id = ?)";

async function lookupPeerMembershipSymbol(env: Env, ticker: string) {
  // Read blocked rows too. An absence is the only outcome that permits registration.
  const result = await env.DB.prepare(
    `SELECT ticker, name, exchange, asset_class, is_active, deactivated_at FROM symbols WHERE ${keyFilter} LIMIT 2`,
  ).bind(...peerKeys(ticker)).all<Stored>();
  if (!result.success || !result.results) throw new Error("Directory read failed");
  const [row, duplicate] = result.results;
  if (duplicate) return "TICKER_IDENTITY_CONFLICT" as const;
  return row ?? null;
}

function isEquity(row: Stored) {
  return ["equity", "stock", "us_equity"].includes(row.asset_class?.toLowerCase());
}

function classify(row: Stored): Failure | null {
  const ticker = row.ticker.toUpperCase();
  const exchange = row.exchange?.trim();
  if (!supportedPeerTicker(ticker) || row.is_active !== 1 || row.deactivated_at !== null
    || !isEquity(row) || (row.asset_class.toLowerCase() === "us_equity" && row.name !== row.ticker && explicitFundName(row.name))
    || (exchange && !isUsEquityExchange(exchange))) return "TICKER_INELIGIBLE";
  if (/[.-]/.test(ticker) && !exchange) return "TICKER_IDENTITY_CONFLICT";
  return null;
}

async function groupExists(env: Env, groupId: string) {
  // Admins can populate hidden groups before publication.
  return !!await env.DB.prepare("SELECT id FROM peer_groups WHERE id = ?").bind(groupId).first();
}

async function persist(env: Env, groupId: string, payload: Payload, symbol: Stored | VerifiedEquity) {
  const keys = peerKeys(payload.ticker);
  const batch: D1PreparedStatement[] = [];
  let guard: string;
  let bindings: (string | null)[];
  if ("asset_class" in symbol) {
    // Compare the same classification fields inside the write transaction.
    guard = `${groupFilter} AND EXISTS (
        SELECT 1 FROM symbols WHERE ticker = ? AND is_active = 1 AND deactivated_at IS NULL
          AND asset_class IS ? AND exchange IS ? AND name IS ?
      ) AND NOT EXISTS (SELECT 1 FROM symbols WHERE ${keyFilter} AND ticker <> ?)`;
    bindings = [groupId, symbol.ticker, symbol.asset_class, symbol.exchange, symbol.name, ...keys, symbol.ticker];
  } else {
    // Keep the existing registration defaults. No reactivation or catalog ownership changes.
    batch.push(env.DB.prepare(
      `INSERT INTO symbols (ticker, name, exchange, asset_class, updated_at)
       SELECT ?, ?, ?, 'equity', CURRENT_TIMESTAMP WHERE ${groupFilter}
       AND NOT EXISTS (SELECT 1 FROM symbols WHERE ${keyFilter})`,
    ).bind(symbol.ticker, symbol.name, symbol.exchange, groupId, ...keys));
    guard = "changes() = 1";
    bindings = [];
  }

  // Each changes() is scoped to the immediately preceding write in this D1 batch.
  // If registration succeeds the membership must execute. Any SQL error rolls back all three.
  batch.push(env.DB.prepare(
    `INSERT INTO ticker_peer_groups (ticker, peer_group_id, source, confidence)
     SELECT ?, ?, ?, ? WHERE ${guard} ${membershipConflictSql}`,
  ).bind(symbol.ticker, groupId, payload.source, payload.confidence ?? null, ...bindings));
  batch.push(env.DB.prepare(
    `INSERT INTO config_audit (id, config_id, action, actor, payload_json)
     SELECT ?, 'default', 'PEER_GROUP_MEMBER_ADD', 'admin', ? WHERE changes() = 1`,
  ).bind(crypto.randomUUID(), JSON.stringify({ groupId, ticker: symbol.ticker, payload })));
  const results = await env.DB.batch(batch);
  if (results.length !== batch.length || results.some((r) => !r.success)) throw new Error("Incomplete batch");
  if (results.every((r) => r.meta.changes === 0)) return false;
  if (!results.every((r) => r.meta.changes === 1)) throw new Error("Unexpected membership write");
  return true;
}

export async function addPeerGroupMember(
  env: Env, groupId: string, payload: Payload,
): Promise<{ ok: true; ticker: string } | Failure> {
  try {
    if (!await groupExists(env, groupId)) return "PEER_GROUP_NOT_FOUND";
    const stored = await lookupPeerMembershipSymbol(env, payload.ticker);
    if (typeof stored === "string") return stored;
    console.info("peer-membership", stored ? "hit" : "miss");
    const symbol = stored ?? await resolveNewPeerEquity(env, payload.ticker);
    if (typeof symbol === "string") return symbol;
    if ("asset_class" in symbol) {
      const blocked = classify(symbol);
      if (blocked) return blocked;
    }
    if (await persist(env, groupId, payload, symbol)) return { ok: true, ticker: symbol.ticker };

    // A guard lost a race. Never treat disappearance as a new registration.
    if (!await groupExists(env, groupId)) return "PEER_GROUP_NOT_FOUND";
    const winner = await lookupPeerMembershipSymbol(env, payload.ticker);
    if (!winner || typeof winner === "string") return "TICKER_IDENTITY_CONFLICT";
    const blocked = classify(winner);
    if (blocked) return blocked;
    if (!stored && winner.ticker === symbol.ticker && winner.exchange?.trim().toUpperCase() === symbol.exchange
      && await persist(env, groupId, payload, winner)) return { ok: true, ticker: winner.ticker };
    return "TICKER_IDENTITY_CONFLICT";
  } catch {
    return "PEER_MEMBERSHIP_DB_ERROR";
  }
}

type SearchRow = {
  ticker: string;
  name: string | null;
  exchange: string | null;
  sector: string | null;
  industry: string | null;
};

export async function searchPeerTickers(
  env: Env, input: { q?: string; limit?: string; resolve: boolean },
): Promise<{ rows: SearchRow[] } | Failure> {
  try {
    const q = input.q?.trim() ?? "";
    if (!q) return { rows: [] };
    const qUpper = q.toUpperCase();
    const requestedLimit = Number(input.limit ?? 25);
    const limit = Math.max(1, Math.min(50, Number.isFinite(requestedLimit) ? requestedLimit : 25));
    const rows = await env.DB.prepare(
      `SELECT ticker, name, exchange, sector, industry
       FROM symbols
       WHERE (asset_class IS NULL OR LOWER(asset_class) IN ('equity', 'stock', 'us_equity')) AND (ticker = ? OR ticker LIKE ? OR name LIKE ? COLLATE NOCASE)
       ORDER BY
         CASE
           WHEN ticker = ? THEN 0
           WHEN ticker LIKE ? THEN 1
           ELSE 2
         END,
         ticker ASC
       LIMIT ?`,
    )
      .bind(qUpper, `${qUpper}%`, `%${q}%`, qUpper, `${qUpper}%`, limit)
      .all<SearchRow>();
    if (!rows.success || !rows.results) return "PEER_MEMBERSHIP_DB_ERROR";
    const existing = rows.results;
    if (input.resolve && existing.length === 0 && peerTickerSchema.safeParse(qUpper).success) {
      const stored = await lookupPeerMembershipSymbol(env, qUpper);
      if (typeof stored === "string") return stored;
      if (stored && !isEquity(stored)) {
        return "TICKER_INELIGIBLE";
      }
      const match = stored ?? await resolveNewPeerEquity(env, qUpper);
      if (typeof match === "string") return match;
      const { ticker, name, exchange } = match;
      return { rows: [{ ticker, name, exchange, sector: null, industry: null }] };
    }
    return { rows: existing };
  } catch {
    return "PEER_MEMBERSHIP_DB_ERROR";
  }
}

export async function inspectPeerTicker(env: Env, ticker: string): Promise<PeerTickerDetail | Failure> {
  try {
    const stored = await lookupPeerMembershipSymbol(env, ticker);
    if (typeof stored === "string") return stored;
    if (!stored) {
      const resolved = await resolveNewPeerEquity(env, ticker);
      if (typeof resolved === "string") return resolved;
      return {
        symbol: {
          ticker: resolved.ticker,
          name: resolved.name,
          exchange: resolved.exchange,
          sector: null,
          industry: null,
          sharesOutstanding: null,
          persisted: false,
          isActive: true,
          listingSource: null,
          catalogManaged: false,
          catalogLastSeenAt: null,
          deactivatedAt: null,
        },
        groups: [],
      };
    }
    const detail = await loadPeerTickerDetail(env, stored.ticker, true);
    if (!detail) return "TICKER_IDENTITY_CONFLICT";
    if (detail.symbol.deactivatedAt) detail.symbol.isActive = false;
    return detail;
  } catch {
    return "PEER_MEMBERSHIP_DB_ERROR";
  }
}
