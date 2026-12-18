import type { Redis } from "ioredis";
import { subscriberConnection } from "../../redis.js";

type Listener = (message: string) => void;

/**
 * Realtime gateway: one Redis subscriber connection per process, ref-counted
 * channel subscriptions, many local listeners (SSE connections) per channel.
 * Any instance can publish; every instance with a subscribed client delivers.
 */
class Gateway {
  private sub: Redis | null = null;
  private listeners = new Map<string, Set<Listener>>();

  private conn(): Redis {
    if (!this.sub) {
      this.sub = subscriberConnection();
      this.sub.on("message", (channel: string, message: string) => {
        const set = this.listeners.get(channel);
        if (!set) return;
        for (const l of set) {
          try {
            l(message);
          } catch {
            /* a broken client must not affect others */
          }
        }
      });
    }
    return this.sub;
  }

  async subscribe(channel: string, l: Listener): Promise<() => Promise<void>> {
    let set = this.listeners.get(channel);
    if (!set) {
      set = new Set();
      this.listeners.set(channel, set);
      await this.conn().subscribe(channel);
    }
    set.add(l);
    return async () => {
      const s = this.listeners.get(channel);
      if (!s) return;
      s.delete(l);
      if (s.size === 0) {
        this.listeners.delete(channel);
        await this.conn().unsubscribe(channel).catch(() => {});
      }
    };
  }

  stats() {
    let clients = 0;
    for (const s of this.listeners.values()) clients += s.size;
    return { channels: this.listeners.size, clients };
  }

  async close() {
    if (this.sub) await this.sub.quit().catch(() => {});
    this.sub = null;
    this.listeners.clear();
  }
}

export const gateway = new Gateway();
