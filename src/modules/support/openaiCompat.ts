import { config } from "../../config.js";
import type { AuthUser } from "../../lib/auth.js";
import { runTool, TOOL_DEFS } from "./tools.js";

/**
 * Support assistant over any OpenAI-compatible chat-completions API.
 * Used for OpenRouter and for Google Gemini (AI Studio key, OpenAI
 * compatibility endpoint). Same tool loop as the Anthropic path, translated:
 * tools -> {type:"function"}, tool results -> {role:"tool"} messages.
 * Same tools, same user scoping; the caller applies the grounding check.
 */

export interface CompatProvider {
  name: "openrouter" | "gemini";
  baseUrl: string;
  /** one or more keys; requests rotate round robin, and a rate-limited key hands over to the next */
  apiKeys: string[];
  model: string;
  /** tried in order if the current model is overloaded, failing or slow */
  fallbackModels?: string[];
  headers?: Record<string, string>;
  /** Gemini's function schemas accept only a subset of JSON Schema. */
  strictSchemaSubset?: boolean;
}

export function openrouterProvider(): CompatProvider {
  return {
    name: "openrouter",
    baseUrl: config.openrouterBaseUrl,
    apiKeys: [config.openrouterApiKey].filter(Boolean),
    model: config.openrouterModel,
    headers: { "HTTP-Referer": config.openrouterReferer, "X-Title": "Tomato Live Support" },
  };
}

export function geminiProvider(): CompatProvider {
  return {
    name: "gemini",
    baseUrl: config.geminiBaseUrl,
    apiKeys: config.geminiApiKeys,
    model: config.geminiModel,
    fallbackModels: config.geminiFallbackModels,
    strictSchemaSubset: true,
  };
}

interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}
type Msg =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export class ProviderError extends Error {
  constructor(
    public provider: string,
    public status: number | string,
    message: string,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

const KNOWN_TOOLS = new Set(TOOL_DEFS.map((t) => t.name));

function toolsFor(p: CompatProvider) {
  return TOOL_DEFS.map((t) => {
    const fn: { name: string; description: string; parameters?: unknown } = { name: t.name, description: t.description };
    const props = (t.input_schema as any).properties ?? {};
    if (!p.strictSchemaSubset) fn.parameters = t.input_schema;
    else if (Object.keys(props).length) {
      // drop additionalProperties (not in Gemini's schema subset)
      const { additionalProperties: _drop, ...rest } = t.input_schema as any;
      fn.parameters = rest;
    } // no-arg tools: omit parameters entirely (empty OBJECT schemas are rejected)
    return { type: "function" as const, function: fn };
  });
}

const RETRYABLE = new Set([408, 429, 500, 502, 503, 504]);
/** Errors that are about the key itself (invalid, no permission, quota) -> try the next key. */
const isKeyProblem = (e: ProviderError) =>
  [401, 403, 429].includes(Number(e.status)) || String(e.status) === "RESOURCE_EXHAUSTED" || /api key|quota|permission/i.test(e.message);

/** Round-robin cursor per provider: each new request starts on the next key. */
const cursor = new Map<string, number>();
export function keyOrder(p: CompatProvider): number[] {
  const n = p.apiKeys.length;
  const start = (cursor.get(p.name) ?? 0) % Math.max(n, 1);
  cursor.set(p.name, start + 1);
  return Array.from({ length: n }, (_, i) => (start + i) % n);
}

/**
 * One completion. Keys rotate round robin across requests. Within a request,
 * a key that is rate-limited / invalid hands over to the next key; a model
 * that is overloaded (503), erroring (5xx) or slower than AI_REQUEST_TIMEOUT_MS
 * is retried on the next key and then on each fallback model.
 * The model + key that answered are kept for the rest of this conversation.
 */
async function complete(p: CompatProvider, state: { model: string; key?: number }, messages: Msg[]) {
  if (!p.apiKeys.length) throw new ProviderError(p.name, 401, "no API key configured");
  const models = [state.model, ...(p.fallbackModels ?? []).filter((m) => m !== state.model)];
  const keys = state.key !== undefined ? [state.key, ...keyOrder(p).filter((k) => k !== state.key)] : keyOrder(p);
  let last: unknown;
  for (const model of models) {
    for (const k of keys) {
      try {
        const out = await completeOnce(p, model, p.apiKeys[k], messages, AbortSignal.timeout(config.aiRequestTimeoutMs));
        state.model = model;
        state.key = k;
        return { ...out, keyIndex: k };
      } catch (e: any) {
        last = e;
        const timeout = e?.name === "TimeoutError" || e?.name === "AbortError";
        if (e instanceof ProviderError && isKeyProblem(e)) continue; // next key, same model
        if (timeout || (e instanceof ProviderError && RETRYABLE.has(Number(e.status)))) continue; // overloaded: next key, then next model
        throw e;
      }
    }
  }
  if ((last as any)?.name === "TimeoutError") throw new ProviderError(p.name, 504, `no answer within ${config.aiRequestTimeoutMs} ms from ${models.join(", ")}`);
  throw last;
}

async function completeOnce(p: CompatProvider, model: string, apiKey: string, messages: Msg[], signal: AbortSignal) {
  const res = await fetch(`${p.baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    signal,
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}`, ...(p.headers ?? {}) },
    body: JSON.stringify({ model, max_tokens: 2000, tools: toolsFor(p), tool_choice: "auto", messages }),
  });
  const text = await res.text();
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    throw new ProviderError(p.name, res.status, `non-JSON response (HTTP ${res.status})`);
  }
  if (Array.isArray(data)) data = data[0]; // Google sometimes wraps errors in an array
  if (!res.ok || data?.error) {
    const e = data?.error ?? {};
    throw new ProviderError(p.name, e.code ?? res.status, e.message ?? `HTTP ${res.status}`);
  }
  const choice = data?.choices?.[0];
  if (!choice?.message) throw new ProviderError(p.name, 502, "response has no choices");
  return { message: choice.message as { content: string | null; tool_calls?: ToolCall[] }, model: (data.model as string) || model };
}

export async function askCompat(p: CompatProvider, user: AuthUser, system: string, question: string, orderId: string | null) {
  const tool_calls: { name: string; input: unknown }[] = [];
  const messages: Msg[] = [
    { role: "system", content: system },
    { role: "user", content: orderId ? `Order id: ${orderId}\nQuestion: ${question}` : question },
  ];
  const state: { model: string; key?: number } = { model: p.model };
  {
    for (let i = 0; i < 6; i++) {
      const { message, model, keyIndex } = await complete(p, state, messages);
      const calls = (message.tool_calls ?? []).map((c, idx) => ({ ...c, id: c.id || `call_${i}_${idx}`, type: "function" as const }));
      messages.push({ role: "assistant", content: message.content ?? null, ...(calls.length ? { tool_calls: calls } : {}) });
      if (!calls.length) {
        const text = (message.content ?? "").trim();
        if (!text) throw new ProviderError(p.name, 502, "empty answer");
        return { answer: text, engine: `${p.name}:${model}${p.apiKeys.length > 1 ? ` (key ${keyIndex + 1}/${p.apiKeys.length})` : ""}`, tool_calls };
      }
      // run every call and answer each one (errors included) so the model can recover
      const results = await Promise.all(
        calls.map(async (c) => {
          let input: unknown;
          let out: unknown;
          try {
            input = c.function.arguments ? JSON.parse(c.function.arguments) : {};
            if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("arguments must be a JSON object");
          } catch (e: any) {
            out = { error: `INVALID_ARGUMENTS: ${e.message}` };
          }
          if (!out) {
            if (!KNOWN_TOOLS.has(c.function.name)) out = { error: `unknown tool ${c.function.name}` };
            else {
              tool_calls.push({ name: c.function.name, input });
              out = await runTool(user, c.function.name, input).catch((e) => ({ error: String(e?.message ?? e) }));
            }
          }
          return { role: "tool" as const, tool_call_id: c.id, content: JSON.stringify(out) };
        }),
      );
      messages.push(...results);
    }
    throw new ProviderError(p.name, 508, "tool loop limit");
  }
}
