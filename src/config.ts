import { chmodSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

const env = process.env;
const num = (v: string | undefined, d: number) => (v && !Number.isNaN(Number(v)) ? Number(v) : d);
const list = (v: string | undefined) =>
  (v ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);

const root = resolve(import.meta.dir, "..");
const dataDir = resolve(env.DATA_DIR ?? join(root, "data"));
mkdirSync(dataDir, { recursive: true });
try {
  chmodSync(dataDir, 0o700);
} catch {}

const port = num(env.PORT, 8787);

export const config = {
  port,
  host: env.HOST ?? "127.0.0.1",
  publicUrl: (env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/$/, ""),
  dataDir,
  modelsFile: resolve(env.MODELS_FILE ?? join(root, "models.json")),

  claudeBin: env.CLAUDE_BIN ?? "claude",

  poolSize: num(env.POOL_SIZE, 1),

  warmModels: list(env.WARM_MODELS),

  maxSessions: num(env.MAX_SESSIONS, 8),
  sessionTtlMs: num(env.SESSION_TTL_SECONDS, 300) * 1000,
  idleTimeoutMs: 5 * 60 * 1000,

  bare: env.CLAUDE_BARE === "1",

  webSearch: env.WEB_SEARCH !== "0",
  codeSandbox: env.CODE_SANDBOX === "1",
  sandboxUid: num(env.SANDBOX_UID, 10001),

  oidc: {
    issuer: (env.OIDC_ISSUER ?? "").replace(/\/$/, ""),
    name: env.OIDC_NAME ?? "SSO",
    clientId: env.OIDC_CLIENT_ID ?? "",
    clientSecret: env.OIDC_CLIENT_SECRET ?? "",
    scopes: env.OIDC_SCOPES ?? "openid email profile",
  },
  allowedDomains: list(env.ALLOWED_EMAIL_DOMAINS),
  allowedEmails: list(env.ALLOWED_EMAILS),
  adminEmails: list(env.ADMIN_EMAILS),
  sessionSecret: env.SESSION_SECRET ?? "",
};

export const ssoEnabled = () => !!(config.oidc.issuer && config.oidc.clientId);
