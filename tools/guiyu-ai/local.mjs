/**
 * 本地调试代理（Node 18+ 零依赖）：与 Cloudflare Worker 共用 core.js
 *   ZHIPU_API_KEY=xxx node tools/guiyu-ai/local.mjs
 * Key 只从环境变量读取，不落盘、不进代码或仓库。
 */
import http from 'node:http';
import { handleRequest } from './core.js';

const PORT = Number(process.env.PORT || 8787);

const env = {
  ZHIPU_API_KEY: String(process.env.ZHIPU_API_KEY || '').trim(),
  ALLOWED_ORIGINS: [
    'http://127.0.0.1:4321', 'http://localhost:4321',
    'http://127.0.0.1:8787', 'http://localhost:8787',
    'http://127.0.0.1:8765', 'http://localhost:8765',
    'http://127.0.0.1:8080',
  ].join(','),
  GLOBAL_DAILY_CAP: '200',
  TURNSTILE_SECRET: '',
  TURNSTILE_SITEKEY: '',
};

// 内存版限流（结构同 Durable Object）
const buckets = new Map();
const limiter = {
  async take(name, rules) {
    const now = Date.now();
    for (const r of rules) {
      const key = name + ':' + r.name;
      const b = buckets.get(key);
      if (!b || now - b.start >= r.window) buckets.set(key, { start: now, count: 1 });
      else {
        b.count += 1;
        if (b.count > r.max) {
          return { ok: false, retryAfter: Math.max(1, Math.ceil((r.window - (now - b.start)) / 1000)) };
        }
      }
    }
    return { ok: true };
  },
};

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin || '';
  const allowed = env.ALLOWED_ORIGINS.split(',').includes(origin);
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Vary': 'Origin',
      'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      ...(allowed ? { 'Access-Control-Allow-Origin': origin } : {}),
    });
    return res.end();
  }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = chunks.length ? Buffer.concat(chunks) : null;
  const fetchReq = new Request(url.href, {
    method: req.method,
    headers: req.headers,
    body: ['GET', 'HEAD'].includes(req.method) ? undefined : body,
  });
  try {
    const response = await handleRequest(fetchReq, env, limiter, '127.0.0.1');
    res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
    if (response.body) {
      const reader = response.body.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));
      }
    }
    res.end();
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'local proxy error: ' + e.message }));
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`guiyu-ai local proxy: http://127.0.0.1:${PORT}/api/chat`);
  console.log('key:', env.ZHIPU_API_KEY ? 'loaded' : 'MISSING (set ZHIPU_API_KEY env)');
});
