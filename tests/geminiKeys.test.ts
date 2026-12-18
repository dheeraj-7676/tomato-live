import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/** Several Gemini keys: round robin across requests, failover when one key is rate-limited. */
const authSeen: string[] = [];
let limitedKey: string | null = null;
const fake = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const b = JSON.parse(body);
    const auth = String(req.headers.authorization);
    authSeen.push(auth);
    res.setHeader("content-type", "application/json");
    if (limitedKey && auth === `Bearer ${limitedKey}`) {
      res.statusCode = 429;
      return res.end(JSON.stringify([{ error: { code: 429, message: "Resource has been exhausted (e.g. check quota).", status: "RESOURCE_EXHAUSTED" } }]));
    }
    res.end(JSON.stringify({ model: b.model, choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Your order is being handled." } }] }));
  });
});

let h: typeof import("./helpers.js");
let app: Awaited<ReturnType<typeof import("./helpers.js")["setupApp"]>>;
let ask: (q: string) => Promise<any>;

beforeAll(async () => {
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", () => r()));
  process.env.AI_ENABLED = "true";
  process.env.AI_PROVIDER = "gemini";
  process.env.GEMINI_API_KEY = "key-A";
  process.env.GEMINI_API_KEY_2 = "key-B";
  process.env.GEMINI_MODEL = "gemini-3.5-flash-lite";
  process.env.GEMINI_FALLBACK_MODELS = "";
  process.env.GEMINI_BASE_URL = `http://127.0.0.1:${(fake.address() as AddressInfo).port}/v1beta/openai`;
  h = await import("./helpers.js");
  app = await h.setupApp();
  const A = await h.actors(app, { restaurants: 1, customers: 1 });
  const o = await h.placeOrder(app, A.customers[0].token, A.restaurants[0].id);
  ask = async (q) => (await h.call(app, "POST", "/api/support/ask", A.customers[0].token, { question: q, order_id: o.id })).body;
});
afterAll(async () => {
  await h.teardown(app);
  fake.close();
});

describe("Gemini key round robin", () => {
  it("alternates keys across requests", async () => {
    authSeen.length = 0;
    const a = await ask("where is my order?");
    const b = await ask("where is my order?");
    const c = await ask("where is my order?");
    expect(authSeen).toEqual(["Bearer key-A", "Bearer key-B", "Bearer key-A"]);
    expect([a.engine, b.engine, c.engine]).toEqual([
      "gemini:gemini-3.5-flash-lite (key 1/2)",
      "gemini:gemini-3.5-flash-lite (key 2/2)",
      "gemini:gemini-3.5-flash-lite (key 1/2)",
    ]);
  });

  it("hands a rate-limited key's request to the other key", async () => {
    limitedKey = "key-B";
    authSeen.length = 0;
    const r = await ask("where is my order?"); // would start on key-B (next in rotation)
    limitedKey = null;
    expect(authSeen).toEqual(["Bearer key-B", "Bearer key-A"]);
    expect(r.engine).toBe("gemini:gemini-3.5-flash-lite (key 1/2)");
    expect(r.answer).toBe("Your order is being handled.");
  });
});
