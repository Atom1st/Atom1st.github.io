/** Durable Object：按 IP 与全局做滑动窗口计数，免费额度内即可挡住刷接口 */
import { DurableObject } from 'cloudflare:workers';

export class RateLimiter extends DurableObject {
  constructor(state, env) {
    super(state, env);
    this.state = state;
    this.data = null;
  }

  async take(name, rules) {
    if (!this.data) this.data = (await this.state.storage.get('b')) || {};
    const now = Date.now();
    for (const r of rules) {
      const key = name + ':' + r.name;
      const b = this.data[key];
      if (!b || now - b.start >= r.window) {
        this.data[key] = { start: now, count: 1 };
      } else {
        b.count += 1;
        if (b.count > r.max) {
          return { ok: false, retryAfter: Math.max(1, Math.ceil((r.window - (now - b.start)) / 1000)) };
        }
      }
    }
    await this.state.storage.put('b', this.data);
    return { ok: true };
  }
}
