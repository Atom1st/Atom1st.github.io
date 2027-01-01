/**
 * Zeabur Node.js 适配层（免国内实名，*.zeabur.app 大陆可直连）
 * 复用 ./core.js（与 Cloudflare Worker 同一套人设、限流、白名单、流式逻辑）
 * 监听 Zeabur 注入的 PORT（本地默认 9000）。
 */
import http from 'node:http';
import { Readable } from 'node:stream';
import { handleRequest } from './core.js';

const PORT = Number(process.env.PORT || 9000);
const env = {
  ZHIPU_API_KEY: String(process.env.ZHIPU_API_KEY || '').trim(),
  // 默认放行博客域名；如需额外来源用环境变量 ALLOWED_ORIGINS 追加
  ALLOWED_ORIGINS: [
    'https://guiyihan.top',
    'https://www.guiyihan.top',
    'http://127.0.0.1:4321',
    'http://localhost:4321',
    ...String(process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean),
  ].join(','),
  GLOBAL_DAILY_CAP: process.env.GLOBAL_DAILY_CAP || '600',
};

/** 内存滑动窗口限流（单实例内精确；多实例由 API 网关限频兜底） */
const hits = new Map();
const limiter = {
  async take(name, rules) {
    const now = Date.now();
    let arr = hits.get(name);
    if (!arr) { arr = []; hits.set(name, arr); }
    // 清理过期记录，顺便防止 Map 无限增长
    const maxWindow = Math.max(...rules.map(r => r.window));
    arr = arr.filter(t => now - t < maxWindow);
    for (const r of rules) {
      const recent = arr.filter(t => now - t < r.window);
      if (recent.length >= r.max) {
        hits.set(name, arr);
        return { ok: false, retryAfter: Math.ceil((r.window - (now - recent[0])) / 1000) };
      }
    }
    arr.push(now);
    hits.set(name, arr);
    if (hits.size > 5000) for (const [k, v] of hits) if (!v.length || now - v[v.length - 1] > maxWindow) hits.delete(k);
    return { ok: true };
  },
};

function toWebRequest(req) {
  const host = req.headers.host || 'localhost';
  const url = `https://${host}${req.url || '/'}`;
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) headers[k] = v.join(', ');
    else if (v !== undefined) headers[k] = String(v);
  }
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS';
  const init = { method: req.method, headers };
  if (hasBody) {
    init.body = Readable.toWeb(req);
    init.duplex = 'half';
  }
  return new Request(url, init);
}

const server = http.createServer(async (req, res) => {
  try {
    // 平台探针访问根路径时当作健康检查，避免误判服务未就绪
    if (req.url === '/') req.url = '/api/health';
    const webReq = toWebRequest(req);
    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
      String(req.headers['x-real-ip'] || '').trim() || req.socket.remoteAddress || 'unknown';
    const webResp = await handleRequest(webReq, env, limiter, ip);
    res.writeHead(webResp.status, Object.fromEntries(webResp.headers.entries()));
    if (webResp.body) {
      await new Promise((resolve, reject) => {
        Readable.fromWeb(webResp.body).on('error', reject).pipe(res).on('finish', resolve).on('error', reject);
      });
    } else {
      res.end();
    }
  } catch (e) {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
    }
    res.end(JSON.stringify({ error: '服务内部错误' }));
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`guiyu-ai tcloud adapter listening on ${PORT}, key=${env.ZHIPU_API_KEY ? 'loaded' : 'MISSING'}`);
});
