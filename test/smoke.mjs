// Smoke test for the AgentRAM client. Runs against the built dist with a
// mocked fetch, so it needs no test-runner dependency.
//   npm test   (builds first, then runs this)
import assert from "node:assert";
import {
  AgentRAM,
  NotFoundError,
  InsufficientCreditsError,
  ConflictError,
  LAST_WRITE_WINS,
} from "../dist/index.js";

const BASE = "https://api.agentram.dev";
let cap = {};
const ROUTES = {
  "POST /memory": { status: 200, json: { success: true, data: { agent_id: "a", key: "k", credits_remaining: 999 } } },
  "GET /memory": { status: 200, json: { success: true, data: { value: "French", credits_remaining: 998 } } },
  "GET /memories": { status: 200, json: { success: true, data: [{ key: "a", value: "1" }], credits_remaining: 997 } },
  "GET /credits": { status: 200, json: { success: true, data: { credits: 995 } } },
  "POST /assertion": { status: 200, json: { success: true, data: { assertion_id: "id-new", key: "invoice", value: "1044", state: "live", credits_remaining: 990 } } },
  "GET /assertion": { status: 200, json: { success: true, data: { assertion_id: "id-old", key: "invoice", value: "1043", written_by: "agent-a", credits_remaining: 991 } } },
  "POST /assertion/retire": { status: 200, json: { success: true, data: { assertion_id: "id-tomb", state: "retired", cleared: 1 } } },
  "GET /assertions": { status: 200, json: { success: true, data: { agent_id: "a", assertions: [{ key: "tone", value: "formal", contested: false, assertion_count: 1, assertion_id: "id-a" }, { key: "language", contested: true, assertion_count: 2 }], truncated: false } } },
  "GET /assertion/history": { status: 200, json: { success: true, data: { key: "invoice", assertions: [{ assertion_id: "id-new", state: "live" }, { assertion_id: "id-old", state: "superseded" }], truncated: false } } },
};

// Two live assertions for one key, newest first, as the server sends them.
const CONFLICT = {
  success: false,
  error: "Key has conflicting live assertions",
  conflict: {
    agent_id: "a",
    key: "invoice",
    assertions: [
      { assertion_id: "id-new", value: "9999", written_by: "agent-b", written_at: "2026-07-31T10:00:00Z" },
      { assertion_id: "id-old", value: "1044", written_by: "agent-a", written_at: "2026-07-31T09:00:00Z" },
    ],
  },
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


/* ---- assertions (v0.2.0) ---- */

// listFacts returns entries and flags a contested key without a value
{
  const facts = await ram.listFacts();
  assert.equal(facts.length, 2);
  assert.equal(facts[0].value, "formal");
  assert.equal(facts[1].contested, true);
  assert.equal(facts[1].value, undefined);
}

// listFacts passes resolve + limit through
await ram.listFacts({ resolve: LAST_WRITE_WINS, limit: 10 });
assert.ok(cap.url.includes("resolve=last-write-wins"));
assert.ok(cap.url.includes("limit=10"));



// assertFact sends supersedes + provenance
await ram.assertFact("invoice", "1044", { supersedes: "id-old", writtenBy: "agent-a", context: "billing" });
{
  const body = JSON.parse(cap.body);
  assert.equal(body.supersedes, "id-old");
  assert.equal(body.written_by, "agent-a");
  assert.equal(body.context, "billing");
}

// optional fields stay out when unset
await ram.assertFact("invoice", "1044");
{
  const body = JSON.parse(cap.body);
  assert.equal("supersedes" in body, false);
  assert.equal("ttl_days" in body, false);
}

// current returns the record with provenance
{
  const fact = await ram.current("invoice");
  assert.equal(fact.value, "1043");
  assert.equal(fact.written_by, "agent-a");
}

// current passes resolve through
await ram.current("invoice", { resolve: LAST_WRITE_WINS });
assert.ok(cap.url.includes("resolve=last-write-wins"));

// updateFact links the supersede from what is current
await ram.updateFact("invoice", "1044");
assert.equal(JSON.parse(cap.body).supersedes, "id-old");

// history unwraps the assertions list
{
  const chain = await ram.history("invoice");
  assert.equal(chain.length, 2);
  assert.equal(chain[0].state, "live");
}

// retire -> true
assert.equal(await ram.retire("invoice", { writtenBy: "agent-c" }), true);

// retire with nothing live -> false
ROUTES["POST /assertion/retire"] = { status: 404, json: { success: false, error: "No live assertion" } };
assert.equal(await ram.retire("invoice"), false);

// a contested read throws ConflictError carrying every competing assertion
ROUTES["GET /assertion"] = { status: 409, json: CONFLICT };
await assert.rejects(
  () => ram.current("invoice"),
  (e) => {
    assert.ok(e instanceof ConflictError);
    assert.equal(e.statusCode, 409);
    assert.equal(e.assertions.length, 2);
    assert.equal(e.assertions[0].assertion_id, "id-new"); // newest first
    assert.equal(e.key, "invoice");
    return true;
  },
);

// updateFact propagates the conflict rather than guessing a winner
await assert.rejects(() => ram.updateFact("invoice", "1044"), (e) => e instanceof ConflictError);

// current returns null when nothing is live
ROUTES["GET /assertion"] = { status: 404, json: { success: false, error: "No current assertion" } };
assert.equal(await ram.current("gone"), null);

// updateFact falls back to a first assertion when nothing is live
await ram.updateFact("invoice", "first");
assert.equal("supersedes" in JSON.parse(cap.body), false);

// a stale supersede is a ConflictError with no assertions attached
ROUTES["POST /assertion"] = { status: 409, json: { success: false, error: "no longer current" } };
await assert.rejects(
  () => ram.assertFact("invoice", "x", { supersedes: "id-old" }),
  (e) => e instanceof ConflictError && e.assertions.length === 0,
);

console.log("smoke test passed");
