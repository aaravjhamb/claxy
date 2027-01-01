import { credentialFor, handleWeb, listKeys, recordUse, verifyKey, type KeyRow } from "./auth";
import { config, ssoEnabled } from "./config";
import { engineStats, run, startEngine, stopEngine, unsupported } from "./engine";
import { clientStatus, errorBody, ProxyError } from "./errors";
import * as chat from "./formats/chat";
import * as claude from "./formats/claude";
import { collect } from "./formats/common";
import * as ollama from "./formats/ollama";
import * as responses from "./formats/responses";
import { findModel, models, ollamaShow, ollamaTags, openaiList, openaiModel, openrouterList, type Model } from "./registry";
import type { ChatReply, ChatRequest, Format, StreamWriter, Usage } from "./types";

const OLLAMA_VERSION = "0.40.26";
const KEEPALIVE_MS = 15_000;

interface Ctx {
  req: Request;
  format: Format;
  id: string;
  key: KeyRow | null;

  log: { model?: string; usage?: Usage; note?: string };
}

interface Plan {
  req: ChatRequest;
  dropped: string[];

  candidates?: string[];

  immediate?: (model: Model) => unknown;
  reply(r: ChatReply): unknown;
  writer(): StreamWriter;
}

const headersFor = (ctx: Ctx, extra: Record<string, string> = {}) => {
  const h: Record<string, string> = { "x-request-id": ctx.id, ...extra };
  if (ctx.format === "claude") h["request-id"] = ctx.id;
  return h;
};

const json = (ctx: Ctx, body: unknown, extra: Record<string, string> = {}) =>
  Response.json(body, { headers: headersFor(ctx, extra) });

const fail = (ctx: Ctx, status: number, message: string, extra: Record<string, string> = {}) =>
  Response.json(errorBody(ctx.format, status, message, ctx.id), {
    status: clientStatus(ctx.format, status),
    headers: headersFor(ctx, extra),
  });

async function body(req: Request): Promise<any> {
  try {
    return await req.json();
  } catch {
    throw new ProxyError(400, "Request body is not valid JSON.");
  }
}

async function handleChat(ctx: Ctx, plan: Plan): Promise<Response> {
  let model: Model | undefined;
  let notFound: unknown;
  for (const name of plan.candidates?.length ? plan.candidates : [plan.req.model]) {
    try {
      model = findModel(name, ctx.format === "ollama");
      break;
    } catch (e) {
      notFound ??= e;
    }
  }
  if (!model) throw notFound;
  plan.req.model = model.id;
  ctx.log.model = model.id;

  const stream = plan.req.stream;
  if (plan.immediate) {
    const out = plan.immediate(model);
    return stream
      ? new Response(JSON.stringify(out) + "\n", { headers: headersFor(ctx, { "content-type": "application/x-ndjson" }) })
      : json(ctx, out);
  }
  if (plan.req.messages.length === 0) throw new ProxyError(400, "At least one message is required.");

  const dropped = [...new Set([...plan.dropped, ...unsupported(plan.req)])];
  const extra: Record<string, string> = dropped.length ? { "x-proxy-dropped": dropped.join(", ") } : {};
  const finish = (usage: Usage) => {
    ctx.log.usage = usage;
    if (ctx.key) recordUse(ctx.key.id, usage);
  };

  const cred = credentialFor(ctx.key!.user_id);
  if (!cred) throw new ProxyError(403, `This key has no Claude account to run on. Add your own Claude token at ${config.publicUrl}/dashboard, or ask an admin for shared access.`);
  ctx.log.note = [ctx.log.note, cred.token ? "acct=own" : "acct=shared"].filter(Boolean).join(" ");
  const r = run(plan.req, model, String(ctx.key!.id), cred);
  ctx.req.signal.addEventListener("abort", () => r.cancel());

  if (!stream) {
    const reply = await collect(r.events);
    finish(reply.usage);
    return json(ctx, plan.reply(reply), extra);
  }

  const first = await r.events.next();
  if (first.done) throw new ProxyError(502, "Provider failed.");
  if (first.value.type === "error") throw new ProxyError(first.value.status, first.value.message);

  const w = plan.writer();
  const enc = new TextEncoder();
  let timer: ReturnType<typeof setInterval> | undefined;
  const out = new ReadableStream<Uint8Array>({
    start(c) {
      let open = true;
      const put = (s: string | undefined) => {
        if (!s || !open) return;
        try {
          c.enqueue(enc.encode(s));
        } catch {
          open = false;
        }
      };
      put(w.preamble);
      put(w.event(first.value));
      timer = setInterval(() => put(w.ping()), KEEPALIVE_MS);
      (async () => {
        try {
          for await (const e of r.events) {
            if (e.type === "done") finish(e.usage);
            if (e.type === "error") ctx.log.note = `stream error ${e.status}`;
            put(w.event(e));
          }
        } catch {
          put(w.event({ type: "error", status: 502, message: "Provider failed." }));
        } finally {
          clearInterval(timer);
          try {
            c.close();
          } catch {}
        }
      })();
    },
    cancel() {
      clearInterval(timer);
      ctx.log.note = "client closed";
      r.cancel();
    },
  });
  return new Response(out, {
    headers: headersFor(ctx, {
      "content-type": w.contentType,
      "cache-control": "no-cache",
      "x-accel-buffering": "no",
      ...extra,
    }),
  });
}

const chatPlan = (b: any, openrouter: boolean): Plan => {
  const p = chat.read(b, openrouter);
  return { req: p.req, dropped: p.dropped, candidates: p.opts.models, reply: (r) => chat.reply(r, p.opts), writer: () => chat.writer(p.opts) };
};
const responsesPlan = (b: any): Plan => {
  const p = responses.read(b);
  return { req: p.req, dropped: p.dropped, reply: (r) => responses.reply(r, p.echo), writer: () => responses.writer(p.echo) };
};
const claudePlan = (b: any): Plan => {
  const p = claude.read(b);
  return { req: p.req, dropped: p.dropped, reply: claude.reply, writer: claude.writer };
};
const ollamaPlan = (b: any, generate: boolean): Plan => {
  const started = Bun.nanoseconds();
  const p = ollama.read(b, generate);
  return {
    req: p.req,
    dropped: p.dropped,
    immediate: p.opts.loadOnly ? (m) => ollama.loaded(m.id, p.opts) : undefined,
    reply: (r) => ollama.reply(r, p.opts, started),
    writer: () => ollama.writer(p.opts, started),
  };
};

function formatOf(path: string, req: Request): Format {
  if (path === "/api/v1/messages") return "claude";
  if (path.startsWith("/api/v1/")) return "openrouter";
  if (path.startsWith("/api/")) return "ollama";
  if (path.startsWith("/v1/messages")) return "claude";
  if (path.startsWith("/v1/models") && req.headers.has("anthropic-version")) return "claude";
  return "openai";
}

const NEVER = /^\/api\/(pull|push|create|copy|delete|blobs)(\/|$)/;
const UNSUPPORTED: Record<string, string> = {
  "/v1/messages/count_tokens": "Token counting is not available on this proxy.",
  "/v1/embeddings": "Embeddings are not available on this proxy.",
  "/api/v1/embeddings": "Embeddings are not available on this proxy.",
  "/api/embed": "Embeddings are not available on this proxy.",
  "/api/embeddings": "Embeddings are not available on this proxy.",
};

async function route(ctx: Ctx, path: string): Promise<Response> {
  const { req } = ctx;
  const read = req.method === "GET" || req.method === "HEAD";

  if (req.method === "POST") {
    switch (path) {
      case "/v1/chat/completions":
        return handleChat(ctx, chatPlan(await body(req), false));
      case "/api/v1/chat/completions":
        return handleChat(ctx, chatPlan(await body(req), true));
      case "/v1/responses":
      case "/api/v1/responses":
        return handleChat(ctx, responsesPlan(await body(req)));
      case "/v1/messages":
      case "/api/v1/messages":
        return handleChat(ctx, claudePlan(await body(req)));
      case "/api/chat":
        return handleChat(ctx, ollamaPlan(await body(req), false));
      case "/api/generate":
        return handleChat(ctx, ollamaPlan(await body(req), true));
      case "/api/show": {
        const b = await body(req);
        return json(ctx, ollamaShow(findModel(b?.model ?? b?.name, true)));
      }
    }
    if (UNSUPPORTED[path]) return fail(ctx, 404, UNSUPPORTED[path]!);
  }

  if (read) {
    if (path === "/v1/models") return json(ctx, openaiList());
    if (path.startsWith("/v1/models/")) return json(ctx, openaiModel(findModel(decodeURIComponent(path.slice("/v1/models/".length)))));
    if (path === "/api/v1/models") return json(ctx, openrouterList());
    if (path === "/api/tags") return json(ctx, ollamaTags());
  }
  return fail(ctx, 404, NEVER.test(path) ? "This proxy does not manage models." : "Not found.");
}

function cors(req: Request, res: Response): Response {
  if (!req.headers.get("origin")) return res;
  res.headers.set("access-control-allow-origin", "*");
  res.headers.set("access-control-expose-headers", "x-request-id, request-id, x-proxy-dropped, retry-after");
  if (req.method === "OPTIONS") {
    res.headers.set("access-control-allow-methods", "GET, POST, HEAD, OPTIONS");
    res.headers.set("access-control-allow-headers", req.headers.get("access-control-request-headers") ?? "authorization, content-type, x-api-key");
    res.headers.set("access-control-allow-private-network", "true");
    res.headers.set("access-control-max-age", "600");
  }
  return res;
}

const server = Bun.serve({
  port: config.port,
  hostname: config.host,
  idleTimeout: 255,
  maxRequestBodySize: 64 * 1024 * 1024,
  async fetch(req, srv) {
    const url = new URL(req.url);
    const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : url.pathname;
    const read = req.method === "GET" || req.method === "HEAD";

    if (read && path === "/") return new Response(req.method === "HEAD" ? null : "Ollama is running", { headers: { "content-type": "text/plain; charset=utf-8" } });
    if (read && path === "/api/version") return Response.json({ version: OLLAMA_VERSION });

    const web = await handleWeb(req, url);
    if (web) return web;

    if (req.method === "OPTIONS") {
      console.log(`OPTIONS ${path} 204 origin=${req.headers.get("origin") ?? "-"}`);
      return cors(req, new Response(null, { status: 204 }));
    }

    srv.timeout(req, 0);
    const ctx: Ctx = { req, format: formatOf(path, req), id: "req_" + crypto.randomUUID().replace(/-/g, ""), key: null, log: {} };
    const started = performance.now();
    let res: Response;
    try {
      ctx.key = verifyKey(req);
      res = ctx.key ? await route(ctx, path) : fail(ctx, 401, "Invalid API key.");
    } catch (e) {
      if (e instanceof ProxyError) res = fail(ctx, e.status, e.message, e.headers);
      else {
        console.error(`[error] ${ctx.id} ${e instanceof Error ? e.name : "error"}`);
        res = fail(ctx, 502, "Provider failed.");
      }
    }

    const u = ctx.log.usage;
    console.log(
      [
        req.method,
        path,
        res.status,
        `${Math.round(performance.now() - started)}ms`,
        ctx.key ? `key=${ctx.key.id}` : "key=-",
        ctx.log.model ?? "",
        u ? `in=${u.input} out=${u.output} cached=${u.cacheRead}` : "",
        ctx.log.note ?? "",
        ctx.id,
      ]
        .filter(Boolean)
        .join(" "),
    );
    return cors(req, res);
  },
  error() {
    return new Response("Internal error", { status: 500 });
  },
});

await startEngine();
const active = listKeys().filter((k) => !k.revoked_at).length;
console.log(`Proxy listening on http://${server.hostname}:${server.port}  (${models.length} models, ${engineStats().warm} warm Claude Code processes)`);
console.log(ssoEnabled() ? `Sign in for a key: ${config.publicUrl}/dashboard` : `SSO is off. Dashboard: ${config.publicUrl}/dashboard`);
if (active === 0) console.log(`No API keys yet. Make one:  bun run keys add you@example.com "my laptop"`);

const shutdown = () => {
  stopEngine();
  server.stop(true);
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
