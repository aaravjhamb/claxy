import type { Block, ChatReply, ChatRequest, Message, Parsed, StopReason, StreamEvent, StreamWriter, Usage } from "../types";
import { textOf } from "../types";
import { asEffort, bad, callsOf, fileBlock, hostedKind, hostedOf, imageFromUrl, isObj, now, parseJsonArgs, pushToolResult, rid, splitSystem, sse } from "./common";

export interface Echo {
  instructions: string | null;
  tools: unknown[];
  tool_choice: unknown;
  parallel_tool_calls: boolean;
}

function content(v: unknown): Block[] {
  if (typeof v === "string") return v ? [{ type: "text", text: v }] : [];
  if (!Array.isArray(v)) return [];
  const out: Block[] = [];
  for (const p of v) {
    if (!isObj(p)) continue;
    if (p.type === "input_text" || p.type === "output_text" || p.type === "text") out.push({ type: "text", text: String(p.text ?? "") });
    else if (p.type === "input_image" && p.image_url) out.push(imageFromUrl(String(p.image_url)));
    else if (p.type === "input_file") out.push(fileBlock(p.file_data ?? p.file_url, p.filename));
  }
  return out;
}

export function read(body: any): Parsed & { echo: Echo } {
  if (!isObj(body)) bad("Request body must be a JSON object.");
  if (body.previous_response_id || body.conversation) {
    bad("This proxy keeps no stored history: 'previous_response_id' and 'conversation' are not supported. Send the full input instead.");
  }
  const dropped: string[] = [];
  const all: Message[] = [];
  const items = typeof body.input === "string" ? [{ role: "user", content: body.input }] : Array.isArray(body.input) ? body.input : bad("'input' must be a string or an array.");

  for (const it of items) {
    if (!isObj(it)) bad("Each input item must be an object.");
    const type = it.type ?? "message";
    if (type === "message") {
      const role = it.role === "assistant" ? "assistant" : it.role === "system" || it.role === "developer" ? "system" : "user";
      all.push({ role, content: content(it.content) });
    } else if (type === "function_call") {
      const call: Block = { type: "tool_call", id: String(it.call_id ?? ""), name: String(it.name ?? ""), args: parseJsonArgs(it.arguments) };
      const prev = all.at(-1);
      if (prev?.role === "assistant") prev.content.push(call);
      else all.push({ role: "assistant", content: [call] });
    } else if (type === "function_call_output") {
      pushToolResult(all, { type: "tool_result", callId: String(it.call_id ?? ""), content: content(it.output), isError: false });
    }

  }
  const { system, messages } = splitSystem(all, typeof body.instructions === "string" ? body.instructions : "");

  const rawTools = Array.isArray(body.tools) ? body.tools : [];
  if (rawTools.some((t: any) => t?.type !== "function" && !hostedKind(t))) dropped.push("tools (non-function)");
  const tools = rawTools.flatMap((t: any) =>
    t?.type === "function"
      ? [{ name: String(t.name), description: String(t.description ?? ""), schema: t.parameters ?? { type: "object", properties: {} }, strict: t.strict === true }]
      : [],
  );
  const tc = body.tool_choice;
  const toolChoice: ChatRequest["toolChoice"] =
    tc === "none" ? "none" : tc === "required" ? "required" : isObj(tc) && tc.type === "function" && tc.name ? { name: String(tc.name) } : "auto";

  let output: ChatRequest["output"];
  const f = body.text?.format;
  if (f?.type === "json_object") output = { type: "json" };
  else if (f?.type === "json_schema") output = { type: "json_schema", name: String(f.name ?? "output"), schema: f.schema ?? {} };

  const req: ChatRequest = {
    model: String(body.model ?? ""),
    system,
    messages,
    tools,
    toolChoice,
    parallelTools: body.parallel_tool_calls !== false,
    maxTokens: body.max_output_tokens ?? undefined,
    temperature: body.temperature ?? undefined,
    topP: body.top_p ?? undefined,
    stop: [],
    effort: asEffort(body.reasoning?.effort),
    output,
    hosted: hostedOf(rawTools),
    stream: body.stream === true,
  };
  return {
    req,
    dropped,
    echo: {
      instructions: typeof body.instructions === "string" ? body.instructions : null,
      tools: rawTools,
      tool_choice: tc ?? "auto",
      parallel_tool_calls: body.parallel_tool_calls !== false,
    },
  };
}

const usageOf = (u: Usage) => ({
  input_tokens: u.input,
  input_tokens_details: { cached_tokens: u.cacheRead, cache_write_tokens: u.cacheWrite },
  output_tokens: u.output,
  output_tokens_details: { reasoning_tokens: u.reasoning },
  total_tokens: u.input + u.output,
});

const messageItem = (id: string, text: string, status = "completed") => ({
  type: "message",
  id,
  role: "assistant",
  status,
  content: [{ type: "output_text", text, annotations: [] }],
});
const callItem = (id: string, callId: string, name: string, args: string, status = "completed") => ({
  type: "function_call",
  id,
  call_id: callId,
  name,
  arguments: args,
  status,
});

function envelope(id: string, created: number, model: string, echo: Echo, stop: StopReason | null, output: unknown[], usage?: Usage) {
  const incomplete = stop === "length" ? "max_output_tokens" : stop === "filtered" ? "content_filter" : null;
  return {
    id,
    object: "response",
    created_at: created,
    status: stop === null ? "in_progress" : incomplete ? "incomplete" : "completed",
    error: null,
    incomplete_details: incomplete ? { reason: incomplete } : null,
    instructions: echo.instructions,
    model,
    output,
    parallel_tool_calls: echo.parallel_tool_calls,
    tool_choice: echo.tool_choice,
    tools: echo.tools,
    ...(usage ? { usage: usageOf(usage) } : {}),
  };
}

export function reply(r: ChatReply, echo: Echo) {
  const output: unknown[] = [];
  const text = textOf(r.content);
  if (text) output.push(messageItem(rid("msg_"), text));
  for (const c of callsOf(r.content)) output.push(callItem(rid("fc_"), c.id, c.name, JSON.stringify(c.args)));
  return envelope(rid("resp_"), now(), r.model, echo, r.stop, output, r.usage);
}

export function writer(echo: Echo): StreamWriter {
  const id = rid("resp_");
  const created = now();
  let model = "";
  let seq = 0;
  const output: unknown[] = [];
  let msg: { id: string; index: number; text: string } | null = null;
  const calls = new Map<number, { id: string; callId: string; name: string; args: string; index: number }>();
  const emit = (type: string, data: object) => sse({ type, sequence_number: seq++, ...data }, type);

  const closeMessage = () => {
    if (!msg) return "";
    const m = msg;
    msg = null;
    const part = { type: "output_text", text: m.text, annotations: [] };
    const item = messageItem(m.id, m.text);
    output[m.index] = item;
    return (
      emit("response.output_text.done", { item_id: m.id, output_index: m.index, content_index: 0, text: m.text, logprobs: [] }) +
      emit("response.content_part.done", { item_id: m.id, output_index: m.index, content_index: 0, part }) +
      emit("response.output_item.done", { output_index: m.index, item })
    );
  };

  return {
    contentType: "text/event-stream",
    ping: () => ": ping\n\n",
    event(e: StreamEvent): string {
      switch (e.type) {
        case "start":
          model = e.model;
          return emit("response.created", { response: envelope(id, created, model, echo, null, []) });
        case "text": {
          let out = "";
          if (!msg) {
            msg = { id: rid("msg_"), index: output.length, text: "" };
            output.push(null);
            out +=
              emit("response.output_item.added", { output_index: msg.index, item: { type: "message", id: msg.id, role: "assistant", status: "in_progress", content: [] } }) +
              emit("response.content_part.added", { item_id: msg.id, output_index: msg.index, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
          }
          msg.text += e.text;
          return out + emit("response.output_text.delta", { item_id: msg.id, output_index: msg.index, content_index: 0, delta: e.text, logprobs: [] });
        }
        case "tool_start": {
          const out = closeMessage();
          const c = { id: rid("fc_"), callId: e.id, name: e.name, args: "", index: output.length };
          calls.set(e.index, c);
          output.push(null);
          return out + emit("response.output_item.added", { output_index: c.index, item: callItem(c.id, c.callId, c.name, "", "in_progress") });
        }
        case "tool_args": {
          const c = calls.get(e.index)!;
          c.args += e.json;
          return emit("response.function_call_arguments.delta", { item_id: c.id, output_index: c.index, delta: e.json });
        }
        case "tool_done": {
          const c = calls.get(e.index)!;
          const item = callItem(c.id, c.callId, c.name, c.args || "{}");
          output[c.index] = item;
          return (
            emit("response.function_call_arguments.done", { item_id: c.id, output_index: c.index, name: c.name, arguments: c.args || "{}" }) +
            emit("response.output_item.done", { output_index: c.index, item })
          );
        }
        case "done": {
          const out = closeMessage();
          const response = envelope(id, created, model, echo, e.stop, output, e.usage);
          return out + emit(response.status === "incomplete" ? "response.incomplete" : "response.completed", { response });
        }
        case "error":
          return emit("error", { code: e.status === 429 ? "rate_limit_exceeded" : e.status < 500 ? "invalid_request_error" : "server_error", message: e.message, param: null });
        default:
          return "";
      }
    },
  };
}
