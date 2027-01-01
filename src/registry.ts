import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { config } from "./config";
import { ProxyError } from "./errors";
import type { Effort } from "./types";

export interface Model {
  id: string;
  aliases: string[];
  upstream: string;
  upstream_model: string;
  display_name: string;
  created: number;
  context_length: number | null;
  max_output_tokens: number | null;
  capabilities: string[];
  sampling: boolean;
  efforts: string[];
}

export const models: Model[] = JSON.parse(readFileSync(config.modelsFile, "utf8"));

const byName = new Map<string, Model>();
for (const m of models) for (const n of m.aliases) byName.set(n, m);
for (const m of models) byName.set(m.id, m);

export function findModel(name: unknown, ollama = false): Model {
  if (typeof name !== "string" || !name) throw new ProxyError(400, "Missing 'model'.");
  let m = byName.get(name);
  if (!m && ollama) {
    m = byName.get(name.endsWith(":latest") ? name.slice(0, -":latest".length) : name + ":latest");
  }
  if (!m) throw new ProxyError(404, `Model '${name}' not found.`);
  return m;
}

const EFFORT_ORDER: Effort[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

export function closestEffort(model: Model, want: Effort | undefined): string | undefined {
  if (!want || model.efforts.length === 0) return undefined;
  const at = EFFORT_ORDER.indexOf(want);
  let best: string | undefined;
  let bestGap = Infinity;
  for (const e of model.efforts) {
    const gap = Math.abs(EFFORT_ORDER.indexOf(e as Effort) - at);
    if (gap < bestGap) [best, bestGap] = [e, gap];
  }
  return best;
}

const iso = (unix: number) => new Date(unix * 1000).toISOString().replace(".000Z", "Z");
const owner = (m: Model) => m.id.split("/")[0]!;
const family = (m: Model) => (m.upstream_model.match(/^[a-z]+/)?.[0] ?? owner(m));

export const openaiModel = (m: Model) => ({
  id: m.id,
  object: "model",
  created: m.created,
  owned_by: owner(m),
  type: "model",
  display_name: m.display_name,
  created_at: iso(m.created),
  lifecycle: "active",
});

export const openaiList = () => ({
  object: "list",
  data: models.map(openaiModel),
  has_more: false,
  first_id: models[0]?.id ?? null,
  last_id: models.at(-1)?.id ?? null,
});

export const openrouterList = () => ({
  data: models.map((m) => {
    const vision = m.capabilities.includes("vision");
    const supported = ["max_tokens", "stop"];
    if (m.sampling) supported.push("temperature", "top_p");
    if (m.capabilities.includes("tools")) supported.push("tools", "tool_choice");
    if (m.efforts.length) supported.push("reasoning");
    return {
      id: m.id,
      canonical_slug: m.id,
      name: m.display_name,
      description: "",
      created: m.created,
      context_length: m.context_length,
      architecture: {
        modality: vision ? "text+image->text" : "text->text",
        input_modalities: vision ? ["text", "image", "file"] : ["text"],
        output_modalities: ["text"],
      },
      pricing: { prompt: "0", completion: "0" },
      top_provider: {
        is_moderated: false,
        context_length: m.context_length,
        max_completion_tokens: m.max_output_tokens,
      },
      supported_parameters: supported,
      default_parameters: null,
      per_request_limits: null,
      supported_voices: null,
      endpoints: ["/v1/chat/completions"],
      links: { details: `/api/v1/models/${m.id}/endpoints` },
    };
  }),
  links: { next: null },
  total_count: models.length,
});

const details = (m: Model) => ({
  parent_model: "",
  format: "proxy",
  family: family(m),
  families: [family(m)],
  parameter_size: "",
  quantization_level: "",
});

export const ollamaTags = () => ({
  models: models.map((m) => ({
    name: m.id,
    model: m.id,
    modified_at: iso(m.created),
    size: 0,
    digest: createHash("sha256").update(m.id).digest("hex"),
    details: details(m),
  })),
});

export function ollamaShow(m: Model) {
  const arch = family(m);
  const info: Record<string, unknown> = { "general.architecture": arch };
  if (m.context_length != null) info[`${arch}.context_length`] = m.context_length;
  return {
    details: details(m),
    model_info: info,
    capabilities: m.capabilities,
    modified_at: iso(m.created),
  };
}
