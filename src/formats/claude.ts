import { claudeErrorType } from "../errors";
import type { Block, ChatReply, ChatRequest, Message, Parsed, StopReason, StreamEvent, StreamWriter, Usage } from "../types";
import { asEffort, bad, fileBlock, hostedKind, hostedOf, isObj, rid, sse } from "./common";

const STOP: Record<StopReason, string> = {
  end: "end_turn",
  stop_string: "stop_sequence",
  length: "max_tokens",
  tool_call: "tool_use",
  filtered: "refusal",
};

function content(v: unknown): Block[] {
  if (typeof v === "string") return v ? [{ type: "text", text: v }] : [];
  if (!Array.isArray(v)) return [];
  const out: Block[] = [];
  for (const b of v) {
    if (!isObj(b)) continue;
    switch (b.type) {
      case "text":
        out.push({ type: "text", text: String(b.text ?? "") });
        break;
      case "image": {
        const s = b.source ?? {};
        if (s.type === "base64") out.push({ type: "image", base64: String(s.data ?? ""), mediaType: String(s.media_type ?? "image/png") });
        else if (s.type === "url") out.push({ type: "image", url: String(s.url ?? "") });
        break;
      }
      case "document": {
        const s = b.source ?? {};
        const name = typeof b.title === "string" && b.title ? b.title : undefined;
        if (s.type === "base64") out.push(fileBlock(String(s.data ?? ""), name, s.media_type ?? "application/pdf"));
        else if (s.type === "url") out.push({ type: "document", url: String(s.url ?? ""), name });
        else if (s.type === "text") out.push({ type: "text", text: String(s.data ?? "") });
        break;
      }
      case "tool_use":
        out.push({ type: "tool_call", id: String(b.id ?? ""), name: String(b.name ?? ""), args: isObj(b.input) ? b.input : {} });
        break;
      case "tool_result":
        out.push({ type: "tool_result", callId: String(b.tool_use_id ?? ""), content: content(b.content), isError: b.is_error === true });
        break;
      case "thinking":
      case "redacted_thinking":
        out.push({ type: "reasoning", text: String(b.thinking ?? ""), raw: b });
        break;
    }
  }
  return out;
}

export function read(body: any): Parsed {
  if (!isObj(body)) bad("Request body must be a JSON object.");
  if (!Array.isArray(body.messages)) bad("'messages' must be an array.");
  const dropped: string[] = [];

  const system = typeof body.system === "string" ? body.system : content(body.system).map((b) => (b.type === "text" ? b.text : "")).join("\n\n");
  const messages: Message[] = body.messages.map((m: any) => {
    if (!isObj(m)) bad("Each message must be an object.");
    const role = m.role === "assistant" ? "assistant" : m.role === "system" ? "system" : "user";
    return { role, content: content(m.content) };
  });

  const rawTools = Array.isArray(body.tools) ? body.tools : [];
  if (rawTools.some((t: any) => t?.type && t.type !== "custom" && !hostedKind(t))) dropped.push("tools (server-side)");
  const tools = rawTools.flatMap((t: any) =>
    isObj(t) && (!t.type || t.type === "custom")
      ? [{ name: String(t.name), description: String(t.description ?? ""), schema: t.input_schema ?? { type: "object", properties: {} }, strict: t.strict === true }]
      : [],
  );
  const tc = body.tool_choice;
  const toolChoice: ChatRequest["toolChoice"] =
    tc?.type === "none" ? "none" : tc?.type === "any" ? "required" : tc?.type === "tool" && tc.name ? { name: String(tc.name) } : "auto";

  let output: ChatRequest["output"];
  const f = body.output_config?.format;
  if (f?.type === "json_schema") output = { type: "json_schema", name: "output", schema: f.schema ?? {} };

  for (const k of ["metadata", "context_management", "mcp_servers", "container", "service_tier"]) {
    if (body[k] !== undefined) dropped.push(k);
  }

  return {
    dropped,
    req: {
      model: String(body.model ?? ""),
      system,
      messages,
      tools,
      toolChoice,
      parallelTools: tc?.disable_parallel_tool_use !== true,
      maxTokens: body.max_tokens ?? undefined,
      temperature: body.temperature ?? undefined,
      topP: body.top_p ?? undefined,
      topK: body.top_k ?? undefined,
      stop: Array.isArray(body.stop_sequences) ? body.stop_sequences.map(String) : [],
      effort: asEffort(body.output_config?.effort),
      output,
      hosted: hostedOf(rawTools),
      stream: body.stream === true,
    },
  };
}

const usageOf = (u: Usage) => ({
  input_tokens: Math.max(0, u.input - u.cacheRead - u.cacheWrite),
  cache_creation_input_tokens: u.cacheWrite,
  cache_read_input_tokens: u.cacheRead,
  output_tokens: u.output,
});

export function reply(r: ChatReply) {
  const blocks: unknown[] = [];
  for (const b of r.content) {
    if (b.type === "text") blocks.push({ type: "text", text: b.text });
    else if (b.type === "tool_call") blocks.push({ type: "tool_use", id: b.id, name: b.name, input: b.args });
  }
  return {
    id: r.id.startsWith("msg_") ? r.id : rid("msg_"),
    type: "message",
    role: "assistant",
    model: r.model,
    content: blocks,
    stop_reason: STOP[r.stop],
    stop_sequence: null,
    usage: usageOf(r.usage),
  };
}

export function writer(): StreamWriter {
  let index = -1;
  let open: "text" | "tool" | null = null;
  const close = () => {
    if (!open) return "";
    open = null;
    return sse({ type: "content_block_stop", index }, "content_block_stop");
  };
  return {
    contentType: "text/event-stream",
    ping: () => sse({ type: "ping" }, "ping"),
    event(e: StreamEvent): string {
      switch (e.type) {
        case "start":

          return sse(
            {
              type: "message_start",
              message: { id: e.id.startsWith("msg_") ? e.id : rid("msg_"), type: "message", role: "assistant", model: e.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 1 } },
            },
            "message_start",
          );
        case "text": {
          let out = "";
          if (open !== "text") {
            out += close();
            open = "text";
            out += sse({ type: "content_block_start", index: ++index, content_block: { type: "text", text: "" } }, "content_block_start");
          }
          return out + sse({ type: "content_block_delta", index, delta: { type: "text_delta", text: e.text } }, "content_block_delta");
        }
        case "tool_start": {
          const out = close();
          open = "tool";
          return out + sse({ type: "content_block_start", index: ++index, content_block: { type: "tool_use", id: e.id, name: e.name, input: {} } }, "content_block_start");
        }
        case "tool_args":
          return sse({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: e.json } }, "content_block_delta");
        case "tool_done":
          return close();
        case "done":
          return (
            close() +
            sse({ type: "message_delta", delta: { stop_reason: STOP[e.stop], stop_sequence: null }, usage: usageOf(e.usage) }, "message_delta") +
            sse({ type: "message_stop" }, "message_stop")
          );
        case "error":
          return sse({ type: "error", error: { type: claudeErrorType(e.status), message: e.message } }, "error");
        default:
          return "";
      }
    },
  };
}
