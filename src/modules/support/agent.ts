import Anthropic from "@anthropic-ai/sdk";
import { config } from "../../config.js";
import type { AuthUser } from "../../lib/auth.js";
import { DELAY_REASONS, type DelayClassification } from "./delays.js";
import { askCompat, geminiProvider, openrouterProvider } from "./openaiCompat.js";
import { runTool, TOOL_DEFS } from "./tools.js";

export type Intent = "where_is_my_order" | "why_is_it_late" | "other";

export interface SupportAnswer {
  answer: string;
  intent: Intent;
  order_id: string | null;
  engine: string;
  facts: Record<string, unknown> | null;
  tool_calls: { name: string; input: unknown }[];
  grounding_check: "passed" | "replaced_ungrounded_answer" | "not_applicable";
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export function detectIntent(q: string): Intent {
  const s = q.toLowerCase();
  if (/\b(late|delay|delayed|taking (so )?long|slow|why|stuck|still not|hasn'?t arrived|not arrived)\b/.test(s)) return "why_is_it_late";
  if (/\b(where|track|status|eta|when|arriv|how long|rider|reach)\b/.test(s)) return "where_is_my_order";
  return "other";
}

const STATUS_TEXT: Record<string, string> = {
  PLACED: "has been placed and is waiting for payment confirmation",
  ACCEPTED: "has been accepted by the restaurant and is being prepared",
  READY: "is ready at the restaurant",
  PICKED_UP: "has been picked up and is on the way to you",
  DELIVERED: "has been delivered",
  CANCELLED: "was cancelled",
};

const SYSTEM = `You are Tomato's customer support assistant for food delivery orders.
Rules:
- Answer ONLY from data returned by your tools. Before stating any order status, ETA, rider position or delay reason, call the relevant tool.
- Never invent or guess a status, time, rider detail or reason. If a tool returns an error or a value is null, say you don't have that information.
- For "where is my order?": call get_order_status and get_live_tracking.
- For "why is it late?": call classify_delay (and get_order_status). Explain the primary reason in plain words; if it is ON_TIME, say the order is not late.
- If no order id is given, call list_my_recent_orders and use the most recent active order, or ask which order they mean.
- Times: convert ISO timestamps into relative phrases like "in about 12 minutes". Do not print raw UUIDs or ISO strings.
- Reply in 2-4 short, friendly sentences. No markdown.`;

function hasAnthropicCredentials(): boolean {
  return !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_PROFILE);
}

export type Provider = "anthropic" | "openrouter" | "gemini" | "rules";

/**
 * AI_PROVIDER=auto (default) picks the first provider with a key:
 * Anthropic, then Gemini (GEMINI_API_KEY), then OpenRouter, else the rules engine.
 */
export function activeProvider(): Provider {
  if (!config.aiEnabled) return "rules";
  const p = config.aiProvider;
  if (p === "anthropic") return hasAnthropicCredentials() ? "anthropic" : "rules";
  if (p === "openrouter") return config.openrouterApiKey ? "openrouter" : "rules";
  if (p === "gemini") return config.geminiApiKeys.length ? "gemini" : "rules";
  if (p === "rules") return "rules";
  if (hasAnthropicCredentials()) return "anthropic";
  if (config.geminiApiKeys.length) return "gemini";
  if (config.openrouterApiKey) return "openrouter";
  return "rules";
}

let client: Anthropic | null = null;
function getClient(): Anthropic {
  if (!client) client = new Anthropic({ maxRetries: 2, timeout: 45_000 });
  return client;
}

/** Answer a support question with tool calls over real order data. */
export async function ask(user: AuthUser, question: string, orderIdIn?: string): Promise<SupportAnswer> {
  const intent = detectIntent(question);
  const orderId = orderIdIn ?? question.match(UUID_RE)?.[0] ?? null;
  const facts = orderId ? await collectFacts(user, orderId) : null;

  const provider = activeProvider();
  if (provider !== "rules") {
    try {
      const out =
        provider === "anthropic"
          ? await askClaude(user, question, orderId)
          : await askCompat(provider === "gemini" ? geminiProvider() : openrouterProvider(), user, SYSTEM, question, orderId);
      const check = groundingCheck(out.answer, facts);
      if (check === "passed") return { ...out, intent, order_id: orderId, facts, grounding_check: "passed" };
      const fallback = await ruleAnswer(user, intent, orderId, facts);
      return { ...fallback, tool_calls: [...out.tool_calls, ...fallback.tool_calls], grounding_check: "replaced_ungrounded_answer" };
    } catch (e: any) {
      // fall through to the deterministic engine; never fail the customer
      const fb = await ruleAnswer(user, intent, orderId, facts);
      return { ...fb, engine: `rules (${provider} unavailable: ${e?.name ?? "error"}${e?.message ? ` - ${String(e.message).slice(0, 120)}` : ""})` };
    }
  }
  return ruleAnswer(user, intent, orderId, facts);
}

async function collectFacts(user: AuthUser, orderId: string) {
  const status = (await runTool(user, "get_order_status", { order_id: orderId })) as any;
  if (status?.error) return { error: status.error };
  const tracking = (await runTool(user, "get_live_tracking", { order_id: orderId })) as any;
  return {
    status: status.status,
    payment_status: status.payment_status,
    rider_assigned: status.rider_assigned,
    eta_minutes: tracking.eta_minutes,
    phase: tracking.phase,
    last_ping_age_seconds: tracking.last_ping_age_seconds,
  };
}

/**
 * Post-check: the model may not claim a terminal status the data doesn't show.
 * (Belt and braces on top of the system prompt and tool-only data access.)
 */
export function groundingCheck(answer: string, facts: Record<string, unknown> | null): "passed" | "failed" {
  if (!facts || facts.error) return "passed";
  const s = answer.toLowerCase();
  const neg = /(not|n't|yet|once|until|when|before|after|being|get|gets|will|soon|should|would|to|can|could|may|might|expected)\s+(\w+\s+)?$/;
  const claims = (word: RegExp) => {
    for (const m of s.matchAll(word)) {
      const before = s.slice(Math.max(0, (m.index ?? 0) - 25), m.index);
      if (!neg.test(before)) return true;
    }
    return false;
  };
  if (facts.status !== "DELIVERED" && claims(/\bdelivered\b/g)) return "failed";
  if (facts.status !== "CANCELLED" && claims(/\bcancell?ed\b/g)) return "failed";
  return "passed";
}

async function askClaude(user: AuthUser, question: string, orderId: string | null) {
  const c = getClient();
  const tool_calls: { name: string; input: unknown }[] = [];
  const messages: Anthropic.Beta.BetaMessageParam[] = [
    { role: "user", content: orderId ? `Order id: ${orderId}\nQuestion: ${question}` : question },
  ];
  for (let i = 0; i < 6; i++) {
    const res = await c.beta.messages.create({
      model: config.anthropicModel,
      max_tokens: 2000,
      system: SYSTEM,
      thinking: { type: "adaptive" },
      output_config: { effort: "low" },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      tools: TOOL_DEFS.map((t) => ({ ...t, strict: true })) as Anthropic.Beta.BetaTool[],
      messages,
    });
    if (res.stop_reason === "refusal") throw new Error("refusal");
    messages.push({ role: "assistant", content: res.content as any });
    const uses = res.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
    if (res.stop_reason !== "tool_use" || !uses.length) {
      const text = res.content
        .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
        .map((b) => b.text)
        .join(" ")
        .trim();
      if (!text) throw new Error("empty answer");
      return { answer: text, engine: `claude:${res.model}`, tool_calls };
    }
    const results: Anthropic.Beta.BetaToolResultBlockParam[] = await Promise.all(
      uses.map(async (u) => {
        tool_calls.push({ name: u.name, input: u.input });
        const out = await runTool(user, u.name, u.input).catch((e) => ({ error: String(e?.message ?? e) }));
        return {
          type: "tool_result" as const,
          tool_use_id: u.id,
          content: JSON.stringify(out),
          is_error: !!(out as any)?.error,
        };
      }),
    );
    messages.push({ role: "user", content: results });
  }
  throw new Error("tool loop limit");
}

/** Deterministic engine: same tools, templated answer. Used without an API key and as fallback. */
async function ruleAnswer(user: AuthUser, intent: Intent, orderIdIn: string | null, factsIn: Record<string, unknown> | null): Promise<SupportAnswer> {
  const tool_calls: { name: string; input: unknown }[] = [];
  const call = async (name: string, input: any) => {
    tool_calls.push({ name, input });
    return (await runTool(user, name, input)) as any;
  };
  let orderId = orderIdIn;
  if (!orderId) {
    const list = await call("list_my_recent_orders", {});
    const active = list.orders?.find((o: any) => !["DELIVERED", "CANCELLED"].includes(o.status)) ?? list.orders?.[0];
    if (!active) {
      return { answer: "I couldn't find any orders on your account.", intent, order_id: null, engine: "rules", facts: null, tool_calls, grounding_check: "not_applicable" };
    }
    orderId = active.id as string;
  }
  const st = await call("get_order_status", { order_id: orderId });
  if (st.error) {
    return { answer: "I couldn't find that order on your account. Please check the order id.", intent, order_id: orderId, engine: "rules", facts: null, tool_calls, grounding_check: "not_applicable" };
  }
  const tr = await call("get_live_tracking", { order_id: orderId });
  const facts = factsIn && !factsIn.error ? factsIn : { status: st.status, eta_minutes: tr.eta_minutes, phase: tr.phase };
  const parts: string[] = [`Your order from ${st.restaurant} ${STATUS_TEXT[st.status] ?? `is ${st.status}`}.`];

  if (intent === "why_is_it_late") {
    const d = (await call("classify_delay", { order_id: orderId })) as DelayClassification;
    (facts as any).delay_reason = d.primary_reason;
    if (st.status === "DELIVERED" || st.status === "CANCELLED") {
      if (d.is_late) parts.push(`It arrived about ${d.minutes_late} minutes later than promised, mainly because: ${DELAY_REASONS[d.primary_reason].toLowerCase()}.`);
    } else if (d.primary_reason === "ON_TIME") {
      parts.push("It is not running late right now.");
    } else {
      parts.push(d.is_late ? `It is running about ${d.minutes_late} minutes behind.` : "It is at risk of running late.");
      parts.push(`Reason: ${DELAY_REASONS[d.primary_reason].toLowerCase()}.`);
    }
  }
  if (!["DELIVERED", "CANCELLED"].includes(st.status)) {
    if (tr.rider_assigned && tr.last_ping_age_seconds !== null && tr.last_ping_age_seconds > 60) {
      parts.push("We haven't received a location update from your rider in the last minute.");
    } else if (st.status === "READY" && !tr.rider_assigned) {
      parts.push("We're assigning a delivery partner now.");
    } else if (tr.rider_assigned && tr.distance_remaining_km !== null) {
      parts.push(`Your rider is about ${tr.distance_remaining_km} km away from you.`);
    }
    if (tr.eta_minutes !== null) parts.push(`Estimated arrival: in about ${Math.max(1, tr.eta_minutes)} minutes.`);
  }
  return { answer: parts.join(" "), intent, order_id: orderId, engine: "rules", facts, tool_calls, grounding_check: "passed" };
}
