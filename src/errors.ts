import type { Format } from "./types";

export class ProxyError extends Error {
  constructor(
    public status: number,
    message: string,
    public headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

const TABLE: Record<number, { oaType: string; oaCode: string | null; claude: string }> = {
  400: { oaType: "invalid_request_error", oaCode: null, claude: "invalid_request_error" },
  401: { oaType: "invalid_request_error", oaCode: "invalid_api_key", claude: "authentication_error" },
  404: { oaType: "invalid_request_error", oaCode: "model_not_found", claude: "not_found_error" },
  413: { oaType: "invalid_request_error", oaCode: null, claude: "request_too_large" },
  429: { oaType: "rate_limit_error", oaCode: "rate_limit_exceeded", claude: "rate_limit_error" },
  502: { oaType: "server_error", oaCode: null, claude: "api_error" },
  503: { oaType: "server_error", oaCode: null, claude: "overloaded_error" },
  504: { oaType: "server_error", oaCode: null, claude: "timeout_error" },
};
const row = (status: number) => TABLE[status] ?? (status < 500 ? TABLE[400]! : TABLE[502]!);

export const clientStatus = (format: Format, status: number) =>
  format === "claude" && status === 503 ? 529 : status;

export function errorBody(format: Format, status: number, message: string, requestId: string): unknown {
  const r = row(status);
  switch (format) {
    case "openai":
      return { error: { message, type: r.oaType, param: null, code: r.oaCode } };
    case "claude":
      return { type: "error", error: { type: r.claude, message }, request_id: requestId };
    case "openrouter":
      return { error: { code: status, message } };
    case "ollama":
      return { error: message.charAt(0).toLowerCase() + message.slice(1).replace(/\.$/, "") };
  }
}

export const claudeErrorType = (status: number) => row(status).claude;
export const openaiErrorType = (status: number) => row(status);

export function errorResponse(
  format: Format,
  status: number,
  message: string,
  requestId: string,
  headers: Record<string, string> = {},
): Response {
  return Response.json(errorBody(format, status, message, requestId), {
    status: clientStatus(format, status),
    headers,
  });
}
