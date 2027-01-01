import { ProxyError } from "../errors";
import type { Block, ChatReply, ChatRequest, Message, Parsed, StopReason, StreamEvent, StreamWriter, Usage } from "../types";
import { textOf } from "../types";
import { asEffort, bad, callsOf, fileBlock, hostedOf, imageFromUrl, isObj, now, parseJsonArgs, pushToolResult, reasoningOf, rid, splitSystem, sse } from "./common";

export interface ChatOpts {
  openrouter: boolean;
  includeUsage: boolean;
  excludeReasoning: boolean;

  models: string[];
}

const FINISH: Record<StopReason, string> = {
  end: "stop",
  stop_string: "stop",
  length: "length",
  tool_call: "tool_calls",
  filtered: "content_filter",
};
const NATIVE: Record<StopReason, string> = {
  end: "end_turn",
  stop_string: "stop_sequence",
  length: "max_tokens",
  tool_call: "tool_use",
  filtered: "refusal",
};

const OPENROUTER_ONLY = ["provider", "route", "session_id", "trace", "top_a", "min_p", "repetition_penalty"];

function content(v: unknown): Block[] {
  if (typeof v === "string") return v ? [{ type: "text", text: v }] : [];
  if (!Array.isArray(v)) return [];
  const out: Block[] = [];
  for (const p of v) {
    if (!isObj(p)) continue;
    if (p.type === "text" || p.type === "input_text" || p.type === "output_text") out.push({ type: "text", text: String(p.text ?? "") });
    else if (p.type === "image_url") out.push(imageFromUrl(typeof p.image_url === "string" ? p.image_url : String(p.image_url?.url ?? "")));
    else if (p.type === "file" && isObj(p.file)) out.push(fileBlock(p.file.file_data ?? p.file.file_url, p.file.filename));
    else if (p.type === "input_file") out.push(fileBlock(p.file_data ?? p.file_url, p.filename));
  }
  return out;
}

export function read(body: any, openrouter: boolean): Parsed & { opts: ChatOpts } {
  if (!isObj(body)) bad("Request body must be a JSON object.");
  if (!Array.isArray(body.messages)) bad("'messages' must be an array.");
  const dropped: string[] = [];
  const all: Message[] = [];

  for (const m of body.messages) {
    if (!isObj(m)) bad("Each message must be an object.");
    switch (m.role) {
      case "system":
      case "developer":
        all.push({ role: "system", content: content(m.content) });
        break;
      case "user":
        all.push({ role: "user", content: content(m.content) });
        break;
      case "assistant": {
        const blocks = content(m.content);
        for (const c of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
          blocks.push({ type: "tool_call", id: String(c.id ?? ""), name: String(c.function?.name ?? ""), args: parseJsonArgs(c.function?.arguments) });
        }
        all.push({ role: "assistant", content: blocks });
        break;
      }
      case "tool":
        pushToolResult(all, { type: "tool_result", callId: String(m.tool_call_id ?? ""), content: content(m.content), isError: false });
        break;
      default:
        bad(`Unknown message role '${m.role}'.`);
    }
  }
  const { system, messages } = splitSystem(all);

  const tools = (Array.isArray(body.tools) ? body.tools : []).flatMap((t: any) =>
    t?.type === "function" && isObj(t.function)
      ? [{ name: String(t.function.name), description: String(t.function.description ?? ""), schema: t.function.parameters ?? { type: "object", properties: {} }, strict: t.function.strict === true }]
      : [],
  );
  const tc = body.tool_choice;
  const toolChoice: ChatRequest["toolChoice"] =
    tc === "none" ? "none" : tc === "required" ? "required" : isObj(tc) && tc.function?.name ? { name: String(tc.function.name) } : "auto";

  let output: ChatRequest["output"];
  const rf = body.response_format;
  if (rf?.type === "json_object") output = { type: "json" };
  else if (rf?.type === "json_schema" && isObj(rf.json_schema)) output = { type: "json_schema", name: String(rf.json_schema.name ?? "output"), schema: rf.json_schema.schema ?? {} };

  let effort = asEffort(body.reasoning_effort);
  let excludeReasoning = false;
  let models: string[] = [];
  let topK: number | undefined;
  if (openrouter) {
    if (isObj(body.reasoning)) {
      effort = asEffort(body.reasoning.effort) ?? effort;
      excludeReasoning = body.reasoning.exclude === true;
    }
    if (Array.isArray(body.models)) models = body.models.filter((x: unknown) => typeof x === "string");
    if (isObj(body.provider) && (body.provider.zdr === true || body.provider.data_collection === "deny")) {
      throw new ProxyError(400, "This proxy cannot guarantee provider.zdr or provider.data_collection limits.");
    }
    for (const k of OPENROUTER_ONLY) if (body[k] !== undefined) dropped.push(k);
    if (Array.isArray(body.plugins) && body.plugins.some((p: any) => p?.id !== "web")) dropped.push("plugins");
    if (typeof body.top_k === "number") topK = body.top_k;
  }
  if (typeof body.model === "string" && !models.includes(body.model)) models.unshift(body.model);

  const req: ChatRequest = {
    model: String(body.model ?? ""),
    system,
    messages,
    tools,
    toolChoice,
    parallelTools: body.parallel_tool_calls !== false,
    maxTokens: body.max_completion_tokens ?? body.max_tokens ?? undefined,
    temperature: body.temperature ?? undefined,
    topP: body.top_p ?? undefined,
    topK,
    stop: typeof body.stop === "string" ? [body.stop] : Array.isArray(body.stop) ? body.stop.map(String) : [],
    effort,
    output,
    hosted: hostedOf(
      Array.isArray(body.tools) ? body.tools : [],
      body.web_search_options !== undefined && "web",
      openrouter && Array.isArray(body.plugins) && body.plugins.some((p: any) => p?.id === "web") && "web",
    ),
    stream: body.stream === true,
  };
  return {
    req,
    dropped,
    opts: { openrouter, includeUsage: openrouter || body.stream_options?.include_usage === true, excludeReasoning, models },
  };
}

const usageOf = (u: Usage) => ({
  prompt_tokens: u.input,
  completion_tokens: u.output,
  total_tokens: u.input + u.output,
  prompt_tokens_details: { cached_tokens: u.cacheRead, cache_write_tokens: u.cacheWrite },
  completion_tokens_details: { reasoning_tokens: u.reasoning },
});

const toolCalls = (blocks: Block[]) =>
  callsOf(blocks).map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } }));

export function reply(r: ChatReply, opts: ChatOpts) {
  const text = textOf(r.content);
  const calls = toolCalls(r.content);
  const message: Record<string, unknown> = { role: "assistant", content: text || (calls.length ? null : ""), refusal: null };
  if (calls.length) message.tool_calls = calls;
  const choice: Record<string, unknown> = { index: 0, message, logprobs: null, finish_reason: FINISH[r.stop] };
  if (opts.openrouter) {
    const reasoning = opts.excludeReasoning ? "" : reasoningOf(r.content);
    if (reasoning) {
      message.reasoning = reasoning;
      message.reasoning_details = [{ type: "reasoning.text", text: reasoning, index: 0 }];
    }
    choice.native_finish_reason = NATIVE[r.stop];
  }
  return {
    id: rid(opts.openrouter ? "gen-" : "chatcmpl-"),
    object: "chat.completion",
    created: now(),
    model: r.model,
    system_fingerprint: null,
    choices: [choice],
    usage: usageOf(r.usage),
  };
}

export function writer(opts: ChatOpts): StreamWriter {
  const id = rid(opts.openrouter ? "gen-" : "chatcmpl-");
  const created = now();
  let model = "";
  const chunk = (delta: unknown, finish: string | null, native: string | null = null, extra: object = {}) => {
    const choice: Record<string, unknown> = { index: 0, delta, finish_reason: finish };
    if (opts.openrouter) choice.native_finish_reason = native;
    return sse({ id, object: "chat.completion.chunk", created, model, choices: [choice], ...extra });
  };
  return {
    contentType: "text/event-stream",
    preamble: opts.openrouter ? ": OPENROUTER PROCESSING\n\n" : undefined,
    ping: () => ": ping\n\n",
    event(e: StreamEvent): string {
      switch (e.type) {
        case "start":
          model = e.model;
          return chunk({ role: "assistant", content: "" }, null);
        case "text":
          return chunk({ content: e.text }, null);
        case "reasoning":
          return opts.openrouter && !opts.excludeReasoning ? chunk({ reasoning: e.text }, null) : "";
        case "tool_start":
          return chunk({ tool_calls: [{ index: e.index, id: e.id, type: "function", function: { name: e.name, arguments: "" } }] }, null);
        case "tool_args":
          return chunk({ tool_calls: [{ index: e.index, function: { arguments: e.json } }] }, null);
        case "done": {
          const finish = FINISH[e.stop];
          if (opts.openrouter) {
            const d = { role: "assistant", content: "" };
            return chunk(d, finish, NATIVE[e.stop]) + chunk(d, finish, NATIVE[e.stop], { usage: usageOf(e.usage) }) + "data: [DONE]\n\n";
          }
          let out = chunk({}, finish);
          if (opts.includeUsage) out += sse({ id, object: "chat.completion.chunk", created, model, choices: [], usage: usageOf(e.usage) });
          return out + "data: [DONE]\n\n";
        }
        case "error":
          if (opts.openrouter) {
            return sse({ id, object: "chat.completion.chunk", created, model, error: { code: e.status, message: e.message }, choices: [{ index: 0, delta: { content: "" }, finish_reason: "error" }] });
          }
          return sse({ error: { message: e.message, type: e.status === 429 ? "rate_limit_error" : e.status < 500 ? "invalid_request_error" : "server_error", param: null, code: e.status === 429 ? "rate_limit_exceeded" : null } });
        default:
          return "";
      }
    },
  };
}
