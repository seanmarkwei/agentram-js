/**
 * AgentRAM - persistent memory for AI agents, in two API calls.
 *
 * Official TypeScript/JavaScript client for https://agentram.dev
 * Zero dependencies: uses the built-in `fetch` (Node 18+, browsers, and edge
 * runtimes).
 *
 * @example
 * ```ts
 * import { AgentRAM } from "agentram";
 * const ram = new AgentRAM({ apiKey: "agentram_...", agentId: "agent-01" });
 * await ram.store("user_language", "French");
 * await ram.recall("user_language"); // "French"
 * ```
 */

export const VERSION = "0.2.0";
const DEFAULT_BASE_URL = "https://api.agentram.dev";

/**
 * The only value `resolve` accepts on `current()`. Deliberately spelled out:
 * it is last-write-wins, with last-write-wins's failure mode, and nobody should
 * opt into that by accident. Use the constant to avoid a typo, which the server
 * rejects rather than quietly ignoring.
 */
export const LAST_WRITE_WINS = "last-write-wins";

/** A stored memory as returned by `list()` and `search()`. */
export interface MemoryRecord {
  key: string;
  value: string;
  created_at: string;
  expires_at?: string | null;
}

/** One entry in a key's assertion log. */
export interface Assertion {
  assertion_id: string;
  value: string | null;
  /** `live` is current, `superseded` was replaced, `retired` was ended. */
  state?: "live" | "superseded" | "retired";
  /** The assertion this one replaced, if any. */
  supersedes?: string | null;
  /** When the fact stops being true, if a boundary was set. */
  valid_until?: string | null;
  /** Who wrote it: an agent name or whatever identity you passed. */
  written_by?: string | null;
  /** Free-form project or session tag. */
  context?: string | null;
  written_at?: string;
}

/** A shared namespace returned by `createNamespace()`. */
export interface Namespace {
  namespace_key: string;
  label: string;
}

export interface AgentRAMOptions {
  /** Your API key (looks like `agentram_...`). Get one at https://agentram.dev */
  apiKey: string;
  /** Default agent id for personal-memory calls; override per call with `{ agentId }`. */
  agentId?: string;
  /** Override the API base URL. Rarely needed. */
  baseUrl?: string;
  /** Per-request timeout in milliseconds. Default 30000. */
  timeoutMs?: number;
  /** Retries for 429/5xx/network errors, with backoff. Default 2. */
  maxRetries?: number;
}

/**
 * One entry from `listFacts()`: what is currently true for a single key.
 *
 * `value` is absent when `contested` is true and no resolution was asked for,
 * because the store will not pick between competing values on your behalf.
 */
export interface CurrentFact {
  key: string;
  value?: string | null;
  /** True when two or more live assertions exist for this key. */
  contested: boolean;
  /** How many live assertions there are: 1 normally, 2+ when contested. */
  assertion_count: number;
  assertion_id?: string;
  written_by?: string | null;
  context?: string | null;
  written_at?: string;
  valid_until?: string | null;
  /** Present only where a resolution strategy passed over a competing value. */
  resolved?: string;
}

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

/** Base class for every error thrown by the client. */
export class AgentRAMError extends Error {
  readonly statusCode?: number;
  constructor(message: string, statusCode?: number) {
    super(message);
    this.name = "AgentRAMError";
    this.statusCode = statusCode;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}
/** 400 - missing or invalid parameters. */
export class BadRequestError extends AgentRAMError { constructor(m: string, s?: number) { super(m, s); this.name = "BadRequestError"; } }
/** 401 - missing or invalid API key. */
export class AuthError extends AgentRAMError { constructor(m: string, s?: number) { super(m, s); this.name = "AuthError"; } }
/** 402 - credit balance is zero. Top up at agentram.dev/#pricing. */
export class InsufficientCreditsError extends AgentRAMError { constructor(m: string, s?: number) { super(m, s); this.name = "InsufficientCreditsError"; } }
/** 404 - the memory does not exist or has expired. */
export class NotFoundError extends AgentRAMError { constructor(m: string, s?: number) { super(m, s); this.name = "NotFoundError"; } }
/**
 * 409 - the assertion API could not give a single unambiguous answer.
 *
 * Thrown in two situations, told apart by whether `assertions` is populated:
 *
 * **A contested key** (from `current()`). Two or more live assertions exist and
 * none supersedes the others, so returning one would be a guess. `assertions`
 * holds every competing one, newest first. Resolve it by asserting a new value
 * that supersedes one of them.
 *
 * **A stale supersede** (from `assertFact()` or `updateFact()`). The assertion
 * you tried to supersede stopped being current before your write landed.
 * `assertions` is empty. Re-read the key and try again.
 */
export class ConflictError extends AgentRAMError {
  /** Competing live assertions, newest first. Empty for a stale supersede. */
  readonly assertions: Assertion[];
  /** The contested key, when the server reported one. */
  readonly key?: string;
  /** The agent the contested key belongs to, when the server reported one. */
  readonly agentId?: string;
  constructor(m: string, s?: number, conflict?: { assertions?: Assertion[]; key?: string; agent_id?: string }) {
    super(m, s);
    this.name = "ConflictError";
    this.assertions = conflict?.assertions ?? [];
    this.key = conflict?.key;
    this.agentId = conflict?.agent_id;
  }
}
/** 429 - too many requests (60/minute per API key). */
export class RateLimitError extends AgentRAMError { constructor(m: string, s?: number) { super(m, s); this.name = "RateLimitError"; } }
/** 5xx - server-side problem. Safe to retry shortly. */
export class ServerError extends AgentRAMError { constructor(m: string, s?: number) { super(m, s); this.name = "ServerError"; } }
/** Any other non-success response. */
export class APIError extends AgentRAMError { constructor(m: string, s?: number) { super(m, s); this.name = "APIError"; } }

/**
 * `payload` is the decoded response body, when there was one. A 409 carries the
 * competing assertions in it, and they would otherwise be lost, so this is how
 * they reach `ConflictError`.
 */
function errorFor(status: number, message: string, payload?: any): AgentRAMError {
  switch (status) {
    case 400: return new BadRequestError(message, status);
    case 401: return new AuthError(message, status);
    case 402: return new InsufficientCreditsError(message, status);
    case 404: return new NotFoundError(message, status);
    case 409: return new ConflictError(message, status, payload?.conflict);
    case 429: return new RateLimitError(message, status);
  }
  if (status >= 500 && status <= 599) return new ServerError(message, status);
  return new APIError(message, status);
}

/* -------------------------------------------------------------------------- */
/* Client                                                                     */
/* -------------------------------------------------------------------------- */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class AgentRAM {
  readonly apiKey: string;
  agentId?: string;
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly maxRetries: number;
  /** Last known credit balance, updated after every call (no extra request). */
  creditsRemaining: number | null = null;

  constructor(options: AgentRAMOptions) {
    if (!options || !options.apiKey) {
      throw new Error("apiKey is required. Get one at https://agentram.dev");
    }
    this.apiKey = options.apiKey;
    this.agentId = options.agentId;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 30000;
    this.maxRetries = options.maxRetries ?? 2;
  }

  /* ---- personal memory (scoped to an agentId) ---- */

  /** Store (or overwrite) a memory. Costs 1 credit. */
  async store(key: string, value: string, opts: { ttlDays?: number; agentId?: string } = {}): Promise<void> {
    const body: Record<string, unknown> = { agent_id: this.agent(opts.agentId), key, value };
    if (opts.ttlDays !== undefined) body.ttl_days = opts.ttlDays;
    await this.request("POST", "/memory", { body });
  }

  /** Return a stored value, or `null` if missing/expired. Costs 1 credit. */
  async recall(key: string, opts: { agentId?: string } = {}): Promise<string | null> {
    try {
      const data = await this.request<{ value?: string }>("GET", "/memory", {
        params: { agent_id: this.agent(opts.agentId), key },
      });
      return data?.value ?? null;
    } catch (e) {
      if (e instanceof NotFoundError) return null;
      throw e;
    }
  }

  /** Permanently delete a memory. Returns true if one was removed. Costs 1 credit. */
  async delete(key: string, opts: { agentId?: string } = {}): Promise<boolean> {
    try {
      const data = await this.request<{ deleted?: boolean }>("DELETE", "/memory", {
        body: { agent_id: this.agent(opts.agentId), key },
      });
      return data?.deleted ?? true;
    } catch (e) {
      if (e instanceof NotFoundError) return false;
      throw e;
    }
  }

  /** List all memories for an agent, most recent first. Costs 1 credit. `limit` default 50 (max 200). */
  async list(opts: { agentId?: string; limit?: number } = {}): Promise<MemoryRecord[]> {
    const data = await this.request<MemoryRecord[]>("GET", "/memories", {
      params: { agent_id: this.agent(opts.agentId), limit: opts.limit ?? 50 },
    });
    return Array.isArray(data) ? data : [];
  }

  /** Case-insensitive text search across keys and values (no embeddings). Costs 1 credit. */
  async search(q: string, opts: { agentId?: string } = {}): Promise<MemoryRecord[]> {
    const data = await this.request<MemoryRecord[]>("GET", "/memory/search", {
      params: { agent_id: this.agent(opts.agentId), q },
    });
    return Array.isArray(data) ? data : [];
  }

  /* ---- shared memory (multi-agent namespaces) ---- */

  /** Create a shared namespace several agents can read/write. Free. */
  async createNamespace(label: string): Promise<Namespace> {
    return this.request<Namespace>("POST", "/namespace", { body: { label } });
  }

  /** Store a memory in a shared namespace. Costs 1 credit. */
  async storeShared(namespaceKey: string, key: string, value: string, opts: { ttlDays?: number } = {}): Promise<void> {
    const body: Record<string, unknown> = { namespace_key: namespaceKey, key, value };
    if (opts.ttlDays !== undefined) body.ttl_days = opts.ttlDays;
    await this.request("POST", "/memory/shared", { body });
  }

  /** Return a value from a shared namespace, or `null`. Costs 1 credit. */
  async recallShared(namespaceKey: string, key: string): Promise<string | null> {
    try {
      const data = await this.request<{ value?: string }>("GET", "/memory/shared", {
        params: { namespace_key: namespaceKey, key },
      });
      return data?.value ?? null;
    } catch (e) {
      if (e instanceof NotFoundError) return null;
      throw e;
    }
  }

  /** List all memories in a shared namespace. Costs 1 credit. */
  async listShared(namespaceKey: string, opts: { limit?: number } = {}): Promise<MemoryRecord[]> {
    const data = await this.request<MemoryRecord[]>("GET", "/memories/shared", {
      params: { namespace_key: namespaceKey, limit: opts.limit ?? 50 },
    });
    return Array.isArray(data) ? data : [];
  }

  /* ---- temporal memory: assertions ---- */

  // Assertions are an append-only log for facts that change over time. Where
  // store()/recall() overwrite in place and keep no history, an assertion
  // records who wrote a value, when, and which earlier value it replaced.
  //
  // This is a separate keyspace from store()/recall(). An assertion named
  // "invoice_number" and a memory named "invoice_number" are unrelated and do
  // not see each other.

  /**
   * Record a fact as a new assertion. Costs 1 credit.
   *
   * Pass `supersedes` with the `assertion_id` this one replaces. Without it the
   * write simply appends: if something is already live for this key, the key
   * becomes *contested* and the next read throws `ConflictError` rather than
   * guessing between them.
   *
   * Most of the time you want `updateFact()`, which links the supersede for
   * you. Use this directly when you already know the `assertion_id`, which is
   * the case when resolving a conflict.
   *
   * Give `validUntil` (an ISO 8601 instant) or `ttlDays` (a rolling window),
   * never both.
   */
  async assertFact(
    key: string,
    value: string,
    opts: {
      supersedes?: string;
      validUntil?: string;
      ttlDays?: number;
      writtenBy?: string;
      context?: string;
      agentId?: string;
    } = {},
  ): Promise<Assertion> {
    const body: Record<string, unknown> = { agent_id: this.agent(opts.agentId), key, value };
    if (opts.supersedes !== undefined) body.supersedes = opts.supersedes;
    if (opts.validUntil !== undefined) body.valid_until = opts.validUntil;
    if (opts.ttlDays !== undefined) body.ttl_days = opts.ttlDays;
    if (opts.writtenBy !== undefined) body.written_by = opts.writtenBy;
    if (opts.context !== undefined) body.context = opts.context;
    return this.request<Assertion>("POST", "/assertion", { body });
  }

  /**
   * Replace whatever is current for this key. Costs 2 credits.
   *
   * The everyday way to change a fact. It reads what is current, writes the new
   * value linked to it as a supersede, and falls back to a plain first
   * assertion when nothing is live yet. That link is what keeps the key from
   * becoming contested, so ordinary single-writer use never sees a conflict.
   *
   * Two credits because it is a read plus a write.
   *
   * Throws `ConflictError` in two cases, both of which need you: the key is
   * *already* contested (it will not pick a winner silently, so it hands you
   * the competing assertions), or another writer changed the key between the
   * read and the write, leaving your supersede target stale. Call it again to
   * retry against the new current value.
   */
  async updateFact(
    key: string,
    value: string,
    opts: {
      validUntil?: string;
      ttlDays?: number;
      writtenBy?: string;
      context?: string;
      agentId?: string;
    } = {},
  ): Promise<Assertion> {
    const agentId = this.agent(opts.agentId);
    let supersedes: string | undefined;
    try {
      const snapshot = await this.request<Assertion>("GET", "/assertion", {
        params: { agent_id: agentId, key },
      });
      supersedes = snapshot?.assertion_id;
    } catch (e) {
      // Nothing live yet, so this is the key's first assertion. Any other
      // error, including ConflictError, is the caller's to handle.
      if (!(e instanceof NotFoundError)) throw e;
    }
    return this.assertFact(key, value, { ...opts, agentId, supersedes });
  }

  /**
   * Return the assertion that is currently true for this key. Costs 1 credit.
   *
   * Returns `null` when nothing is live, either because the key was never
   * asserted, or it was retired, or it passed its `valid_until`. The returned
   * record carries the value plus its provenance, and the `assertion_id` you
   * need to supersede it.
   *
   * Throws `ConflictError` if the key is contested, rather than picking one of
   * the competing values. Pass `resolve: LAST_WRITE_WINS` to accept the newest
   * instead, which is safe to pass on every call: it does nothing at all unless
   * there is a real conflict.
   */
  async current(
    key: string,
    opts: { resolve?: string; agentId?: string } = {},
  ): Promise<Assertion | null> {
    const params: Record<string, unknown> = { agent_id: this.agent(opts.agentId), key };
    if (opts.resolve !== undefined) params.resolve = opts.resolve;
    try {
      return await this.request<Assertion>("GET", "/assertion", { params });
    } catch (e) {
      if (e instanceof NotFoundError) return null;
      throw e;
    }
  }

  /**
   * Mark a key as no longer true, with nothing replacing it. Costs 1 credit.
   *
   * Use this when a fact stopped being the case and no new value took its
   * place. Afterwards `current()` returns `null`, but the history is kept: the
   * retirement is itself recorded as an assertion, with its own `writtenBy` and
   * timestamp, so you can see who ended it and when. That is the difference
   * from `delete()`, which erases a flat memory outright and leaves no trace.
   *
   * Returns true if something was retired, false if nothing was live.
   */
  async retire(
    key: string,
    opts: { writtenBy?: string; context?: string; agentId?: string } = {},
  ): Promise<boolean> {
    const body: Record<string, unknown> = { agent_id: this.agent(opts.agentId), key };
    if (opts.writtenBy !== undefined) body.written_by = opts.writtenBy;
    if (opts.context !== undefined) body.context = opts.context;
    try {
      await this.request("POST", "/assertion/retire", { body });
      return true;
    } catch (e) {
      if (e instanceof NotFoundError) return false;
      throw e;
    }
  }

  /**
   * Return everything currently true for an agent, one entry per key. Costs 1 credit.
   *
   * The answer to "what does this agent know?". Each entry carries its `key`,
   * `value` and provenance, plus `assertion_id` so you can supersede it without
   * fetching the key again.
   *
   * A **contested** key (two live values, neither replacing the other) comes
   * back marked `contested: true` with **no value**, because guessing one
   * across a whole list is the same mistake as guessing on a single read. To
   * see which values are competing, read that one key with `current()`, which
   * throws `ConflictError` carrying them.
   *
   * Pass `resolve: LAST_WRITE_WINS` to fill contested entries in with the
   * newest value instead. They stay marked `contested`, so you can still tell
   * which ones were a judgement call.
   *
   * Retired keys and keys past their `valid_until` do not appear at all.
   * `limit` defaults to 50 (max 200); getting exactly `limit` entries back
   * means there may be more.
   */
  async listFacts(
    opts: { resolve?: string; limit?: number; agentId?: string } = {},
  ): Promise<CurrentFact[]> {
    const params: Record<string, unknown> = {
      agent_id: this.agent(opts.agentId),
      limit: opts.limit ?? 50,
    };
    if (opts.resolve !== undefined) params.resolve = opts.resolve;
    const data = await this.request<{ assertions?: CurrentFact[] }>("GET", "/assertions", {
      params,
    });
    return Array.isArray(data?.assertions) ? data.assertions : [];
  }

  /**
   * Return every assertion ever written for this key, newest first. Costs 1 credit.
   *
   * The audit trail: each entry carries its value, `state` (`live`,
   * `superseded` or `retired`), the `supersedes` link to what it replaced, and
   * its provenance. This is what turns "why does the agent still think X?" into
   * something you can read.
   *
   * `limit` defaults to 50 (max 200). Getting exactly `limit` entries back
   * means there may be more, so raise the limit to see further.
   */
  async history(
    key: string,
    opts: { limit?: number; agentId?: string } = {},
  ): Promise<Assertion[]> {
    const data = await this.request<{ assertions?: Assertion[] }>("GET", "/assertion/history", {
      params: { agent_id: this.agent(opts.agentId), key, limit: opts.limit ?? 50 },
    });
    return Array.isArray(data?.assertions) ? data.assertions : [];
  }

  /* ---- account ---- */

  /** Return the current credit balance (free). */
  async credits(): Promise<number | null> {
    const data = await this.request<{ credits?: number }>("GET", "/credits");
    const bal = typeof data?.credits === "number" ? data.credits : null;
    if (bal !== null) this.creditsRemaining = bal;
    return bal;
  }

  /** Request an API key by email (free); the key is emailed to you. */
  static async register(email: string, opts: { baseUrl?: string; timeoutMs?: number } = {}): Promise<void> {
    const base = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 30000);
    try {
      const res = await fetch(base + "/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const payload = await safeJson(res);
        throw errorFor(res.status, payload?.error ?? `HTTP ${res.status}`, payload);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /* ---- internals ---- */

  private agent(agentId?: string): string {
    const chosen = agentId ?? this.agentId;
    if (!chosen) {
      throw new Error(
        "No agentId given. Pass { agentId } to this call, or set a default in new AgentRAM({ apiKey, agentId }).",
      );
    }
    return chosen;
  }

  private async request<T = unknown>(
    method: string,
    path: string,
    init: { params?: Record<string, unknown>; body?: Record<string, unknown> } = {},
  ): Promise<T> {
    let url = this.baseUrl + path;
    if (init.params) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(init.params)) {
        if (v !== undefined && v !== null) qs.append(k, String(v));
      }
      const s = qs.toString();
      if (s) url += "?" + s;
    }
    const headers: Record<string, string> = { "x-api-key": this.apiKey };
    let body: string | undefined;
    if (init.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(init.body);
    }

    for (let attempt = 0; ; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const res = await fetch(url, { method, headers, body, signal: controller.signal });
        const payload = await safeJson(res);
        this.absorbCredits(payload);
        if (payload && typeof payload === "object" && payload.data && typeof payload.data === "object") {
          this.absorbCredits(payload.data);
        }
        if (!res.ok || (payload && payload.success === false)) {
          const err = errorFor(res.status, payload?.error ?? `HTTP ${res.status}`, payload);
          if ((err instanceof RateLimitError || err instanceof ServerError) && attempt < this.maxRetries) {
            await sleep(500 * 2 ** attempt);
            continue;
          }
          throw err;
        }
        return (payload && "data" in payload ? payload.data : payload) as T;
      } catch (e) {
        if (e instanceof AgentRAMError) throw e;
        // network/abort/timeout: retry a few times, then surface
        if (attempt < this.maxRetries) {
          await sleep(500 * 2 ** attempt);
          continue;
        }
        throw new AgentRAMError(`Network error contacting AgentRAM: ${(e as Error).message}`);
      } finally {
        clearTimeout(timer);
      }
    }
  }

  private absorbCredits(obj: any): void {
    if (obj && typeof obj === "object") {
      if (typeof obj.credits_remaining === "number") this.creditsRemaining = obj.credits_remaining;
      else if (typeof obj.credits === "number") this.creditsRemaining = obj.credits;
    }
  }
}

async function safeJson(res: Response): Promise<any> {
  try {
    const text = await res.text();
    return text ? JSON.parse(text) : {};
  } catch {
    return {};
  }
}

export default AgentRAM;
