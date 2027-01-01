import { isUsEquityExchange } from "./peer-groups-service";
import { meteredFetch } from "./provider-usage";
import { looksLikeCommonStock } from "./universe-constituents";
import type { Env } from "./types";

export type PeerSymbolFailure = "TICKER_INELIGIBLE" | "TICKER_IDENTITY_CONFLICT" |
  "TICKER_PROVIDER_UNAVAILABLE" | "TICKER_NOT_FOUND";
export type VerifiedEquity = { ticker: string; name: string; exchange: string };

export function peerKeys(ticker: string): [string, string] {
  // Only US class A/B spellings are equivalent. Never strip other suffixes.
  const alternate = ticker.replace(/[.-](?=[AB]$)/, (sep) => sep === "." ? "-" : ".");
  return [ticker, alternate];
}

export function supportedPeerTicker(ticker: string): boolean {
  return !ticker.startsWith("^") && !["CASH", "USD"].includes(ticker)
    && (!/[.-]/.test(ticker) || /^[A-Z][A-Z0-9]*[.-][AB]$/.test(ticker));
}

// Alpaca classifies exchange-traded products under us_equity as well.
export function explicitFundName(name: string): boolean {
  return /\b(etfs?|etns?|funds?|exchange[ -]traded|trust,? series)\b/i.test(name);
}

function field(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

type Reply = { status: number; data?: Record<string, unknown> };

async function lookup(env: Env, provider: "alpaca" | "yahoo", ticker: string): Promise<Reply> {
  const alpaca = provider === "alpaca";
  if (alpaca && (!env.ALPACA_API_KEY || !env.ALPACA_API_SECRET)) {
    console.warn("peer-provider", provider, "missing_bindings");
    return { status: 0 };
  }
  const url = alpaca
    ? "https://paper-api.alpaca.markets/v2/assets/" + encodeURIComponent(ticker)
    : "https://query1.finance.yahoo.com/v7/finance/quote?symbols=" + encodeURIComponent(ticker);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const headers = new Headers({ "User-Agent": "market-command-centre/1.0" });
    if (alpaca) {
      headers.set("APCA-API-KEY-ID", env.ALPACA_API_KEY!);
      headers.set("APCA-API-SECRET-KEY", env.ALPACA_API_SECRET!);
    }
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error("timeout")); }, 5000);
    });
    const request = async (): Promise<Reply> => {
      const res = await meteredFetch(env, url, { headers, redirect: "manual", signal: controller.signal }, {
        providerKey: provider, endpointKey: alpaca ? "asset" : "quote", caller: "peer-registration",
        circuitScope: "peer-registration", symbolCount: 1,
      });
      if (res.status !== 200 && !(alpaca && res.status === 404)) {
        console.warn("peer-provider", provider, res.status === 429 ? "limited"
          : [401, 403].includes(res.status) ? "auth" : "unavailable", res.status);
        await res.body?.cancel();
        return { status: res.status };
      }
      const data: unknown = await res.json();
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new SyntaxError("invalid");
      return { status: res.status, data: data as Record<string, unknown> };
    };
    return await Promise.race([request(), deadline]);
  } catch (error) {
    console.warn("peer-provider", provider, controller.signal.aborted ? "timeout"
      : error instanceof SyntaxError ? "malformed" : "unavailable");
    return { status: 0 };
  } finally {
    clearTimeout(timer);
  }
}

// A quote alone cannot prove an active listing. An inconclusive lookup never authorizes a write.
export async function resolveNewPeerEquity(env: Env, ticker: string): Promise<VerifiedEquity | PeerSymbolFailure> {
  if (!supportedPeerTicker(ticker)) return "TICKER_INELIGIBLE";
  const canonical = ticker.replace("-", ".");
  const { status, data } = await lookup(env, "alpaca", canonical);
  if (status === 404 && data && typeof data.code === "number" && /asset not found/i.test(field(data.message))) {
    const yahoo = await lookup(env, "yahoo", canonical.replace(".", "-"));
    const quote = yahoo.data?.quoteResponse as { result?: unknown; error?: unknown } | undefined;
    if (yahoo.status === 200 && quote?.error === null && Array.isArray(quote.result) && !quote.result.length) {
      return "TICKER_NOT_FOUND";
    }
  }
  if (status !== 200 || !data || !field(data.symbol)) return "TICKER_PROVIDER_UNAVAILABLE";
  const symbol = field(data.symbol).toUpperCase();
  if (!peerKeys(ticker).includes(symbol)) return "TICKER_IDENTITY_CONFLICT";
  const exchange = field(data.exchange).toUpperCase();
  const name = field(data.name);
  if (data.status === "inactive") return "TICKER_INELIGIBLE";
  if (!field(data.status) || !field(data.class) || !exchange || !name) {
    console.warn("peer-provider", "alpaca", "incomplete");
    return "TICKER_PROVIDER_UNAVAILABLE";
  }
  if (data.status !== "active" || data.class !== "us_equity" || !isUsEquityExchange(exchange)
    || !looksLikeCommonStock(symbol, name, "N", "N") || explicitFundName(name)) return "TICKER_INELIGIBLE";
  return { ticker: symbol, name, exchange };
}
