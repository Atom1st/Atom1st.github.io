/**
 * Cloudflare Pages Functions 适配层：/api/chat、/api/health、/api/config
 * 复用 ./core.js（与 Worker / Node 本地代理同一套人设、白名单、流式逻辑）。
 * 部署默认域名 *.pages.dev，境内可直连，不依赖 workers.dev。
 */
import { handleRequest } from '../../core.js';

const DEFAULT_ALLOWED_ORIGINS = [
  'https://guiyihan.top',
  'https://www.guiyihan.top',
  'https://guiyu-ai-api.pages.dev',
  'http://127.0.0.1:4321',
  'http://localhost:4321',
].join(',');

export async function onRequest(context) {
  const { request, env } = context;
  const cfg = Object.assign({}, env, {
    ALLOWED_ORIGINS: env.ALLOWED_ORIGINS || DEFAULT_ALLOWED_ORIGINS,
    GLOBAL_DAILY_CAP: env.GLOBAL_DAILY_CAP || '600',
  });
  const ip = request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || '';
  return handleRequest(request, cfg, null, ip);
}
