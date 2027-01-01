import { Database } from "bun:sqlite";
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { config, ssoEnabled } from "./config";
import type { Usage } from "./types";

const db = new Database(join(config.dataDir, "proxy.db"));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS api_keys (
    id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id),
    name TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, prefix TEXT NOT NULL,
    created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER,
    requests INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0
  );
`);

{
  const cols = (db.query("PRAGMA table_info(users)").all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes("shared")) {
    db.exec("ALTER TABLE users ADD COLUMN shared INTEGER NOT NULL DEFAULT 0");
    db.exec("ALTER TABLE users ADD COLUMN token_enc TEXT");
    db.exec("ALTER TABLE users ADD COLUMN token_hint TEXT");

    db.exec("UPDATE users SET shared = 1");
  }
}

const unix = () => Math.floor(Date.now() / 1000);
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export interface User {
  id: number;
  email: string;
  name: string;

  shared: number;

  token_hint: string | null;
}
const USER_COLS = "id, email, name, shared, token_hint";
export interface KeyRow {
  id: number;
  user_id: number;
  name: string;
  prefix: string;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
  requests: number;
  input_tokens: number;
  output_tokens: number;
  email?: string;
}

export function upsertUser(email: string, name = ""): User {
  email = email.trim().toLowerCase();
  db.query("INSERT INTO users (email, name, created_at) VALUES (?, ?, ?) ON CONFLICT(email) DO UPDATE SET name = CASE WHEN excluded.name != '' THEN excluded.name ELSE name END").run(email, name, unix());
  return db.query(`SELECT ${USER_COLS} FROM users WHERE email = ?`).get(email) as User;
}

export function setShared(userId: number, on: boolean) {
  db.query("UPDATE users SET shared = ? WHERE id = ?").run(on ? 1 : 0, userId);
}

export function createKey(userId: number, name: string): { key: string; id: number } {
  const key = "sk-proxy-" + randomBytes(32).toString("base64url");
  const r = db.query("INSERT INTO api_keys (user_id, name, hash, prefix, created_at) VALUES (?, ?, ?, ?, ?)").run(userId, name.slice(0, 80) || "key", sha256(key), key.slice(0, 13), unix());
  return { key, id: Number(r.lastInsertRowid) };
}

const findKey = db.query("SELECT * FROM api_keys WHERE hash = ? AND revoked_at IS NULL");

export function verifyKey(req: Request): KeyRow | null {
  const candidates: string[] = [];
  const auth = req.headers.get("authorization");
  if (auth && /^bearer\s+/i.test(auth)) candidates.push(auth.replace(/^bearer\s+/i, "").trim());
  const x = req.headers.get("x-api-key");
  if (x) candidates.push(x.trim());
  for (const c of candidates) {
    const row = c ? (findKey.get(sha256(c)) as KeyRow | null) : null;
    if (row) return row;
  }
  return null;
}

const bump = db.query("UPDATE api_keys SET requests = requests + 1, input_tokens = input_tokens + ?, output_tokens = output_tokens + ?, last_used_at = ? WHERE id = ?");
export const recordUse = (keyId: number, u: Usage) => void bump.run(u.input, u.output, unix(), keyId);

export const listKeys = (userId?: number): KeyRow[] =>
  (userId === undefined
    ? db.query("SELECT k.*, u.email FROM api_keys k JOIN users u ON u.id = k.user_id ORDER BY k.id DESC").all()
    : db.query("SELECT k.*, u.email FROM api_keys k JOIN users u ON u.id = k.user_id WHERE k.user_id = ? ORDER BY k.id DESC").all(userId)) as KeyRow[];

export function revokeKey(id: number, userId?: number): boolean {
  const r = userId === undefined
    ? db.query("UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(unix(), id)
    : db.query("UPDATE api_keys SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL").run(unix(), id, userId);
  return r.changes > 0;
}

function secret(): string {
  if (config.sessionSecret) return config.sessionSecret;
  const row = db.query("SELECT v FROM meta WHERE k = 'session_secret'").get() as { v: string } | null;
  if (row) return row.v;
  const v = randomBytes(32).toString("hex");
  db.query("INSERT OR IGNORE INTO meta (k, v) VALUES ('session_secret', ?)").run(v);
  return (db.query("SELECT v FROM meta WHERE k = 'session_secret'").get() as { v: string }).v;
}
const SECRET = secret();

const TOKEN_RE = /^sk-ant-oat01-[A-Za-z0-9_-]{40,400}$/;
const tokenKey = createHmac("sha256", SECRET).update("token-encryption").digest();

function encrypt(plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", tokenKey, iv);
  const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return [iv, c.getAuthTag(), body].map((b) => b.toString("base64url")).join(".");
}
function decrypt(sealed: string): string | null {
  try {
    const [iv, tag, body] = sealed.split(".").map((p) => Buffer.from(p, "base64url"));
    const d = createDecipheriv("aes-256-gcm", tokenKey, iv!);
    d.setAuthTag(tag!);
    return Buffer.concat([d.update(body!), d.final()]).toString("utf8");
  } catch {
    return null;
  }
}

function clearAccountDirs(userId: number) {
  const dir = join(config.dataDir, "accounts");
  try {
    for (const name of readdirSync(dir)) if (name.startsWith(`u${userId}_`)) rmSync(join(dir, name), { recursive: true, force: true });
  } catch {}
}

export function setToken(userId: number, token: string): boolean {
  token = token.trim();
  if (!TOKEN_RE.test(token)) return false;
  clearAccountDirs(userId);
  db.query("UPDATE users SET token_enc = ?, token_hint = ? WHERE id = ?").run(encrypt(token), token.slice(-4), userId);
  return true;
}
export function clearToken(userId: number) {
  clearAccountDirs(userId);
  db.query("UPDATE users SET token_enc = NULL, token_hint = NULL WHERE id = ?").run(userId);
}

const accessRow = db.query("SELECT email, shared, token_enc FROM users WHERE id = ?");

export function credentialFor(userId: number): { id: string; token?: string } | null {
  const u = accessRow.get(userId) as { email: string; shared: number; token_enc: string | null } | null;
  if (!u) return null;
  const token = u.token_enc ? decrypt(u.token_enc) : null;
  if (token) return { id: `u${userId}_${sha256(token).slice(0, 12)}`, token };
  return u.shared || config.adminEmails.includes(u.email) ? { id: "shared" } : null;
}

const mac = (s: string) => createHmac("sha256", SECRET).update(s).digest("base64url");

function seal(data: object, ttlSeconds: number): string {
  const body = Buffer.from(JSON.stringify({ ...data, exp: unix() + ttlSeconds })).toString("base64url");
  return `${body}.${mac(body)}`;
}
function unseal<T>(value: string | undefined): T | null {
  if (!value) return null;
  const [body, sig] = value.split(".");
  if (!body || !sig) return null;
  const want = Buffer.from(mac(body));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  try {
    const data = JSON.parse(Buffer.from(body, "base64url").toString());
    return data.exp > unix() ? data : null;
  } catch {
    return null;
  }
}

const secure = config.publicUrl.startsWith("https://");
const cookie = (name: string, value: string, maxAge: number) =>
  `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
function cookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

const SESSION_TTL = 7 * 24 * 3600;
function currentUser(req: Request): { user: User; csrf: string } | null {
  const raw = cookies(req).sid;
  const s = unseal<{ u: number }>(raw);
  if (!s) return null;
  const user = db.query(`SELECT ${USER_COLS} FROM users WHERE id = ?`).get(s.u) as User | null;
  return user ? { user, csrf: mac("csrf:" + raw) } : null;
}
const isAdmin = (u: User) => config.adminEmails.includes(u.email);

interface Discovery {
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint?: string;
}
let discovery: Promise<Discovery> | undefined;
function discover(): Promise<Discovery> {
  discovery ??= fetch(`${config.oidc.issuer}/.well-known/openid-configuration`)
    .then((r) => (r.ok ? (r.json() as Promise<Discovery>) : Promise.reject(new Error(`discovery returned ${r.status}`))))
    .catch((e) => {
      discovery = undefined;
      throw e;
    });
  return discovery;
}
const redirectUri = () => `${config.publicUrl}/auth/callback`;

async function login(): Promise<Response> {
  const d = await discover();
  const state = randomBytes(16).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const url = new URL(d.authorization_endpoint);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: config.oidc.clientId,
    redirect_uri: redirectUri(),
    scope: config.oidc.scopes,
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  }).toString();
  return new Response(null, { status: 302, headers: { location: url.toString(), "set-cookie": cookie("oidc", seal({ state, verifier }, 600), 600) } });
}

function emailAllowed(email: string): boolean {
  if (config.allowedEmails.length === 0 && config.allowedDomains.length === 0) return true;
  return config.allowedEmails.includes(email) || config.allowedDomains.includes(email.split("@")[1] ?? "");
}

async function callback(req: Request, url: URL): Promise<Response> {
  const saved = unseal<{ state: string; verifier: string }>(cookies(req).oidc);
  const code = url.searchParams.get("code");
  if (!saved || !code || url.searchParams.get("state") !== saved.state) return page("Sign-in failed", `<p>The sign-in request expired or did not match. <a href="/dashboard">Try again</a>.</p>`, 400);
  const d = await discover();
  const tokenRes = await fetch(d.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri(),
      client_id: config.oidc.clientId,
      client_secret: config.oidc.clientSecret,
      code_verifier: saved.verifier,
    }),
  });
  if (!tokenRes.ok) return page("Sign-in failed", `<p>The identity provider rejected the sign-in (${tokenRes.status}).</p>`, 502);
  const tokens = (await tokenRes.json()) as { access_token?: string; id_token?: string };

  let claims: Record<string, any> = {};
  if (d.userinfo_endpoint && tokens.access_token) {
    const r = await fetch(d.userinfo_endpoint, { headers: { authorization: `Bearer ${tokens.access_token}` } });
    if (r.ok) claims = (await r.json()) as Record<string, any>;
  }
  if (!claims.email && tokens.id_token) {
    try {
      claims = JSON.parse(Buffer.from(tokens.id_token.split(".")[1]!, "base64url").toString());
    } catch {}
  }
  const email = typeof claims.email === "string" ? claims.email.trim().toLowerCase() : "";
  if (!email) return page("Sign-in failed", `<p>The identity provider did not share an email address.</p>`, 403);
  if (claims.email_verified === false || !emailAllowed(email)) return page("Not allowed", `<p>${h(email)} is not allowed to use this proxy.</p>`, 403);

  const user = upsertUser(email, typeof claims.name === "string" ? claims.name : "");
  const headers = new Headers({ location: "/dashboard" });
  headers.append("set-cookie", cookie("sid", seal({ u: user.id }, SESSION_TTL), SESSION_TTL));
  headers.append("set-cookie", cookie("oidc", "", 0));
  return new Response(null, { status: 302, headers });
}

const h = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const day = (t: number | null) => (t ? new Date(t * 1000).toISOString().slice(0, 10) : "never");

const CSS = `
:root{color-scheme:light dark;--bg:#fbfaf8;--fg:#1c1b19;--muted:#6d6a64;--line:#e4e1da;--card:#fff;--accent:#b4451f;--ok:#1f6f43}
@media(prefers-color-scheme:dark){:root{--bg:#161513;--fg:#ecebe7;--muted:#9a968e;--line:#2e2c28;--card:#1e1d1a;--accent:#ee8a5f;--ok:#6fcf97}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 ui-sans-serif,system-ui,sans-serif}
main{max-width:860px;margin:0 auto;padding:48px 24px}h1{font-size:22px;margin:0 0 4px;letter-spacing:-.01em}h2{font-size:15px;margin:36px 0 12px}
p{margin:0 0 12px}.muted{color:var(--muted)}a{color:var(--accent)}
header{display:flex;justify-content:space-between;align-items:baseline;gap:16px;margin-bottom:28px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:18px}
table{width:100%;border-collapse:collapse;font-size:14px}th{text-align:left;font-weight:500;color:var(--muted);font-size:12px;padding:0 12px 8px 0}
td{padding:10px 12px 10px 0;border-top:1px solid var(--line);vertical-align:middle}td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
code,input.key{font:13px ui-monospace,SFMono-Regular,Menlo,monospace}code{background:color-mix(in srgb,var(--fg) 7%,transparent);padding:2px 6px;border-radius:5px}
form.row{display:flex;gap:8px}.tag{font-size:12px;padding:2px 8px;border-radius:99px;border:1px solid var(--line);color:var(--muted);white-space:nowrap}.tag.ok{color:var(--ok);border-color:var(--ok)}.note{border-color:var(--accent)}nav a{margin-right:14px}
input[type=text],input[type=password],input[type=email]{flex:1;min-width:0;padding:9px 12px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg);font:inherit}
input.key{width:100%;padding:10px 12px;border:1px solid var(--ok);border-radius:8px;background:var(--bg);color:var(--fg)}
button,.btn{padding:9px 14px;border:1px solid var(--fg);border-radius:8px;background:var(--fg);color:var(--bg);font:inherit;font-weight:500;cursor:pointer;text-decoration:none;display:inline-block}
button.quiet{background:none;color:var(--muted);border-color:var(--line);padding:5px 10px;font-size:13px}button.quiet:hover{color:var(--accent);border-color:var(--accent)}
.revoked{color:var(--muted);text-decoration:line-through}.new{border-color:var(--ok)}.scroll{overflow-x:auto}pre{margin:0;overflow-x:auto;font:13px/1.6 ui-monospace,Menlo,monospace}
`;

function page(title: string, body: string, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${h(title)}</title><style>${CSS}</style><!--email_off--><main>${body}</main><!--/email_off--></html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
        "cache-control": "no-store, no-transform",
        "referrer-policy": "no-referrer",
        ...extra,
      },
    },
  );
}

function signInPage(): Response {
  const body = ssoEnabled()
    ? `<p class="muted">Sign in to create and manage your API keys.</p><p style="margin-top:20px"><a class="btn" href="/auth/login">Sign in with ${h(config.oidc.name)}</a></p>`
    : `<p class="muted">Single sign-on is not configured on this server.</p><div class="card"><p>Set <code>OIDC_ISSUER</code>, <code>OIDC_CLIENT_ID</code> and <code>OIDC_CLIENT_SECRET</code> to turn it on, or make a key from the command line:</p><pre>bun run keys add you@example.com "my laptop"</pre></div>`;
  return page("API proxy", `<h1>API proxy</h1>${body}`);
}

function accessCard(user: User, csrf: string): string {
  const hidden = `<input type="hidden" name="csrf" value="${csrf}">`;
  const form = (label: string) =>
    `<form class="row" method="post" action="/dashboard/token" autocomplete="off">${hidden}<input type="password" name="token" placeholder="sk-ant-oat01-…" autocomplete="off" spellcheck="false" required><button>${label}</button></form>
     <p class="muted" style="margin:10px 0 0;font-size:13px">Get one by running <code>claude setup-token</code> in a terminal! No one can ever see this token :D not even admins</p>`;
  if (user.token_hint)
    return `<p><span class="tag ok">Your own token</span> &nbsp;Requests run on your Claude account (token ending <code>…${h(user.token_hint)}</code>).</p>
      ${form("Replace token")}
      <form method="post" action="/dashboard/token/remove" style="margin-top:12px">${hidden}<button class="quiet">Remove my token</button></form>`;
  if (user.shared || isAdmin(user))
    return `<p><span class="tag ok">Shared access</span> &nbsp;you are currently using the servers token! ya don't gotta worry about usage limits</p><p class="muted">To use your own account instead, add your token:</p>${form("Save token")}`;
  return `<p><span class="tag">No access yet</span> &nbsp;Keys you make will not work until you add your own Claude token, or an admin gives you shared access.</p>${form("Save token")}`;
}

function dashboard(user: User, csrf: string, fresh?: string, notice?: string): Response {
  const admin = isAdmin(user);
  const keys = listKeys(admin ? undefined : user.id);
  const rows = keys
    .map(
      (k) => `<tr>
        <td class="${k.revoked_at ? "revoked" : ""}">${h(k.name)}${admin ? `<div class="muted" style="font-size:12px">${h(k.email)}</div>` : ""}</td>
        <td>${k.user_id === user.id ? `<code>${h(k.prefix)}…</code>` : `<span class="muted">hidden</span>`}</td>
        <td>${day(k.created_at)}</td><td>${day(k.last_used_at)}</td>
        <td class="num">${k.requests.toLocaleString("en")}</td><td class="num">${(k.input_tokens + k.output_tokens).toLocaleString("en")}</td>
        <td class="num">${k.revoked_at ? `<span class="muted">revoked</span>` : `<form method="post" action="/dashboard/keys/${k.id}/revoke"><input type="hidden" name="csrf" value="${csrf}"><button class="quiet">Revoke</button></form>`}</td>
      </tr>`,
    )
    .join("");
  const base = h(config.publicUrl);
  return page(
    "API keys",
    `<header><div><h1>API keys</h1><div class="muted">${h(user.email)}${admin ? ` · admin, managing everyone's keys · <a href="/dashboard/admin">Manage people</a>` : ""}</div></div>
      <form method="post" action="/auth/logout"><input type="hidden" name="csrf" value="${csrf}"><button class="quiet">Sign out</button></form></header>
    ${fresh ? `<div class="card new"><p><strong>Copy this key now.</strong> It is not stored and will not be shown again.</p><input class="key" readonly value="${h(fresh)}" onfocus="this.select()"></div>` : ""}
    ${notice ? `<div class="card note"><p style="margin:0">${h(notice)}</p></div>` : ""}
    <h2>Access</h2>
    <div class="card">${accessCard(user, csrf)}</div>
    <h2>New key</h2>
    <form class="row" method="post" action="/dashboard/keys"><input type="hidden" name="csrf" value="${csrf}"><input type="text" name="name" placeholder="What is it for? e.g. laptop" maxlength="80" required><button>Create key</button></form>
    <h2>Your keys</h2>
    <div class="card scroll">${keys.length ? `<table><tr><th>Name</th><th>Key</th><th>Created</th><th>Last used</th><th class="num">Requests</th><th class="num">Tokens</th><th></th></tr>${rows}</table>` : `<span class="muted">No keys yet.</span>`}</div>
    <h2>Base URLs</h2>
    <div class="card scroll"><table>
      <tr><th>Client</th><th>Base URL</th></tr>
      <tr><td>OpenAI SDKs, Codex</td><td><code>${base}/v1</code></td></tr>
      <tr><td>Claude SDKs, Claude Code</td><td><code>${base}</code></td></tr>
      <tr><td>OpenRouter SDKs</td><td><code>${base}/api/v1</code></td></tr>
      <tr><td>Ollama clients</td><td><code>${base}</code></td></tr>
    </table></div>`,
  );
}

interface PersonRow extends User {
  keys: number;
  requests: number;
  tokens: number;
}

function adminPage(user: User, csrf: string, notice?: string): Response {
  const people = db
    .query(
      `SELECT u.id, u.email, u.name, u.shared, u.token_hint,
        COUNT(CASE WHEN k.revoked_at IS NULL THEN k.id END) AS keys,
        COALESCE(SUM(k.requests), 0) AS requests, COALESCE(SUM(k.input_tokens + k.output_tokens), 0) AS tokens
       FROM users u LEFT JOIN api_keys k ON k.user_id = u.id GROUP BY u.id ORDER BY u.email`,
    )
    .all() as PersonRow[];
  const hidden = `<input type="hidden" name="csrf" value="${csrf}">`;
  const rows = people
    .map((p) => {
      const adm = isAdmin(p);
      const tags = [
        adm ? `<span class="tag ok">Admin</span>` : p.shared ? `<span class="tag ok">Shared access</span>` : "",
        p.token_hint ? `<span class="tag">Own token</span>` : "",
      ].filter(Boolean);
      const action = adm
        ? ""
        : `<form method="post" action="/dashboard/admin/users/${p.id}/shared">${hidden}<input type="hidden" name="on" value="${p.shared ? 0 : 1}"><button class="quiet">${p.shared ? "Remove shared access" : "Give shared access"}</button></form>`;
      return `<tr><td>${h(p.email)}${p.name ? `<div class="muted" style="font-size:12px">${h(p.name)}</div>` : ""}</td>
        <td>${tags.join(" ") || `<span class="tag">No access</span>`}</td>
        <td class="num">${p.keys}</td><td class="num">${p.requests.toLocaleString("en")}</td><td class="num">${p.tokens.toLocaleString("en")}</td>
        <td class="num">${action}</td></tr>`;
    })
    .join("");
  return page(
    "People",
    `<header><div><h1>People</h1><div class="muted">${h(user.email)} · admin · <a href="/dashboard">API keys</a></div></div>
      <form method="post" action="/auth/logout">${hidden}<button class="quiet">Sign out</button></form></header>
    ${notice ? `<div class="card note"><p style="margin:0">${h(notice)}</p></div>` : ""}
    <p class="muted">Shared access lets you use the servers default keys! This means you don't need your own claude account - ask an admin to give this to ya if you need it</p>
    <h2>Give shared access</h2>
    <form class="row" method="post" action="/dashboard/admin/grant">${hidden}<input type="email" name="email" placeholder="Their Hack Club Auth email!" maxlength="200" required><button>Give access</button></form>
    <h2>Everyone</h2>
    <div class="card scroll"><table><tr><th>Person</th><th>Access</th><th class="num">Keys</th><th class="num">Requests</th><th class="num">Tokens</th><th></th></tr>${rows}</table></div>`,
  );
}

const redirect = (to: string, extra: Record<string, string> = {}) => new Response(null, { status: 303, headers: { location: to, ...extra } });

export async function handleWeb(req: Request, url: URL): Promise<Response | null> {
  const path = url.pathname;
  if (path !== "/dashboard" && !path.startsWith("/dashboard/") && !path.startsWith("/auth/")) return null;
  try {
    if (path === "/auth/login" && req.method === "GET") return ssoEnabled() ? await login() : signInPage();
    if (path === "/auth/callback" && req.method === "GET") return ssoEnabled() ? await callback(req, url) : signInPage();

    const me = currentUser(req);
    if (path === "/dashboard" && req.method === "GET") return me ? dashboard(me.user, me.csrf) : signInPage();
    if (path === "/dashboard/admin" && req.method === "GET") {
      if (!me) return redirect("/dashboard");
      return isAdmin(me.user) ? adminPage(me.user, me.csrf) : page("Not found", "<p>Not found.</p>", 404);
    }
    if (req.method !== "POST") return page("Not found", "<p>Not found.</p>", 404);
    if (!me) return redirect("/dashboard");

    const form = await req.formData();
    const sent = Buffer.from(String(form.get("csrf") ?? ""));
    const want = Buffer.from(me.csrf);
    if (sent.length !== want.length || !timingSafeEqual(sent, want)) return page("Expired", `<p>That form expired. <a href="/dashboard">Go back</a>.</p>`, 403);

    if (path === "/auth/logout") return redirect("/dashboard", { "set-cookie": cookie("sid", "", 0) });
    if (path === "/dashboard/keys") {
      const { key } = createKey(me.user.id, String(form.get("name") ?? "").trim());
      return dashboard(me.user, me.csrf, key);
    }
    if (path === "/dashboard/token") {
      if (!setToken(me.user.id, String(form.get("token") ?? ""))) return dashboard(me.user, me.csrf, undefined, "That is not a long-lived Claude token. It should start with sk-ant-oat01-.");
      return redirect("/dashboard");
    }
    if (path === "/dashboard/token/remove") {
      clearToken(me.user.id);
      return redirect("/dashboard");
    }
    if (path.startsWith("/dashboard/admin/")) {
      if (!isAdmin(me.user)) return page("Not found", "<p>Not found.</p>", 404);
      if (path === "/dashboard/admin/grant") {
        const email = String(form.get("email") ?? "").trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) return adminPage(me.user, me.csrf, "That is not an email address.");
        setShared(upsertUser(email).id, true);
        return redirect("/dashboard/admin");
      }
      const u = /^\/dashboard\/admin\/users\/(\d+)\/shared$/.exec(path);
      if (u) {
        setShared(Number(u[1]), form.get("on") === "1");
        return redirect("/dashboard/admin");
      }
      return page("Not found", "<p>Not found.</p>", 404);
    }
    const m = /^\/dashboard\/keys\/(\d+)\/revoke$/.exec(path);
    if (m) {
      revokeKey(Number(m[1]), isAdmin(me.user) ? undefined : me.user.id);
      return redirect("/dashboard");
    }
    return page("Not found", "<p>Not found.</p>", 404);
  } catch (e) {
    console.error(`[auth] ${path} failed: ${e instanceof Error ? e.message : "error"}`);
    return page("Something went wrong", `<p>Sign-in is not working right now. Check the server's SSO settings.</p>`, 502);
  }
}
