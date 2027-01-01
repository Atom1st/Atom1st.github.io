/**
 * Cloudflare Worker 入口 · 归屿看板娘 AI 代理
 * 密钥只存 Workers Secrets（wrangler secret put ZHIPU_API_KEY），绝不进 GitHub 仓库。
 */
import { handleRequest } from './core.js';
export { RateLimiter } from './limiter-do.js';

export default {
  async fetch(request, env, ctx) {
    // 先过 Cloudflare 边缘缓存/限流，再取 Durable Object
    const ip =
      request.headers.get('cf-connecting-ip') ||
      request.headers.get('x-real-ip') ||
      'unknown';
    const limiter = {
      take: async (name, rules) => {
        const id = env.AI_LIMIT.idFromName(name);
        const stub = env.AI_LIMIT.get(id);
        return stub.take(name, rules);
      },
    };
    return handleRequest(request, env, limiter, ip);
  },
};
