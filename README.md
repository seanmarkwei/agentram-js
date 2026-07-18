# AgentRAM TypeScript SDK

Persistent memory for AI agents, in two API calls. The official
TypeScript/JavaScript client for [AgentRAM](https://agentram.dev) - a simple,
credit-based HTTP API that gives your agents long-term memory. No vector
database, no embeddings, no infrastructure to run.

Zero dependencies - uses the built-in `fetch` (Node 18+, browsers, and edge
runtimes). Ships with full TypeScript types.

## Install

```bash
npm install agentram-sdk
```

## Get a key

Sign up at [agentram.dev](https://agentram.dev) for an API key. New accounts
start with **1,000 free credits**, no card required.

## Quickstart

```ts
import { AgentRAM } from "agentram-sdk";

const ram = new AgentRAM({ apiKey: "agentram_...", agentId: "agent-01" });

// Store something (1 credit)
await ram.store("user_language", "French");

// Read it back later, even in a brand-new session (1 credit)
const lang = await ram.recall("user_language"); // "French" | null
```

One call to remember, one to recall.

## Everything you can do

```ts
// Personal memory (scoped to an agentId)
await ram.store("tone", "formal", { ttlDays: 30 }); // auto-expire after 30 days
await ram.recall("tone");                           // "formal" | null
await ram.delete("tone");                           // true | false
await ram.list({ limit: 50 });                      // MemoryRecord[]
await ram.search("lang");                           // text search, no embeddings

// Shared memory (several agents reading/writing one pool)
const ns = await ram.createNamespace("team-alpha"); // { namespace_key, label }
await ram.storeShared(ns.namespace_key, "goal", "ship v1");
await ram.recallShared(ns.namespace_key, "goal");   // "ship v1" | null
await ram.listShared(ns.namespace_key);

// Account
await ram.credits();      // current balance (free)
ram.creditsRemaining;     // last known balance, updated after every call
```

Override the agent per call: `ram.store("k", "v", { agentId: "agent-02" })`.

## Errors

Everything extends `AgentRAMError`, so one `catch` handles all of it:

```ts
import { AgentRAM, InsufficientCreditsError, RateLimitError, AgentRAMError } from "agentram-sdk";

try {
  await ram.store("k", "v");
} catch (e) {
  if (e instanceof InsufficientCreditsError) { /* top up */ }
  else if (e instanceof RateLimitError)      { /* back off */ }
  else if (e instanceof AgentRAMError)       { console.log(e.statusCode, e.message); }
}
```

`recall()` and `recallShared()` return `null` for a missing/expired memory
instead of throwing, and `delete()` returns `false` - so the common "not there"
case stays out of your `try/catch`.

## Notes

- **Rate limit:** 60 requests/minute per API key. The client auto-retries `429`
  and `5xx` a couple of times with backoff.
- **Credits:** writes and reads cost 1 credit; `createNamespace()` and
  `credits()` are free. Pricing at [agentram.dev](https://agentram.dev/#pricing).
- **Runtimes:** anything with a global `fetch` - Node 18+, Deno, Bun, browsers,
  Cloudflare Workers, Vercel Edge.

## Build (for contributors)

```bash
npm install
npm run build   # compiles src/ to dist/ with type declarations
```

## License

MIT
