import http from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";

/**
 * "Sign in with Autodesk" for the window: Autodesk's own 3-legged sign-in (PKCE), on the callback the Dashboard's
 * CLI login already registered. It confirms WHO sits at the window — the account must be the one the assistant
 * runs with — and remembers that (name and email only, never a token) on this PC for 30 days. The access token
 * from the exchange is used once to read the profile and dropped.
 */
export interface SignIn {
  status(): { signedIn: boolean; user: { email: string; name: string } | null; until: string | null; error: string | null };
  /** Autodesk's page to open; the callback sends the window back to appUrl. */
  start(appUrl: string): Promise<{ url: string }>;
  /** The callback's query (exported for tests): returns where to send the browser next. */
  complete(params: URLSearchParams): Promise<string>;
  signOut(): void;
}

const AUTH = "https://developer.api.autodesk.com/authentication/v2";
const USERINFO = "https://api.userprofile.autodesk.com/userinfo";
const REMEMBER_DAYS = 30;
const PENDING_MS = 10 * 60_000;
const b64url = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function autodeskSignIn(o: {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  expectEmail: string;
  file: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** False in tests: no callback listener is opened. */
  listen?: boolean;
}): SignIn {
  const now = o.now ?? Date.now;
  const fetchImpl = o.fetchImpl ?? fetch;
  const expect = o.expectEmail.toLowerCase();
  const pending = new Map<string, { verifier: string; appUrl: string; at: number }>();
  let error: string | null = null;
  let server: http.Server | null = null;

  const remembered = (): { email: string; name: string; until: string } | null => {
    try {
      if (!existsSync(o.file)) return null;
      const r = JSON.parse(readFileSync(o.file, "utf8")) as { email?: string; name?: string; until?: string };
      if (typeof r.email !== "string" || r.email.toLowerCase() !== expect || !r.until || Date.parse(r.until) <= now()) return null;
      return { email: r.email, name: String(r.name ?? r.email), until: r.until };
    } catch {
      return null;
    }
  };

  const redirect = new URL(o.redirectUri);
  async function listen(): Promise<void> {
    if (server || o.listen === false) return;
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url ?? "/", o.redirectUri);
      if (u.pathname !== redirect.pathname) {
        res.writeHead(404).end();
        return;
      }
      void complete(u.searchParams).then((to) => {
        res.writeHead(302, { Location: to }).end();
        if (!pending.size) closeListener();
      });
    });
    await new Promise<void>((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(Number(redirect.port || 80), "127.0.0.1", () => resolve());
    });
    server = srv;
  }
  const closeListener = () => {
    server?.close();
    server = null;
  };

  async function complete(params: URLSearchParams): Promise<string> {
    const state = params.get("state") ?? "";
    const p = pending.get(state);
    if (!p || now() - p.at > PENDING_MS) {
      error = "That sign-in link expired or did not start here. Press Sign in with Autodesk again.";
      return "about:blank";
    }
    pending.delete(state);
    if (params.get("error")) {
      error = "Sign-in was cancelled at Autodesk.";
      return p.appUrl;
    }
    try {
      const tok = await fetchImpl(`${AUTH}/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: `Basic ${Buffer.from(`${o.clientId}:${o.clientSecret}`).toString("base64")}` },
        body: new URLSearchParams({ grant_type: "authorization_code", code: params.get("code") ?? "", redirect_uri: o.redirectUri, code_verifier: p.verifier }).toString(),
      });
      if (!tok.ok) throw new Error(`Autodesk refused the sign-in code (${tok.status}).`);
      const { access_token } = (await tok.json()) as { access_token?: string };
      const who = await fetchImpl(USERINFO, { headers: { Authorization: `Bearer ${access_token}` } });
      if (!who.ok) throw new Error(`Autodesk did not return the profile (${who.status}).`);
      const info = (await who.json()) as { email?: string; name?: string; given_name?: string; family_name?: string };
      const email = String(info.email ?? "").toLowerCase();
      if (email !== expect) {
        error = `Autodesk signed you in as ${email || "an account with no email"}, but this assistant runs with ${expect}'s login. Sign in with that account.`;
        return p.appUrl;
      }
      const name = info.name || [info.given_name, info.family_name].filter(Boolean).join(" ") || email;
      writeFileSync(o.file, JSON.stringify({ email, name, until: new Date(now() + REMEMBER_DAYS * 86_400_000).toISOString() }));
      error = null;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    return p.appUrl;
  }

  return {
    status() {
      const r = remembered();
      return { signedIn: Boolean(r), user: r ? { email: r.email, name: r.name } : null, until: r?.until ?? null, error: r ? null : error };
    },
    async start(appUrl) {
      try {
        await listen();
      } catch (e) {
        error = `The sign-in callback could not open on port ${redirect.port}: ${e instanceof Error ? e.message : e}. Close aps-login if it is running.`;
        throw new Error(error);
      }
      const state = b64url(randomBytes(16));
      const verifier = b64url(randomBytes(32));
      pending.set(state, { verifier, appUrl, at: now() });
      error = null;
      const url = `${AUTH}/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: o.clientId,
        redirect_uri: o.redirectUri,
        scope: "openid user-profile:read",
        state,
        code_challenge: b64url(createHash("sha256").update(verifier).digest()),
        code_challenge_method: "S256",
      })}`;
      return { url };
    },
    complete,
    signOut() {
      rmSync(o.file, { force: true });
      error = null;
    },
  };
}
