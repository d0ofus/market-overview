import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/types";
import { upsertTickerPeerMembership, type PeerTickerDetail } from "../src/peer-groups-service";
import { createSqliteD1 } from "./helpers/sqlite-d1";

const id = "test-sic";
const name = "Semiconductors | Silicon Carbide Power Devices";
const slug = "semiconductors-silicon-carbide-power-devices";
const tickers = ["WOLF", "ON", "STM", "NVTS", "FEIM", "AAPL"];
const prefix = "/api/admin/peer-groups";
let storage: ReturnType<typeof createSqliteD1>;
let env: Env;
const outbound = vi.fn<typeof fetch>();
const send = (path: string, body?: string, token = "test") => worker.fetch(new Request("http://localhost" + path, {
  method: body === undefined ? "GET" : "POST", body,
  headers: { authorization: "Bearer " + token, "content-type": "application/json" },
}), env);
const add = (ticker: string, group = id) => send(prefix + "/" + group + "/members", JSON.stringify({ ticker, source: "manual", confidence: 1 }));
const rows = async (sql: string) => (await storage.db.prepare(sql).all()).results;
const snapshot = () => rows("SELECT * FROM symbols ORDER BY ticker");
const memberships = () => rows("SELECT * FROM ticker_peer_groups ORDER BY ticker, peer_group_id");
const audits = () => rows("SELECT * FROM config_audit");
const valid = (symbol = "NEW") => Response.json({ symbol, status: "active", exchange: "NASDAQ", class: "us_equity", name: "New Company Inc. Common Stock" });

beforeEach(() => {
  storage = createSqliteD1();
  storage.script(["0001_init", "0011_peer_groups", "0032_symbol_directory", "0078_provider_usage_budget"]
    .map((file) => readFileSync("migrations/" + file + ".sql", "utf8")).join("\n") + `
    INSERT INTO peer_groups(id,name,slug,group_type) VALUES
    ('${id}','${name}','${slug}','fundamental'),('prior','Other','other','custom');
    ${tickers.map((ticker) => `
    INSERT INTO symbols(ticker,name,exchange,asset_class,sector,industry,shares_outstanding,updated_at,catalog_managed)
      VALUES ('${ticker}','${ticker}','${["WOLF","STM"].includes(ticker) ? "NYSE" : "NASDAQ"}','${ticker === "ON" ? "us_equity" : "equity"}','Tech','Chips',123,'2001-01-01',1);
    INSERT INTO ticker_peer_groups(ticker,peer_group_id,source,confidence) VALUES ('${ticker}','prior','system',0.8);`).join("\n")}
  `);
  env = { DB: storage.db, ADMIN_SECRET: "test", ALPACA_API_KEY: "mock", ALPACA_API_SECRET: "mock" };
  vi.stubGlobal("fetch", outbound.mockReset().mockResolvedValue(new Response(null, { status: 503 })));
});
async function failure(request: Promise<Response>, status: number, code: string) {
  const response = await request;
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual({ code, error: expect.any(String) });
}

function beforeWrite(sql: string) {
  const batch = storage.db.batch.bind(storage.db);
  vi.spyOn(storage.db, "batch").mockImplementationOnce((queries) => {
    storage.script(sql);
    return batch(queries);
  });
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); storage.dispose(); });

describe("authenticated peer assignment", () => {
  it("assigns stored equities offline and preserves the exact symbol and group rows", async () => {
    const before = await snapshot();
    const prior = await memberships();
    for (const ticker of tickers.slice(0, 4)) {
      const res = await add(ticker);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, ticker });
    }
    expect((await add(" wolf ")).status).toBe(200);
    for (const ticker of tickers.slice(0, 4)) {
      const detail = await (await send(prefix + "/ticker/" + ticker)).json() as PeerTickerDetail;
      const group = detail.groups.find((g) => g.id === id);
      expect(group).toMatchObject({ name, slug });
      expect(group?.members.map((m) => m.ticker).sort()).toEqual(["NVTS", "ON", "STM", "WOLF"]);
    }
    expect((await memberships()).filter((r) => r.peer_group_id === "prior")).toEqual(prior);
    expect(await memberships()).toHaveLength(10);
    const audit = await audits();
    expect(audit).toHaveLength(5);
    for (const row of audit) {
      expect(row).toMatchObject({ action: "PEER_GROUP_MEMBER_ADD", config_id: "default", actor: "admin" });
      expect(JSON.parse(String(row.payload_json))).toMatchObject({ groupId: id, payload: { source: "manual", confidence: 1 } });
    }
    for (const t of tickers.slice(4)) expect((await add(t)).status).toBe(200);
    expect(await snapshot()).toEqual(before);
    expect(await rows("SELECT * FROM provider_usage_daily")).toEqual([]);
    expect(outbound).not.toHaveBeenCalled();
  }, 30000);

  it("rejects unauthorized, malformed, missing group and blocked requests before registration", async () => {
    storage.script(`
      UPDATE symbols SET is_active=0 WHERE ticker='ON';
      INSERT INTO symbols(ticker,name,asset_class) VALUES ('SPY','Example ETF Trust','us_equity'),('UNSUP','UNSUP','unsupported');
      UPDATE symbols SET deactivated_at='2024-01-01' WHERE ticker='STM';
      UPDATE symbols SET asset_class='etf' WHERE ticker='FEIM';
      UPDATE symbols SET asset_class='index' WHERE ticker='AAPL';
      UPDATE symbols SET exchange='LSE' WHERE ticker='NVTS';
      INSERT INTO symbols(ticker,name,asset_class) VALUES ('wolf','wolf','equity');
    `);
    const before = await snapshot();
    const prior = await memberships();
    expect((await send(prefix + "/" + id + "/members", '{"ticker":"WOLF"}', "bad")).status).toBe(401);
    await failure(send(prefix + "/" + id + "/members", "{"), 400, "INVALID_REQUEST");
    for (const ticker of ["", "BAD!", "W OLF", "X".repeat(21)]) await failure(add(ticker), 400, "INVALID_TICKER");
    await failure(add("NEW", "gone"), 404, "PEER_GROUP_NOT_FOUND");
    await failure(add("WOLF"), 409, "TICKER_IDENTITY_CONFLICT");
    for (const ticker of [...tickers.slice(1), "^GSPC", "CASH", "SPY", "UNSUP"]) await failure(add(ticker), 409, "TICKER_INELIGIBLE");
    await failure(send(prefix + "/ticker-search?q=FEIM&resolve=1"), 409, "TICKER_INELIGIBLE");
    expect(await snapshot()).toEqual(before);
    expect(await memberships()).toEqual(prior);
    expect(await audits()).toEqual([]);
    expect(outbound).not.toHaveBeenCalled();
  }, 30000);

  it("accepts missing exchange only for an unambiguous ordinary stored ticker", async () => {
    storage.script(`UPDATE symbols SET exchange=NULL WHERE ticker='WOLF';
      INSERT INTO symbols(ticker,name,asset_class) VALUES ('BRK.B','Berkshire','stock');`);
    expect((await add("WOLF")).status).toBe(200);
    await failure(add("BRK-B"), 409, "TICKER_IDENTITY_CONFLICT");
    expect(outbound).not.toHaveBeenCalled();
  }, 15000);

  it("uses the exact stored class key, rejects collisions and scopes the expanded directory", async () => {
    storage.script(`INSERT INTO symbols(ticker,name,asset_class,exchange) VALUES ('BRK.B','Berkshire','stock','NYSE');
      UPDATE peer_groups SET is_active=0 WHERE id='${id}';`);
    expect(await (await add("brk-b")).json()).toEqual({ ok: true, ticker: "BRK.B" });
    expect(await (await send(prefix + "/ticker/BRK-B")).json()).toMatchObject({ symbol: { ticker: "BRK.B", persisted: true } });
    expect(await (await send(prefix + "/ticker-search?q=BRK-B")).json()).toMatchObject({ rows: [{ ticker: "BRK.B" }] });
    const directory = "/api/peer-groups/directory?q=ON";
    expect(await (await send(directory)).json()).toMatchObject({ rows: [] });
    expect(await (await send(directory + "&includeUsEquity=1")).json()).toMatchObject({ rows: [{ ticker: "ON" }] });
    storage.script("INSERT INTO symbols(ticker,name,asset_class,exchange) VALUES ('BRK-B','Other','stock','NYSE')");
    await failure(add("BRK.B"), 409, "TICKER_IDENTITY_CONFLICT");
    expect(outbound).not.toHaveBeenCalled();
  }, 30000);

  it("merges manual and seeded assignments atomically with one audit per successful request", async () => {
    const responses = await Promise.all([add("WOLF"), add("WOLF")]);
    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    await upsertTickerPeerMembership(env, { ticker: "WOLF", peerGroupId: id, source: "fmp_seed" });
    expect(await rows(`SELECT * FROM ticker_peer_groups WHERE peer_group_id='${id}'`))
      .toMatchObject([{ source: "manual", confidence: 1 }]);
    expect(await audits()).toHaveLength(2);
    expect(outbound).not.toHaveBeenCalled();
  }, 20000);

  it("registers a new active listing and reads it back without relying on Yahoo", async () => {
    outbound.mockImplementation(async (url) => String(url).includes("yahoo") ? new Response(null, { status: 401 }) : valid());
    expect(await (await add("new")).json()).toEqual({ ok: true, ticker: "NEW" });
    expect(await (await send(prefix + "/ticker/NEW")).json()).toMatchObject({
      symbol: { ticker: "NEW", isActive: true, persisted: true, exchange: "NASDAQ" },
      groups: [{ id, members: [{ ticker: "NEW" }] }],
    });
    expect(outbound).toHaveBeenCalledTimes(1);
    expect(outbound.mock.calls[0][0]).toBe("https://paper-api.alpaca.markets/v2/assets/NEW");
    expect(await audits()).toHaveLength(1);
  }, 20000);

  it("uses a concurrent eligible winner without overwriting metadata and never reactivates", async () => {
    outbound.mockResolvedValueOnce(valid()).mockResolvedValueOnce(valid("OLD"));
    beforeWrite("INSERT INTO symbols(ticker,name,asset_class,exchange) VALUES ('NEW','Catalog','stock','NASDAQ')");
    expect((await add("NEW")).status).toBe(200);
    expect(await rows("SELECT name,asset_class FROM symbols WHERE ticker='NEW'")).toEqual([{ name: "Catalog", asset_class: "stock" }]);
    beforeWrite("INSERT INTO symbols(ticker,name,asset_class,exchange,is_active) VALUES ('OLD','Delisted','stock','NASDAQ',0)");
    await failure(add("OLD"), 409, "TICKER_INELIGIBLE");
    beforeWrite("UPDATE symbols SET is_active=0 WHERE ticker='WOLF'");
    await failure(add("WOLF"), 409, "TICKER_INELIGIBLE");
    expect(await audits()).toHaveLength(1);
    expect(outbound).toHaveBeenCalledTimes(2);
  }, 30000);

  it("does not leave an orphan if the target disappears between resolution and write", async () => {
    outbound.mockResolvedValueOnce(valid());
    beforeWrite(`DELETE FROM peer_groups WHERE id='${id}'`);
    await failure(add("NEW"), 404, "PEER_GROUP_NOT_FOUND");
    expect(await rows("SELECT * FROM symbols WHERE ticker='NEW'")).toEqual([]);
    expect(await audits()).toEqual([]);
  }, 15000);

  it("fails closed on D1 read errors and rolls back registration and membership if the audit fails", async () => {
    const before = await snapshot();
    const prior = await memberships();
    const prepare = storage.db.prepare.bind(storage.db);
    vi.spyOn(storage.db, "prepare").mockImplementation((sql) => {
      if (sql.includes("FROM symbols")) throw new Error("private failure");
      return prepare(sql);
    });
    await failure(add("WOLF"), 500, "PEER_MEMBERSHIP_DB_ERROR");
    await failure(send(prefix + "/ticker/WOLF"), 500, "PEER_MEMBERSHIP_DB_ERROR");
    vi.restoreAllMocks();
    storage.script("CREATE TRIGGER fail_audit BEFORE INSERT ON config_audit BEGIN SELECT RAISE(ABORT, 'test'); END;");
    await failure(add("WOLF"), 500, "PEER_MEMBERSHIP_DB_ERROR");
    expect(outbound).not.toHaveBeenCalled();
    outbound.mockResolvedValueOnce(valid());
    await failure(add("NEW"), 500, "PEER_MEMBERSHIP_DB_ERROR");
    expect(await snapshot()).toEqual(before);
    expect(await memberships()).toEqual(prior);
    expect(await audits()).toEqual([]);
  }, 20000);

  it("keeps failures distinct from confirmed absence and leaves live metadata live", async () => {
    const missing = () => Response.json({ code: 40410000, message: "asset not found" }, { status: 404 });
    outbound.mockResolvedValueOnce(missing()).mockResolvedValueOnce(new Response(null, { status: 401 }));
    await failure(add("NEW"), 503, "TICKER_PROVIDER_UNAVAILABLE");
    outbound.mockResolvedValueOnce(missing()).mockResolvedValueOnce(Response.json({ quoteResponse: { result: [], error: null } }));
    await failure(add("NEW"), 404, "TICKER_NOT_FOUND");
    expect(await rows("SELECT * FROM symbols WHERE ticker='NEW'")).toEqual([]);
    expect(await audits()).toEqual([]);
    outbound.mockImplementation(async () => new Response(null, { status: 503 }));
    expect(await (await send("/api/admin/ticker-meta/WOLF")).json()).toEqual({ ticker: "WOLF", name: null, exchange: null, assetClass: null });
    expect(outbound).toHaveBeenCalledTimes(6);
  }, 20000);
});
