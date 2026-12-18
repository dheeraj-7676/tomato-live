import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/** Gemini (AI Studio key) through its OpenAI-compatible endpoint, against a local fake. */
const seen: any[] = [];
let busy = false; // when true the main model answers 503 like an overloaded Gemini model
const fake = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const b = JSON.parse(body);
    seen.push({ auth: req.headers.authorization, url: req.url, body: b });
    res.setHeader("content-type", "application/json");
    if (busy && b.model === "gemini-3.8-flash") {
      res.statusCode = 503;
      return res.end(JSON.stringify([{ error: { code: 503, message: "This model is currently experiencing high demand.", status: "UNAVAILABLE" } }]));
    }
    const toolMsg = b.messages.find((m: any) => m.role === "tool");
    if (!toolMsg) {
      const orderId = /Order id: (\S+)/.exec(b.messages.find((m: any) => m.role === "user").content)?.[1];
      // Gemini may return tool calls without ids
      return res.end(JSON.stringify({ model: b.model, choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{ id: "", type: "function", function: { name: "get_order_status", arguments: JSON.stringify({ order_id: orderId }) } }] } }] }));
    }
    const status = JSON.parse(toolMsg.content).status;
    res.end(JSON.stringify({ model: b.model, choices: [{ finish_reason: "stop", message: { role: "assistant", content: `Your order is ${status.toLowerCase()}.` } }] }));
  });
});

let h: typeof import("./helpers.js");
let app: Awaited<ReturnType<typeof import("./helpers.js")["setupApp"]>>;

beforeAll(async () => {
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", () => r()));
  process.env.AI_ENABLED = "true";
  process.env.AI_PROVIDER = "auto";
  process.env.GEMINI_API_KEY = "AIza-test";
  process.env.GEMINI_MODEL = "gemini-3.8-flash";
  process.env.GEMINI_FALLBACK_MODELS = "gemini-3.5-flash-lite";
  process.env.GEMINI_BASE_URL = `http://127.0.0.1:${(fake.address() as AddressInfo).port}/v1beta/openai`;
  delete process.env.ANTHROPIC_API_KEY;
  h = await import("./helpers.js");
  app = await h.setupApp();
});
afterAll(async () => {
  await h.teardown(app);
  fake.close();
});

describe("support assistant via Gemini", () => {
  it("is picked automatically from GEMINI_API_KEY and answers from real data", async () => {
    const A = await h.actors(app, { restaurants: 1, customers: 1 });
    const o = await h.placeOrder(app, A.customers[0].token, A.restaurants[0].id);
    const r = await h.call(app, "POST", "/api/support/ask", A.customers[0].token, { question: "where is my order?", order_id: o.id });
    expect(r.status).toBe(200);
    expect(r.body.engine).toBe("gemini:gemini-3.8-flash");
    expect(r.body.answer).toBe("Your order is placed.");
    expect(r.body.tool_calls.map((t: any) => t.name)).toEqual(["get_order_status"]);
    expect(seen[0].url).toBe("/v1beta/openai/chat/completions");
    expect(seen[0].auth).toBe("Bearer AIza-test");
    expect(seen[0].body.model).toBe("gemini-3.8-flash");
  });

  it("sends only Gemini-safe function schemas and pairs id-less tool calls", () => {
    const tools = seen[0].body.tools;
    expect(JSON.stringify(tools)).not.toContain("additionalProperties");
    expect(tools.find((t: any) => t.function.name === "list_my_recent_orders").function.parameters).toBeUndefined();
    expect(tools.find((t: any) => t.function.name === "get_order_status").function.parameters.required).toEqual(["order_id"]);
    const second = seen[1].body.messages;
    const callId = second.find((m: any) => m.role === "assistant").tool_calls[0].id;
    expect(callId).toBeTruthy();
    expect(second.find((m: any) => m.role === "tool").tool_call_id).toBe(callId);
  });

  it("falls back to the next model when the main one is overloaded (503)", async () => {
    busy = true;
    const A = await h.actors(app, { restaurants: 1, customers: 1 });
    const o = await h.placeOrder(app, A.customers[0].token, A.restaurants[0].id);
    const r = await h.call(app, "POST", "/api/support/ask", A.customers[0].token, { question: "where is my order?", order_id: o.id });
    busy = false;
    expect(r.body.engine).toBe("gemini:gemini-3.5-flash-lite");
    expect(r.body.answer).toBe("Your order is placed.");
  });
});
