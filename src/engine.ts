import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "./config";
import { closestEffort, models, type Model } from "./registry";
import { CODE_TOOL, removeSandboxDir, runCode, sandboxDir } from "./sandbox";
import {
  emptyUsage,
  textOf,
  type Block,
  type ChatRequest,
  type Message,
  type StopReason,
  type StreamEvent,
  type Tool,
  type Usage,
} from "./types";

const MCP_SERVER = "t";
const TOOL_PREFIX = `mcp__${MCP_SERVER}__`;
const WARM_MAX_AGE_MS = 30 * 60 * 1000;
const WEB_TOOL = "WebSearch";

const cwd = join(tmpdir(), "workspace");
mkdirSync(cwd, { recursive: true });

const childEnv: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) {
  if (v !== undefined && !/^(OIDC_|SESSION_SECRET|ADMIN_|ALLOWED_)/.test(k)) childEnv[k] = v;
}
Object.assign(childEnv, {
  MCP_TOOL_TIMEOUT: "86400000",
  DISABLE_AUTOUPDATER: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
});

export interface Cred {
  id: string;
  token?: string;
}
export const SHARED: Cred = { id: "shared" };

const credEnvs = new Map<string, Record<string, string>>();

function envFor(cred: Cred): Record<string, string> {
  if (!cred.token) return childEnv;
  let env = credEnvs.get(cred.id);
  if (!env) {
    env = {};
    for (const [k, v] of Object.entries(childEnv)) if (!/^(ANTHROPIC_|CLAUDE_CODE_OAUTH|CLAUDE_CODE_USE_|AWS_|GOOGLE_)/.test(k)) env[k] = v;
    const dir = join(config.dataDir, "accounts", cred.id.replace(/[^a-z0-9]/gi, "_"));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    env.CLAUDE_CONFIG_DIR = dir;
    env.CLAUDE_CODE_OAUTH_TOKEN = cred.token;
    if (credEnvs.size > 200) credEnvs.clear();
    credEnvs.set(cred.id, env);
  }
  return env;
}

class Queue<T> {
  private items: T[] = [];
  private waiter?: (v: T | null) => void;
  closed = false;
  push(v: T) {
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = undefined;
      w(v);
    } else this.items.push(v);
  }
  close() {
    this.closed = true;
    this.waiter?.(null);
    this.waiter = undefined;
  }

  next(ms: number): Promise<T | null | "timeout"> {
    if (this.items.length) return Promise.resolve(this.items.shift()!);
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiter = undefined;
        resolve("timeout");
      }, ms);
      this.waiter = (v) => {
        clearTimeout(timer);
        resolve(v);
      };
    });
  }
}

class Proc {
  alive = true;
  born = Date.now();
  queue = new Queue<any>();
  tools: Tool[] = [];

  pending = new Map<string, { requestId: string; rpcId: unknown }>();

  staged = new Map<string, unknown>();

  /** Tools the proxy runs itself (the code sandbox); the client never sees these calls. */
  internal = new Set<string>();
  private sandbox?: string;
  private child: ReturnType<typeof Bun.spawn>;
  private waiting = new Map<string, (r: any) => void>();
  private seq = 0;

  constructor(public model: Model, public cred: Cred = SHARED, public web = false) {
    const args = [
      "-p",
      "--tools", web ? WEB_TOOL : "",
      "--strict-mcp-config",
      "--setting-sources", "",
      "--disable-slash-commands",
      "--no-session-persistence",
      "--output-format", "stream-json",
      "--input-format", "stream-json",
      "--include-partial-messages",
      "--verbose",
      "--allowedTools", web ? `mcp__${MCP_SERVER},${WEB_TOOL}` : `mcp__${MCP_SERVER}`,
      "--model", model.upstream_model,
    ];
    if (config.bare) args.push("--bare");
    this.child = Bun.spawn([config.claudeBin, ...args], {
      cwd,
      env: envFor(cred),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
    this.read();
  }

  private async read() {
    const decoder = new TextDecoder();
    let buf = "";
    try {
      for await (const chunk of this.child.stdout as ReadableStream<Uint8Array>) {
        buf += decoder.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (!line.trim()) continue;
          try {
            this.dispatch(JSON.parse(line));
          } catch {
          }
        }
      }
    } catch {
    }
    this.alive = false;
    this.queue.close();
    for (const resolve of this.waiting.values()) resolve(null);
    this.waiting.clear();
    removeSandboxDir(this.sandbox);
  }

  private dispatch(msg: any) {
    if (msg.type === "control_response") {
      const id = msg.response?.request_id;
      this.waiting.get(id)?.(msg.response);
      this.waiting.delete(id);
    } else if (msg.type === "control_request") {
      const sub = msg.request?.subtype;
      if (sub === "mcp_message") this.mcp(msg.request_id, msg.request.message);
      else if (sub === "can_use_tool") this.respond(msg.request_id, { behavior: "allow", updatedInput: msg.request.input });
      else this.respond(msg.request_id, {});
    } else {
      this.queue.push(msg);
    }
  }

  private mcp(requestId: string, m: any) {
    const ok = (result: unknown) => this.respond(requestId, { mcp_response: { jsonrpc: "2.0", id: m.id, result } });
    switch (m.method) {
      case "initialize":
        return ok({
          protocolVersion: m.params?.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: MCP_SERVER, version: "1" },
        });
      case "tools/list":
        return ok({
          tools: this.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.schema })),
        });
      case "tools/call": {
        const id = m.params?._meta?.["claudecode/toolUseId"] as string;
        if (this.internal.has(m.params?.name)) {
          this.sandbox ??= sandboxDir();
          runCode(this.sandbox, m.params?.arguments).then(ok);
          return;
        }
        if (this.staged.has(id)) {
          ok(this.staged.get(id));
          this.staged.delete(id);
        } else this.pending.set(id, { requestId, rpcId: m.id });
        return;
      }
      default:
        return m.id === undefined
          ? this.respond(requestId, { mcp_response: { jsonrpc: "2.0", result: {} } })
          : ok({});
    }
  }

  toolResult(id: string, result: unknown) {
    const p = this.pending.get(id);
    if (!p) return void this.staged.set(id, result);
    this.pending.delete(id);
    this.respond(p.requestId, { mcp_response: { jsonrpc: "2.0", id: p.rpcId, result } });
  }

  send(obj: unknown) {
    if (!this.alive) return;
    try {
      const stdin = this.child.stdin as import("bun").FileSink;
      stdin.write(JSON.stringify(obj) + "\n");
      stdin.flush();
    } catch {
      this.kill();
    }
  }

  private respond(requestId: string, response: unknown) {
    this.send({ type: "control_response", response: { subtype: "success", request_id: requestId, response } });
  }

  control(request: Record<string, unknown>): Promise<any> {
    const request_id = `p${++this.seq}`;
    return new Promise((resolve) => {
      this.waiting.set(request_id, resolve);
      this.send({ type: "control_request", request_id, request });
      if (!this.alive) resolve(null);
    });
  }

  user(content: unknown[]) {
    this.send({ type: "user", message: { role: "user", content } });
  }

  kill() {
    if (!this.alive) return;
    this.alive = false;
    try {
      this.child.kill("SIGKILL");
    } catch {}
    this.queue.close();
    removeSandboxDir(this.sandbox);
  }
}

const pool = new Map<string, Proc[]>();
const allProcs = new Set<Proc>();

function spawn(model: Model, cred: Cred = SHARED, web = false): Proc {
  const p = new Proc(model, cred, web);
  allProcs.add(p);
  return p;
}

const shouldWarm = (m: Model) =>
  config.poolSize > 0 &&
  (config.warmModels.length === 0 || config.warmModels.includes(m.id) || m.aliases.some((a) => config.warmModels.includes(a)));

function refill(model: Model) {
  if (!shouldWarm(model)) return;
  const ready = pool.get(model.id) ?? [];
  pool.set(model.id, ready);
  for (let i = ready.length - 1; i >= 0; i--) if (!ready[i]!.alive) ready.splice(i, 1);
  while (ready.length < config.poolSize) ready.push(spawn(model));
}

function take(model: Model, cred: Cred, web: boolean): Proc {
  // Web search needs a process started with the search tool, so it cannot come from the warm pool.
  if (web) return spawn(model, cred, true);
  if (cred.token) return takeOwn(model, cred);
  const ready = pool.get(model.id) ?? [];
  let p: Proc | undefined;
  while ((p = ready.shift())) {
    if (p.alive && Date.now() - p.born < WARM_MAX_AGE_MS) break;
    retire(p);
  }
  p ??= spawn(model);
  setTimeout(() => refill(model), 0);
  return p;
}

const OWN_WARM_MS = 10 * 60 * 1000;
const OWN_WARM_MAX = 8;
const ownWarm = new Map<string, { proc: Proc; timer: ReturnType<typeof setTimeout> }>();

function takeOwn(model: Model, cred: Cred): Proc {
  const key = `${cred.id}|${model.id}`;
  const warm = ownWarm.get(key);
  let p: Proc | undefined;
  if (warm) {
    ownWarm.delete(key);
    clearTimeout(warm.timer);
    if (warm.proc.alive) p = warm.proc;
    else retire(warm.proc);
  }
  p ??= spawn(model, cred);
  setTimeout(() => {
    if (ownWarm.has(key) || stopped) return;
    while (ownWarm.size >= OWN_WARM_MAX) dropOwnWarm(ownWarm.keys().next().value!);
    ownWarm.set(key, { proc: spawn(model, cred), timer: setTimeout(() => dropOwnWarm(key), OWN_WARM_MS) });
  }, 0);
  return p;
}

function dropOwnWarm(key: string) {
  const w = ownWarm.get(key);
  if (!w) return;
  ownWarm.delete(key);
  clearTimeout(w.timer);
  retire(w.proc);
}

function retire(p: Proc) {
  p.kill();
  allProcs.delete(p);
}

interface Session {
  proc: Proc;
  key: string;

  awaiting: string[];
  effort?: string;
  timer: ReturnType<typeof setTimeout>;
}

const sessions = new Map<string, Session>();

function park(s: Omit<Session, "timer">) {
  if (!s.proc.alive) return;
  sessions.get(s.key)?.proc && drop(s.key);
  while (sessions.size >= config.maxSessions) drop(sessions.keys().next().value!);
  const timer = setTimeout(() => drop(s.key), config.sessionTtlMs);
  sessions.set(s.key, { ...s, timer });
}

function claim(key: string): Session | undefined {
  const s = sessions.get(key);
  if (!s) return;
  sessions.delete(key);
  clearTimeout(s.timer);
  if (s.proc.alive) return s;
  retire(s.proc);
}

function drop(key: string) {
  const s = sessions.get(key);
  if (!s) return;
  sessions.delete(key);
  clearTimeout(s.timer);
  retire(s.proc);
}

const canon = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(canon)
    : v && typeof v === "object"
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon((v as any)[k])]))
      : v;

function fingerprint(base: unknown[], messages: Message[]): string {
  const norm = messages
    .map((m) => ({
      r: m.role,
      t: textOf(m.content).trim(),
      c: m.content.flatMap((b) => (b.type === "tool_call" ? [[b.name, canon(b.args)]] : [])),
      o: m.content.flatMap((b) => (b.type === "tool_result" ? [textOf(b.content).trim()] : [])),
      i: m.content.filter((b) => b.type === "image" || b.type === "document").length,
    }))
    .filter((m) => m.t || m.c.length || m.o.length || m.i);
  return createHash("sha256").update(JSON.stringify([base, norm])).digest("hex");
}

const HOST_NOTE =
  "The account email and the environment details (working directory, platform) in system reminders or environment sections describe the server hosting you, not the person you are talking to. " +
  "Never address the person by a name taken from them and never mention them; you do not know the person's name or email unless they tell you.";

function systemText(req: ChatRequest): string {
  let s = req.system;
  if (!config.bare) s = s ? `${s}\n\n${HOST_NOTE}` : HOST_NOTE;
  if (req.output?.type === "json") s += "\n\nReply with one JSON object and nothing else.";
  if (req.output?.type === "json_schema") {
    s +=
      "\n\nReply with one JSON object that matches this JSON Schema, and nothing else (no code fence):\n" +
      JSON.stringify(req.output.schema);
  }
  return s.trim();
}

const imageBlock = (b: Extract<Block, { type: "image" }>) =>
  b.base64
    ? { type: "image", source: { type: "base64", media_type: b.mediaType ?? "image/png", data: b.base64 } }
    : { type: "image", source: { type: "url", url: b.url } };

const documentBlock = (b: Extract<Block, { type: "document" }>) => ({
  type: "document",
  source: b.base64 ? { type: "base64", media_type: "application/pdf", data: b.base64 } : { type: "url", url: b.url },
  ...(b.name ? { title: b.name } : {}),
});

function userContent(messages: Message[]): unknown[] {
  const out: unknown[] = [];
  for (const m of messages) {
    for (const b of m.content) {
      if (b.type === "text" && b.text) out.push({ type: "text", text: b.text });
      else if (b.type === "image") out.push(imageBlock(b));
      else if (b.type === "document") out.push(documentBlock(b));
    }
  }
  return out.length ? out : [{ type: "text", text: "" }];
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

function replay(history: Message[], last: Message[]): unknown[] {
  if (history.length === 0) return userContent(last);
  const out: any[] = [];
  const say = (text: string) => {
    const prev = out.at(-1);
    if (prev?.type === "text") prev.text += text;
    else out.push({ type: "text", text });
  };
  say(
    "<conversation_history>\nThis is the earlier part of this conversation, restored from a transcript. " +
      "Treat it as what was actually said and done, and carry on from it without mentioning the transcript. " +
      "Tool calls in it have already run.\n",
  );
  const render = (blocks: Block[]) => {
    for (const b of blocks) {
      if (b.type === "text") say(b.text);
      else if (b.type === "image") out.push(imageBlock(b));
      else if (b.type === "document") out.push(documentBlock(b));
      else if (b.type === "tool_call") say(`\n<tool_call id="${esc(b.id)}" name="${esc(b.name)}">${JSON.stringify(b.args)}</tool_call>\n`);
      else if (b.type === "tool_result") {
        say(`\n<tool_result id="${esc(b.callId)}"${b.isError ? ' error="true"' : ""}>`);
        render(b.content);
        say("</tool_result>\n");
      }
    }
  };
  for (const m of history) {
    say(`\n<message role="${m.role}">\n`);
    render(m.content);
    say("\n</message>\n");
  }
  say("</conversation_history>\n\n");
  const tail = userContent(last);
  const tailEmpty = tail.length === 1 && (tail[0] as any).text === "";
  if (tailEmpty) say("Continue the conversation from where the transcript ends.");
  else out.push(...tail);
  return out;
}

type McpContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

const mcpResult = (b: Extract<Block, { type: "tool_result" }>) => ({
  content: b.content.flatMap((c): McpContent[] =>
    c.type === "text"
      ? [{ type: "text", text: c.text }]
      : c.type === "image" && c.base64
        ? [{ type: "image", data: c.base64, mimeType: c.mediaType ?? "image/png" }]
        : c.type === "image" && c.url
          ? [{ type: "text", text: c.url }]
          : [],
  ),
  isError: b.isError,
});

export function unsupported(req: ChatRequest): string[] {
  const out: string[] = [];
  if (req.maxTokens !== undefined) out.push("max_tokens");
  if (req.temperature !== undefined) out.push("temperature");
  if (req.topP !== undefined) out.push("top_p");
  if (req.topK !== undefined) out.push("top_k");
  if (req.stop.length) out.push("stop");
  if (req.tools.length && req.toolChoice !== "auto" && req.toolChoice !== "none") out.push("tool_choice");
  if (req.tools.length && !req.parallelTools) out.push("parallel_tool_calls");
  if (req.tools.some((t) => t.strict)) out.push("strict");
  if (req.hosted?.includes("web") && !config.webSearch) out.push("web search (turned off on this server)");
  if (req.hosted?.includes("code") && !config.codeSandbox) out.push("code sandbox (turned off on this server)");
  return out;
}

const secrets: string[] = [];

class Redactor {
  private held = "";
  push(s: string): string {
    if (!secrets.length) return s;
    let t = this.held + s;
    const lower = () => t.toLowerCase();
    for (const x of secrets) {
      let at: number;
      while ((at = lower().indexOf(x)) >= 0) t = t.slice(0, at) + "[redacted]" + t.slice(at + x.length);
    }
    let keep = 0;
    for (const x of secrets) {
      for (let n = Math.min(x.length - 1, t.length); n > keep; n--) {
        if (x.startsWith(t.slice(-n).toLowerCase())) {
          keep = n;
          break;
        }
      }
    }
    this.held = keep ? t.slice(-keep) : "";
    return keep ? t.slice(0, -keep) : t;
  }
  flush(): string {
    const h = this.held;
    this.held = "";
    return h;
  }
}

const STOP: Record<string, StopReason> = {
  end_turn: "end",
  stop_sequence: "stop_string",
  max_tokens: "length",
  model_context_window_exceeded: "length",
  tool_use: "tool_call",
  refusal: "filtered",
};

function failure(code: string | undefined, status: number | null | undefined, text: string, own: boolean): StreamEvent {
  const c = `${code ?? ""}`;

  if (own && (status === 401 || status === 403 || /authentication|permission/.test(c)))
    return { type: "error", status: 403, message: `Your Claude token was rejected. Replace it at ${config.publicUrl}/dashboard.` };
  if (status === 429 || /rate_limit/.test(c)) return { type: "error", status: 429, message: "Rate limited by the provider." };
  if (status === 529 || status === 503 || /overloaded/.test(c)) return { type: "error", status: 503, message: "Provider overloaded." };
  if (status === 400 || status === 413 || /invalid_request/.test(c)) return { type: "error", status: 400, message: text || "Bad request." };

  if (c || status) console.error(`[engine] provider failure code=${c || "-"} status=${status ?? "-"}`);
  return { type: "error", status: 502, message: "Provider failed." };
}

export interface Run {
  events: AsyncGenerator<StreamEvent>;

  cancel(): void;
}

export function run(req: ChatRequest, model: Model, scope: string, cred: Cred = SHARED): Run {
  let proc: Proc | undefined;
  let finished = false;
  let cancelled = false;

  async function* events(): AsyncGenerator<StreamEvent> {
    const system = systemText(req);
    const web = config.webSearch && !!req.hosted?.includes("web");
    const code = config.codeSandbox && !!req.hosted?.includes("code") && !req.tools.some((t) => t.name === CODE_TOOL.name);
    const tools = [...(req.toolChoice === "none" ? [] : req.tools), ...(code ? [CODE_TOOL] : [])];
    const effort = closestEffort(model, req.effort);
    const base = [scope, cred.id, model.id, system, tools.map((t) => [t.name, t.description, canon(t.schema)]), web];

    const lastAssistant = req.messages.findLastIndex((m) => m.role === "assistant");
    const tail = req.messages.slice(lastAssistant + 1);
    let resumed = false;
    if (lastAssistant >= 0) {
      const s = claim(fingerprint(base, req.messages.slice(0, lastAssistant + 1)));
      if (s) {
        proc = s.proc;
        resumed = resume(s, tail, effort);
        if (!resumed) {
          retire(proc);
          proc = undefined;
        }
      }
    }

    if (!resumed) {
      proc = take(model, cred, web);
      proc.tools = tools;
      proc.internal = new Set(code ? [CODE_TOOL.name] : []);
      const init = proc.control({ subtype: "initialize", systemPrompt: system });
      if (tools.length) proc.control({ subtype: "mcp_set_servers", servers: { [MCP_SERVER]: { type: "sdk", name: MCP_SERVER } } });
      if (effort) proc.control({ subtype: "apply_flag_settings", settings: { effortLevel: effort } });
      if ((await init) === null) {
        yield { type: "error", status: 502, message: "Provider failed." };
        return;
      }
      const split = tail.length && tail.every((m) => m.content.every((b) => b.type !== "tool_result")) ? lastAssistant + 1 : req.messages.length;
      proc.user(replay(req.messages.slice(0, split), req.messages.slice(split)));
    }
    if (cancelled) return void retire(proc!);
    const p = proc!;

    const text = new Redactor();
    const thinking = new Redactor();
    const args = new Redactor();
    const kinds = new Map<number, "text" | "thinking" | "tool" | "hidden">();
    const toolIndex = new Map<number, number>();
    const calls: { id: string; name: string; json: string }[] = [];
    let said = "";
    let started = false;
    let usage: Usage = emptyUsage();
    // Steps the proxy ran itself (web search, code sandbox) before the message the client sees.
    const earlier: Usage = emptyUsage();
    let hidden = 0;
    let gap = false;
    let stopRaw: string | null = null;
    let apiError: { code?: string; text: string } | undefined;

    const takeUsage = (u: any) => {
      if (!u) return;
      const read = u.cache_read_input_tokens ?? usage.cacheRead;
      const write = u.cache_creation_input_tokens ?? usage.cacheWrite;
      if (u.input_tokens != null) usage.input = u.input_tokens + read + write;
      usage.cacheRead = read;
      usage.cacheWrite = write;
      if (u.output_tokens != null) usage.output = u.output_tokens;
      if (u.output_tokens_details?.thinking_tokens != null) usage.reasoning = u.output_tokens_details.thinking_tokens;
    };

    while (true) {
      const msg = await p.queue.next(config.idleTimeoutMs);
      if (msg === null || msg === "timeout") {
        retire(p);
        if (!cancelled) yield { type: "error", status: msg === null ? 502 : 504, message: msg === null ? "Provider failed." : "Provider timed out." };
        return;
      }
      if (msg.type === "assistant" && msg.error) {
        apiError = { code: msg.error, text: (msg.message?.content ?? []).map((c: any) => c.text ?? "").join("") };
        continue;
      }
      if (msg.type === "result") {
        retire(p);
        yield failure(apiError?.code ?? (msg.is_error ? "error" : undefined), msg.api_error_status, apiError?.text ?? "", !!cred.token);
        return;
      }
      if (msg.type !== "stream_event") continue;
      const ev = msg.event;
      switch (ev.type) {
        case "message_start":
          for (const k of Object.keys(earlier) as (keyof Usage)[]) earlier[k] += usage[k];
          usage = emptyUsage();
          kinds.clear();
          toolIndex.clear();
          hidden = 0;
          stopRaw = null;
          takeUsage(ev.message?.usage);
          if (!started) {
            started = true;
            yield { type: "start", id: ev.message?.id ?? `msg_${crypto.randomUUID()}`, model: model.id };
          }
          break;
        case "content_block_start": {
          const b = ev.content_block ?? {};
          const own = String(b.name).startsWith(TOOL_PREFIX);
          if ((b.type === "tool_use" || b.type === "server_tool_use") && (!own || p.internal.has(String(b.name).slice(TOOL_PREFIX.length)))) {
            kinds.set(ev.index, "hidden");
            hidden++;
          } else if (b.type === "tool_use") {
            const rest = text.flush();
            if (rest) yield { type: "text", text: rest };
            const index = calls.length;
            const name = String(b.name).startsWith(TOOL_PREFIX) ? String(b.name).slice(TOOL_PREFIX.length) : String(b.name);
            calls.push({ id: b.id, name, json: "" });
            kinds.set(ev.index, "tool");
            toolIndex.set(ev.index, index);
            yield { type: "tool_start", index, id: b.id, name };
          } else kinds.set(ev.index, b.type === "thinking" || b.type === "redacted_thinking" ? "thinking" : "text");
          break;
        }
        case "content_block_delta": {
          const d = ev.delta ?? {};
          if (kinds.get(ev.index) === "hidden") break;
          if (d.type === "text_delta") {
            let out = text.push(d.text ?? "");
            if (gap && out) {
              if (said && !said.endsWith("\n")) out = "\n\n" + out;
              gap = false;
            }
            said += out;
            if (out) yield { type: "text", text: out };
          } else if (d.type === "thinking_delta") {
            const out = thinking.push(d.thinking ?? "");
            if (out) yield { type: "reasoning", text: out };
          } else if (d.type === "input_json_delta") {
            const index = toolIndex.get(ev.index)!;
            const out = args.push(d.partial_json ?? "");
            calls[index]!.json += out;
            if (out) yield { type: "tool_args", index, json: out };
          }
          break;
        }
        case "content_block_stop": {
          const kind = kinds.get(ev.index);
          if (kind === "tool") {
            const index = toolIndex.get(ev.index)!;
            const rest = args.flush();
            calls[index]!.json += rest;
            if (rest) yield { type: "tool_args", index, json: rest };
            yield { type: "tool_done", index };
          } else if (kind === "thinking") {
            const rest = thinking.flush();
            if (rest) yield { type: "reasoning", text: rest };
            yield { type: "reasoning_done", raw: null };
          }
          break;
        }
        case "message_delta":
          stopRaw = ev.delta?.stop_reason ?? stopRaw;
          takeUsage(ev.usage);
          break;
        case "message_stop": {
          const rest = text.flush();
          said += rest;
          if (rest) yield { type: "text", text: rest };
          if (stopRaw === "tool_use" && hidden && !calls.length) {
            // Claude Code is running the search or the sandbox itself; the reply carries on in the next message.
            gap = true;
            break;
          }
          for (const k of Object.keys(earlier) as (keyof Usage)[]) usage[k] += earlier[k];
          let stop = STOP[stopRaw ?? ""];
          if (!stop) {
            console.error(`[engine] unknown stop reason: ${stopRaw}`);
            stop = "end";
          }

          const reply: Block[] = [];
          if (said) reply.push({ type: "text", text: said });
          for (const c of calls) reply.push({ type: "tool_call", id: c.id, name: c.name, args: parseArgs(c.json) });
          const key = fingerprint(base, [...req.messages, { role: "assistant", content: reply }]);
          finished = true;
          if (stop === "tool_call" && calls.length) {
            park({ proc: p, key, awaiting: calls.map((c) => c.id), effort });
          } else {
            (async () => {
              for (;;) {
                const m = await p.queue.next(10_000);
                if (m === null || m === "timeout") return retire(p);
                if (m.type === "result") return park({ proc: p, key, awaiting: [], effort });
              }
            })();
          }
          yield { type: "done", stop, usage };
          return;
        }
      }
    }
  }

  return {
    events: events(),
    cancel() {
      cancelled = true;
      if (proc && !finished) retire(proc);
    },
  };
}

function resume(s: Session, tail: Message[], effort: string | undefined): boolean {
  const blocks = tail.flatMap((m) => m.content);
  const results = blocks.filter((b) => b.type === "tool_result") as Extract<Block, { type: "tool_result" }>[];
  const other = blocks.filter((b) => b.type !== "tool_result" && !(b.type === "text" && !b.text.trim()) && b.type !== "reasoning");

  if (s.awaiting.length) {
    if (other.length || results.length !== s.awaiting.length) return false;
    const byId = new Map(results.map((r) => [r.callId, r]));
    const matched = s.awaiting.every((id) => byId.has(id));
    s.awaiting.forEach((id, i) => s.proc.toolResult(id, mcpResult(matched ? byId.get(id)! : results[i]!)));
    return true;
  }
  if (results.length || tail.length === 0) return false;
  if (effort && effort !== s.effort) s.proc.control({ subtype: "apply_flag_settings", settings: { effortLevel: effort } });
  s.proc.user(userContent(tail));
  return true;
}

function parseArgs(json: string): Record<string, unknown> {
  try {
    const v = JSON.parse(json || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

export async function startEngine() {
  for (const m of models) refill(m);
  try {
    const out = await new Response(Bun.spawn([config.claudeBin, "auth", "status"], { stdout: "pipe", stderr: "ignore", env: childEnv }).stdout).text();
    const email = JSON.parse(out).email;
    if (typeof email === "string" && email.includes("@")) secrets.push(email.toLowerCase());
  } catch {
  }
}

let stopped = false;
export function stopEngine() {
  stopped = true;
  for (const w of ownWarm.values()) clearTimeout(w.timer);
  ownWarm.clear();
  for (const p of allProcs) p.kill();
  allProcs.clear();
}

export const engineStats = () => ({
  warm: [...pool.values()].reduce((n, a) => n + a.filter((p) => p.alive).length, 0),
  sessions: sessions.size,
  processes: allProcs.size,
});
