export type Block =
  | { type: "text"; text: string }
  | { type: "image"; url?: string; base64?: string; mediaType?: string }
  | { type: "document"; url?: string; base64?: string; name?: string }
  | { type: "reasoning"; text: string; raw: unknown }
  | { type: "tool_call"; id: string; name: string; args: Record<string, unknown> }
  | { type: "tool_result"; callId: string; content: Block[]; isError: boolean };

export type Hosted = "web" | "code";

export type Effort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface Message {
  role: "system" | "user" | "assistant";
  content: Block[];
}

export interface Tool {
  name: string;
  description: string;
  schema: object;
  strict: boolean;
}

export interface ChatRequest {
  model: string;
  system: string;
  messages: Message[];
  tools: Tool[];
  toolChoice: "auto" | "none" | "required" | { name: string };
  parallelTools: boolean;
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  stop: string[];
  effort?: Effort;
  output?: { type: "json" } | { type: "json_schema"; name: string; schema: object };
  /** Provider-run tools the client asked for: web search and a code sandbox. */
  hosted?: Hosted[];
  stream: boolean;
}

export interface Usage {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
}

export type StopReason = "end" | "stop_string" | "length" | "tool_call" | "filtered";

export interface ChatReply {
  id: string;
  model: string;
  content: Block[];
  stop: StopReason;
  usage: Usage;
}

export type StreamEvent =
  | { type: "start"; id: string; model: string }
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "reasoning_done"; raw: unknown }
  | { type: "tool_start"; index: number; id: string; name: string }
  | { type: "tool_args"; index: number; json: string }
  | { type: "tool_done"; index: number }
  | { type: "done"; stop: StopReason; usage: Usage }
  | { type: "error"; status: number; message: string };

export type Format = "openai" | "claude" | "openrouter" | "ollama";

export interface Parsed {
  req: ChatRequest;
  dropped: string[];
}

export interface StreamWriter {
  contentType: string;

  preamble?: string;
  event(e: StreamEvent): string;

  ping(): string;
}

export const emptyUsage = (): Usage => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 });

export const textOf = (blocks: Block[]): string =>
  blocks.map((b) => (b.type === "text" ? b.text : "")).join("");
