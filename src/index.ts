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

export const VERSION = "0.1.0";
const DEFAULT_BASE_URL = "https://api.agentram.dev";

/** A stored memory as returned by `list()` and `search()`. */
export interface MemoryRecord {
  key: string;
  value: string;
  created_at: string;
  expires_at?: string | null;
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
/** 429 - too many requests (60/minute per API key). */
export class RateLimitError extends AgentRAMError { constructor(m: string, s?: number) { super(m, s); this.name = "RateLimitError"; } }
/** 5xx - server-side problem. Safe to retry shortly. */
export class ServerError extends AgentRAMError { constructor(m: string, s?: number) { super(m, s); this.name = "ServerError"; } }
/** Any other non-success response. */
export class APIError extends AgentRAMError { constructor(m: string, s?: number) { super(m, s); this.name = "APIError"; } }

function errorFor(status: number, message: string): AgentRAMError {
  switch (status) {
    case 400: return new BadRequestError(message, status);
    case 401: return new AuthError(message, status);
    case 402: return new InsufficientCreditsError(message, status);
    case 404: return new NotFoundError(message, status);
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
        throw errorFor(res.status, payload?.error ?? `HTTP ${res.status}`);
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
          const err = errorFor(res.status, payload?.error ?? `HTTP ${res.status}`);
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
