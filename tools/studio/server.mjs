#!/usr/bin/env node
/**
 * Guiyihan Studio · 本地写作工作台
 * ---------------------------------------------------------------
 * 纯 Node 内置模块实现，零依赖。绑定 127.0.0.1，只在本机跑。
 *
 *   node tools/studio/server.mjs
 *   或双击同目录下的 start.cmd
 *
 * 分三大块：
 *   /api/posts…   文章读写（写的就是 src/content/posts/*.md）
 *   /api/habit…   写作习惯（每日目标 / 打卡 / 草稿箱 / 定时提醒）
 *   /api/ai…      AI 助手（智谱 GLM / MiniMax 代理，Key 只留在本机 .studio.json）
 * ---------------------------------------------------------------
 */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const PUBLIC_DIR = path.join(__dirname, 'public');
const VENDOR_DIR = path.join(__dirname, 'vendor');
const POSTS_DIR = path.join(ROOT, 'src', 'content', 'posts');
const UPLOAD_DIR = path.join(ROOT, 'public', 'uploads');
const ENCRYPTED_DIR = path.join(ROOT, 'public', 'encrypted');
const ARTICLES_JSON = path.join(ROOT, 'src', 'data', 'articles.json');
const CONFIG_FILE = path.join(__dirname, '.studio.json');
const HABIT_FILE = path.join(__dirname, '.studio-habit.json');
const DRAFT_DIR = path.join(__dirname, 'drafts');
const PORT = Number(process.env.STUDIO_PORT || 7788);
const HOST = '0.0.0.0';

const CATEGORIES = ['记录', '文学', '理论', '学习', '生活', '评论'];
const TYPES = ['article', 'resource', 'page'];
const ORIGINS = ['original', 'repost'];
const ACCESSES = ['public', 'protected'];

/* ══════════════════════════ 运行时探测 ══════════════════════════ */

/**
 * 在 PATH 里找可执行文件。
 * 不用 `where`：Windows 下 where 按 OEM 代码页输出，中文用户名会被打乱，
 * 拼出来的路径直接 ENOENT。这里改成扫 process.env.PATH + existsSync。
 */
function which(name) {
  const isWin = process.platform === 'win32';
  const dirs = String(process.env.PATH || process.env.Path || '')
    .split(path.delimiter)
    .map(d => d.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);

  const exts = isWin ? ['.exe'] : [''];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try { if (fs.existsSync(candidate)) return candidate; } catch { /* ignore */ }
    }
  }

  // 常见安装位置的兜底（bun 默认装在用户目录下）
  if (isWin) {
    const guesses = [
      path.join(process.env.USERPROFILE || '', '.bun', 'bin', `${name}.exe`),
      path.join(process.env.LOCALAPPDATA || '', 'Programs', name, `${name}.exe`),
      path.join('C:\\Program Files\\Git\\cmd', `${name}.exe`),
      path.join('C:\\Program Files\\Git\\bin', `${name}.exe`),
      path.join('C:\\Program Files', name, `${name}.exe`),
    ];
    for (const g of guesses) {
      try { if (fs.existsSync(g)) return g; } catch { /* ignore */ }
    }
  }
  return null;
}

const BUN = which('bun');
const GIT = which('git');
const NODE = process.execPath;
const ASTRO_BIN = path.join(ROOT, 'node_modules', 'astro', 'astro.js');
const TSX_BIN = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const HAS_MODULES = fs.existsSync(ASTRO_BIN);

/** 统一的命令解析：bun 优先，缺失时退回 node 直跑入口文件 */
function cmd(task) {
  if (task === 'encrypt') {
    return BUN ? [BUN, ['run', 'encrypt']] : [NODE, [TSX_BIN, 'scripts/encrypt-content.ts']];
  }
  if (task === 'build') {
    return BUN ? [BUN, ['run', 'build']] : [NODE, [ASTRO_BIN, 'build']];
  }
  if (task === 'dev') {
    return BUN ? [BUN, ['run', 'dev']] : [NODE, [ASTRO_BIN, 'dev']];
  }
  throw new Error('未知任务: ' + task);
}

/* ══════════════════════════ Frontmatter ══════════════════════════ */

const FM_RE = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?([\s\S]*)$/;
const FM_RE_FENCE = /^```\r?\n([\s\S]*?)\r?\n```[ \t]*\r?\n?([\s\S]*)$/;

function unquote(v) {
  const s = v.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function parseFrontmatter(raw) {
  let m = raw.match(FM_RE);
  // 容错：个别文件误用 ``` 当 frontmatter 围栏（Astro 会报 schema 错误）
  if (!m) {
    const alt = raw.match(FM_RE_FENCE);
    if (alt && /^\s*(title|date)\s*:/m.test(alt[1])) m = alt;
  }
  if (!m) return { meta: {}, body: raw };

  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();

    if (val.startsWith('[') && val.endsWith(']')) {
      const inner = val.slice(1, -1).trim();
      meta[key] = inner ? inner.split(',').map(s => unquote(s)) : [];
    } else if (val === 'true') {
      meta[key] = true;
    } else if (val === 'false') {
      meta[key] = false;
    } else if (val === '' || val === 'null' || val === '~') {
      meta[key] = '';
    } else {
      meta[key] = unquote(val);
    }
  }
  return { meta, body: m[2] };
}

/** 字符串落到 YAML 时是否需要引号（防止 114514 被当数字、是的被当布尔） */
function yamlScalar(s) {
  if (s === '') return '""';
  const needsQuote =
    /^(true|false|null|undefined|yes|no|on|off|~)$/i.test(s) ||
    /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(s) ||
    /^[-?:,\[\]{}#&*!|>'"%@`]/.test(s) ||
    /:\s|\s#/.test(s) ||
    /[\r\n]/.test(s) ||
    /^\s|\s$/.test(s) ||
    s.includes('"') || s.includes('\\');
  if (!needsQuote) return s;
  return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, '\\n') + '"';
}

/**
 * frontmatter 键位顺序。不在表里的键（比如作者自己加的 series、cover）
 * 按原顺序原样保留在最后 —— 早期的实现只写 FIELD_ORDER 里的字段，
 * 保存一次就会把别的字段整段吃掉。
 */
const FIELD_ORDER = ['title', 'date', 'category', 'description', 'tags', 'type', 'origin', 'access', 'password', 'hot', 'pdf'];

function formatYamlValue(key, v) {
  if (key === 'hot') return v === true ? 'true' : 'false';
  if (Array.isArray(v)) return '[' + v.map(x => yamlScalar(String(x))).join(', ') + ']';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  return yamlScalar(String(v));
}

function buildFrontmatter(meta, keepKeys = null) {
  const lines = ['---'];
  const done = new Set();
  // keepKeys = 原文件里已经存在的键；这些即使是默认值也要留着，不能悄悄删掉
  const inFile = keepKeys || new Set();

  const emit = (key) => {
    if (done.has(key)) return;
    const v = meta[key];
    if (v === undefined || v === null || v === '') return;
    if (Array.isArray(v) && v.length === 0) return;
    if (key === 'hot' && v !== true) return;
    // 新建文章时默认值不写进文件，保持作者的极简风格；
    // 但已有文件里写了的字段要原样保留，否则保存一次就少一行。
    if (!inFile.has(key)) {
      if (key === 'type' && v === 'article') return;
      if (key === 'origin' && v === 'original') return;
      if (key === 'access' && v === 'public') return;
    }
    done.add(key);
    lines.push(`${key}: ${formatYamlValue(key, v)}`);
  };
  for (const key of FIELD_ORDER) emit(key);
  for (const key of Object.keys(meta)) {
    if (FIELD_ORDER.includes(key) || key === 'slug') continue;
    emit(key);
  }

  lines.push('---');
  return lines.join('\n');
}

/** 正文归一化：去掉首尾多余空行，避免每次保存都多出一行 */
function cleanBody(body) {
  return String(body == null ? '' : body)
    .replace(/^\s*\r?\n/, '')
    .replace(/[\s\uFEFF\xA0]+$/, '');
}

function composeMarkdown(meta, body, { trailingNewline = true, keepKeys = null } = {}) {
  return buildFrontmatter(meta, keepKeys) + '\n\n' + cleanBody(body) + (trailingNewline ? '\n' : '');
}

/** 把前端来的日期规整成 YYYY-MM-DD（用于排序/展示），写回磁盘时另走 formatStoredDate */
function normalizeDate(v) {
  const s = String(v || '').trim();
  const m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  return localDate();
}

/**
 * 写回文件时用的日期串。
 * 作者原来的写法是 2026-9-11 这种不补零的，如果每次保存都改成 2026-09-11，
 * 就会平白产生一条 diff —— 同一天就沿用原写法，改天才用标准写法。
 */
function formatStoredDate(input, original) {
  const next = String(input || '').trim();
  const prev = String(original || '').trim();
  if (prev && normalizeDate(prev) === normalizeDate(next)) return prev;
  return normalizeDate(next);
}

/** 本地日期（不能用 toISOString，UTC+8 凌晨会串到前一天） */
function localDate(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function countWords(body) {
  const text = String(body || '').replace(/```[\s\S]*?```/g, ' ').replace(/`[^`]*`/g, ' ');
  const cjk = (text.match(/[\u4e00-\u9fa5]/g) || []).length;
  const en = (text.match(/[A-Za-z0-9]+/g) || []).length;
  return cjk + en;
}

/** 把磁盘上的 .md 归一化成前端要的结构 */
function toArticle(slug, raw, stat) {
  const { meta, body } = parseFrontmatter(raw);
  const clean = cleanBody(body);
  return {
    slug,
    title: String(meta.title || slug),
    date: normalizeDate(meta.date || ''),
    category: String(meta.category || '记录'),
    description: String(meta.description || ''),
    tags: Array.isArray(meta.tags) ? meta.tags.map(String) : [],
    type: String(meta.type || 'article'),
    origin: String(meta.origin || 'original'),
    access: String(meta.access || 'public'),
    hot: meta.hot === true,
    pdf: String(meta.pdf || ''),
    password: String(meta.password || ''),
    body: clean,
    // 原文件换行风格：保存时照原样还原，git diff 才干净
    eol: raw.includes('\r\n') ? '\r\n' : '\n',
    words: countWords(clean),
    mtime: stat ? Math.round(stat.mtimeMs) : 0,
    size: stat ? stat.size : Buffer.byteLength(raw, 'utf8'),
  };
}

async function listArticles() {
  await fsp.mkdir(POSTS_DIR, { recursive: true });
  const files = (await fsp.readdir(POSTS_DIR)).filter(f => f.endsWith('.md'));
  const out = [];
  for (const f of files) {
    const full = path.join(POSTS_DIR, f);
    const stat = await fsp.stat(full);
    const raw = await fsp.readFile(full, 'utf8');
    out.push(toArticle(path.basename(f, '.md'), raw, stat));
  }
  out.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.mtime - b.mtime));
  return out;
}

function assertSlug(slug) {
  if (!slug || !/^[\p{L}\p{N}_\-.]+$/u.test(slug)) {
    throw Object.assign(new Error('文件名只能包含字母、数字、下划线、连字符和点'), { code: 400 });
  }
  if (slug.startsWith('.') || slug.includes('/') || slug.includes('\\')) {
    throw Object.assign(new Error('文件名不能以点开头，也不能包含路径分隔符'), { code: 400 });
  }
}

/* ══════════════════════════ 简单配置 ══════════════════════════ */

const DEFAULT_CONFIG = {
  commitTemplate: 'post: 更新文章 {title}',
  autoBuild: true,
  autoEncrypt: true,
};

function readConfig() {
  try {
    return { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

function writeConfig(patch) {
  const next = { ...readConfig(), ...patch };
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

/* ══════════════════════════ 图床：蜜蜂图床 beeimg.cn ══════════════════════════ */

const IMGBED_DEFAULT_BASE = 'https://www.beeimg.cn';
let strategyCache = { key: '', id: 0, at: 0 };

function readImgbedConfig() {
  const c = readConfig();
  const ib = c.imgbed && typeof c.imgbed === 'object' ? c.imgbed : {};
  return {
    base: String(ib.base || IMGBED_DEFAULT_BASE).trim().replace(/\/+$/, '') || IMGBED_DEFAULT_BASE,
    token: String(ib.token || ''),
    strategyId: Math.max(0, Math.floor(Number(ib.strategyId) || 0)),
  };
}

function writeImgbedConfig(patch) {
  const c = readConfig();
  const next = { ...readImgbedConfig(), ...patch };
  next.base = String(next.base || IMGBED_DEFAULT_BASE).trim().replace(/\/+$/, '') || IMGBED_DEFAULT_BASE;
  next.strategyId = Math.max(0, Math.floor(Number(next.strategyId) || 0));
  c.imgbed = next;
  writeConfig(c);
  return next;
}

function maskToken(t) {
  const s = String(t || '');
  if (!s) return '';
  return s.length <= 8 ? s.slice(0, 2) + '***' : s.slice(0, 6) + '***' + s.slice(-4);
}

/** 带超时的 fetch：图床卡住时不会拖死 Studio */
async function beeFetch(url, opts = {}, timeoutMs = 20000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...opts, signal: ctl.signal });
  } finally {
    clearTimeout(timer);
  }
}

function authHeaders(token, mode = 'auto') {
  if (!token) return {};
  if (mode === 'field') return {};
  // 个人访问令牌形如 12|xxxx，走 Bearer；临时上传 token 走表单字段
  if (mode === 'bearer' || token.includes('|')) return { Authorization: 'Bearer ' + token };
  return {};
}

function authFields(token, mode = 'auto') {
  if (!token) return {};
  if (mode === 'bearer') return {};
  if (mode === 'field') return { token };
  // 32 位十六进制 = 临时上传 token；未知格式两种都带，兼容性最好
  return /^[a-f0-9]{32}$/i.test(token) || !token.includes('|') ? { token } : {};
}

function multipartBody(fields, fileBuf, filename, mime) {
  const boundary = '----StudioImgBed' + Date.now().toString(36) + Math.random().toString(36).slice(2);
  const parts = [];
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null || v === '') continue;
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${String(v)}\r\n`, 'utf8'));
  }
  const safeName = String(filename || 'image.png').replace(/[\r\n"]/g, '_') || 'image.png';
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeName}"\r\nContent-Type: ${mime}\r\n\r\n`, 'utf8'));
  parts.push(fileBuf);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

/** storage_id：优先用配置里手动指定的，否则自动取当前角色组的第一个策略 */
async function getStrategyId(cfg) {
  if (cfg.strategyId > 0) return cfg.strategyId;
  const key = cfg.base + '|' + cfg.token;
  if (strategyCache.key === key && Date.now() - strategyCache.at < 10 * 60 * 1000) return strategyCache.id;
  let json;
  try {
    const res = await beeFetch(cfg.base + '/api/v1/strategies', { headers: authHeaders(cfg.token) });
    json = await res.json();
  } catch (e) {
    throw new Error('连不上图床：' + e.message);
  }
  const list = json && json.data && json.data.strategies;
  const id = Array.isArray(list) && list.length ? Number(list[0].id) : 0;
  if (!id) throw new Error((json && json.message) || '获取储存策略失败，请检查 API 地址');
  strategyCache = { key, id, at: Date.now() };
  return id;
}

async function postBeeUpload(cfg, strategyId, buf, filename, mime, mode = 'auto') {
  const fields = { strategy_id: strategyId, permission: 1, ...authFields(cfg.token, mode) };
  const { body, contentType } = multipartBody(fields, buf, filename, mime);
  const res = await beeFetch(cfg.base + '/api/v1/upload', {
    method: 'POST',
    headers: { ...authHeaders(cfg.token, mode), 'Content-Type': contentType },
    body,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`图床返回 HTTP ${res.status}${json && json.message ? '：' + json.message : ''}`);
  return json;
}

async function uploadToBeeimg(buf, name, cfg) {
  const strategyId = await getStrategyId(cfg);
  const filename = path.basename(String(name || 'image.png')).replace(/[\r\n"]/g, '_') || 'image.png';
  const ext = (path.extname(filename) || '.png').toLowerCase();
  const mime = MIME[ext] || 'application/octet-stream';

  const okOf = (j) => !!(j && (j.status === true || j.status === 'success'));
  let json = await postBeeUpload(cfg, strategyId, buf, filename, mime, 'auto');
  if (!okOf(json) && cfg.token) {
    // Token 格式不认识时，Bearer 与表单字段各换一次再试
    for (const mode of ['bearer', 'field']) {
      const retry = await postBeeUpload(cfg, strategyId, buf, filename, mime, mode);
      if (okOf(retry)) { json = retry; break; }
    }
  }
  if (!okOf(json)) throw new Error((json && json.message) || '上传失败：Token 无效或图片不符合要求');

  const d = json.data || {};
  const links = d.links || {};
  const url = links.url || d.public_url || '';
  if (!url) throw new Error('上传成功但图床没返回链接');
  return {
    url,
    markdown: links.markdown || `![${filename}](${url})`,
    html: links.html || `<img src="${url}" alt="${filename}" />`,
    raw: json,
  };
}

/** 图片条目归一化：兼容 v1 links 结构与 v2 public_url 结构 */
function normalizeBeePhoto(p, base) {
  const l = p.links || {};
  const abs = (u) => (u && String(u).startsWith('/') ? base + u : (u || ''));
  const url = abs(l.url || p.public_url || '');
  const ext = p.extension || (url.split('?')[0].match(/\.([a-z0-9]+)$/i) || [])[1] || '';
  const filename = p.filename || `${p.name || 'image'}${ext ? '.' + ext : ''}`;
  const markdown = l.markdown || (url ? `![${filename}](${url})` : '');
  return {
    id: p.id != null ? p.id : p.key,
    name: p.name || filename,
    filename,
    url,
    thumb: abs(l.thumbnail_url || p.thumbnail_url || url),
    markdown,
    markdownWithLink: l.markdown_with_link || (url ? `[${markdown}](${url})` : ''),
    html: l.html || (url ? `<img src="${url}" alt="${filename}" />` : ''),
    date: p.date || p.created_at || '',
    size: p.size || '',
    width: Number(p.width) || 0,
    height: Number(p.height) || 0,
    ext,
  };
}

/** 读取账号历史图片：优先 v1（线上 beeimg.cn 在用），自建新版站点回退 v2 */
async function fetchBeePhotos(cfg, page, q, order) {
  const headers = authHeaders(cfg.token);
  if (!headers.Authorization) {
    throw new Error('相册需要个人访问令牌：请在图床配置里填入 Token 并保存');
  }
  const qs = new URLSearchParams({ page: String(page) });
  if (q) qs.set('q', q);
  if (order) qs.set('order', order);

  let res, json, v1ok = false;
  try {
    res = await beeFetch(cfg.base + '/api/v1/images?' + qs, { headers });
    json = await res.json().catch(() => ({}));
    v1ok = res.ok && (json.status === true || json.status === 'success')
      && Array.isArray(json.data && json.data.data);
  } catch (e) {
    throw new Error('连不上图床：' + e.message);
  }

  if (!v1ok) {
    const msg = String((json && json.message) || '');
    if (res.status === 401 || res.status === 403 || /unauthenticated|invalid token|未登录|令牌/i.test(msg)) {
      throw new Error('Token 无效或已过期，请在图床配置里重新填写个人访问令牌');
    }
    // 新版站点：v2 图库接口，q 用 sort:latest / sort:oldest 排序
    const q2 = [order === 'earliest' ? 'sort:oldest' : 'sort:latest', q].filter(Boolean).join(' ');
    const qs2 = new URLSearchParams({ page: String(page), per_page: '40', q: q2 });
    const res2 = await beeFetch(cfg.base + '/api/v2/user/photos?' + qs2, { headers });
    const json2 = await res2.json().catch(() => ({}));
    const arr2 = json2 && json2.data && json2.data.data;
    if (!res2.ok || (json2.status !== 'success' && json2.status !== true) || !Array.isArray(arr2)) {
      throw new Error((json2 && json2.message) || msg || '读取相册失败，请检查 API 地址');
    }
    const meta = json2.data.meta || {};
    return {
      items: arr2.map((p) => normalizeBeePhoto(p, cfg.base)),
      page: Number(meta.current_page) || page,
      lastPage: Number(meta.last_page) || 1,
      total: Number(meta.total) || arr2.length,
      perPage: Number(meta.per_page) || 40,
    };
  }

  const d = json.data;
  return {
    items: d.data.map((p) => normalizeBeePhoto(p, cfg.base)),
    page: Number(d.current_page) || page,
    lastPage: Number(d.last_page) || 1,
    total: d.total != null ? Number(d.total) : d.data.length,
    perPage: Number(d.per_page) || 40,
  };
}

/* ══════════════════════════ AI 助手：智谱 GLM / MiniMax（本地服务代发，Key 不出本机） ══════════════════════════ */

const AI_PROVIDERS = {
  zhipu: {
    id: 'zhipu',
    name: '智谱 GLM',
    base: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4-flash',
    /** 面板下拉里列出的常用模型；设置里也可以手填任意模型 ID */
    models: [
      { id: 'glm-4-flash', name: 'GLM-4-Flash', note: '免费 · 快' },
      { id: 'glm-4.7-flash', name: 'GLM-4.7-Flash', note: '免费' },
      { id: 'glm-z1-flash', name: 'GLM-Z1-Flash', note: '免费 · 推理' },
      { id: 'glm-4.6', name: 'GLM-4.6', note: '自动思考' },
      { id: 'glm-4.7', name: 'GLM-4.7', note: '强制思考' },
      { id: 'glm-5', name: 'GLM-5', note: '旗舰' },
      { id: 'glm-5.2', name: 'GLM-5.2', note: '旗舰 · 可关思考' },
      { id: 'glm-5.3', name: 'GLM-5.3', note: '旗舰 · 强制' },
      { id: 'glm-5.4', name: 'GLM-5.4', note: '最新旗舰 · 强制' },
    ],
  },
  minimax: {
    id: 'minimax',
    name: 'MiniMax',
    // OpenAI 兼容接口：国内站 api.minimax.cn/v1，国际站 api.minimax.io/v1（设置里可改）
    base: 'https://api.minimax.cn/v1',
    defaultModel: 'MiniMax-M3.1-Flash',
    models: [
      { id: 'MiniMax-M4', name: 'MiniMax-M4', note: '旗舰 · 强制思考', think: 'always' },
      { id: 'MiniMax-M4-Highspeed', name: 'MiniMax-M4-Highspeed', note: '高速旗舰 · 强制思考', think: 'always' },
      { id: 'MiniMax-M3.1-Flash', name: 'MiniMax-M3.1-Flash', note: '轻量 · 强制思考', think: 'always' },
      { id: 'MiniMax-M3', name: 'MiniMax-M3', note: '可关思考', think: 'optional' },
      { id: 'DeepSeek-Flash', name: 'DeepSeek-Flash', note: '可关思考', think: 'optional' },
    ],
  },
};
const AI_PROVIDER_IDS = Object.keys(AI_PROVIDERS);

/**
 * 模型的思考模式能力（按服务商 + 模型名判断）：
 *   optional 可开可关（GLM-4.5/4.6、GLM-5 系列；MiniMax-M3、DeepSeek-Flash）
 *   always   强制思考，传 disabled 会报错（GLM-4.7、GLM-Z1、GLM-5.3+；MiniMax-M4 / M3.1-Flash 等）
 *   none     不支持 thinking 参数（GLM-4-Flash 等老模型）
 */
function aiThinkingSupport(provider, model) {
  const p = AI_PROVIDERS[provider] || AI_PROVIDERS.zhipu;
  const m = String(model || '').toLowerCase().trim();
  if (!m) return 'none';
  const hit = p.models.find(x => x.id.toLowerCase() === m);
  if (hit && hit.think) return hit.think;
  if (p.id === 'zhipu') {
    if (/^glm-(z1|4\.7|4\.5v|4\.7v)/.test(m)) return 'always';
    if (/^glm-5\.[34]/.test(m)) return 'always';
    if (/^glm-4\.[56]/.test(m) || /^glm-5(\.|$|-)/.test(m)) return 'optional';
    return 'none';
  }
  // MiniMax：手填的模型名按系列推断
  if (/^minimax-m4/.test(m) || /^minimax-m3\.1-flash/.test(m)) return 'always';
  if (/^minimax-m3(\.|$|-)/.test(m) || /^deepseek-flash/.test(m)) return 'optional';
  return 'none';
}

function readProviderConfig(c, provider) {
  const p = AI_PROVIDERS[provider] || AI_PROVIDERS.zhipu;
  const raw = c[provider] && typeof c[provider] === 'object' ? c[provider] : {};
  return {
    base: String(raw.base || p.base).trim().replace(/\/+$/, '') || p.base,
    key: String(raw.key || ''),
    model: String(raw.model || p.defaultModel).trim() || p.defaultModel,
  };
}

function readAiConfig() {
  const c = readConfig();
  const provider = AI_PROVIDERS[c.aiProvider] ? c.aiProvider : 'zhipu';
  return { provider, ...readProviderConfig(c, provider) };
}

/** 写配置：字段缺省沿用原值；切换服务商不影响另一家已存好的 Key / 模型 */
function writeAiConfig(patch = {}) {
  const c = readConfig();
  const provider = AI_PROVIDERS[patch.provider] ? patch.provider : (AI_PROVIDERS[c.aiProvider] ? c.aiProvider : 'zhipu');
  const p = AI_PROVIDERS[provider];
  const next = { ...readProviderConfig(c, provider) };
  if (patch.base !== undefined) next.base = String(patch.base || '').trim();
  if (patch.model !== undefined) next.model = String(patch.model || '').trim();
  if (patch.key !== undefined && String(patch.key || '').trim()) next.key = String(patch.key).trim();
  if (patch.clearKey) next.key = '';
  next.base = next.base.replace(/\/+$/, '') || p.base;
  next.model = next.model || p.defaultModel;
  c.aiProvider = provider;
  c[provider] = next;
  writeConfig(c);
  return { provider, ...next };
}

/** 给前端的配置：永远不回传 Key 明文 */
function aiPublicConfig() {
  const c = readAiConfig();
  const p = AI_PROVIDERS[c.provider];
  return {
    provider: c.provider,
    providerName: p.name,
    base: c.base,
    model: c.model,
    hasKey: !!c.key,
    keyMasked: maskToken(c.key),
    models: p.models.map(m => ({ ...m, think: aiThinkingSupport(c.provider, m.id) })),
    defaultModel: p.defaultModel,
    providers: AI_PROVIDER_IDS.map(id => ({
      id,
      name: AI_PROVIDERS[id].name,
      base: AI_PROVIDERS[id].base,
      defaultModel: AI_PROVIDERS[id].defaultModel,
    })),
  };
}

/** 从返回体里抽出业务错误（MiniMax 旧版协议会 HTTP 200 + base_resp.status_code） */
function aiBodyError(json) {
  if (!json) return null;
  if (json.error && (json.error.code || json.error.message)) return json.error;
  const br = json.base_resp;
  if (br && Number(br.status_code) !== 0) return { code: String(br.status_code), message: br.status_msg || '' };
  return null;
}

/** 把接口报错翻译成人话 */
function aiErrorText(status, json, raw, model, provider) {
  const pname = (AI_PROVIDERS[provider] || AI_PROVIDERS.zhipu).name;
  const err = (json && json.error) || {};
  const code = String(err.code || (json && json.code) || '');
  const msg = String(err.message || (json && json.message) || raw || '').trim().slice(0, 300);
  if (status === 401 || ['1001', '2049', '1004'].includes(code) || /令牌|token|api.?key|鉴权|auth|unauthor/i.test(msg)) {
    return `API Key 无效或已过期，请在「设置」里换一个（${msg || 'HTTP ' + status}）`;
  }
  if (['1113', '1008'].includes(code) || /余额|资源包|欠费|insufficient|quota|balance/i.test(msg)) return `账户余额不足或无可用资源包：${msg}`;
  if (status === 429 || /限流|频率|rate.?limit|too many/i.test(msg)) return `请求太频繁或被限流，稍等几秒再试（${msg || '429'}）`;
  if (status === 404 || /模型不存在|模型.*不可用|model.*(not|exist|found|availab)/i.test(msg)) {
    return `模型「${model}」不可用：${msg || 'HTTP ' + status}`;
  }
  if ((status === 400 || code === '2013') && /thinking|reasoning/i.test(msg)) return `当前模型「${model}」不支持这个思考模式设置：${msg}`;
  return `${pname} 接口返回 ${status}${msg ? '：' + msg : ''}`;
}

/** 统一拼请求体：思考参数只在模型支持时带上 */
function aiRequestBody(provider, model, messages, thinking, extra = {}) {
  const body = { model, messages, ...extra };
  const cap = aiThinkingSupport(provider, model);
  if (cap === 'optional') body.thinking = { type: thinking ? 'enabled' : 'disabled' };
  else if (cap === 'always' && thinking) body.thinking = { type: 'enabled' };
  // MiniMax 流式要显式要 usage 才会在最后一块返回 token 统计
  if (provider === 'minimax' && extra.stream) body.stream_options = { include_usage: true };
  return body;
}

function aiNormalizeMessages(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const m of list) {
    if (!m || typeof m.content !== 'string') continue;
    if (!['system', 'user', 'assistant'].includes(m.role)) continue;
    const content = m.content.slice(0, 30000);
    if (!content.trim()) continue;
    out.push({ role: m.role, content });
  }
  return out.slice(-24);
}

/* ══════════════════════════ 写作习惯数据 ══════════════════════════ */

const DEFAULT_HABIT = {
  dailyGoal: 500,        // 每天目标字数
  sessionGoal: 200,      // 一次写作冲刺的目标字数
  remindAt: '21:00',     // 每日提醒时间（HH:MM，空字符串表示关闭）
  remindersOn: false,
  startedAt: '',         // 养成计划起始日
  activeMs: 0,           // 累计有效写作时长（毫秒）
  lastWriteDate: '',
  lastNotifyDate: '',
  days: {},              // { 'YYYY-MM-DD': { words, focused, edits } }
  notes: '',             // 一句话备忘/心情
};

function readHabit() {
  try {
    const raw = JSON.parse(fs.readFileSync(HABIT_FILE, 'utf8'));
    return { ...DEFAULT_HABIT, ...raw, days: raw.days && typeof raw.days === 'object' ? raw.days : {} };
  } catch {
    return { ...DEFAULT_HABIT, days: {} };
  }
}

function writeHabit(next) {
  fs.writeFileSync(HABIT_FILE, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

function habitDay(habit, date) {
  if (!habit.days[date]) habit.days[date] = { words: 0, focused: 0, edits: 0, slots: {} };
  if (!habit.days[date].slots) habit.days[date].slots = {};
  return habit.days[date];
}

/**
 * 把 N 个字记到今天，归入指定分类（正文用文章分类，草稿箱记「草稿」）。
 * slots 就是按分类拆分的字数 —— 热力图的颜色用它决定「这天主要写在哪一区」。
 */
function logWords(amount, category = '') {
  const add = Math.max(0, Math.min(50000, Math.round(Number(amount) || 0)));
  if (!add) return habitSummary();
  const habit = readHabit();
  const key = localDate();
  const day = habitDay(habit, key);
  const cat = CATEGORIES.includes(category) || category === '草稿' ? category : '其他';
  day.words = Math.round(day.words + add);
  day.edits = (day.edits || 0) + 1;
  day.slots[cat] = Math.round((day.slots[cat] || 0) + add);
  habit.lastWriteDate = key;
  if (!habit.startedAt) habit.startedAt = key;
  writeHabit(habit);
  return habitSummary();
}

/** 热力图数据：最近 N 周（列=周，行=周日～周六），peak = 当天写得最多的分类 */
function heatData(habit, weeks = 14) {
  const out = [];
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  // 从「今天所在周的周日」往回推 weeks 周，网格起点必是周日
  const start = new Date(today);
  start.setDate(start.getDate() - start.getDay() - (weeks - 1) * 7);
  for (let i = 0; i < weeks * 7; i++) {
    const d = new Date(start);
    d.setDate(d.getDate() + i);
    const key = localDate(d);
    const day = habit.days[key];
    const slots = day?.slots || {};
    let peak = '', peakWords = 0;
    for (const [cat, w] of Object.entries(slots)) {
      if (w > peakWords) { peakWords = w; peak = cat; }
    }
    out.push({
      date: key,
      words: day?.words || 0,
      focused: day?.focused || 0,
      peak, // '' 表示当天没写
      future: d > today,
    });
  }
  return out;
}

/** 连续达标天数：7 天内断更可续（只要断档不超过 6 天，接着往前数） */
function calcStreak(habit) {
  const goal = Math.max(1, Number(habit.dailyGoal) || 1);
  const GRACE = 7; // 距上次达标不超过 7 天就算延续
  let streak = 0;
  let lastHit = null;
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  // 今天还没达标不算断，从昨天接着数
  if ((habit.days[localDate(d)]?.words || 0) < goal) d.setDate(d.getDate() - 1);
  for (let i = 0; i < 4000; i++) {
    const key = localDate(d);
    if ((habit.days[key]?.words || 0) >= goal) {
      if (lastHit) {
        const gap = Math.round((lastHit - d) / 86400000);
        if (gap > GRACE) break;
      }
      streak++;
      lastHit = new Date(d);
    } else if (lastHit) {
      const gap = Math.round((lastHit - d) / 86400000);
      if (gap > GRACE) break;
    }
    d.setDate(d.getDate() - 1);
  }
  return streak;
}

function calcLongest(habit) {
  const goal = Math.max(1, Number(habit.dailyGoal) || 1);
  const keys = Object.keys(habit.days).sort();
  let best = 0, cur = 0, prev = null;
  for (const k of keys) {
    const ok = (habit.days[k].words || 0) >= goal;
    if (!ok) { cur = 0; prev = k; continue; }
    const d = new Date(k + 'T00:00:00');
    if (prev) {
      const p = new Date(prev + 'T00:00:00');
      const gap = Math.round((d - p) / 86400000);
      cur = gap === 1 ? cur + 1 : 1;
    } else cur = 1;
    best = Math.max(best, cur);
    prev = k;
  }
  return best;
}

function habitSummary() {
  const habit = readHabit();
  const todayKey = localDate();
  const day = habit.days[todayKey] || { words: 0, focused: 0, edits: 0 };
  const goal = Math.max(1, Number(habit.dailyGoal) || 1);

  // 最近 7 天（含今天）
  const week = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - i);
    const key = localDate(d);
    week.push({ date: key, words: habit.days[key]?.words || 0, focused: habit.days[key]?.focused || 0 });
  }

  // 累计
  let totalWords = 0, totalDays = 0;
  for (const k of Object.keys(habit.days)) {
    const w = habit.days[k].words || 0;
    totalWords += w;
    if (w > 0) totalDays++;
  }

  // 近 30 天打卡率
  let hit = 0;
  for (let i = 0; i < 30; i++) {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - i);
    if ((habit.days[localDate(d)]?.words || 0) >= goal) hit++;
  }

  return {
    ...habit,
    today: { date: todayKey, words: day.words || 0, focused: day.focused || 0, goal, done: (day.words || 0) >= goal },
    week,
    heat: heatData(habit),
    streak: calcStreak(habit),
    longest: calcLongest(habit),
    totalWords,
    totalDays,
    rate30: Math.round((hit / 30) * 100),
  };
}

/* ══════════════════════════ 草稿箱 ══════════════════════════ */

async function ensureDraftDir() {
  await fsp.mkdir(DRAFT_DIR, { recursive: true });
}

async function listDrafts() {
  await ensureDraftDir();
  const files = (await fsp.readdir(DRAFT_DIR)).filter(f => f.endsWith('.json'));
  const out = [];
  for (const f of files) {
    try {
      const d = JSON.parse(await fsp.readFile(path.join(DRAFT_DIR, f), 'utf8'));
      out.push({
        id: d.id || path.basename(f, '.json'),
        text: d.text || '',
        words: countWords(d.text),
        from: d.from || '',
        updatedAt: d.updatedAt || 0,
      });
    } catch { /* 坏文件跳过 */ }
  }
  out.sort((a, b) => b.updatedAt - a.updatedAt);
  return out;
}

async function saveDraft(body) {
  await ensureDraftDir();
  const rawId = String(body.id || '').trim();
  const id = /^[a-z0-9\-]{6,40}$/i.test(rawId) ? rawId : `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const data = {
    id,
    text: String(body.text || ''),
    from: String(body.from || '').slice(0, 80),
    updatedAt: Date.now(),
  };
  await fsp.writeFile(path.join(DRAFT_DIR, `${id}.json`), JSON.stringify(data, null, 2), 'utf8');
  return data;
}

async function deleteDraft(id) {
  if (!/^[a-z0-9\-]{6,40}$/i.test(String(id || ''))) {
    throw Object.assign(new Error('草稿 id 非法'), { code: 400 });
  }
  const p = path.join(DRAFT_DIR, `${id}.json`);
  if (fs.existsSync(p)) await fsp.unlink(p);
  return { ok: true };
}

/* ══════════════════════════ 进程执行 ══════════════════════════ */

function run(exe, args, log, { cwd = ROOT } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(exe, args, { cwd, windowsHide: true, env: process.env });
    } catch (e) {
      log(`✗ 无法启动 ${exe}: ${e.message}`);
      return resolve(-1);
    }
    const flush = (buf) => {
      String(buf.toString('utf8')).split(/\r?\n/).forEach(l => {
        if (l.trim()) log(l.replace(/\x1b\[[0-9;]*m/g, ''));
      });
    };
    child.stdout?.on('data', flush);
    child.stderr?.on('data', flush);
    child.on('error', (e) => {
      log(`✗ 启动失败: ${e.message}`);
      resolve(-1);
    });
    child.on('close', (code) => resolve(code ?? -1));
  });
}

async function gitStatusPorcelain() {
  if (!GIT) return '';
  const r = spawnSync(GIT, ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  return r.status === 0 ? String(r.stdout || '').trim() : '';
}

function gitBranch() {
  if (!GIT) return 'main';
  const r = spawnSync(GIT, ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  return r.status === 0 ? String(r.stdout || '').trim() || 'main' : 'main';
}

function gitLastCommit() {
  if (!GIT) return null;
  const r = spawnSync(GIT, ['log', '-1', '--pretty=%s§%cr'], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) return null;
  const [subject, when] = String(r.stdout || '').trim().split('§');
  return { subject: subject || '', when: when || '' };
}

/* ══════════════════════════ 本地预览进程 ══════════════════════════ */

let previewProc = null;
let previewLog = [];

function startPreview() {
  if (previewProc) return { running: true, port: 4321, pid: previewProc.pid };
  const [exe, args] = cmd('dev');
  previewLog = ['▶ 启动 astro dev …'];
  previewProc = spawn(exe, args, {
    cwd: ROOT,
    windowsHide: true,
    env: { ...process.env, FORCE_COLOR: '0' },
  });
  const push = (b) => {
    String(b.toString('utf8')).split(/\r?\n/).forEach(l => {
      const line = l.replace(/\x1b\[[0-9;]*m/g, '').trimEnd();
      if (line) { previewLog.push(line); if (previewLog.length > 200) previewLog.shift(); }
    });
  };
  previewProc.stdout?.on('data', push);
  previewProc.stderr?.on('data', push);
  previewProc.on('close', (code) => {
    previewLog.push(`■ 预览已退出（${code}）`);
    previewProc = null;
  });
  previewProc.on('error', (e) => { previewLog.push('✗ ' + e.message); previewProc = null; });
  return { running: true, port: 4321, pid: previewProc.pid };
}

function stopPreview() {
  if (!previewProc) return { running: false };
  const pid = previewProc.pid;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
    } else {
      process.kill(pid, 'SIGTERM');
    }
  } catch { /* ignore */ }
  previewProc = null;
  return { running: false };
}

/* ══════════════════════════ HTTP 工具 ══════════════════════════ */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg',
};

function sendJson(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function fail(res, code, msg) {
  sendJson(res, code, { error: msg });
}

async function readBody(req, limit = 32 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) throw Object.assign(new Error('请求体过大'), { code: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  return JSON.parse(buf.toString('utf8'));
}

async function serveStatic(res, absPath) {
  try {
    const stat = await fsp.stat(absPath);
    if (!stat.isFile()) return false;
    const ext = path.extname(absPath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': 'no-cache',
    });
    fs.createReadStream(absPath).pipe(res);
    return true;
  } catch {
    return false;
  }
}

/** 把 URL 路径安全地映射到磁盘路径，防止 ../ 逃逸 */
function safeJoin(base, rel) {
  const target = path.resolve(base, '.' + path.posix.normalize('/' + rel));
  return target.startsWith(path.resolve(base)) ? target : null;
}

/* ══════════════════════════ 发布流水线 ══════════════════════════ */

async function publishFlow(log, { message, skipBuild }) {
  const steps = [];
  const config = readConfig();
  if (config.autoEncrypt) steps.push('encrypt');
  if (!skipBuild && config.autoBuild) steps.push('build');
  steps.push('git');

  let i = 0;
  const total = steps.length;

  for (const step of steps) {
    i++;
    if (step === 'encrypt') {
      log(`\n▶ [${i}/${total}] 生成索引与加密受保护文章 …`);
      const [exe, args] = cmd('encrypt');
      const code = await run(exe, args, log);
      if (code !== 0) { log(`\n✗ 加密/索引生成失败（退出码 ${code}），已中断。`); return { ok: false, step: 'encrypt' }; }
      continue;
    }
    if (step === 'build') {
      log(`\n▶ [${i}/${total}] 构建站点（astro build）…`);
      const [exe, args] = cmd('build');
      const code = await run(exe, args, log);
      if (code !== 0) { log(`\n✗ 构建失败（退出码 ${code}），已中断，未提交。`); return { ok: false, step: 'build' }; }
      continue;
    }
    // git
    log(`\n▶ [${i}/${total}] 提交并推送 …`);
    if (!GIT) { log('✗ 未找到 git，请先安装 Git 并加入 PATH。'); return { ok: false, step: 'git' }; }

    const dirty = await gitStatusPorcelain();
    if (!dirty) {
      log('· 工作区没有变化，跳过提交。');
      return { ok: true, step: 'git', committed: false };
    }
    log(dirty.split('\n').map(l => '  ' + l).join('\n'));

    let code = await run(GIT, ['add', '-A'], log);
    if (code !== 0) { log('✗ git add 失败'); return { ok: false, step: 'git' }; }

    const msg = (message || '').trim() || 'post: 更新文章';
    code = await run(GIT, ['commit', '-m', msg], log);
    if (code !== 0) { log('✗ git commit 失败'); return { ok: false, step: 'git' }; }

    const branch = gitBranch();
    code = await run(GIT, ['push', 'origin', branch], log);
    if (code !== 0) { log('✗ git push 失败（检查网络 / 凭据）'); return { ok: false, step: 'git' }; }

    log(`\n✓ 已推送到 origin/${branch}，GitHub Actions 会自动构建部署。`);
    return { ok: true, step: 'git', committed: true };
  }
  return { ok: true };
}

/* ══════════════════════════ 路由 ══════════════════════════ */

async function handleApi(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api', 'posts', ':slug']
  const method = req.method || 'GET';
  const seg = parts[1];
  const id = decodeURIComponent(parts[2] || '');

  /* ---- 元信息 ---- */
  if (seg === 'meta' && method === 'GET') {
    const posts = await listArticles();
    return sendJson(res, 200, {
      root: ROOT,
      port: PORT,
      bun: BUN,
      git: GIT,
      hasModules: HAS_MODULES,
      branch: gitBranch(),
      lastCommit: gitLastCommit(),
      categories: CATEGORIES,
      types: TYPES,
      origins: ORIGINS,
      accesses: ACCESSES,
      totalPosts: posts.length,
      totalWords: posts.reduce((s, p) => s + p.words, 0),
      protectedFiles: fs.existsSync(ENCRYPTED_DIR) ? (await fsp.readdir(ENCRYPTED_DIR)).filter(f => f.endsWith('.json')).length : 0,
      hasIndex: fs.existsSync(ARTICLES_JSON),
      preview: { running: !!previewProc, port: 4321 },
      config: readConfig(),
    });
  }

  /* ---- 配置 ---- */
  if (seg === 'config') {
    if (method === 'GET') return sendJson(res, 200, readConfig());
    if (method === 'POST') {
      const body = await readJson(req);
      return sendJson(res, 200, writeConfig(body || {}));
    }
  }

  /* ---- 写作习惯 ---- */
  if (seg === 'habit') {
    const action = parts[2] || '';

    if (!action && method === 'GET') return sendJson(res, 200, habitSummary());

    if (action === 'settings' && method === 'POST') {
      const body = await readJson(req);
      const habit = readHabit();
      if (body.dailyGoal !== undefined) habit.dailyGoal = Math.max(50, Math.min(20000, Number(body.dailyGoal) || 500));
      if (body.sessionGoal !== undefined) habit.sessionGoal = Math.max(50, Math.min(5000, Number(body.sessionGoal) || 200));
      if (body.remindAt !== undefined) {
        const t = String(body.remindAt || '').trim();
        habit.remindAt = /^\d{1,2}:\d{2}$/.test(t) ? t : '';
      }
      if (body.remindersOn !== undefined) habit.remindersOn = !!body.remindersOn;
      if (body.notes !== undefined) habit.notes = String(body.notes || '').slice(0, 300);
      if (!habit.startedAt) habit.startedAt = localDate();
      writeHabit(habit);
      return sendJson(res, 200, habitSummary());
    }

    if (action === 'log' && method === 'POST') {
      const body = await readJson(req);
      // words 兼容两种传法：数字（不分区），或 { 分类: 字数 } 拆分表
      if (body.cats && typeof body.cats === 'object') {
        for (const [cat, w] of Object.entries(body.cats)) logWords(w, cat);
      } else {
        logWords(body.words, body.category);
      }
      const minutes = Math.max(0, Math.min(600, Number(body.focused) || 0));
      if (minutes > 0) {
        const habit = readHabit();
        const key = localDate();
        const day = habitDay(habit, key);
        day.focused = Math.round((day.focused || 0) + minutes);
        habit.activeMs = (habit.activeMs || 0) + minutes * 60000;
        writeHabit(habit);
        return sendJson(res, 200, habitSummary());
      }
      return sendJson(res, 200, habitSummary());
    }

    if (action === 'reset-today' && method === 'POST') {
      const habit = readHabit();
      delete habit.days[localDate()];
      writeHabit(habit);
      return sendJson(res, 200, habitSummary());
    }

    if (action === 'run-reminder' && method === 'POST') {
      const h = habitSummary();
      const goal = h.today.goal;
      const words = h.today.words;
      const ok = notify(
        words >= goal ? '今天的写作目标已达成了 ✓' : '该写点东西了',
        words >= goal
          ? `今天写了 ${words} 字，连续 ${h.streak} 天。`
          : `今天写了 ${words} / ${goal} 字，回 Studio 写 10 分钟。`,
      );
      return sendJson(res, 200, { ok, notified: ok });
    }
  }

  /* ---- 草稿箱 ---- */
  if (seg === 'drafts') {
    if (!id) {
      if (method === 'GET') return sendJson(res, 200, await listDrafts());
      if (method === 'POST') {
        const body = await readJson(req);
        // 草稿字数也计入每日写作：按净增量记（改字、删字会互相抵消）
        const rawId = String(body.id || '').trim();
        let before = 0;
        if (/^[a-z0-9\-]{6,40}$/i.test(rawId)) {
          try {
            const prev = JSON.parse(await fsp.readFile(path.join(DRAFT_DIR, `${rawId}.json`), 'utf8'));
            before = countWords(prev.text);
          } catch { /* 新草稿 */ }
        }
        const d = await saveDraft(body || {});
        const delta = countWords(d.text) - before;
        let habitToday = null;
        // noCount：从文章转存过来的草稿，字数已经在正文里计过，不能重复算
        if (delta > 0 && !body.noCount) habitToday = logWords(delta, '草稿');
        return sendJson(res, 200, {
          ok: true, id: d.id, updatedAt: d.updatedAt, words: countWords(d.text),
          habit: habitToday ? { today: habitToday.today, streak: habitToday.streak } : null,
        });
      }
    }
    if (id && method === 'DELETE') return sendJson(res, 200, await deleteDraft(id));
  }

  /* ---- 文章列表 ---- */
  if (seg === 'posts' && !id) {
    if (method === 'GET') return sendJson(res, 200, await listArticles());
    if (method === 'POST') {
      const body = await readJson(req);
      const slug = String(body.slug || '').trim();
      assertSlug(slug);
      const target = path.join(POSTS_DIR, `${slug}.md`);
      if (fs.existsSync(target)) return fail(res, 409, `已存在同名文章：${slug}.md`);

      const meta = sanitizeMeta(body);
      meta.date = normalizeDate(meta.date);
      const md = composeMarkdown(meta, body.body);
      await fsp.mkdir(POSTS_DIR, { recursive: true });
      await fsp.writeFile(target, md, 'utf8');
      return sendJson(res, 200, { ok: true, slug });
    }
  }

  /* ---- 单篇文章 ---- */
  if (seg === 'posts' && id) {
    assertSlug(id);
    const target = path.join(POSTS_DIR, `${id}.md`);

    if (parts[3] === 'duplicate' && method === 'POST') {
      const body = await readJson(req);
      const next = String(body.slug || '').trim();
      assertSlug(next);
      const dest = path.join(POSTS_DIR, `${next}.md`);
      if (fs.existsSync(dest)) return fail(res, 409, `已存在同名文章：${next}.md`);
      if (!fs.existsSync(target)) return fail(res, 404, '源文章不存在');
      let raw = await fsp.readFile(target, 'utf8');
      const { meta, body: bd } = parseFrontmatter(raw);
      raw = composeMarkdown({ ...meta, date: localDate() }, bd);
      await fsp.writeFile(dest, raw, 'utf8');
      return sendJson(res, 200, { ok: true, slug: next });
    }

    if (method === 'GET') {
      if (!fs.existsSync(target)) return fail(res, 404, '文章不存在');
      const stat = await fsp.stat(target);
      return sendJson(res, 200, toArticle(id, await fsp.readFile(target, 'utf8'), stat));
    }

    if (method === 'PUT') {
      if (!fs.existsSync(target)) return fail(res, 404, '文章不存在');
      const body = await readJson(req);
      const prevRaw = await fsp.readFile(target, 'utf8');
      const prev = parseFrontmatter(prevRaw);

      const meta = sanitizeMeta(body);
      meta.date = formatStoredDate(body.date, prev.meta.date);
      // 作者自己加的 frontmatter 字段先铺进来，sanitizeMeta 的结果覆盖标准字段
      const merged = { ...prev.meta, ...stripUndef(meta) };
      if (!('hot' in meta) || meta.hot !== true) delete merged.hot;
      if (!meta.password) delete merged.password;
      if (!meta.description) delete merged.description;
      if (!meta.pdf) delete merged.pdf;

      const md = composeMarkdown(merged, body.body, {
        trailingNewline: /\n$/.test(prevRaw),
        keepKeys: new Set(Object.keys(prev.meta)),
      });

      // 内容没变就不碰文件，避免 mtime 抖动和多余的 git diff
      const changed = md !== prevRaw;
      if (changed) await fsp.writeFile(target, md, 'utf8');
      const stat = await fsp.stat(target);
      return sendJson(res, 200, {
        ok: true,
        changed,
        mtime: Math.round(stat.mtimeMs),
        words: countWords(cleanBody(body.body)),
      });
    }

    if (method === 'DELETE') {
      if (!fs.existsSync(target)) return fail(res, 404, '文章不存在');
      await fsp.unlink(target);
      const enc = path.join(ENCRYPTED_DIR, `${id}.json`);
      if (fs.existsSync(enc)) await fsp.unlink(enc);
      return sendJson(res, 200, { ok: true });
    }
  }

  /* ---- 重命名 ---- */
  if (seg === 'rename' && method === 'POST') {
    const body = await readJson(req);
    const from = String(body.from || '').trim();
    const to = String(body.to || '').trim();
    assertSlug(from); assertSlug(to);
    const src = path.join(POSTS_DIR, `${from}.md`);
    const dst = path.join(POSTS_DIR, `${to}.md`);
    if (!fs.existsSync(src)) return fail(res, 404, '原文章不存在');
    if (fs.existsSync(dst)) return fail(res, 409, '目标文件名已存在');
    await fsp.rename(src, dst);
    const encFrom = path.join(ENCRYPTED_DIR, `${from}.json`);
    if (fs.existsSync(encFrom)) await fsp.rename(encFrom, path.join(ENCRYPTED_DIR, `${to}.json`));
    return sendJson(res, 200, { ok: true, slug: to });
  }

  /* ---- 图片上传 ---- */
  if (seg === 'upload' && method === 'POST') {
    const name = String(url.searchParams.get('name') || 'image.png');
    const buf = await readBody(req, 24 * 1024 * 1024);
    if (!buf.length) return fail(res, 400, '空文件');
    const month = localDate().slice(0, 7).replace('-', '');
    const dir = path.join(UPLOAD_DIR, month);
    await fsp.mkdir(dir, { recursive: true });
    const ext = (path.extname(name) || '.png').toLowerCase();
    const base = path.basename(name, path.extname(name)).replace(/[^\w\-]+/g, '-').slice(0, 40) || 'img';
    let file = `${base}${ext}`;
    let n = 1;
    while (fs.existsSync(path.join(dir, file))) file = `${base}-${n++}${ext}`;
    await fsp.writeFile(path.join(dir, file), buf);
    return sendJson(res, 200, { ok: true, url: `/uploads/${month}/${file}` });
  }

  /* ---- 图床（蜜蜂图床） ---- */
  if (seg === 'imgbed') {
    const action = parts[2] || '';

    if ((action === 'config' || !action) && method === 'GET') {
      const c = readImgbedConfig();
      return sendJson(res, 200, {
        base: c.base,
        hasToken: !!c.token,
        tokenMasked: maskToken(c.token),
        strategyId: c.strategyId,
      });
    }

    if ((action === 'config' || !action) && method === 'POST') {
      const body = await readJson(req);
      const patch = {};
      if (body.base !== undefined) patch.base = String(body.base || '').trim();
      // token 留空 = 保留原值，避免点一次「保存」就把凭据清掉
      if (body.token !== undefined && String(body.token || '').trim()) {
        patch.token = String(body.token).trim();
      }
      if (body.strategyId !== undefined) patch.strategyId = Number(body.strategyId) || 0;
      const c = writeImgbedConfig(patch);
      strategyCache = { key: '', id: 0, at: 0 };
      return sendJson(res, 200, {
        ok: true,
        base: c.base,
        hasToken: !!c.token,
        tokenMasked: maskToken(c.token),
        strategyId: c.strategyId,
      });
    }

    if (action === 'check' && method === 'POST') {
      const c = readImgbedConfig();
      if (!c.token) return sendJson(res, 200, { ok: false, message: '还没填 Token' });
      try {
        const probe = await beeFetch(c.base + '/api/v1/strategies', { headers: authHeaders(c.token) });
        const json = await probe.json();
        const list = json && json.data && json.data.strategies;
        const sid = Array.isArray(list) && list.length ? Number(list[0].id) : 0;
        if (!sid) throw new Error((json && json.message) || '获取储存策略失败，请检查 API 地址');
        // 个人访问令牌若只拿到游客策略，说明 Token 没被站点识别
        if (c.token.includes('|') && /游客|guest/i.test(String(list[0].name || ''))) {
          return sendJson(res, 200, {
            ok: false,
            strategyId: sid,
            message: '地址可达，但 Token 未生效：当前按游客身份。请检查 Token 是否填对。',
          });
        }
        return sendJson(res, 200, { ok: true, strategyId: sid, message: `连接正常 · ${list[0].name || '储存策略'} #${sid}` });
      } catch (e) {
        return sendJson(res, 200, { ok: false, message: e.message });
      }
    }

    if (action === 'photos' && method === 'GET') {
      const c = readImgbedConfig();
      const page = Math.max(1, Math.floor(Number(url.searchParams.get('page')) || 1));
      const q = String(url.searchParams.get('q') || '').trim().slice(0, 80);
      const o = url.searchParams.get('order');
      const order = ['newest', 'earliest', 'utmost', 'least'].includes(o) ? o : 'newest';
      try {
        const r = await fetchBeePhotos(c, page, q, order);
        return sendJson(res, 200, { ok: true, ...r });
      } catch (e) {
        return sendJson(res, 200, { ok: false, message: e.message || '读取相册失败' });
      }
    }

    if (action === 'upload' && method === 'POST') {
      const c = readImgbedConfig();
      const name = String(url.searchParams.get('name') || 'image.png');
      const buf = await readBody(req, 24 * 1024 * 1024);
      if (!buf.length) return fail(res, 400, '空文件');
      try {
        const r = await uploadToBeeimg(buf, name, c);
        return sendJson(res, 200, { ok: true, ...r });
      } catch (e) {
        return sendJson(res, 200, { ok: false, message: e.message || '上传失败' });
      }
    }
  }

  /* ---- AI 助手（智谱 GLM / MiniMax，本地服务代发，Key 不出本机） ---- */
  if (seg === 'ai') {
    const action = parts[2] || '';

    if (action === 'config' && method === 'GET') {
      return sendJson(res, 200, aiPublicConfig());
    }

    if (action === 'config' && method === 'POST') {
      const body = await readJson(req);
      const patch = {};
      if (body.provider !== undefined) patch.provider = String(body.provider || '').trim();
      if (body.base !== undefined) patch.base = String(body.base || '').trim();
      if (body.model !== undefined) patch.model = String(body.model || '').trim();
      // Key 留空 = 保留原值，避免点一次「保存」把凭据清掉
      if (body.key !== undefined && String(body.key || '').trim()) patch.key = String(body.key).trim();
      if (body.clearKey) patch.clearKey = true;
      writeAiConfig(patch);
      return sendJson(res, 200, { ok: true, ...aiPublicConfig() });
    }

    if (action === 'test' && method === 'POST') {
      const body = await readJson(req);
      const cfg = readAiConfig();
      const provider = AI_PROVIDERS[body.provider] ? body.provider : cfg.provider;
      const saved = readProviderConfig(readConfig(), provider);
      const pname = AI_PROVIDERS[provider].name;
      const key = String(body.key || '').trim() || saved.key;
      const model = String(body.model || '').trim() || saved.model;
      const base = (String(body.base || '').trim() || saved.base).replace(/\/+$/, '');
      if (!key) return sendJson(res, 200, { ok: false, message: `还没填 ${pname} 的 API Key` });
      const t0 = Date.now();
      try {
        const payload = aiRequestBody(provider, model, [{ role: 'user', content: '请只回复两个字：正常' }], false, {
          stream: false,
          max_tokens: 32,
        });
        const r = await beeFetch(base + '/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
          body: JSON.stringify(payload),
        }, 45000);
        const text = await r.text();
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON 响应 */ }
        const bizErr = aiBodyError(json);
        if (!r.ok || bizErr) {
          return sendJson(res, 200, { ok: false, message: aiErrorText(r.ok ? 400 : r.status, json, text.slice(0, 200), model, provider) });
        }
        const reply = json && json.choices && json.choices[0] && json.choices[0].message
          ? String(json.choices[0].message.content || '').trim() : '';
        return sendJson(res, 200, {
          ok: true,
          message: `连接正常 · ${pname} · ${model} · ${Date.now() - t0}ms${reply ? ' · 回复「' + reply.slice(0, 12) + '」' : ''}`,
        });
      } catch (e) {
        return sendJson(res, 200, { ok: false, message: `连不上 ${pname} 接口：` + (e && e.message ? e.message : '网络错误') });
      }
    }

    if (action === 'chat' && method === 'POST') {
      const body = await readJson(req);
      const cfg = readAiConfig();
      const pname = AI_PROVIDERS[cfg.provider].name;
      if (!cfg.key) return fail(res, 400, `还没配置 ${pname} 的 API Key：点助手面板右上角「设置」填一下`);
      const messages = aiNormalizeMessages(body.messages);
      if (!messages.length) return fail(res, 400, '消息为空');
      const model = String(body.model || '').trim() || cfg.model;
      const thinking = body.thinking === true;
      const payload = aiRequestBody(cfg.provider, model, messages, thinking, { stream: true });

      const ac = new AbortController();
      res.on('close', () => { if (!res.writableEnded) ac.abort(); });
      let upstream;
      try {
        upstream = await fetch(cfg.base + '/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.key, Accept: 'text/event-stream' },
          body: JSON.stringify(payload),
          signal: ac.signal,
        });
      } catch (e) {
        if (ac.signal.aborted) return;
        return fail(res, 502, `连不上 ${pname} 接口：` + (e && e.message ? e.message : '网络错误'));
      }
      if (!upstream.ok || !upstream.body) {
        const text = await upstream.text().catch(() => '');
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON 响应 */ }
        return fail(res, 502, aiErrorText(upstream.status, json, text.slice(0, 300), model, cfg.provider));
      }

      // 把上游 SSE 拆成 NDJSON：{r:思考增量} {t:正文增量} {e:错误} {done,usage}
      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
        Connection: 'keep-alive',
      });
      const send = (o) => { if (!res.writableEnded) res.write(JSON.stringify(o) + '\n'); };
      const dec = new TextDecoder();
      let buf = '', usage = null, got = false, bizSent = false;
      try {
        const reader = upstream.body.getReader();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line || line.startsWith(':') || !line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (!data || data === '[DONE]') continue;
            let j = null;
            try { j = JSON.parse(data); } catch { continue; }
            const bizErr = aiBodyError(j);
            if (bizErr && !(j.choices && j.choices.length)) {
              if (!bizSent) { bizSent = true; send({ e: aiErrorText(400, { error: bizErr }, '', model, cfg.provider) }); }
              continue;
            }
            if (j.usage) usage = j.usage;
            const ch = j.choices && j.choices[0];
            const d = (ch && ch.delta) || {};
            if (typeof d.reasoning_content === 'string' && d.reasoning_content) { got = true; send({ r: d.reasoning_content }); }
            if (typeof d.content === 'string' && d.content) { got = true; send({ t: d.content }); }
          }
        }
        if (!got && !bizSent) send({ e: '模型没有返回内容（可能被限流或触发内容审核），可以换个模型或重试' });
      } catch (e) {
        if (!ac.signal.aborted) send({ e: '读取回复中断：' + (e && e.message ? e.message : '连接断开') });
      }
      send({ done: true, usage });
      res.end();
      return;
    }
  }

  /* ---- 打开文件所在目录 ---- */
  if (seg === 'reveal' && method === 'POST') {
    const body = await readJson(req);
    const slug = String(body.slug || '');
    assertSlug(slug);
    const target = path.join(POSTS_DIR, `${slug}.md`);
    if (process.platform === 'win32') {
      spawn('explorer.exe', ['/select,', target], { detached: true, windowsHide: true }).unref();
    }
    return sendJson(res, 200, { ok: true });
  }

  /* ---- 预览服务 ---- */
  if (seg === 'preview') {
    if (method === 'GET') return sendJson(res, 200, { running: !!previewProc, port: 4321, log: previewLog.slice(-40) });
    const body = await readJson(req);
    if (body.action === 'stop') return sendJson(res, 200, stopPreview());
    return sendJson(res, 200, startPreview());
  }

  /* ---- 流式任务 ---- */
  if (seg === 'run' && method === 'POST') {
    const body = await readJson(req);
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    });
    const log = (line) => { if (!res.writableEnded) res.write(line + '\n'); };
    try {
      const action = body.action;

      if (action === 'publish') {
        log('⚡ 开始一键发布');
        const result = await publishFlow(log, { message: body.message, skipBuild: !!body.skipBuild });
        log(result.ok ? '\n✅ 发布流程结束' : '\n❌ 发布流程中断');
        if (result.ok) log('__DONE_OK__');
      } else if (action === 'encrypt') {
        const [exe, args] = cmd('encrypt');
        const code = await run(exe, args, log);
        log(code === 0 ? '__DONE_OK__' : `退出码 ${code}`);
      } else if (action === 'build') {
        const [exe, args] = cmd('build');
        const code = await run(exe, args, log);
        log(code === 0 ? '__DONE_OK__' : `退出码 ${code}`);
      } else if (action === 'git-status') {
        log('$ git status -sb');
        await run(GIT || 'git', ['status', '-sb'], log);
        log('__DONE_OK__');
      } else if (action === 'git-log') {
        await run(GIT || 'git', ['log', '--oneline', '-12', '--graph'], log);
        log('__DONE_OK__');
      } else if (action === 'git-pull') {
        const code = await run(GIT || 'git', ['pull', '--ff-only'], log);
        log(code === 0 ? '__DONE_OK__' : `退出码 ${code}`);
      } else {
        log('未知动作: ' + action);
      }
    } catch (e) {
      log('✗ ' + e.message);
    }
    res.end();
    return;
  }

  return fail(res, 404, '接口不存在: ' + url.pathname);
}

function sanitizeMeta(body) {
  const meta = {
    title: String(body.title || '').trim() || '未命名',
    date: normalizeDate(body.date),
    category: CATEGORIES.includes(body.category) ? body.category : '记录',
    description: String(body.description || '').trim(),
    type: TYPES.includes(body.type) ? body.type : 'article',
    origin: ORIGINS.includes(body.origin) ? body.origin : 'original',
    access: ACCESSES.includes(body.access) ? body.access : 'public',
    hot: body.hot === true,
    pdf: String(body.pdf || '').trim(),
    password: '',
  };
  if (meta.access === 'protected') {
    meta.password = String(body.password || '').trim();
  }
  meta.tags = Array.isArray(body.tags)
    ? [...new Set(body.tags.map(t => String(t).trim().replace(/^#/, '').slice(0, 16)).filter(Boolean))].slice(0, 20)
    : [];
  return meta;
}

/** 丢掉空值，方便把 sanitizeMeta 的结果合并进原有 frontmatter */
function stripUndef(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null || v === '') continue;
    out[k] = v;
  }
  return out;
}

/* ══════════════════════════ 每日写作提醒 ══════════════════════════ */

const NOTIFY_CMD = `
$ErrorActionPreference='SilentlyContinue'
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime] > $null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType=WindowsRuntime] > $null
$tpl = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
$texts = $tpl.GetElementsByTagName('text')
$texts.Item(0).AppendChild($tpl.CreateTextNode($env:STUDIO_TOAST_TITLE)) > $null
$texts.Item(1).AppendChild($tpl.CreateTextNode($env:STUDIO_TOAST_BODY)) > $null
$toast = [Windows.UI.Notifications.ToastNotification]::new($tpl)
try {
  $aumid = (Get-StartApps | Where-Object { $_.AppID -like 'Microsoft.Windows.PowerShell*' } | Select-Object -First 1).AppID
  if (-not $aumid) { $aumid = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe' }
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($aumid).Show($toast)
} catch {
  Add-Type -AssemblyName System.Windows.Forms
  $n = New-Object System.Windows.Forms.NotifyIcon
  $n.Icon = [System.Drawing.SystemIcons]::Information
  $n.Visible = $true
  $n.ShowBalloonTip(8000, $env:STUDIO_TOAST_TITLE, $env:STUDIO_TOAST_BODY, [System.Windows.Forms.ToolTipIcon]::Info)
}`;

function notify(title, body) {
  try {
    if (process.platform === 'win32') {
      const ps = which('powershell') || which('pwsh');
      if (!ps) return false;
      const child = spawn(ps, ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', NOTIFY_CMD], {
        windowsHide: true,
        env: { ...process.env, STUDIO_TOAST_TITLE: title, STUDIO_TOAST_BODY: body },
        stdio: 'ignore',
        detached: false,
      });
      child.on('error', () => { /* 通知失败不影响主流程 */ });
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function tickReminder() {
  const habit = readHabit();
  if (!habit.remindersOn || !habit.remindAt) return;
  const now = new Date();
  const key = localDate(now);
  if (habit.lastNotifyDate === key) return;
  const [h, m] = habit.remindAt.split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return;
  const target = new Date(now);
  target.setHours(h, m, 0, 0);
  if (now < target) return;

  const words = habit.days[key]?.words || 0;
  const goal = Math.max(1, Number(habit.dailyGoal) || 1);
  const title = words >= goal ? '今天的写作目标已达成了 ✓' : '还没动笔 —— 今天也没写吗？';
  const body = words >= goal
    ? `今天写了 ${words} 字，连续 ${calcStreak(habit)} 天。再补两句就是额外的。`
    : `今天写了 ${words} / ${goal} 字，去 Studio 写 10 分钟吧。`;
  if (notify(title, body)) {
    habit.lastNotifyDate = key;
    writeHabit(habit);
  }
}

/* ══════════════════════════ 主服务 ══════════════════════════ */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);

  try {
    if (url.pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.headers['x-studio'] !== '1') {
        return fail(res, 403, '缺少 X-Studio 请求头');
      }
      return await handleApi(req, res, url);
    }

    if (url.pathname.startsWith('/vendor/')) {
      const target = safeJoin(VENDOR_DIR, url.pathname.slice('/vendor/'.length));
      if (target && await serveStatic(res, target)) return;
      return fail(res, 404, 'not found');
    }

    if (url.pathname.startsWith('/uploads/')) {
      const target = safeJoin(UPLOAD_DIR, url.pathname.slice('/uploads/'.length));
      if (target && await serveStatic(res, target)) return;
      return fail(res, 404, 'not found');
    }

    const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const target = safeJoin(PUBLIC_DIR, rel);
    if (target && await serveStatic(res, target)) return;

    // SPA 兜底
    if (await serveStatic(res, path.join(PUBLIC_DIR, 'index.html'))) return;
    fail(res, 404, 'not found');
  } catch (e) {
    if (!res.headersSent) fail(res, e.code || 500, e.message || '服务器错误');
    else res.end();
  }
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.log(`\n  端口 ${PORT} 已被占用 —— 大概率是 Studio 已经在运行了。`);
    console.log(`  直接打开：http://${HOST}:${PORT}\n`);
    if (!process.env.STUDIO_NO_OPEN) {
      spawn('cmd', ['/c', 'start', '', `http://${HOST}:${PORT}`], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    }
    setTimeout(() => process.exit(0), 800);
    return;
  }
  console.error('服务启动失败:', e);
  process.exit(1);
});

const reminderTimer = setInterval(tickReminder, 30 * 1000);
reminderTimer.unref?.();

server.listen(PORT, HOST, () => {
  const line = '─'.repeat(52);
  console.log(line);
  console.log('  Guiyihan Studio · 本地写作工作台');
  console.log(line);
  console.log(`  地址      http://127.0.0.1:${PORT}`);
  console.log(`  手机访问  http://<你的电脑IP>:${PORT}`);
  console.log(`  项目      ${ROOT}`);
  console.log(`  运行时    ${BUN ? 'bun ✓' : 'bun ✗（改用 node 直跑）'}   git ${GIT ? '✓' : '✗'}`);
  console.log(`  依赖      ${HAS_MODULES ? 'node_modules ✓' : 'node_modules ✗ 请先 bun install'}`);
  console.log(line);
  console.log('  关闭窗口或 Ctrl+C 退出\n');

  if (!process.env.STUDIO_NO_OPEN) {
    const opener = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', `http://${HOST}:${PORT}`]]
      : process.platform === 'darwin' ? ['open', [`http://${HOST}:${PORT}`]]
        : ['xdg-open', [`http://${HOST}:${PORT}`]];
    try { spawn(opener[0], opener[1], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch { /* ignore */ }
  }
});

process.on('SIGINT', () => {
  stopPreview();
  process.exit(0);
});
