import type { Block, ChatReply, ChatRequest, Message, Parsed, StopReason, StreamEvent, StreamWriter, Usage } from "../types";
import { textOf } from "../types";
import { asEffort, bad, callsOf, isObj, parseJsonArgs, pushToolResult, reasoningOf, splitSystem } from "./common";

export interface OllamaOpts {
  generate: boolean;

  think: boolean;

  loadOnly: boolean;
}

const DONE: Record<StopReason, string> = { end: "stop", stop_string: "stop", length: "length", tool_call: "stop", filtered: "stop" };

const images = (v: unknown): Block[] =>
  Array.isArray(v) ? v.filter((x) => typeof x === "string").map((x) => ({ type: "image", base64: x, mediaType: "image/png" }) as Block) : [];
const text = (v: unknown): Block[] => (typeof v === "string" && v ? [{ type: "text", text: v }] : []);

export function read(body: any, generate: boolean): Parsed & { opts: OllamaOpts } {
  if (!isObj(body)) bad("Request body must be a JSON object.");
  const all: Message[] = [];
  let loadOnly = false;

  if (generate) {
    if (typeof body.system === "string" && body.system) all.push({ role: "system", content: text(body.system) });
    if (typeof body.prompt === "string" && body.prompt) all.push({ role: "user", content: [...text(body.prompt), ...images(body.images)] });
    else loadOnly = true;
  } else {
    const msgs = Array.isArray(body.messages) ? body.messages : [];
    loadOnly = msgs.length === 0;

    const unanswered: { id: string; name: string }[] = [];
    let n = 0;
    for (const m of msgs) {
      if (!isObj(m)) bad("Each message must be an object.");
      if (m.role === "system") all.push({ role: "system", content: text(m.content) });
      else if (m.role === "user") all.push({ role: "user", content: [...text(m.content), ...images(m.images)] });
      else if (m.role === "assistant") {
        const blocks = text(m.content);
        for (const c of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
          const call = { id: String(c.id ?? `call_${n}`), name: String(c.function?.name ?? "") };
          n++;
          unanswered.push(call);
          blocks.push({ type: "tool_call", ...call, args: parseJsonArgs(c.function?.arguments) });
        }
        all.push({ role: "assistant", content: blocks });
      } else if (m.role === "tool") {
        let at = m.tool_call_id ? unanswered.findIndex((c) => c.id === m.tool_call_id) : -1;
        if (at < 0 && m.tool_name) at = unanswered.findIndex((c) => c.name === m.tool_name);
        if (at < 0 && unanswered.length) at = 0;
        const callId = at >= 0 ? unanswered.splice(at, 1)[0]!.id : String(m.tool_call_id ?? "");
        pushToolResult(all, { type: "tool_result", callId, content: text(m.content), isError: false });
      } else bad(`Unknown message role '${m.role}'.`);
    }
  }
  const { system, messages } = splitSystem(all);

  const tools = (Array.isArray(body.tools) ? body.tools : []).flatMap((t: any) =>
    isObj(t?.function)
      ? [{ name: String(t.function.name), description: String(t.function.description ?? ""), schema: t.function.parameters ?? { type: "object", properties: {} }, strict: false }]
      : [],
  );
  const o = isObj(body.options) ? body.options : {};
  let output: ChatRequest["output"];
  if (body.format === "json") output = { type: "json" };
  else if (isObj(body.format)) output = { type: "json_schema", name: "output", schema: body.format };

  const think = body.think;
  return {
    dropped: [],
    opts: { generate, think: think === true || typeof think === "string", loadOnly },
    req: {
      model: String(body.model ?? ""),
      system,
      messages,
      tools,
      toolChoice: "auto",
      parallelTools: true,
      maxTokens: typeof o.num_predict === "number" && o.num_predict > 0 ? o.num_predict : undefined,
      temperature: o.temperature ?? undefined,
      topP: o.top_p ?? undefined,
      topK: o.top_k ?? undefined,
      stop: typeof o.stop === "string" ? [o.stop] : Array.isArray(o.stop) ? o.stop.map(String) : [],
      effort: think === false ? "none" : asEffort(think),
      output,
      stream: body.stream !== false,
    },
  };
}

const stamp = () => new Date().toISOString();
const toolCalls = (calls: { id: string; name: string; args: Record<string, unknown> }[]) =>
  calls.map((c, i) => ({ id: c.id, function: { index: i, name: c.name, arguments: c.args } }));

function tail(stop: StopReason, usage: Usage, startedNs: number, firstNs: number | null) {
  const end = Bun.nanoseconds();
  const first = firstNs ?? end;
  return {
    done: true,
    done_reason: DONE[stop],
    total_duration: Math.round(end - startedNs),
    load_duration: 0,
    prompt_eval_count: usage.input,
    prompt_eval_duration: Math.round(first - startedNs),
    eval_count: usage.output,
    eval_duration: Math.round(end - first),
  };
}

export function loaded(model: string, opts: OllamaOpts) {
  const base = { model, created_at: stamp(), done: true, done_reason: "load" };
  return opts.generate ? { ...base, response: "" } : { ...base, message: { role: "assistant", content: "" } };
}

export function reply(r: ChatReply, opts: OllamaOpts, startedNs: number) {
  const message: Record<string, unknown> = { role: "assistant", content: textOf(r.content) };
  const thinking = opts.think ? reasoningOf(r.content) : "";
  if (thinking) message.thinking = thinking;
  const calls = callsOf(r.content);
  if (calls.length) message.tool_calls = toolCalls(calls);
  const head = { model: r.model, created_at: stamp() };
  const end = tail(r.stop, r.usage, startedNs, null);
  return opts.generate
    ? { ...head, response: message.content, ...(thinking ? { thinking } : {}), ...end }
    : { ...head, message, ...end };
}

export function writer(opts: OllamaOpts, startedNs: number): StreamWriter {
  let model = "";
  let firstNs: number | null = null;
  const calls = new Map<number, { id: string; name: string; json: string }>();
  let sent = 0;
  const line = (o: object) => JSON.stringify({ model, created_at: stamp(), ...o }) + "\n";
  const piece = (fields: Record<string, unknown>) => {
    firstNs ??= Bun.nanoseconds();
    return opts.generate
      ? line({ response: fields.content ?? "", ...(fields.thinking ? { thinking: fields.thinking } : {}), done: false })
      : line({ message: { role: "assistant", content: "", ...fields }, done: false });
  };
  return {
    contentType: "application/x-ndjson",
    ping: () => "",
    event(e: StreamEvent): string {
      switch (e.type) {
        case "start":
          model = e.model;
          return "";
        case "text":
          return piece({ content: e.text });
        case "reasoning":
          return opts.think ? piece({ thinking: e.text }) : "";
        case "tool_start":
          calls.set(e.index, { id: e.id, name: e.name, json: "" });
          return "";
        case "tool_args":
          calls.get(e.index)!.json += e.json;
          return "";
        case "tool_done": {
          const c = calls.get(e.index)!;
          if (opts.generate) return "";
          return piece({ tool_calls: [{ id: c.id, function: { index: sent++, name: c.name, arguments: parseJsonArgs(c.json) } }] });
        }
        case "done": {
          const end = tail(e.stop, e.usage, startedNs, firstNs);
          return opts.generate ? line({ response: "", ...end }) : line({ message: { role: "assistant", content: "" }, ...end });
        }
        case "error":
          return JSON.stringify({ error: e.message.charAt(0).toLowerCase() + e.message.slice(1).replace(/\.$/, "") }) + "\n";
        default:
          return "";
      }
    },
  };
}
