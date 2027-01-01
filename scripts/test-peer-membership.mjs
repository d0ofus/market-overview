// Run via npm run test:peer-membership in a clean checkout with Chrome installed.
// Both listeners are loopback only. All Worker outbound traffic is simulated.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const web = path.join(root, "web");
const worker = path.join(root, "worker");
const requireWeb = createRequire(path.join(web, "package.json"));
const requireWorker = createRequire(path.join(worker, "package.json"));
const { chromium } = requireWeb("playwright-core");
const { Miniflare, Response } = createRequire(requireWorker.resolve("wrangler"))("miniflare");
const host = "127.0.0.1";
const workerPort = 8799;
const webPort = 3099;
const base = `http://${host}:${webPort}`;
const api = base + "/api/admin/peer-groups";
const localWorker = `http://${host}:${workerPort}`;
Object.assign(process.env, {
  NEXT_PUBLIC_API_BASE: localWorker,
  WORKER_API_BASE: localWorker,
  ADMIN_PASSWORD: randomUUID(),
  ADMIN_SESSION_SECRET: randomUUID(),
  ADMIN_SECRET: randomUUID(),
  NEXT_TELEMETRY_DISABLED: "1",
  WRANGLER_SEND_METRICS: "false",
});

function build(workspace, ...args) {
  execFileSync(process.execPath, [process.env.npm_execpath, "run", "build", "-w", workspace, ...args], {
    cwd: root,
    windowsHide: true,
    stdio: "inherit",
  });
}
build("worker", "--", "--outdir", "tmp/peer-dist");
build("web");
process.env.NODE_ENV = "production";
const next = requireWeb("next");

const name = "Semiconductors | Silicon Carbide Power Devices";
const id = "test-sic";
const slug = "semiconductors-silicon-carbide-power-devices";
const tickers = ["WOLF", "ON", "STM", "NVTS", "FEIM", "AAPL", "MSFT", "OLD"];
const hits = [];
async function run(test) {
  const mf = new Miniflare({
    host,
    port: workerPort,
    cf: false,
    modules: true,
    scriptPath: path.join(worker, "tmp/peer-dist/index.js"),
    compatibilityDate: "2025-01-15",
    d1Databases: ["DB"],
    bindings: { ADMIN_SECRET: process.env.ADMIN_SECRET, ALPACA_API_KEY: "mock", ALPACA_API_SECRET: "mock" },
    outboundService: async (req) => {
      hits.push(new URL(req.url).hostname);
      return new Response(null, { status: 503 });
    },
  });
  try {
    await mf.ready;
    const db = await mf.getD1Database("DB");
    const migrations = [
      "0001_init",
      "0011_peer_groups",
      "0032_symbol_directory",
      "0033_symbol_catalog_schedule_toggle",
      "0078_provider_usage_budget",
    ];
    const schema = migrations.flatMap((file) =>
      fs
        .readFileSync(path.join(worker, "migrations", file + ".sql"), "utf8")
        .split(";")
        .map((sql) => sql.trim())
        .filter(Boolean)
        .map((sql) => db.prepare(sql)),
    );
    await db.batch(schema);
    const insert = db.prepare(
      "INSERT INTO symbols(ticker,name,exchange,asset_class,is_active) VALUES (?,?,?,?,?)",
    );
    const prior = db.prepare(
      "INSERT INTO ticker_peer_groups(ticker,peer_group_id,source,confidence) VALUES (?,'prior','system',0.8)",
    );
    await db.batch([
      db
        .prepare(
          `INSERT INTO peer_groups(id,name,slug,group_type,priority)
        VALUES (?,?,?,'fundamental',999),('prior','Other','other','custom',0)`,
        )
        .bind(id, name, slug),
      ...tickers.flatMap((ticker) => [
        insert.bind(
          ticker,
          ticker,
          ["WOLF", "STM"].includes(ticker) ? "NYSE" : "NASDAQ",
          ticker === "ON" ? "us_equity" : "equity",
          ticker === "OLD" ? 0 : 1,
        ),
        prior.bind(ticker),
      ]),
    ]);
    const rows = async (sql) => (await db.prepare(sql).all()).results;
    await test({ rows, hits, id, slug, name });
  } finally {
    await mf.dispose();
  }
}
const check = (n, what) => console.log("PASS", n, what);
await run(async ({ rows, hits, id, name, slug }) => {
  const app = next({ dev: false, dir: web, hostname: host, port: webPort });
  await app.prepare();
  const server = http.createServer(app.getRequestHandler());
  await new Promise((resolve, reject) => server.once("error", reject).listen(webPort, host, resolve));
  let browser, page;
  try {
    browser = await chromium.launch({
      headless: true,
      ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" }),
      args: ["--disable-background-networking"],
    });
    page = await browser.newPage({ viewport: { width: 1550, height: 1150 } });
    page.setDefaultTimeout(18000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("response", (r) => {
      if (r.status() >= 400) console.log(r.status(), new URL(r.url()).pathname);
    });
    await page.route("**/*", (r) =>
      [base, localWorker].includes(new URL(r.request().url()).origin) ? r.continue() : r.abort(),
    );
    const btn = (name) => page.getByRole("button", { name, exact: true });
    const search = page.getByPlaceholder("AAPL", { exact: true });
    const lookup = async (t) => {
      await search.fill(t);
      await btn("Inspect " + t).waitFor();
    };
    const inspect = async (t) => {
      await lookup(t);
      const req = page.waitForResponse((r) => r.url() === api + "/ticker/" + t);
      await btn("Inspect " + t).click();
      const r = await req;
      assert.equal(r.status(), 200);
      return r.json();
    };
    const post = async (t) => {
      if (page.url() === "about:blank")
        return page.request.post(api + "/" + id + "/members", { data: { ticker: t } });
      const [status, body] = await page.evaluate(
        async ({ url, ticker }) => {
          const response = await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ ticker, source: "manual", confidence: 1 }),
          });
          return [response.status, await response.json()];
        },
        { url: api + "/" + id + "/members", ticker: t },
      );
      return { status: () => status, json: () => body };
    };
    const members = () =>
      rows("select ticker from ticker_peer_groups where peer_group_id='test-sic' order by ticker");
    const prior = () => rows("select * from ticker_peer_groups where peer_group_id='prior' order by ticker");
    const directory = () => rows("select * from symbols order by ticker");
    const symbols = await directory(),
      old = await prior();
    const all = ["NVTS", "ON", "STM", "WOLF"];
    assert.equal((await post("WOLF")).status(), 401);
    await page.goto(base + "/admin/peer-groups");
    await page.locator("#admin-password").fill(process.env.ADMIN_PASSWORD);
    await btn("Unlock admin").click();
    await search.waitFor();
    await page.locator('option[value="test-sic"]').first().waitFor({ state: "attached" });
    check(1, "signed-in admin with anonymous rejection");
    assert.equal((await inspect("WOLF")).symbol.ticker, "WOLF");
    check(2, "exact stored selection");
    await btn("Add Ticker To Group").click();
    await btn("Already In Group").waitFor();
    assert.deepEqual(await members(), [{ ticker: "WOLF" }]);
    check(3, "single add");
    for (const t of ["ON", "STM", "NVTS"]) {
      await lookup(t);
      await page.getByRole("checkbox", { name: "Select " + t + " for batch add" }).check();
    }
    await btn("Add Selected To Group").click();
    await page
      .getByText(/Added 3 tickers to/)
      .first()
      .waitFor();
    assert.deepEqual(
      (await members()).map((x) => x.ticker),
      all,
    );
    check(4, "batch add retained across searches");
    await page.reload();
    await btn("Remove").nth(3).waitFor();
    assert.equal(await btn("Remove").count(), 4);
    check(5, "reload lists four tickers");
    for (const t of all) {
      const detail = await inspect(t);
      const group = detail.groups.find((g) => g.id === id);
      assert.equal(group.name, name);
      assert.equal(group.slug, slug);
      assert.deepEqual(group.members.map((m) => m.ticker).sort(), all);
    }
    assert.deepEqual(await directory(), symbols);
    assert.deepEqual(await prior(), old);
    assert.deepEqual(hits, []);
    check(6, "four full readbacks, prior rows intact, zero requests");
    await btn("Already In Group").waitFor();
    assert(await btn("Already In Group").isDisabled());
    assert.equal((await post("WOLF")).status(), 200);
    assert.equal((await members()).length, 4);
    assert.equal((await rows("select * from config_audit")).length, 5);
    check(7, "idempotent repeat");
    await page
      .locator("div.flex.items-center.justify-between")
      .filter({ has: btn("Remove") })
      .filter({ hasText: "WOLF" })
      .last()
      .getByRole("button", { name: "Remove", exact: true })
      .click();
    await btn("Remove Member").click();
    await btn("Add Ticker To Group").waitFor();
    assert.equal((await members()).length, 3);
    await btn("Add Ticker To Group").click();
    await btn("Already In Group").waitFor();
    assert.deepEqual(
      (await members()).map((x) => x.ticker),
      all,
    );
    check(8, "remove and re-add");
    await inspect("OLD");
    await btn("Add Ticker To Group").waitFor();
    assert(await btn("Add Ticker To Group").isDisabled());
    const blocked = await post("OLD");
    assert.equal(blocked.status(), 409);
    assert.equal((await blocked.json()).code, "TICKER_INELIGIBLE");
    assert.equal(hits.length, 0);
    check(9, "inactive blocked in UI and API");
    await search.fill("ZZTEST");
    await search.press("Enter");
    await page
      .getByText(/verification is temporarily unavailable/)
      .first()
      .waitFor();
    const failed = await post("ZZTEST");
    assert.equal(failed.status(), 503);
    assert.equal((await failed.json()).code, "TICKER_PROVIDER_UNAVAILABLE");
    assert.deepEqual(hits, ["paper-api.alpaca.markets", "paper-api.alpaca.markets"]);
    check(10, "outage shown correctly through proxy");
    await inspect("FEIM");
    await btn("Add Ticker To Group").click();
    await btn("Already In Group").waitFor();
    assert.deepEqual(
      (await members()).map((x) => x.ticker),
      ["FEIM", ...all],
    );
    assert.equal(hits.length, 2);
    assert.deepEqual(await directory(), symbols);
    assert.deepEqual(await prior(), old);
    assert.deepEqual(errors, []);
    check(11, "stored add after failed lookup, zero further provider calls");
    // A partial batch must leave only the failed ticker selected for retry.
    for (const ticker of ["OLD", "AAPL"]) {
      await lookup(ticker);
      await page.getByRole("checkbox", { name: `Select ${ticker} for batch add` }).check();
    }
    await btn("Add Selected To Group").click();
    await page
      .getByText(/OLD - This ticker is inactive or ineligible/)
      .first()
      .waitFor();
    assert.equal((await members()).length, 6);
    await lookup("OLD");
    assert(await page.getByRole("checkbox", { name: "Select OLD for batch add" }).isChecked());
    await inspect("AAPL");
    await btn("Already In Group").waitFor();
    await lookup("AAPL");
    assert(!(await page.getByRole("checkbox", { name: "Select AAPL for batch add" }).isChecked()));
    assert.equal(hits.length, 2);
    console.log("PASS partial batch failure");

    await inspect("MSFT");
    await page.route(
      api,
      (route) => route.fulfill({ status: 500, json: { error: "Test refresh failure" } }),
      { times: 1 },
    );
    await btn("Add Ticker To Group").click();
    await page
      .getByText(/Changes saved. Refresh the page/)
      .first()
      .waitFor();
    assert((await members()).some((row) => row.ticker === "MSFT"));
    assert.equal(hits.length, 2);
    assert.deepEqual(errors, []);
    console.log("PASS failed refresh after successful write");
  } finally {
    await browser?.close();
    server.closeAllConnections();
    server.close();
    await app.close();
  }
});
