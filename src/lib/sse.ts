import type { FastifyReply, FastifyRequest } from "fastify";

/**
 * Minimal Server-Sent Events channel on a hijacked Fastify reply.
 * Sends `retry:` so EventSource reconnects, and a comment heartbeat every 15 s
 * so proxies (ngrok, nginx) keep the connection open.
 */
export function openSse(req: FastifyRequest, reply: FastifyReply) {
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
    "Access-Control-Allow-Origin": "*",
  });
  res.write("retry: 3000\n\n");
  let closed = false;
  let seq = 0;
  const closers: (() => unknown)[] = [];
  const hb = setInterval(() => !closed && res.write(`: heartbeat ${Date.now()}\n\n`), 15_000);
  req.raw.on("close", () => {
    closed = true;
    clearInterval(hb);
    closers.forEach((f) => Promise.resolve(f()).catch(() => {}));
  });
  return {
    send(event: string, data: unknown) {
      if (closed) return;
      res.write(`id: ${++seq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    onClose(f: () => unknown) {
      closers.push(f);
    },
    get closed() {
      return closed;
    },
  };
}
