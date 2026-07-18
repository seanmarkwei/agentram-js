// Smoke test for the AgentRAM client. Runs against the built dist with a
// mocked fetch, so it needs no test-runner dependency.
//   npm test   (builds first, then runs this)
import assert from "node:assert";
import { AgentRAM, NotFoundError, InsufficientCreditsError } from "../dist/index.js";

const BASE = "https://api.agentram.dev";
let cap = {};
const ROUTES = {
  "POST /memory": { status: 200, json: { success: true, data: { agent_id: "a", key: "k", credits_remaining: 999 } } },
  "GET /memory": { status: 200, json: { success: true, data: { value: "French", credits_remaining: 998 } } },
  "GET /memories": { status: 200, json: { success: true, data: [{ key: "a", value: "1" }], credits_remaining: 997 } },
  "GET /credits": { status: 200, json: { success: true, data: { credits: 995 } } },
};

globalThis.fetch = async (url, init) => {
  const u = new URL(url);
  cap = { url, method: init.method, headers: init.headers, body: init.body };
  const r = ROUTES[`${init.method} ${u.pathname}`];
  return { ok: r.status < 400, status: r.status, async text() { return JSON.stringify(r.json); } };
};

const ram = new AgentRAM({ apiKey: "agentram_test", agentId: "a" });

// store sends the key + body
await ram.store("k", "v");
assert.equal(cap.headers["x-api-key"], "agentram_test");
assert.deepEqual(JSON.parse(cap.body), { agent_id: "a", key: "k", value: "v" });

// ttl only when provided
await ram.store("k", "v", { ttlDays: 30 });
assert.equal(JSON.parse(cap.body).ttl_days, 30);

// recall returns the value + tracks credits
assert.equal(await ram.recall("user_language"), "French");
assert.equal(ram.creditsRemaining, 998);

// list returns records
assert.equal((await ram.list())[0].key, "a");
assert.equal(ram.creditsRemaining, 997);

// credits reads balance
assert.equal(await ram.credits(), 995);

// 404 -> null
ROUTES["GET /memory"] = { status: 404, json: { success: false, error: "Not found" } };
assert.equal(await ram.recall("missing"), null);

// 402 -> typed error
ROUTES["POST /memory"] = { status: 402, json: { success: false, error: "Insufficient credits" } };
await assert.rejects(() => ram.store("k", "v"), (e) => e instanceof InsufficientCreditsError && e.statusCode === 402);

// missing agentId -> throws
await assert.rejects(async () => { await new AgentRAM({ apiKey: "x" }).store("k", "v"); });

console.log("smoke test passed");
