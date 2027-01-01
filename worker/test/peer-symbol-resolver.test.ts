import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveNewPeerEquity } from "../src/peer-symbol-resolver";
import { meteredFetch } from "../src/provider-usage";
import { resolveTickerMeta } from "../src/symbol-resolver";
import type { Env } from "../src/types";

const request = vi.fn<typeof fetch>();
const active = { symbol: "NEW", name: "New Inc.", class: "us_equity", status: "active", exchange: "NYSE" };
let env: Env;
beforeEach(() => {
  env = { DB: {} as D1Database, ALPACA_API_KEY: "mock", ALPACA_API_SECRET: "mock" };
  vi.stubGlobal("fetch", request.mockReset());
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("new peer listing verification", () => {
  it.each([401, 403, 429, 500, 503])("does not mistake HTTP %i for an unknown ticker", async (status) => {
    request.mockResolvedValue(new Response(null, { status }));
    expect(await resolveNewPeerEquity(env, "NEW")).toBe("TICKER_PROVIDER_UNAVAILABLE");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("fails closed with missing credentials, malformed data, generic 404s, or a network failure", async () => {
    expect(await resolveNewPeerEquity({ ...env, ALPACA_API_KEY: undefined }, "NEW")).toBe("TICKER_PROVIDER_UNAVAILABLE");
    expect(request).not.toHaveBeenCalled();
    request.mockResolvedValueOnce(new Response("!"))
      .mockResolvedValueOnce(Response.json({ symbol: "NEW" }))
      .mockResolvedValueOnce(Response.json({ message: "unknown route" }, { status: 404 }))
      .mockRejectedValueOnce(new Error("test"));
    for (let i = 0; i < 4; i++) expect(await resolveNewPeerEquity(env, "NEW")).toBe("TICKER_PROVIDER_UNAVAILABLE");
    expect(request).toHaveBeenCalledTimes(4);
  });

  it("bounds an unresponsive request and aborts it", async () => {
    vi.useFakeTimers();
    request.mockReturnValue(new Promise(() => undefined));
    const pending = resolveNewPeerEquity(env, "NEW");
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toBe("TICKER_PROVIDER_UNAVAILABLE");
    expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });

  it.each([{ exchange: "LSE" }, { status: "inactive" }, { class: "crypto" }, { class: "etf" },
    { name: "Example ETF" }, { name: "Invesco QQQ Trust, Series 1" }, { name: "Example Warrants" }])(
    "blocks ineligible listings %j", async (override) => {
      request.mockResolvedValueOnce(Response.json({ ...active, ...override }));
      expect(await resolveNewPeerEquity(env, "NEW")).toBe("TICKER_INELIGIBLE");
    },
  );

  it("accepts a verified share class without accepting a different listing", async () => {
    request.mockResolvedValueOnce(Response.json({ ...active, symbol: "BRK.B" }))
      .mockResolvedValueOnce(Response.json({ ...active, symbol: "BRK.A" }));
    expect(await resolveNewPeerEquity(env, "BRK-B")).toMatchObject({ ticker: "BRK.B" });
    expect(await resolveNewPeerEquity(env, "BRK-B")).toBe("TICKER_IDENTITY_CONFLICT");
  });

  it("does not open the market data circuit after peer endpoint failures", async () => {
    request.mockImplementation(async () => new Response(null, { status: 503 }));
    for (let i = 0; i < 4; i++) await resolveNewPeerEquity(env, "NEW");
    expect(request).toHaveBeenCalledTimes(3);
    request.mockResolvedValueOnce(Response.json({ ok: true }));
    const live = await meteredFetch(env, "https://example.invalid", {}, {
      providerKey: "alpaca", endpointKey: "bars", caller: "test",
    });
    expect(live.ok).toBe(true);
  });

  it("honors the shared request budget", async () => {
    env.ALPACA_REQUESTS_PER_MINUTE_HARD = "1";
    request.mockResolvedValueOnce(Response.json(active));
    await resolveNewPeerEquity(env, "NEW");
    expect(await resolveNewPeerEquity(env, "NEW")).toBe("TICKER_PROVIDER_UNAVAILABLE");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([["SPY", "ETF"], ["^VIX", "INDEX"]])("preserves non-peer lookups for %s", async (symbol, quoteType) => {
    request.mockResolvedValueOnce(Response.json({ quoteResponse: { result: [{ symbol, quoteType, shortName: symbol }] } }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect(await resolveTickerMeta(symbol, env)).toMatchObject({ ticker: symbol, assetClass: quoteType.toLowerCase() });
  });
});
