import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Exercises the OpenRouter tool-calling loop against a local fake of the
 * OpenRouter chat-completions API (no real key or network needed).
 */
const seen: any[] = [];
let mode: "ok" | "lie" | "fail" = "ok";
const fake = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const b = JSON.parse(body);
    seen.push({ auth: req.headers.authorization, url: req.url, body: b });
    res.setHeader("content-type", "application/json");
    if (mode === "fail") {
      res.statusCode = 401;
      return res.end(JSON.stringify({ error: { code: 401, message: "No auth credentials found" } }));
    }
    const hasToolResult = b.messages.some((m: any) => m.role === "tool");
    if (!hasToolResult) {
      const orderId = /Order id: (\S+)/.exec(b.messages.find((m: any) => m.role === "user").content)?.[1];
      return res.end(
        JSON.stringify({
          model: b.model,
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  { id: "call_1", type: "function", function: { name: "get_order_status", arguments: JSON.stringify({ order_id: orderId }) } },
                  { id: "call_2", type: "function", function: { name: "get_live_tracking", arguments: "{not json" } },
                ],
              },
            },
          ],
        }),
      );
    }
    const status = JSON.parse(b.messages.find((m: any) => m.role === "tool" && m.tool_call_id === "call_1").content).status;
    const text = mode === "lie" ? "Good news, your order has been delivered." : `Your order is currently ${status.toLowerCase()}.`;
    res.end(JSON.stringify({ model: b.model, choices: [{ finish_reason: "stop", message: { role: "assistant", content: text } }] }));
  });
});

let h: typeof import("./helpers.js");
let app: Awaited<ReturnType<typeof import("./helpers.js")["setupApp"]>>;

beforeAll(async () => {
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", () => r()));
  process.env.AI_ENABLED = "true";
  process.env.AI_PROVIDER = "openrouter";
  process.env.OPENROUTER_API_KEY = "sk-or-test";
  process.env.OPENROUTER_MODEL = "anthropic/claude-opus-5.5";
  process.env.OPENROUTER_BASE_URL = `http://127.0.0.1:${(fake.address() as AddressInfo).port}/api/v1`;
  delete process.env.ANTHROPIC_API_KEY;
  h = await import("./helpers.js"); // config is read now, with the env above
  app = await h.setupApp();
});
afterAll(async () => {
  await h.teardown(app);
  fake.close();
});

describe("support assistant via OpenRouter", () => {
  it("runs the tool loop and answers from real data", async () => {
    mode = "ok";
    const A = await h.actors(app, { restaurants: 1, customers: 1 });
    const o = await h.placeOrder(app, A.customers[0].token, A.restaurants[0].id);
    seen.length = 0;
    const r = await h.call(app, "POST", "/api/support/ask", A.customers[0].token, { question: "where is my order?", order_id: o.id });
    expect(r.status).toBe(200);
    expect(r.body.engine).toBe("openrouter:anthropic/claude-opus-5.5");
    expect(r.body.answer).toBe("Your order is currently placed.");
    expect(r.body.grounding_check).toBe("passed");
    expect(r.body.tool_calls.map((t: any) => t.name)).toEqual(["get_order_status"]); // bad-JSON call was answered with an error, not run
    // request shape sent to OpenRouter
    expect(seen[0].url).toBe("/api/v1/chat/completions");
    expect(seen[0].auth).toBe("Bearer sk-or-test");
    expect(seen[0].body.tools[0]).toMatchObject({ type: "function", function: { name: "get_order_status" } });
    const toolMsgs = seen[1].body.messages.filter((m: any) => m.role === "tool");
    expect(toolMsgs).toHaveLength(2);
    expect(JSON.parse(toolMsgs[1].content).error).toMatch(/INVALID_ARGUMENTS/);
  });

  it("replaces an answer that invents a status", async () => {
    mode = "lie";
    const A = await h.actors(app, { restaurants: 1, customers: 1 });
    const o = await h.placeOrder(app, A.customers[0].token, A.restaurants[0].id);
    const r = await h.call(app, "POST", "/api/support/ask", A.customers[0].token, { question: "where is my order?", order_id: o.id });
    expect(r.body.grounding_check).toBe("replaced_ungrounded_answer");
    expect(r.body.answer).not.toMatch(/delivered/);
    expect(r.body.answer).toMatch(/waiting for payment/);
  });

  it("falls back to the rules engine when OpenRouter fails", async () => {
    mode = "fail";
    const A = await h.actors(app, { restaurants: 1, customers: 1 });
    const o = await h.placeOrder(app, A.customers[0].token, A.restaurants[0].id);
    const r = await h.call(app, "POST", "/api/support/ask", A.customers[0].token, { question: "where is my order?", order_id: o.id });
    expect(r.status).toBe(200);
    expect(r.body.engine).toMatch(/^rules \(openrouter unavailable: ProviderError - No auth credentials found\)/);
    expect(r.body.facts.status).toBe("PLACED");
  });
});
