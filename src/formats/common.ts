import { ProxyError } from "../errors";
import type { Block, ChatReply, Effort, Hosted, Message, StreamEvent } from "../types";
import { emptyUsage } from "../types";

export const now = () => Math.floor(Date.now() / 1000);
export const rid = (prefix: string) => prefix + crypto.randomUUID().replace(/-/g, "").slice(0, 24);
export const sse = (data: unknown, event?: string) =>
  (event ? `event: ${event}\n` : "") + `data: ${JSON.stringify(data)}\n\n`;

export function bad(message: string): never {
  throw new ProxyError(400, message);
}

export const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);

export function parseJsonArgs(v: unknown): Record<string, unknown> {
  if (isObj(v)) return v;
  if (typeof v !== "string" || !v.trim()) return {};
  try {
    const o = JSON.parse(v);
    return isObj(o) ? o : {};
  } catch {
    return {};
  }
}

export function imageFromUrl(url: string): Block {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(url);
  if (m && m[1]!.toLowerCase() === "application/pdf") return { type: "document", base64: m[2] };
  return m ? { type: "image", base64: m[2], mediaType: m[1] } : { type: "image", url };
}

const TEXT_FILE = /^(text\/|application\/(json|xml|x-yaml|yaml|javascript|x-ndjson)\b)/i;

/** A file attachment: PDFs go to the model as documents, text files are inlined, anything else is refused. */
export function fileBlock(data: unknown, name?: unknown, mediaType?: unknown): Block {
  const label = typeof name === "string" && name ? name : undefined;
  if (typeof data !== "string" || !data) bad("File attachments must include the file content (file_data) or a URL; uploaded file IDs are not supported.");
  if (/^https?:\/\//i.test(data)) return { type: "document", url: data, name: label };
  const m = /^data:([^;,]*)(?:;[^,]*)?,(.*)$/s.exec(data);
  const type = (m ? m[1]! : typeof mediaType === "string" ? mediaType : "").toLowerCase();
  const base64 = (m ? m[2]! : data).replace(/\s+/g, "");
  if (type === "application/pdf" || (!TEXT_FILE.test(type) && base64.startsWith("JVBERi"))) return { type: "document", base64, name: label };
  if (TEXT_FILE.test(type)) {
    const text = Buffer.from(base64, "base64").toString("utf8");
    return { type: "text", text: label ? `<file name="${label.replace(/"/g, "'")}">\n${text}\n</file>` : text };
  }
  return bad(`Unsupported file type${type ? ` '${type}'` : ""}. PDF and plain text files are supported.`);
}

/** Which provider-run tool a tool entry asks for, in any of the API formats. */
export function hostedKind(t: any): Hosted | null {
  const type = String(t?.type ?? "");
  if (/^web_search/.test(type)) return "web";
  if (/^(code_execution|code_interpreter)/.test(type)) return "code";
  return null;
}
export function hostedOf(tools: unknown[], ...more: (Hosted | false | null | undefined)[]): Hosted[] | undefined {
  const all = new Set<Hosted>();
  for (const t of tools) {
    const k = hostedKind(t);
    if (k) all.add(k);
  }
  for (const k of more) if (k) all.add(k);
  return all.size ? [...all].sort() : undefined;
}

const EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
export const asEffort = (v: unknown): Effort | undefined =>
  typeof v === "string" && EFFORTS.has(v) ? (v as Effort) : undefined;

export function splitSystem(messages: Message[], system = ""): { system: string; messages: Message[] } {
  const parts = system ? [system] : [];
  let i = 0;
  for (; i < messages.length && messages[i]!.role === "system"; i++) {
    parts.push(messages[i]!.content.map((b) => (b.type === "text" ? b.text : "")).join(""));
  }
  return { system: parts.join("\n\n"), messages: messages.slice(i) };
}

export function pushToolResult(messages: Message[], result: Block) {
  const prev = messages.at(-1);
  if (prev?.role === "user" && prev.content.length && prev.content.every((b): boolean => b.type === "tool_result")) {
    prev.content.push(result);
  } else messages.push({ role: "user", content: [result] });
}

export async function collect(events: AsyncIterable<StreamEvent>): Promise<ChatReply> {
  const reply: ChatReply = { id: "", model: "", content: [], stop: "end", usage: emptyUsage() };
  const calls: { id: string; name: string; json: string }[] = [];
  let text = "";
  let reasoning = "";
  let done = false;
  for await (const e of events) {
    if (e.type === "start") [reply.id, reply.model] = [e.id, e.model];
    else if (e.type === "text") text += e.text;
    else if (e.type === "reasoning") reasoning += e.text;
    else if (e.type === "tool_start") calls[e.index] = { id: e.id, name: e.name, json: "" };
    else if (e.type === "tool_args") calls[e.index]!.json += e.json;
    else if (e.type === "error") throw new ProxyError(e.status, e.message);
    else if (e.type === "done") {
      [reply.stop, reply.usage, done] = [e.stop, e.usage, true];
    }
  }
  if (!done) throw new ProxyError(502, "Provider failed.");
  if (reasoning) reply.content.push({ type: "reasoning", text: reasoning, raw: null });
  if (text) reply.content.push({ type: "text", text });
  for (const c of calls) if (c) reply.content.push({ type: "tool_call", id: c.id, name: c.name, args: parseJsonArgs(c.json) });
  return reply;
}

export const reasoningOf = (blocks: Block[]) =>
  blocks.map((b) => (b.type === "reasoning" ? b.text : "")).join("");
export const callsOf = (blocks: Block[]) =>
  blocks.filter((b) => b.type === "tool_call") as Extract<Block, { type: "tool_call" }>[];
