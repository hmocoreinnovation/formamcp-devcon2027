import { APS_BASE, REGION } from "../config";
import type { Operation } from "./scopes";

/** An APS error that keeps the real cause (errorCode / title / detail) from the response body. */
export class ApsError extends Error {
  constructor(
    readonly status: number,
    readonly errorCode: string | null,
    readonly title: string | null,
    readonly detail: string | null,
    readonly body: unknown,
  ) {
    super(`APS ${status}${errorCode ? ` ${errorCode}` : ""}${title ? ` ${title}` : ""}${detail ? ` — ${detail}` : ""}`);
    this.name = "ApsError";
  }
}

export type WriteOutcome<T> =
  | { kind: "ok"; status: number; body: T }
  | { kind: "error"; error: ApsError }
  | { kind: "uncertain"; reason: string };

export interface ApsClient {
  get<T>(pathOrUrl: string, op: Operation): Promise<T>;
  write<T>(method: "POST" | "PATCH" | "DELETE", pathOrUrl: string, op: Operation, body?: unknown): Promise<WriteOutcome<T>>;
  pageAll<T>(path: string, op: Operation, limit?: number): Promise<T[]>;
  followNext<T>(path: string, op: Operation): Promise<T[]>;
}

export interface ApsClientOptions {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  /** URL prefixes this client may send its bearer to. */
  allowedBases?: string[];
  /** Told before any wait of 3 s or more (Autodesk's Retry-After on a 429, or a server error's backoff). */
  onWait?: (ms: number, why: "rate limit" | "server error" | "network") => void;
}

const ATTEMPTS = 4;

function errorFromBody(status: number, raw: string): ApsError {
  let body: unknown = raw;
  try {
    body = raw ? JSON.parse(raw) : null;
  } catch {
    // keep the raw text
  }
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const first = Array.isArray(b.errors) ? ((b.errors[0] ?? {}) as Record<string, unknown>) : {};
  const str = (v: unknown) => (typeof v === "string" && v ? v : null);
  return new ApsError(
    status,
    str(b.errorCode) ?? str(b.code) ?? str(first.code),
    str(b.title) ?? str(first.title),
    str(b.detail) ?? str(b.developerMessage) ?? str(b.message) ?? str(first.detail) ?? (typeof body === "string" ? body.slice(0, 300) || null : null),
    body,
  );
}

const parse = (raw: string): unknown => {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
};

export function createApsClient(tokenFor: (op: Operation) => Promise<string>, opts: ApsClientOptions = {}): ApsClient {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const allowed = opts.allowedBases ?? [APS_BASE];
  const wait = (ms: number, why: "rate limit" | "server error" | "network") => {
    if (ms >= 3000) opts.onWait?.(ms, why);
    return sleep(ms);
  };

  function resolve(pathOrUrl: string): string {
    const url = pathOrUrl.startsWith("/") ? `${APS_BASE}${pathOrUrl}` : pathOrUrl;
    if (!allowed.some((base) => url.startsWith(`${base}/`))) throw new Error(`host not allowed: ${new URL(url).host}`);
    return url;
  }

  /** Sends and reads the whole body inside the timeout: a stalled body is a timeout, not a hang. */
  async function send(method: string, url: string, op: Operation, body?: unknown): Promise<{ res: Response; raw: string }> {
    const headers: Record<string, string> = { Authorization: `Bearer ${await tokenFor(op)}`, Region: REGION };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: ctrl.signal });
      return { res, raw: await res.text() };
    } finally {
      clearTimeout(timer);
    }
  }

  const backoff = (attempt: number, res?: Response) => {
    const retryAfter = Number(res?.headers.get("Retry-After"));
    return Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1500 * attempt;
  };

  async function get<T>(pathOrUrl: string, op: Operation): Promise<T> {
    const url = resolve(pathOrUrl);
    let lastError: unknown;
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      let res: Response;
      let raw: string;
      try {
        ({ res, raw } = await send("GET", url, op));
      } catch (error) {
        lastError = error; // network failure or timeout: a GET is safe to repeat
        if (attempt < ATTEMPTS) await wait(backoff(attempt), "network");
        continue;
      }
      if (res.ok) return parse(raw) as T;
      lastError = errorFromBody(res.status, raw);
      if ((res.status === 429 || res.status >= 500) && attempt < ATTEMPTS) {
        await wait(backoff(attempt, res), res.status === 429 ? "rate limit" : "server error");
        continue;
      }
      throw lastError;
    }
    throw lastError instanceof Error ? lastError : new Error(`GET ${url} failed`);
  }

  async function write<T>(method: "POST" | "PATCH" | "DELETE", pathOrUrl: string, op: Operation, body?: unknown): Promise<WriteOutcome<T>> {
    const url = resolve(pathOrUrl);
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      let res: Response;
      let raw: string;
      try {
        ({ res, raw } = await send(method, url, op, body));
      } catch (error) {
        const aborted = (error as { name?: string }).name === "AbortError";
        return { kind: "uncertain", reason: aborted ? `${method} timed out after ${timeoutMs} ms` : `${method} network error: ${(error as Error).message}` };
      }
      if (res.ok) return { kind: "ok", status: res.status, body: parse(raw) as T };
      // 429 = not processed, safe to resend. Anything 5xx may or may not have landed.
      if (res.status === 429 && attempt < ATTEMPTS) {
        await wait(backoff(attempt, res), "rate limit");
        continue;
      }
      if (res.status >= 500) return { kind: "uncertain", reason: `${method} returned ${res.status}; the change may or may not have been applied` };
      return { kind: "error", error: errorFromBody(res.status, raw) };
    }
    return { kind: "uncertain", reason: `${method} still rate-limited (429) after ${ATTEMPTS} attempts` };
  }

  async function pageAll<T>(path: string, op: Operation, limit = 200): Promise<T[]> {
    const out: T[] = [];
    const sep = path.includes("?") ? "&" : "?";
    for (let offset = 0; ; offset += limit) {
      const page = await get<{ results?: T[]; pagination?: { totalResults?: number } }>(`${path}${sep}limit=${limit}&offset=${offset}`, op);
      const rows = page?.results ?? [];
      out.push(...rows);
      const total = page?.pagination?.totalResults;
      if (!rows.length || (typeof total === "number" ? out.length >= total : rows.length < limit)) return out;
    }
  }

  async function followNext<T>(path: string, op: Operation): Promise<T[]> {
    const out: T[] = [];
    let next: string | null = path;
    while (next) {
      const page: { data?: T[]; links?: { next?: { href?: string } } } = await get(next, op);
      out.push(...(page?.data ?? []));
      next = page?.links?.next?.href ?? null;
    }
    return out;
  }

  return { get, write, pageAll, followNext };
}
