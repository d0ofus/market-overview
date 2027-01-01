import assert from "node:assert/strict";
import test from "node:test";
import { addAdminPeerGroupMember } from "./api";
import { assignPeerTickers, peerFailureReason } from "./peer-membership";

test("peer adds retain the POST contract and keep individual failures for retry", async (t) => {
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
    assert.equal(path, "/api/admin/peer-groups/test/members");
    assert.equal(init.method, "POST");
    assert.equal(init.credentials, "same-origin");
    const { ticker } = JSON.parse(String(init.body));
    calls.push(ticker);
    if (ticker === "NEW") return Response.json({ error: "Verification unavailable." }, { status: 503 });
    if (ticker === "OLD") return Response.json({ error: "Inactive ticker." }, { status: 409 });
    return Response.json({ ok: true, ticker });
  });
  const tickers = ["WOLF", "NEW", "OLD", "ON"];
  const result = await assignPeerTickers(tickers, (ticker) =>
    addAdminPeerGroupMember("test", { ticker, source: "manual", confidence: 1 }));
  assert.deepEqual(calls, tickers);
  assert.deepEqual(result, {
    added: 2, failedTickers: ["NEW", "OLD"], errors: ["NEW - Verification unavailable.", "OLD - Inactive ticker."],
  });
});

test("handles expired sessions and the ambiguous legacy Worker error", () => {
  assert.match(peerFailureReason(new Error("API /test failed: 401 - Unauthorized")), /Sign in/);
  assert.match(peerFailureReason(new Error("API /test failed: 400 - Ticker not found.")), /retry later/);
  assert.equal(peerFailureReason(new Error("API /test failed: 404 - Group missing.")), "Group missing.");
});
