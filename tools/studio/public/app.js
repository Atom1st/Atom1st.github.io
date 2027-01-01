/* ═══════════════════════════════════════════════════════════
   Guiyihan Studio · 前端逻辑
   ═══════════════════════════════════════════════════════════ */

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

const state = {
  posts: [],
  current: null,
  dirty: false,
  suppressDirty: false,
  cat: '',
  keyword: '',
  meta: null,
  vditor: null,
  busy: false,
  previewRunning: false,
  savedAt: null,
  eol: '\n',
  view: 'posts',
  // 习惯
  habit: null,
  session: null,          // { startWords, goal, startedAt }
  focus: false,
  activeMs: 0,            // 本轮专注累计毫秒
  lastInputAt: 0,
  habitDirty: { cats: {}, focused: 0 },
  tags: {},               // { slug: [tag] } 本地选题标签
  postTags: [],           // 文章标签（写入 frontmatter，会发布）
  lastWords: 0,
  // 草稿
  drafts: [],
  draftId: '',
  draftTimer: null,
  autoSaveTimer: null,
};

const TAGS_FILE = 'studio-tags';

/* ─────────────────────── 基础工具 ─────────────────────── */

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

async function api(path, { method = 'GET', body } = {}) {
  const opts = { method, headers: {} };
  if (method !== 'GET') {
    opts.headers['X-Studio'] = '1';
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body || {});
  }
  const res = await fetch(path, opts);
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  if (!res.ok) throw new Error((data && data.error) || `请求失败 (${res.status})`);
  return data;
}

let toastTimer = null;
function toast(msg, isErr = false) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.toggle('err', !!isErr);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
}

function fmtDate(d) {
  return (d || '').slice(0, 10);
}

function countWords(text) {
  const t = String(text || '').replace(/```[\s\S]*?```/g, ' ').replace(/`[^`]*`/g, ' ');
  const cjk = (t.match(/[\u4e00-\u9fa5]/g) || []).length;
  const en = (t.match(/[A-Za-z0-9]+/g) || []).length;
  return cjk + en;
}

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 统一用编辑器内容取字数 */
function editorWords() {
  return state.vditor ? countWords(state.vditor.getValue()) : 0;
}

/* ─────────────────────── 主题 ─────────────────────── */

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  localStorage.setItem('studio-theme', theme);
  if (state.vditor) {
    try {
      state.vditor.setTheme(theme === 'dark' ? 'dark' : 'light', theme === 'dark' ? 'dark' : 'light', 'github');
    } catch { /* ignore */ }
  }
}

function initTheme() {
  const saved = localStorage.getItem('studio-theme');
  const sysDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  applyTheme(saved || (sysDark ? 'dark' : 'light'));
}

/* ─────────────────────── Vditor ─────────────────────── */

async function uploadHandler(files) {
  const file = files && files[0];
  if (!file) return null;
  try {
    const buf = await file.arrayBuffer();
    const res = await fetch('/api/upload?name=' + encodeURIComponent(file.name || 'image.png'), {
      method: 'POST',
      headers: { 'X-Studio': '1', 'Content-Type': 'application/octet-stream' },
      body: buf,
    });
    const json = await res.json();
    if (!res.ok) throw new Error(json.error || '上传失败');
    return {
      msg: '',
      code: 0,
      data: { errFiles: [], succMap: { [file.name]: json.url } },
    };
  } catch (e) {
    toast('图片上传失败：' + e.message, true);
    return null;
  }
}

function initVditor() {
  return new Promise((resolve) => {
    const dark = document.documentElement.getAttribute('data-theme') === 'dark';
    state.vditor = new Vditor('vditor', {
      cdn: '/vendor',
      mode: 'ir',
      lang: 'zh_CN',
      placeholder: '',
      cache: { enable: false },
      counter: { enable: false },
      tab: '  ',
      height: '100%',
      preview: {
        delay: 180,
        math: { engine: 'KaTeX', inlineDigit: true },
        hljs: { lineNumber: true, style: 'github' },
        markdown: { toc: true, mark: true },
        theme: {
          current: dark ? 'dark' : 'light',
        },
      },
      toolbar: [
        'headings', 'bold', 'italic', 'strike', '|',
        'list', 'ordered-list', 'check', '|',
        'quote', 'line', 'code', 'inline-code', '|',
        'link', 'table', 'upload', '|',
        'undo', 'redo', '|',
        'edit-mode', 'both', 'preview', 'fullscreen',
      ],
      toolbarConfig: { pin: true },
      upload: { handler: uploadHandler },
      input: () => {
        state.lastInputAt = Date.now();
        if (!state.suppressDirty) markDirty();
      },
      after: () => resolve(),
    });
  });
}

/* ─────────────────────── 左侧视图切换 ─────────────────────── */

function switchView(view) {
  state.view = view;
  $$('.nav-btn').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  $$('.rail-view').forEach(v => v.classList.toggle('active', v.dataset.view === view));
  if (view === 'today') renderHabit();
  if (view === 'drafts') loadDrafts().catch(() => {});
}

/* ─────────────────────── 列表 ─────────────────────── */

function renderChips() {
  const cats = ['全部', ...(state.meta ? state.meta.categories : [])];
  $('#catChips').innerHTML = cats.map(c => {
    const val = c === '全部' ? '' : c;
    return `<button class="chip${state.cat === val ? ' on' : ''}" data-cat="${esc(val)}">${esc(c)}</button>`;
  }).join('');
}

function filteredPosts() {
  const kw = state.keyword.trim().toLowerCase();
  return state.posts.filter(p => {
    if (state.cat && p.category !== state.cat) return false;
    if (!kw) return true;
    return (p.title + ' ' + p.slug + ' ' + p.description + ' ' + p.body).toLowerCase().includes(kw);
  });
}

function renderList() {
  const list = $('#postList');
  const items = filteredPosts();
  $('#listCount').textContent = `${items.length} 篇`;
  $('#listFilter').textContent = state.cat ? `／${state.cat}` : (state.keyword ? '／搜索中' : '');

  if (!items.length) {
    list.innerHTML = `<li class="list-empty">没有匹配的文章</li>`;
    return;
  }

  list.innerHTML = items.map(p => {
    const flags = [];
    if (p.access === 'protected') flags.push('<i class="pi-flag flag-protected">锁</i>');
    if (p.hot) flags.push('<i class="pi-flag flag-hot">热</i>');
    if (p.pdf) flags.push('<i class="pi-flag flag-pdf">PDF</i>');
    if (p.type === 'page') flags.push('<i class="pi-flag flag-page">页</i>');
    if (p.type === 'resource') flags.push('<i class="pi-flag flag-pdf">源</i>');
    if (p.date === today()) flags.push('<i class="pi-flag flag-today">今</i>');
    const on = state.current && state.current.slug === p.slug ? ' on' : '';
    const tags = (state.tags[p.slug] || []).slice(0, 3)
      .map(t => `<span class="pi-tag">${esc(t)}</span>`).join('');
    return `<li class="post-item${on}" data-slug="${esc(p.slug)}">
      <div class="pi-title"><span>${esc(p.title)}</span>${flags.join('')}</div>
      <div class="pi-meta">
        <span class="pi-cat">${esc(p.category)}</span>
        <span>${esc(p.date)}</span>
        <i class="pi-dot"></i>
        <span>${p.words} 字</span>
        ${tags}
      </div>
    </li>`;
  }).join('');
}

async function loadPosts() {
  state.posts = await api('/api/posts');
  renderList();
}

/* 后端版本自检：旧版 server.mjs 的 /api/posts 不含 tags 字段，
   会导致标签静默丢失。检测到就给出明确提示，避免误以为「保存失败」。*/
function checkBackendVersion() {
  const bar = document.getElementById('verWarn');
  if (!bar || !state.posts || !state.posts.length) return;
  const hasTagsKey = ('tags' in state.posts[0]);
  if (hasTagsKey) return;
  document.getElementById('verWarnText').textContent =
    '后端服务是旧版本：标签等新功能无法保存。请关闭 Studio 窗口后重新双击 start.cmd 启动，即可恢复。';
  bar.hidden = false;
}

/* ─────────────────────── 编辑器 ↔ 表单 ─────────────────────── */

function setSeg(container, value) {
  $$('button', container).forEach(b => b.classList.toggle('on', b.dataset.v === value));
}

let currentCatVal = '';
let currentTypeVal = 'article';
let currentOriginVal = 'original';
let currentAccessVal = 'public';

function currentCategory() { return currentCatVal; }

function renderMetaSegs() {
  const cats = state.meta ? state.meta.categories : ['记录', '文学', '理论', '学习', '生活', '评论'];
  renderSeg($('#fCategory'), cats.map(c => ({ v: c, t: c })), v => {
    currentCatVal = v; markDirty(); updateTitleMeta();
  });
  setSeg($('#fCategory'), currentCatVal || '记录');

  renderSeg($('#fType'), [{ v: 'article', t: '文章' }, { v: 'resource', t: '资源' }, { v: 'page', t: '页面' }], v => {
    currentTypeVal = v; markDirty();
  });
  setSeg($('#fType'), currentTypeVal);

  renderSeg($('#fOrigin'), [{ v: 'original', t: '原创' }, { v: 'repost', t: '搬运' }], v => {
    currentOriginVal = v; markDirty();
  });
  setSeg($('#fOrigin'), currentOriginVal);

  renderSeg($('#fAccess'), [{ v: 'public', t: '公开' }, { v: 'protected', t: '加密' }], v => {
    currentAccessVal = v;
    $('#pwdField').hidden = v !== 'protected';
    markDirty();
  });
  setSeg($('#fAccess'), currentAccessVal);
  $('#pwdField').hidden = currentAccessVal !== 'protected';
}

function renderSeg(container, options, onChange) {
  container.innerHTML = options.map(o => `<button data-v="${esc(o.v)}">${esc(o.t)}</button>`).join('');
  $$('button', container).forEach(btn => {
    btn.addEventListener('click', () => {
      setSeg(container, btn.dataset.v);
      onChange(btn.dataset.v);
    });
  });
}

function updateUrlPreview() {
  const slug = $('#fSlug').value.trim() || '…';
  $('#urlPreview').textContent = `/articles/${slug}`;
}

function updateTitleMeta() {
  const d = $('#fDate').value || '—';
  const cat = currentCategory() || '—';
  const slug = $('#fSlug').value.trim() || '—';
  $('#titleMeta').textContent = `${d}  ·  ${cat}  ·  ${slug}.md`;
}

function fillForm(a) {
  state.suppressDirty = true;
  $('#title').value = a.title || '';
  $('#fSlug').value = a.slug || '';
  $('#fDate').value = fmtDate(a.date) || today();
  $('#fDescription').value = a.description || '';
  $('#fPdf').value = a.pdf || '';
  $('#fPassword').value = a.password || '';
  $('#fHot').checked = !!a.hot;
  $('#fCommit').value = '';

  currentCatVal = a.category || '记录';
  currentTypeVal = a.type || 'article';
  currentOriginVal = a.origin || 'original';
  currentAccessVal = a.access || 'public';

  setSeg($('#fCategory'), currentCatVal);
  setSeg($('#fType'), currentTypeVal);
  setSeg($('#fOrigin'), currentOriginVal);
  setSeg($('#fAccess'), currentAccessVal);
  $('#pwdField').hidden = currentAccessVal !== 'protected';

  state.postTags = Array.isArray(a.tags) ? [...a.tags] : [];
  renderPostTags();
  renderTags(a.slug);
  updateUrlPreview();
  updateTitleMeta();
  updateWordCount();
  setTimeout(() => { state.suppressDirty = false; }, 400);
}

function collect() {
  return {
    title: $('#title').value.trim() || '未命名',
    date: $('#fDate').value || today(),
    category: currentCatVal,
    description: $('#fDescription').value.trim(),
    type: currentTypeVal,
    origin: currentOriginVal,
    access: currentAccessVal,
    password: $('#fPassword').value,
    hot: $('#fHot').checked,
    pdf: $('#fPdf').value.trim(),
    tags: [...(state.postTags || [])],
    body: state.vditor ? toEol(mdFromEditor(state.vditor.getValue()), state.eol) : '',
  };
}

function markDirty() {
  if (state.suppressDirty) return;
  if (!state.current) return;
  if (!state.dirty) {
    state.dirty = true;
    $('#saveState').textContent = '未保存';
    $('#saveState').classList.add('dirty');
    $('#statSaved').textContent = '有改动未保存';
  }
  updateWordCount();
  scheduleAutoSave();
}

function markClean() {
  state.dirty = false;
  state.savedAt = new Date();
  $('#saveState').textContent = '已保存';
  $('#saveState').classList.remove('dirty');
  $('#statSaved').textContent = '已保存 ' + state.savedAt.toTimeString().slice(0, 5);
}

let wcTimer = null;
function updateWordCount() {
  clearTimeout(wcTimer);
  wcTimer = setTimeout(() => {
    const n = editorWords();
    $('#statWords').textContent = `${n} 字 · 约 ${Math.max(1, Math.round(n / 400))} 分钟`;
    checkSession(n);
  }, 200);
}

/* ─────────────────────── 自动保存 / 专注 ─────────────────────── */

function scheduleAutoSave() {
  clearTimeout(state.autoSaveTimer);
  const delay = state.focus ? 30000 : 90000;
  state.autoSaveTimer = setTimeout(async () => {
    if (state.dirty && state.current && !state.busy) {
      const ok = await save({ silent: true });
      if (ok) $('#statSaved').textContent = '已自动保存 ' + new Date().toTimeString().slice(0, 5);
    }
  }, delay);
}

function setFocus(on) {
  state.focus = on;
  document.body.classList.toggle('focus-mode', on);
  $('#focusLabel').textContent = on ? '退出专注' : '专注';
  if (on) {
    startSession();
  } else {
    endSession({ silent: true });
  }
  setTimeout(() => { if (state.vditor && state.vditor.resize) { try { state.vditor.resize(); } catch { /* ignore */ } } }, 120);
}

/* ─────────────────────── 写作冲刺 ─────────────────────── */

function startSession() {
  const base = Math.max(50, state.habit ? state.habit.sessionGoal : 200);
  state.session = { startWords: editorWords(), goal: base, startedAt: Date.now() };
  state.activeMs = 0;
  state.lastInputAt = Date.now();
  $('#sessionBar').hidden = false;
  checkSession(editorWords());
  flushHabit();
}

function endSession({ silent = false } = {}) {
  if (!state.session) return;
  const written = Math.max(0, editorWords() - state.session.startWords);
  const minutes = Math.max(0, Math.round(state.activeMs / 60000));
  state.session = null;
  $('#sessionBar').hidden = true;
  flushHabit();
  if (!silent) {
    toast(`本次冲刺：${written} 字 · 专注 ${minutes} 分钟`);
  }
}

function checkSession(words) {
  if (!state.session) return;
  const delta = words - state.session.startWords;
  const goal = state.session.goal;
  const pct = Math.max(0, Math.min(100, Math.round((delta / goal) * 100)));
  $('#sbFill').style.width = pct + '%';
  $('#sbText').textContent = `${Math.max(0, delta)} / ${goal} 字`;
  if (delta >= goal && !state.session.done) {
    state.session.done = true;
    $('#sbText').textContent = `✓ ${delta} / ${goal} 字，达标`;
    toast('冲刺达标，站起来走两步 👏');
  }
}

/* ─────────────────────── 写作习惯：计数上报 ─────────────────────── */

let habitTickTimer = null;

function startHabitTicker() {
  // 每 3 秒：专注计时 + 字数净增量累积到本地待上报
  habitTickTimer = setInterval(() => {
    const now = editorWords();

    // 只有「真的敲了键盘」才算写作：切换文章、外部改了文件导致的内容变化不计分
    const typedRecently = Date.now() - state.lastInputAt < 8000;

    if (state.focus && Date.now() - state.lastInputAt < 5 * 60 * 1000) {
      state.activeMs += 3000;
      // 只把增量报给后端，别每次都报总量（否则专注时长会翻倍累加）
      state.habitDirty.focused = Math.floor(state.activeMs / 60000);
    }

    // 字数净增量按当前文章分类归账（热力图颜色用）；只记正向，避免删字把累计冲成负数
    if (typedRecently && state.current && now > state.lastWords) {
      const add = now - state.lastWords;
      if (add <= 2000) {
        const cat = currentCatVal || '其他';
        state.habitDirty.cats[cat] = (state.habitDirty.cats[cat] || 0) + add;
      }
    }
    state.lastWords = now;
    const dirtyCount = Object.values(state.habitDirty.cats).reduce((s, v) => s + v, 0);
    if (dirtyCount >= 20) flushHabit();
  }, 3000);

  // 每 20 秒把专注分钟数也报一次
  setInterval(() => { if (state.habitDirty.focused > 0) flushHabit(); }, 20000);

  window.addEventListener('beforeunload', () => { flushHabit(true); });
}

let flushing = false;
async function flushHabit(beacon = false) {
  const cats = state.habitDirty.cats;
  const focused = state.habitDirty.focused;
  const catKeys = Object.keys(cats);
  if (!catKeys.length && !focused) return;
  const payload = { focused };
  if (catKeys.length) payload.cats = { ...cats };
  state.habitDirty.cats = {};
  state.habitDirty.focused = 0;

  try {
    if (beacon && navigator.sendBeacon) {
      const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
      navigator.sendBeacon('/api/habit/log', blob);
      return;
    }
    state.habit = await api('/api/habit/log', { method: 'POST', body: payload });
    renderHabit();
    renderStreak();
  } catch {
    // 失败就把数据还回去，下次再报
    for (const [k, v] of Object.entries(payload.cats || {})) {
      state.habitDirty.cats[k] = (state.habitDirty.cats[k] || 0) + v;
    }
    state.habitDirty.focused += focused;
  }
}

function renderStreak() {
  if (!state.habit) return;
  const s = state.habit.streak;
  const done = state.habit.today.done;
  $('#statStreak').textContent = s > 0 ? `🔥 连续 ${s} 天` : '今天还没开始';
  $('#statStreak').classList.toggle('hot', s > 0);
  $('#statStreak').classList.toggle('done', done);
  $('#statToday').textContent = `今日 ${state.habit.today.words} / ${state.habit.today.goal} 字`;
  const badge = $('#navBadge');
  badge.hidden = done;
  if (!done) badge.textContent = `${Math.min(99, Math.round((state.habit.today.words / state.habit.today.goal) * 100))}%`;
  document.title = (done ? '✓ ' : '') + `Studio · ${state.habit.today.words}/${state.habit.today.goal} 字`;
}

function renderHabit() {
  const h = state.habit;
  if (!h) return;
  const { words, goal } = h.today;

  // 圆环
  const r = 52;
  const c = 2 * Math.PI * r;
  const pct = Math.max(0, Math.min(1, words / goal));
  const fg = $('#ringFg');
  fg.setAttribute('stroke-dasharray', String(c));
  fg.setAttribute('stroke-dashoffset', String(c * (1 - pct)));
  fg.classList.toggle('full', pct >= 1);

  $('#tTodayWords').textContent = words;
  $('#tTodayGoal').textContent = `/ ${goal} 字`;
  $('#tStreak').textContent = h.streak;
  $('#tLongest').textContent = h.longest;
  $('#tRate').textContent = h.rate30 + '%';
  $('#tTotal').textContent = h.totalWords >= 10000 ? (h.totalWords / 10000).toFixed(1) + '万' : h.totalWords;

  const left = Math.max(0, goal - words);
  $('#tTip').textContent = pct >= 1
    ? `今天目标已达成，连续 ${h.streak} 天。多写的都算利息。`
    : words === 0
      ? '还没开始，写一句也算。'
      : `还差 ${left} 字达标，大概 ${Math.max(1, Math.round(left / 300))} 分钟的事。`;

  // 热力图：CSS Grid —— 第一列星期，第一行列头，其余 5×7 格子撑满宽度
  const heat = h.heat || [];
  // 深度分 4 级：0 / 不足半目标 / 过半 / 达标 / 翻倍
  const level = (w) => w === 0 ? 0 : w < goal * 0.5 ? 1 : w < goal ? 2 : w < goal * 2 ? 3 : 4;
  const cols = [];
  for (let i = 0; i < heat.length; i += 7) cols.push(heat.slice(i, i + 7));
  const dayNames = ['日', '一', '二', '三', '四', '五', '六'];
  let grid = `<span class="hg-corner"></span>`;
  grid += cols.map((col, ci) => {
    const first = col[0];
    const isMonthStart = ci === 0 || first.date.slice(5, 7) !== cols[ci - 1][0].date.slice(5, 7);
    const label = isMonthStart
      ? `${parseInt(first.date.slice(5, 7), 10)}月`
      : `${parseInt(first.date.slice(8), 10)}`;
    return `<span class="hg-col-head">${label}</span>`;
  }).join('');
  for (let r = 0; r < 7; r++) {
    grid += `<span class="hg-row-head">${dayNames[r]}</span>`;
    for (const col of cols) {
      const d = col[r];
      const lv = ' l' + level(d.words);
      const pc = d.peak ? ' c-' + d.peak : '';
      const cls = d.future ? ' future' : lv + pc + (d.date === h.today.date ? ' today' : '');
      const catName = d.peak ? ' · 多在「' + d.peak + '」' : '';
      const tip = d.future ? '' : `${d.date} · ${d.words} 字${catName}${d.focused ? ' · 专注 ' + d.focused + ' 分' : ''}`;
      grid += `<i class="h-cell${cls}" title="${esc(tip)}"></i>`;
    }
  }
  $('#tHeat').innerHTML = grid;
  $('#tHeatRange').textContent = `${heat[0]?.date || ''} ~ ${heat[heat.length - 1]?.date || ''}`;

  // 图例：各分类色样
  const catColors = { '记录': '#0969DA', '文学': '#8250DF', '理论': '#1A7F64', '学习': '#3FB950', '生活': '#F0883E', '评论': '#CF222E', '草稿': '#6E7781' };
  $('#tHeatCats').innerHTML = (state.meta ? state.meta.categories : ['记录', '文学', '理论', '学习', '生活', '评论'])
    .map(c => `<i class="h-cell" style="background:${catColors[c] || '#6E7781'}"></i><span>${c}</span>`).join('')
    + `<i class="h-cell" style="background:#6E7781"></i><span>草稿</span>`;

  // 时间
  $('#tFocus').textContent = h.today.focused;
  $('#tGoalWord').textContent = goal;
  const tPct = Math.min(100, Math.round((h.today.focused / 30) * 100));
  $('#tTimeFill').style.width = tPct + '%';
  const avg = h.totalDays > 0 ? Math.round(h.totalWords / h.totalDays) : 0;
  $('#tTimeTip').textContent = h.today.focused === 0
    ? '还没有专注记录，点右上角「专注」进沉浸模式。'
    : `今日专注 ${h.today.focused} 分钟${avg ? ` · 日均 ${avg} 字` : ''}`;

  $('#fDailyGoal').value = goal;
  $('#cRemind').checked = !!h.remindersOn;
  $('#fRemindAt').value = h.remindAt || '21:00';
  renderStreak();
}

async function loadHabit() {
  try {
    state.habit = await api('/api/habit');
    state.lastWords = editorWords();
    renderHabit();
  } catch { /* 忽略 */ }
}

/* ─────────────────────── 文章标签（发布） ─────────────────────── */

function renderPostTags() {
  const list = state.postTags || [];
  $('#fPostTags').innerHTML = list.length
    ? list.map(t => `<button class="chip on tag" data-post-tag="${esc(t)}" title="点击移除">${esc(t)} ✕</button>`).join('')
    : '<span class="hint">还没有标签</span>';
}
function addPostTag() {
  const t = $('#fNewPostTag').value.trim().replace(/^#/, '').slice(0, 16);
  if (!t) return;
  if (!state.postTags.includes(t)) state.postTags.push(t);
  $('#fNewPostTag').value = '';
  renderPostTags();
  markDirty();
}

/* ─────────────────────── 选题标签（本地） ─────────────────────── */

function loadTags() {
  try { state.tags = JSON.parse(localStorage.getItem(TAGS_FILE) || '{}') || {}; } catch { state.tags = {}; }
}
function saveTags() {
  try { localStorage.setItem(TAGS_FILE, JSON.stringify(state.tags)); } catch { /* ignore */ }
  renderList();
}
function renderTags(slug) {
  const list = state.tags[slug] || [];
  $('#tagChips').innerHTML = list.length
    ? list.map(t => `<button class="chip on tag" data-tag="${esc(t)}" title="点击移除">${esc(t)} ✕</button>`).join('')
    : '<span class="hint">还没有标签</span>';
}
function addTag() {
  if (!state.current) { toast('先选一篇文章', true); return; }
  const t = $('#fNewTag').value.trim().slice(0, 12);
  if (!t) return;
  const slug = state.current.slug;
  const list = state.tags[slug] || [];
  if (!list.includes(t)) list.push(t);
  state.tags[slug] = list;
  $('#fNewTag').value = '';
  saveTags();
  renderTags(slug);
}

/* ─────────────────────── 打开 / 保存 / 新建 / 删除 ─────────────────────── */

async function openArticle(slug, { force = false } = {}) {
  if (state.busy) { toast('任务执行中，稍后再切换', true); return; }
  if (state.dirty && !force) {
    if (!confirm('当前文章有未保存的修改，确定要切换吗？')) return;
  }
  try {
    const a = await api('/api/posts/' + encodeURIComponent(slug));
    flushHabit();
    state.current = a;
    // 换行风格要在 setValue 之前定好，collect() 依赖它
    state.eol = a.eol || '\n';
    fillForm(a);
    state.suppressDirty = true;
    state.vditor.setValue(mdToEditor(a.body || ''), true);
    await new Promise(resolve => setTimeout(resolve, 150));
    state.suppressDirty = false;
    state.dirty = false;
    state.lastWords = editorWords();
    if (state.session) {
      state.session.startWords = state.lastWords;
      state.session.done = false;
    }
    state.habitDirty.cats = {};
    markClean();
    aiClearSelection();
    $('#empty').hidden = true;
    $('#statFile').textContent = `${a.slug}.md`;
    localStorage.setItem('studio-last', slug);
    renderList();
    updateWordCount();
    if (state.view === 'drafts') switchView('posts');
  } catch (e) {
    toast('打开失败：' + e.message, true);
  }
}

async function save({ silent = false } = {}) {
  if (!state.current) return false;
  const payload = collect();

  const wantSlug = ($('#fSlug').value || '').trim();
  try {
    if (wantSlug && wantSlug !== state.current.slug) {
      await api('/api/rename', { method: 'POST', body: { from: state.current.slug, to: wantSlug } });
      state.current.slug = wantSlug;
      $('#statFile').textContent = `${wantSlug}.md`;
      localStorage.setItem('studio-last', wantSlug);
    }
    const res = await api('/api/posts/' + encodeURIComponent(state.current.slug), { method: 'PUT', body: payload });
    state.current = { ...state.current, ...payload };
    state.current.words = res && res.words != null ? res.words : countWords(payload.body);
    markClean();
    await loadPosts();
    if (!silent) toast('已保存 ' + state.current.slug + '.md');
    return true;
  } catch (e) {
    toast('保存失败：' + e.message, true);
    return false;
  }
}

function suggestSlug(title) {
  const ascii = (title || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  if (ascii.length >= 3) return ascii.slice(0, 40);
  const d = today().replace(/-/g, '');
  const stamp = new Date().toTimeString().slice(0, 5).replace(':', '');
  return `post-${d}-${stamp}`;
}

function openNewModal() {
  if (state.busy) { toast('任务执行中', true); return; }
  $('#nTitle').value = '';
  $('#nSlug').value = '';
  $('#nSlug').dataset.touched = '';
  setSeg($('#nCategory'), '记录');
  $('#newMask').hidden = false;
  setTimeout(() => $('#nTitle').focus(), 30);
}

function closeNewModal() { $('#newMask').hidden = true; }

async function createArticle(body = '') {
  const title = $('#nTitle').value.trim();
  const slug = ($('#nSlug').value.trim() || suggestSlug(title)).replace(/\s+/g, '-');
  const catBtn = $('#nCategory button.on');
  const category = catBtn ? catBtn.dataset.v : '记录';
  try {
    await api('/api/posts', {
      method: 'POST',
      body: {
        slug,
        title: title || slug,
        date: today(),
        category,
        type: 'article',
        origin: 'original',
        access: 'public',
        body,
      },
    });
    closeNewModal();
    await loadPosts();
    await openArticle(slug, { force: true });
    setTimeout(() => { $('#title').focus(); $('#title').select(); }, 50);
    toast('已创建 ' + slug + '.md');
  } catch (e) {
    toast('创建失败：' + e.message, true);
  }
}

async function deleteArticle() {
  if (!state.current) return;
  const slug = state.current.slug;
  if (!confirm(`确定删除 ${slug}.md 吗？\n\n文件会被直接移出磁盘（可在 git 里找回已提交版本）。`)) return;
  try {
    await api('/api/posts/' + encodeURIComponent(slug), { method: 'DELETE' });
    state.current = null;
    state.dirty = false;
    $('#empty').hidden = false;
    $('#statFile').textContent = '—';
    if (state.tags[slug]) { delete state.tags[slug]; saveTags(); }
    await loadPosts();
    if (state.posts.length) await openArticle(state.posts[0].slug, { force: true });
    toast('已删除 ' + slug + '.md');
  } catch (e) {
    toast('删除失败：' + e.message, true);
  }
}

async function renameArticle() {
  if (!state.current) return;
  const next = prompt('新的文件名（不含 .md）：', state.current.slug);
  if (!next || next === state.current.slug) return;
  try {
    await api('/api/rename', { method: 'POST', body: { from: state.current.slug, to: next.trim() } });
    await loadPosts();
    await openArticle(next.trim(), { force: true });
    toast('已改名');
  } catch (e) {
    toast('改名失败：' + e.message, true);
  }
}

async function duplicateArticle() {
  if (!state.current) return;
  const next = prompt('副本文件名（不含 .md）：', state.current.slug + '-copy');
  if (!next) return;
  try {
    await api(`/api/posts/${encodeURIComponent(state.current.slug)}/duplicate`, { method: 'POST', body: { slug: next.trim() } });
    await loadPosts();
    await openArticle(next.trim(), { force: true });
    toast('已复制');
  } catch (e) {
    toast('复制失败：' + e.message, true);
  }
}

/* ─────────────────────── 草稿箱 ─────────────────────── */

async function loadDrafts() {
  state.drafts = await api('/api/drafts');
  $('#navDraftCount').hidden = state.drafts.length === 0;
  $('#navDraftCount').textContent = state.drafts.length;
  renderDrafts();
}

function renderDrafts() {
  const list = $('#draftList');
  if (!state.drafts.length) {
    list.innerHTML = `<li class="list-empty">草稿箱是空的<br><span class="hint">想到一句话就把它扔进来</span></li>`;
    return;
  }
  list.innerHTML = state.drafts.map(d => {
    const t = new Date(d.updatedAt);
    const when = `${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')} ${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
    const preview = (d.text || '').replace(/\s+/g, ' ').slice(0, 40) || '（空）';
    return `<li class="post-item draft-item" data-id="${esc(d.id)}">
      <div class="pi-title"><span>${esc(preview)}</span></div>
      <div class="pi-meta"><span>${when}</span><i class="pi-dot"></i><span>${d.words} 字</span></div>
    </li>`;
  }).join('');
}

function openDraft(id) {
  const d = state.drafts.find(x => x.id === id);
  state.draftId = id;
  $('#draftText').value = d ? d.text : '';
  $('#draftMeta').textContent = d ? `#${id.slice(-4)}` : '';
  $('#draftWords').textContent = `${countWords($('#draftText').value)} 字`;
  $('#draftState').textContent = d ? '已保存' : '新草稿';
  $('#draftMask').hidden = false;
  setTimeout(() => $('#draftText').focus(), 30);
}

async function persistDraft(silent = false) {
  const text = $('#draftText').value;
  if (!text.trim() && !state.draftId) { toast('草稿是空的', true); return null; }
  const r = await api('/api/drafts', { method: 'POST', body: { id: state.draftId, text, from: (state.current && state.current.slug) || '' } });
  state.draftId = r.id;
  $('#draftState').textContent = '已保存';
  if (r.habit && state.habit) {
    state.habit.today = r.habit.today;
    state.habit.streak = r.habit.streak;
    renderStreak();
  }
  await loadDrafts();
  if (!silent) toast('草稿已存');
  return r;
}

async function deleteDraft(id) {
  if (!id) { $('#draftMask').hidden = true; return; }
  if (!confirm('删除这条草稿？')) return;
  await api('/api/drafts/' + encodeURIComponent(id), { method: 'DELETE' });
  state.draftId = '';
  $('#draftMask').hidden = true;
  await loadDrafts();
  toast('已删除草稿');
}

/** 草稿 → 正式文章：走新建弹窗，正文带过去 */
async function draftToPost() {
  await persistDraft(true);
  const text = $('#draftText').value;
  $('#draftMask').hidden = true;
  const firstLine = text.split(/\r?\n/).find(l => l.trim()) || '';
  $('#nTitle').value = firstLine.replace(/^#+\s*/, '').slice(0, 40);
  $('#nSlug').value = suggestSlug($('#nTitle').value);
  $('#nSlug').dataset.touched = '';
  setSeg($('#nCategory'), '记录');
  $('#newMask').hidden = false;
  $('#newMask').dataset.fromDraft = text;
  setTimeout(() => $('#nTitle').focus(), 30);
}

/** 当前正文 → 存成草稿（不打断写作）；字数已在正文计过分，标记 noCount 防止重复 */
async function articleToDraft() {
  if (!state.current) { toast('先选一篇文章', true); return; }
  const text = state.vditor ? state.vditor.getValue() : '';
  if (!text.trim()) { toast('正文是空的', true); return; }
  await api('/api/drafts', { method: 'POST', body: { text, from: state.current.slug, noCount: true } });
  await loadDrafts();
  toast('已存到草稿箱');
}

/* ─────────────────────── 任务日志 ─────────────────────── */

function showLog(title) {
  $('#logTitle').textContent = title;
  $('#logDrawer').hidden = false;
  $('#logBody').textContent = '';
}

function appendLog(line) {
  if (line === '__DONE_OK__') return;
  const el = $('#logBody');
  el.textContent += line + '\n';
  el.scrollTop = el.scrollHeight;
}

async function runTask(action, payload = {}, title = '') {
  if (state.busy) { toast('已有任务在执行中', true); return false; }
  state.busy = true;
  showLog(title || action);
  let ok = false;
  try {
    const res = await fetch('/api/run', {
      method: 'POST',
      headers: { 'X-Studio': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, ...payload }),
    });
    if (!res.ok || !res.body) throw new Error('无法启动任务 (' + res.status + ')');

    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const l of lines) {
        if (l === '__DONE_OK__') ok = true;
        else appendLog(l);
      }
    }
    if (buf) appendLog(buf);
  } catch (e) {
    appendLog('✗ ' + e.message);
  } finally {
    state.busy = false;
  }
  return ok;
}

async function publish() {
  if (!state.current) { toast('先选一篇文章', true); return; }
  if (state.busy) { toast('任务执行中', true); return; }

  const saved = await save({ silent: true });
  if (!saved) return;

  const title = state.current.title;
  const msg = $('#fCommit').value.trim() || `post: 更新文章 ${title}`;

  toast('正在发布，请稍候…');
  const ok = await runTask('publish', { message: msg, skipBuild: !$('#cAutoBuild').checked }, '一键发布');
  await loadPosts();
  await refreshEnv();

  if (ok) {
    toast('发布完成，GitHub Actions 将在 1-2 分钟内上线');
    $('#fCommit').value = '';
  } else {
    toast('发布未完成，请看下方日志', true);
  }
}

/* ─────────────────────── 环境信息 ─────────────────────── */

async function refreshEnv() {
  try {
    state.meta = await api('/api/meta');
    state.previewRunning = !!state.meta.preview.running;
    $('#statEnv').textContent = `${state.meta.bun ? 'bun' : 'node'} · ${state.meta.branch} · :${state.meta.port}`;
    $('#kBranch').textContent = state.meta.branch;
    $('#kProtected').textContent = state.meta.protectedFiles + ' 篇';
    $('#kRuntime').textContent = state.meta.bun ? 'bun' : 'node';
    $('#kPosts').textContent = `${state.meta.totalPosts} 篇 · ${state.meta.totalWords} 字`;
    $('#kCommit').textContent = state.meta.lastCommit ? (state.meta.lastCommit.when || '—') : '—';
    $('#kCommit').title = state.meta.lastCommit ? state.meta.lastCommit.subject : '';
    $('#cAutoBuild').checked = state.meta.config.autoBuild;
    $('#cAutoEncrypt').checked = state.meta.config.autoEncrypt;
    if (!state.meta.hasModules) {
      toast('缺少 node_modules，请先在项目根目录运行 bun install', true);
    }
    renderChips();
  } catch (e) {
    $('#statEnv').textContent = '离线';
  }
}

/* ─────────────────────── 绑定事件 ─────────────────────── */

function bindEvents() {
  /* 后端版本警告条 */
  $('#btnWarnReload')?.addEventListener('click', () => location.reload());
  $('#btnWarnDismiss')?.addEventListener('click', () => { $('#verWarn').hidden = true; });

  /* 左侧导航 */
  $$('.nav-btn').forEach(btn => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  /* 列表 */
  $('#postList').addEventListener('click', (e) => {
    const li = e.target.closest('.post-item');
    if (li) openArticle(li.dataset.slug);
  });

  $('#catChips').addEventListener('click', (e) => {
    const btn = e.target.closest('.chip');
    if (!btn) return;
    state.cat = btn.dataset.cat || '';
    renderChips();
    renderList();
  });

  let searchTimer = null;
  $('#search').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.keyword = e.target.value;
      renderList();
    }, 160);
  });
  $('#btnClearSearch').addEventListener('click', () => {
    $('#search').value = '';
    state.keyword = '';
    renderList();
  });

  /* 顶部 */
  $('#btnSave').addEventListener('click', () => save());
  $('#btnPublish').addEventListener('click', publish);
  $('#btnPublish2').addEventListener('click', publish);
  $('#btnNew').addEventListener('click', openNewModal);
  $('#btnNewEmpty').addEventListener('click', openNewModal);
  $('#btnFocus').addEventListener('click', () => setFocus(!state.focus));
  $('#btnSessionStop').addEventListener('click', () => setFocus(false));
  $('#btnTheme').addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme');
    applyTheme(cur === 'dark' ? 'light' : 'dark');
  });

  /* 预览 */
  $('#btnPreview').addEventListener('click', async () => {
    try {
      if (!state.previewRunning) {
        const r = await api('/api/preview', { method: 'POST', body: { action: 'start' } });
        state.previewRunning = true;
        toast('本地预览已启动：http://localhost:' + (r.port || 4321));
        setTimeout(() => window.open('http://localhost:' + (r.port || 4321), '_blank'), 2200);
      } else {
        window.open('http://localhost:4321', '_blank');
      }
    } catch (e) {
      toast('预览启动失败：' + e.message, true);
    }
  });

  /* 表单改动 */
  const dirtyFields = ['#title', '#fDate', '#fDescription', '#fPdf', '#fPassword', '#fSlug', '#fNewPostTag'];
  dirtyFields.forEach(sel => {
    $(sel).addEventListener('input', () => { markDirty(); updateUrlPreview(); updateTitleMeta(); if (sel === '#title') aiRenderCtx(); });
  });
  $('#fHot').addEventListener('change', markDirty);

  $('#btnToday').addEventListener('click', () => { $('#fDate').value = today(); markDirty(); updateTitleMeta(); });
  $('#btnRename').addEventListener('click', renameArticle);
  $('#btnDuplicate').addEventListener('click', duplicateArticle);
  $('#btnDelete').addEventListener('click', deleteArticle);
  $('#btnToDraft').addEventListener('click', articleToDraft);
  $('#btnReveal').addEventListener('click', async () => {
    if (!state.current) return;
    try { await api('/api/reveal', { method: 'POST', body: { slug: state.current.slug } }); }
    catch (e) { toast(e.message, true); }
  });

  /* 文章标签（发布） */
  $('#btnAddPostTag').addEventListener('click', addPostTag);
  $('#fNewPostTag').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addPostTag(); } });
  $('#fPostTags').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-post-tag]');
    if (!btn) return;
    state.postTags = state.postTags.filter(t => t !== btn.dataset.postTag);
    renderPostTags();
    markDirty();
  });

  /* 标签 */
  $('#btnAddTag').addEventListener('click', addTag);
  $('#fNewTag').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addTag(); } });
  $('#tagChips').addEventListener('click', (e) => {
    const btn = e.target.closest('.tag');
    if (!btn || !state.current) return;
    const slug = state.current.slug;
    state.tags[slug] = (state.tags[slug] || []).filter(t => t !== btn.dataset.tag);
    saveTags();
    renderTags(slug);
  });

  /* 发布页 */
  $('#cAutoBuild').addEventListener('change', async (e) => {
    await api('/api/config', { method: 'POST', body: { autoBuild: e.target.checked } });
  });
  $('#cAutoEncrypt').addEventListener('change', async (e) => {
    await api('/api/config', { method: 'POST', body: { autoEncrypt: e.target.checked } });
  });
  $$('[data-run]').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (btn.dataset.run === 'build') await save({ silent: true });
      await runTask(btn.dataset.run, {}, btn.textContent.trim());
    });
  });
  $('#btnOpenSite').addEventListener('click', () => window.open('https://guiyihan.top', '_blank'));

  /* 今日面板 */
  $('#btnStartWrite').addEventListener('click', () => {
    switchView('posts');
    if (!state.focus) setFocus(true);
    setTimeout(() => { try { state.vditor.focus(); } catch { /* ignore */ } }, 200);
  });
  $('#cRemind').addEventListener('change', async (e) => {
    state.habit = await api('/api/habit/settings', { method: 'POST', body: { remindersOn: e.target.checked } });
    renderHabit();
    toast(e.target.checked ? `已开启，每天 ${state.habit.remindAt} 提醒（Studio 需保持运行）` : '已关闭提醒');
  });
  $('#fRemindAt').addEventListener('change', async (e) => {
    state.habit = await api('/api/habit/settings', { method: 'POST', body: { remindAt: e.target.value } });
    renderHabit();
  });
  $('#btnRemindTest').addEventListener('click', async () => {
    await api('/api/habit/run-reminder', { method: 'POST', body: {} }).catch(() => {});
    toast('已发送一条测试通知，看右下角');
  });
  $('#btnSaveGoal').addEventListener('click', async () => {
    const v = Number($('#fDailyGoal').value) || 500;
    state.habit = await api('/api/habit/settings', { method: 'POST', body: { dailyGoal: v, sessionGoal: Math.max(50, Math.round(v / 3)) } });
    renderHabit();
    state.lastWords = editorWords();
    toast(`每日目标已设为 ${v} 字`);
  });

  /* 草稿箱 */
  $('#btnNewDraft').addEventListener('click', () => { state.draftId = ''; openDraft(''); });
  $('#draftList').addEventListener('click', (e) => {
    const li = e.target.closest('.draft-item');
    if (li) openDraft(li.dataset.id);
  });
  $('#btnDraftClose').addEventListener('click', () => { $('#draftMask').hidden = true; });
  $('#btnDraftSave').addEventListener('click', () => persistDraft());
  $('#btnDraftDelete').addEventListener('click', () => deleteDraft(state.draftId));
  $('#btnDraftToPost').addEventListener('click', draftToPost);
  $('#draftText').addEventListener('input', () => {
    $('#draftWords').textContent = `${countWords($('#draftText').value)} 字`;
    $('#draftState').textContent = '未保存';
    state.lastInputAt = Date.now();
    clearTimeout(state.draftTimer);
    state.draftTimer = setTimeout(() => { persistDraft(true).catch(() => {}); }, 1500);
  });
  $('#draftMask').addEventListener('click', (e) => {
    if (e.target === $('#draftMask')) {
      if (state.draftId) persistDraft(true).catch(() => {});
      $('#draftMask').hidden = true;
    }
  });

  /* 日志 */
  $('#btnLogClose').addEventListener('click', () => { $('#logDrawer').hidden = true; });
  $('#btnLogCopy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('#logBody').textContent); toast('日志已复制'); }
    catch { toast('复制失败', true); }
  });

  /* 右侧 Tab */
  $$('.insp-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      $$('.insp-tab').forEach(t => t.classList.toggle('active', t === tab));
      $$('.insp-pane').forEach(p => p.classList.toggle('active', p.dataset.pane === tab.dataset.tab));
    });
  });

  /* 新建弹窗 */
  $('#btnNewClose').addEventListener('click', closeNewModal);
  $('#btnNewCancel').addEventListener('click', closeNewModal);
  $('#btnNewCreate').addEventListener('click', () => {
    const fromDraft = $('#newMask').dataset.fromDraft || '';
    $('#newMask').dataset.fromDraft = '';
    createArticle(fromDraft).then(async () => {
      if (fromDraft && state.draftId) await deleteDraft(state.draftId).catch(() => {});
    });
  });
  $('#newMask').addEventListener('click', (e) => { if (e.target === $('#newMask')) closeNewModal(); });
  $('#nTitle').addEventListener('input', (e) => {
    if (!$('#nSlug').dataset.touched) $('#nSlug').value = suggestSlug(e.target.value);
  });
  $('#nSlug').addEventListener('input', () => { $('#nSlug').dataset.touched = '1'; });
  $('#nTitle').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#btnNewCreate').click(); });

  /* 快捷键 */
  document.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (e.key === 'Escape') {
      if (aiEscClose()) return;
      if (state.focus) { setFocus(false); return; }
      if (!$('#draftMask').hidden) { $('#draftMask').hidden = true; return; }
      if (!$('#newMask').hidden) { closeNewModal(); return; }
    }
    if (!mod) return;
    const k = e.key.toLowerCase();
    if (k === 's') { e.preventDefault(); save(); }
    else if (k === 'a' && e.shiftKey) { e.preventDefault(); aiToggle(); }
    else if (k === 'p' && e.shiftKey) { e.preventDefault(); publish(); }
    else if (k === 'n' && e.shiftKey) { e.preventDefault(); openNewModal(); }
    else if (k === 'f' && e.shiftKey) { e.preventDefault(); setFocus(!state.focus); }
    else if (k === 'd' && e.shiftKey) { e.preventDefault(); articleToDraft(); }
    else if (k === 'k') { e.preventDefault(); switchView('posts'); $('#search').focus(); $('#search').select(); }
  });

  window.addEventListener('beforeunload', (e) => {
    flushHabit(true);
    if (state.dirty) { e.preventDefault(); e.returnValue = ''; }
  });

  window.addEventListener('resize', () => {
    if (state.vditor && state.vditor.resize) { try { state.vditor.resize(); } catch { /* ignore */ } }
  });
}

/* ─────────────────────── 图床（蜜蜂图床） ─────────────────────── */

const ibState = { results: [], busy: false };

function ibStatus(msg, isErr = false) {
  const el = $('#ibStatus');
  if (!el) return;
  el.textContent = msg;
  el.classList.toggle('err', !!isErr);
  el.classList.toggle('ok', !isErr && !!msg && msg !== '—' && !msg.startsWith('正在'));
}

async function loadImgbedConfig() {
  try {
    const c = await api('/api/imgbed/config');
    $('#ibBase').value = c.base || 'https://www.beeimg.cn';
    $('#ibToken').value = '';
    $('#ibToken').placeholder = c.hasToken
      ? `${c.tokenMasked}（已保存，留空则不改动）`
      : '粘贴 Token';
    ibStatus(c.hasToken ? `已保存 Token ${c.tokenMasked}` : '还没填 Token，填完点「保存配置」');
  } catch (e) {
    ibStatus('读取图床配置失败：' + e.message, true);
  }
}

function ibFallbackCopy(text, done) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); done(); }
  catch { toast('复制失败，请手动复制', true); }
  ta.remove();
}

function ibCopy(text, label) {
  const done = () => toast(label + '已复制');
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(() => ibFallbackCopy(text, done));
  } else {
    ibFallbackCopy(text, done);
  }
}

function renderIbResults() {
  const el = $('#ibResults');
  if (!el) return;
  if (!ibState.results.length) { el.innerHTML = ''; return; }
  el.innerHTML = ibState.results.map((r, i) => `
    <div class="ib-result">
      <img class="ib-thumb" src="${esc(r.url)}" alt="" loading="lazy" />
      <div class="ib-body">
        <div class="ib-name" title="${esc(r.name)}">${esc(r.name)}</div>
        <div class="ib-url mono" title="${esc(r.url)}">${esc(r.url)}</div>
        <div class="ib-actions">
          <button class="btn btn-sm" data-ib="url" data-i="${i}">复制链接</button>
          <button class="btn btn-sm" data-ib="md" data-i="${i}">复制 MD</button>
          <button class="btn btn-sm btn-accent" data-ib="insert" data-i="${i}">插入正文</button>
        </div>
      </div>
    </div>`).join('');
}

async function ibUploadFiles(files) {
  const list = Array.from(files || []).filter(f => f && f.type && f.type.startsWith('image/'));
  if (!list.length) return;
  if (ibState.busy) { toast('正在上传，稍等', true); return; }
  ibState.busy = true;
  const prog = $('#ibProgress');
  prog.hidden = false;
  for (let i = 0; i < list.length; i++) {
    const f = list[i];
    prog.textContent = `上传中 ${i + 1}/${list.length} · ${f.name}`;
    try {
      const buf = await f.arrayBuffer();
      const res = await fetch('/api/imgbed/upload?name=' + encodeURIComponent(f.name || 'image.png'), {
        method: 'POST',
        headers: { 'X-Studio': '1', 'Content-Type': 'application/octet-stream' },
        body: buf,
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || '上传失败');
      if (!json.ok) throw new Error(json.message || '上传失败');
      ibState.results.unshift({ ...json, name: f.name });
      renderIbResults();
      toast('已上传：' + f.name);
    } catch (e) {
      ibStatus('上传失败：' + e.message, true);
    }
  }
  prog.hidden = true;
  prog.textContent = '';
  ibState.busy = false;
  $('#ibFile').value = '';
}

/* 图床事件独立绑定，不碰原有逻辑 */
(function bindImgbed() {
  const drop = $('#ibDrop');
  const fileInput = $('#ibFile');
  if (!drop || !fileInput) return;

  drop.addEventListener('click', () => fileInput.click());
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('drag'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('drag'));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    drop.classList.remove('drag');
    ibUploadFiles(e.dataTransfer.files);
  });
  fileInput.addEventListener('change', (e) => ibUploadFiles(e.target.files));

  $('#ibToggle').addEventListener('click', (e) => {
    const input = $('#ibToken');
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    e.target.textContent = show ? '隐藏' : '显示';
  });

  $('#ibSave').addEventListener('click', async () => {
    const patch = { base: $('#ibBase').value.trim() || 'https://www.beeimg.cn' };
    const t = $('#ibToken').value.trim();
    if (t) patch.token = t;
    try {
      const c = await api('/api/imgbed/config', { method: 'POST', body: patch });
      $('#ibToken').value = '';
      $('#ibToken').placeholder = c.hasToken
        ? `${c.tokenMasked}（已保存，留空则不改动）`
        : '粘贴 Token';
      ibStatus(c.hasToken ? `已保存 · ${c.tokenMasked}` : '配置已保存');
      toast('图床配置已保存');
    } catch (e) {
      ibStatus(e.message, true);
    }
  });

  $('#ibCheck').addEventListener('click', async () => {
    ibStatus('正在连接图床…');
    try {
      const r = await api('/api/imgbed/check', { method: 'POST', body: {} });
      ibStatus(r.message || (r.ok ? '连接正常' : '连接失败'), !r.ok);
    } catch (e) {
      ibStatus(e.message, true);
    }
  });

  $('#ibResults').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-ib]');
    if (!btn) return;
    const r = ibState.results[Number(btn.dataset.i)];
    if (!r) return;
    const kind = btn.dataset.ib;
    if (kind === 'url') ibCopy(r.url, '链接');
    else if (kind === 'md') ibCopy(r.markdown, 'Markdown');
    else if (kind === 'insert') {
      if (!state.current) { toast('先打开一篇文章再插入', true); return; }
      if (!state.vditor) return;
      state.vditor.insertValue(`\n${r.markdown}\n`);
      state.lastInputAt = Date.now();
      markDirty();
      toast('已插入正文');
    }
  });
})();

/* ─────────────────────── 图床相册（大面板） ─────────────────────── */

const ibAlbumState = {
  items: [], page: 1, lastPage: 1, total: 0,
  q: '', order: 'newest', loading: false, index: -1,
};

function ibAlbumMsg(text, isErr = false) {
  const el = $('#ibAlbumMsg');
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('err', !!isErr);
  el.hidden = !text;
}

function ibAlbumOpen() {
  const mask = $('#ibAlbumMask');
  if (!mask) return;
  mask.hidden = false;
  ibAlbumLoad(1);
}

function ibAlbumClose() {
  const mask = $('#ibAlbumMask');
  if (!mask) return;
  mask.hidden = true;
  ibLightboxClose();
}

function ibAlbumPageInfo() {
  const s = ibAlbumState;
  $('#ibAlbumPage').textContent = `第 ${s.page} / ${s.lastPage} 页 · 共 ${s.total} 张`;
  $('#ibAlbumPrev').disabled = s.page <= 1;
  $('#ibAlbumNext').disabled = s.page >= s.lastPage;
}

async function ibAlbumLoad(page) {
  const s = ibAlbumState;
  if (s.loading) return;
  s.loading = true;
  s.page = Math.max(1, page || 1);
  ibAlbumMsg('正在读取相册…');
  $('#ibAlbumGrid').innerHTML = '';
  ibAlbumPageInfo();
  try {
    const qs = new URLSearchParams({ page: String(s.page), order: s.order });
    if (s.q) qs.set('q', s.q);
    const r = await api('/api/imgbed/photos?' + qs);
    if (!r.ok) throw new Error(r.message || '读取相册失败');
    s.items = r.items || [];
    s.lastPage = r.lastPage || 1;
    s.total = r.total || s.items.length;
    ibAlbumMsg(s.items.length ? '' : '这个账号下还没有图片，先上传一张试试。');
    ibAlbumRender();
  } catch (e) {
    s.items = [];
    $('#ibAlbumGrid').innerHTML = '';
    ibAlbumMsg(e.message || '读取相册失败', true);
  } finally {
    s.loading = false;
    ibAlbumPageInfo();
  }
}

function ibAlbumRender() {
  const grid = $('#ibAlbumGrid');
  if (!grid) return;
  grid.innerHTML = ibAlbumState.items.map((p, i) => `
    <div class="ib-photo" data-i="${i}" title="${esc(p.filename)}">
      <img src="${esc(p.thumb || p.url)}" alt="${esc(p.name)}" loading="lazy" data-fallback="${esc(p.url)}" />
      <div class="ib-photo-ops">
        <button data-act="md" title="复制 Markdown">MD</button>
        <button data-act="url" title="复制链接">URL</button>
      </div>
      <div class="ib-photo-cap">${esc(p.filename)}</div>
    </div>`).join('');
}

function ibInsertMarkdown(md) {
  if (!md) return;
  if (!state.current) { toast('先打开一篇文章再插入', true); return; }
  if (!state.vditor) return;
  state.vditor.insertValue(`\n${md}\n`);
  state.lastInputAt = Date.now();
  markDirty();
  toast('已插入正文');
}

function ibLightboxOpen(i) {
  const s = ibAlbumState;
  if (!s.items[i]) return;
  s.index = i;
  const p = s.items[i];
  $('#ibLbImg').src = p.thumb || p.url;
  $('#ibLbImg').alt = p.name;
  $('#ibLbName').textContent = p.filename || p.name;
  $('#ibLbMeta').textContent = [
    p.date,
    p.width && p.height ? `${p.width} × ${p.height}` : '',
    p.size ? `${p.size} KB` : '',
  ].filter(Boolean).join(' · ');
  $('#ibLbUrl').textContent = p.url;
  $('#ibLbPrev').disabled = i <= 0;
  $('#ibLbNext').disabled = i >= s.items.length - 1;
  $('#ibLightbox').hidden = false;
}

function ibLightboxClose() {
  const lb = $('#ibLightbox');
  if (lb) lb.hidden = true;
  ibAlbumState.index = -1;
}

/* 相册事件独立绑定，不碰原有逻辑 */
(function bindIbAlbum() {
  const mask = $('#ibAlbumMask');
  const grid = $('#ibAlbumGrid');
  if (!mask || !grid) return;

  $('#ibOpenAlbum').addEventListener('click', ibAlbumOpen);
  $('#ibAlbumClose').addEventListener('click', ibAlbumClose);
  mask.addEventListener('mousedown', (e) => { if (e.target === mask) ibAlbumClose(); });

  $('#ibAlbumRefresh').addEventListener('click', () => ibAlbumLoad(ibAlbumState.page));
  $('#ibAlbumPrev').addEventListener('click', () => ibAlbumLoad(ibAlbumState.page - 1));
  $('#ibAlbumNext').addEventListener('click', () => ibAlbumLoad(ibAlbumState.page + 1));
  $('#ibAlbumOrder').addEventListener('change', (e) => {
    ibAlbumState.order = e.target.value;
    ibAlbumLoad(1);
  });

  let searchTimer = 0;
  $('#ibAlbumSearch').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    const v = e.target.value.trim();
    searchTimer = setTimeout(() => {
      if (v === ibAlbumState.q) return;
      ibAlbumState.q = v;
      ibAlbumLoad(1);
    }, 400);
  });

  $('#ibAlbumUpload').addEventListener('click', () => $('#ibAlbumFile').click());
  $('#ibAlbumFile').addEventListener('change', async (e) => {
    const files = e.target.files;
    if (!files || !files.length) return;
    await ibUploadFiles(files);
    e.target.value = '';
    ibAlbumLoad(1);
  });

  $('#ibAlbumCopyAll').addEventListener('click', () => {
    const items = ibAlbumState.items;
    if (!items.length) { toast('当前页没有图片', true); return; }
    ibCopy(items.map((p) => p.markdown).filter(Boolean).join('\n\n'), `本页 ${items.length} 条 Markdown`);
  });

  grid.addEventListener('click', (e) => {
    const card = e.target.closest('[data-i]');
    if (!card) return;
    const p = ibAlbumState.items[Number(card.dataset.i)];
    if (!p) return;
    const btn = e.target.closest('[data-act]');
    if (btn) {
      e.stopPropagation();
      if (btn.dataset.act === 'md') ibCopy(p.markdown, 'Markdown');
      else ibCopy(p.url, '链接');
      return;
    }
    ibLightboxOpen(Number(card.dataset.i));
  });

  // 缩略图挂了就退回原图（error 不冒泡，用捕获）
  grid.addEventListener('error', (e) => {
    const img = e.target;
    if (img && img.tagName === 'IMG' && img.dataset.fallback && img.src !== img.dataset.fallback) {
      img.src = img.dataset.fallback;
    }
  }, true);

  $('#ibLbClose').addEventListener('click', ibLightboxClose);
  $('#ibLbPrev').addEventListener('click', () => ibLightboxOpen(ibAlbumState.index - 1));
  $('#ibLbNext').addEventListener('click', () => ibLightboxOpen(ibAlbumState.index + 1));
  $('.ib-lb-stage').addEventListener('click', (e) => {
    if (e.target.classList.contains('ib-lb-stage')) ibLightboxClose();
  });

  $('#ibLightbox').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-lb]');
    if (!btn) return;
    const p = ibAlbumState.items[ibAlbumState.index];
    if (!p) return;
    const k = btn.dataset.lb;
    if (k === 'md') ibCopy(p.markdown, 'Markdown');
    else if (k === 'mdlink') ibCopy(p.markdownWithLink || p.markdown, '带链接 Markdown');
    else if (k === 'url') ibCopy(p.url, '链接');
    else if (k === 'html') ibCopy(p.html, 'HTML');
    else if (k === 'insert') ibInsertMarkdown(p.markdown);
  });

  document.addEventListener('keydown', (e) => {
    if (mask.hidden) return;
    if (e.key === 'Escape') {
      if (!$('#ibLightbox').hidden) ibLightboxClose();
      else ibAlbumClose();
      return;
    }
    if ($('#ibLightbox').hidden || ibAlbumState.index < 0) return;
    if (e.key === 'ArrowLeft') ibLightboxOpen(ibAlbumState.index - 1);
    else if (e.key === 'ArrowRight') ibLightboxOpen(ibAlbumState.index + 1);
  });
})();

/* ─────────────────────── AI 助手（智谱 GLM） ───────────────────────
   随叫随到：顶栏「助手」/ Ctrl+Shift+A / 连按两下 Ctrl 呼出，Esc 收起。
   抽屉浮在右侧（不挤正文、不重排编辑器）；选中正文后唤出可一键润色/改写/续写，
   结果能直接写回编辑器。Key 存本机 .studio.json，请求走本地服务代理。 */

const AI_SYS = [
  '你是「Studio」写作工作台里的 AI 助手，服务于一位中文博客作者（博客分类：记录、文学、理论、学习、生活、评论）。',
  '说话直接、有用，不寒暄、不客套。',
  '— 问问题时：先给结论，再给必要的解释；不确定就直说。',
  '— 写作任务（润色、改写、扩写、精简、续写、翻译等）：直接输出能用的成品，不要解释你改了什么，也不要复述原文。',
  '— 用 Markdown 输出；数学公式用 $…$ 或 $$…$$；代码放围栏代码块并标注语言。',
].join('\n');

const AI_MODELS_FALLBACK = [
  { id: 'glm-4-flash', name: 'GLM-4-Flash', note: '免费 · 最快' },
  { id: 'glm-4.6', name: 'GLM-4.6', note: '自动思考' },
  { id: 'glm-5', name: 'GLM-5', note: '旗舰' },
];

/** 设置面板里各家服务商的说明文案（固定常量，不拼接用户输入） */
const AI_PROVIDER_META = {
  zhipu: {
    keyHint: '在 <a href="https://open.bigmodel.cn/usercenter/apikeys" target="_blank" rel="noopener">智谱开放平台 → API Keys</a> 创建，一般形如 <span class="mono">xxxx.xxxx</span>。',
    modelHint: '日常免费问答用 <span class="mono">glm-4-flash</span>；要推理换 <span class="mono">glm-4.6</span> / <span class="mono">glm-5</span> 等。可下拉选，也可直接填任意模型 ID；对话时右上角也能随时切。',
    modelPlaceholder: 'glm-4-flash',
    basePlaceholder: 'https://open.bigmodel.cn/api/paas/v4',
  },
  minimax: {
    keyHint: '在 <a href="https://platform.minimax.cn/console/plan" target="_blank" rel="noopener">MiniMax 开放平台</a> 获取订阅 Key（国际站 platform.minimax.io，地址换成 api.minimax.io/v1）。',
    modelHint: '默认 <span class="mono">MiniMax-M3.1-Flash</span>；旗舰 <span class="mono">MiniMax-M4</span>；想关思考用 <span class="mono">MiniMax-M3</span> 或 <span class="mono">DeepSeek-Flash</span>。也可直接填别的模型 ID。',
    modelPlaceholder: 'MiniMax-M3.1-Flash',
    basePlaceholder: 'https://api.minimax.cn/v1',
  },
};

const AI_QUICK_SEL = [
  { id: 'polish', label: '润色', mode: 'replace', tip: '保留原意和语气，改得更准确流畅', prompt: '请润色上面的文字：保留原意和我的语气，让表达更准确、流畅、有节奏；只输出润色后的文字，不要任何说明。' },
  { id: 'rewrite', label: '改写', mode: 'replace', tip: '换一种表达，意思不变', prompt: '请改写上面的文字：换一种表达方式，意思不变；只输出改写后的文字，不要任何说明。' },
  { id: 'expand', label: '扩写', mode: 'replace', tip: '写得更充实，约 1.5–2 倍', prompt: '请把上面的文字扩写得更充实（大约 1.5 到 2 倍），补充细节或论证，不要注水；只输出扩写后的文字，不要任何说明。' },
  { id: 'shorten', label: '精简', mode: 'replace', tip: '压到六成左右，保留关键信息', prompt: '请把上面的文字精简到六成左右，保留关键信息；只输出精简后的文字，不要任何说明。' },
  { id: 'continue', label: '续写', mode: 'insert', tip: '顺着这段话往下写一两段', prompt: '请顺着上面的文字继续往下写一到两段，保持同样的语气和节奏；只输出续写出来的内容。' },
  { id: 'explain', label: '解释', mode: 'none', tip: '讲讲它在说什么、难在哪', prompt: '请解释上面这段文字的意思、背景或难点，讲清楚就行。' },
];

const AI_QUICK_ART = [
  { id: 'summary', label: '写摘要', mode: 'none', needArticle: true, tip: '给当前文章写列表页摘要', prompt: '请为当前文章写一段摘要（100 字以内，适合放在文章列表当 description）；只输出摘要本身。' },
  { id: 'titles', label: '起标题', mode: 'none', needArticle: true, tip: '给 5 个候选标题', prompt: '请根据当前文章拟 5 个候选标题，并各用一句话说明风格差异。' },
  { id: 'proof', label: '查错', mode: 'none', needArticle: true, tip: '找错别字、病句、标点问题', prompt: '请检查当前文章的错别字、病句和标点问题，按「原文 → 建议」逐条列出；没问题的部分不用提。' },
  { id: 'ending', label: '续写结尾', mode: 'insert', needArticle: true, tip: '顺着结尾再写两三段', prompt: '请顺着当前文章的结尾续写两到三段，保持全文的语气与节奏；只输出续写出来的内容。' },
];

const AI_SEL_MAX = 6000;       // 选中文字送入模型的上限（字符）
const AI_ARTICLE_MAX = 6000;   // 当前文章送入模型的上限（字符）

const ai = {
  open: false,
  setup: false,
  cfg: null,
  cfgError: '',
  messages: [],
  streaming: false,
  ctrl: null,
  sel: null,           // { text, range, ta } —— 正文里最近一次选区
  think: false,        // 思考模式开关（本地记住）
  useArticle: true,    // 自由提问时是否带上当前文章（本地记住）
  paintTimer: 0,
};

/* —— 小工具 —— */

function aiThinkingSupport(model) {
  const m = String(model || '').trim().toLowerCase();
  if (!m) return 'none';
  const lists = [];
  if (ai.cfg) {
    if (Array.isArray(ai.cfg.models)) lists.push(ai.cfg.models);
    if (Array.isArray(ai.cfg.providers)) ai.cfg.providers.forEach(p => { if (Array.isArray(p.models)) lists.push(p.models); });
  }
  lists.push(AI_MODELS_FALLBACK);
  for (const list of lists) {
    const hit = list.find(x => String(x.id || '').toLowerCase() === m);
    if (hit && hit.think) return hit.think;
  }
  // 手填的模型不在清单里：智谱按命名规则推断；其余按不支持处理（不发 thinking，最安全）
  if (/^glm-(z1|4\.7|4\.5v|4\.7v)/.test(m)) return 'always';
  if (/^glm-5\.[34]/.test(m)) return 'always';
  if (/^glm-4\.[56]/.test(m) || /^glm-5(\.|$|-)/.test(m)) return 'optional';
  return 'none';
}

function aiModel() {
  return (ai.cfg && (ai.cfg.model || ai.cfg.defaultModel)) || 'glm-4-flash';
}

function aiHasKey() {
  return !!(ai.cfg && ai.cfg.hasKey);
}

function aiCfgStatus(msg, isErr) {
  const el = $('#aiCfgStatus');
  if (!el) return;
  el.textContent = msg || '—';
  el.classList.toggle('err', !!isErr);
  el.classList.toggle('ok', !isErr && !!msg && msg !== '—' && !/^正在/.test(msg));
}

function aiLoadState() {
  try { ai.think = localStorage.getItem('studio-ai-thinking') === '1'; } catch { /* ignore */ }
  try { ai.useArticle = localStorage.getItem('studio-ai-article') !== '0'; } catch { /* ignore */ }
  try {
    const raw = JSON.parse(localStorage.getItem('studio-ai-msgs') || '[]');
    if (Array.isArray(raw)) {
      ai.messages = raw.filter(m => m && (m.role === 'user' || m.role === 'assistant')
        && typeof m.content === 'string'
        && (m.role === 'user' || m.content.trim() || m.err));
    }
  } catch { ai.messages = []; }
}

function aiPersist() {
  try {
    const list = ai.messages
      .filter(m => !m.streaming)
      .map(m => ({
        role: m.role, content: m.content || '', reasoning: m.reasoning || '',
        api: m.api || '', tags: m.tags || null, mode: m.mode || '',
        err: m.err || '', model: m.model || '', stopped: !!m.stopped,
      }));
    while (list.length > 40) list.shift();
    let json = JSON.stringify(list);
    while (json.length > 150000 && list.length > 1) { list.shift(); json = JSON.stringify(list); }
    localStorage.setItem('studio-ai-msgs', json);
  } catch { /* ignore */ }
}

/* —— 配置 / 模型 —— */

function aiFillModelOptions() {
  const sel = $('#aiModel');
  const dl = $('#aiModelList');
  const cfg = ai.cfg || {};
  const base = Array.isArray(cfg.models) && cfg.models.length ? cfg.models : AI_MODELS_FALLBACK;
  const list = base.map(m => ({ ...m }));
  const cur = aiModel();
  if (!list.some(m => m.id === cur)) list.unshift({ id: cur, name: cur, note: '自定义' });
  if (sel) {
    sel.innerHTML = list.map(m => `<option value="${esc(m.id)}">${esc(m.name)}${m.note ? ' · ' + esc(m.note) : ''}</option>`).join('');
    sel.value = cur;
    sel.title = `当前模型：${cur}（点击切换）`;
  }
  if (dl) {
    dl.innerHTML = list.map(m => `<option value="${esc(m.id)}">${esc(m.name)}${m.note ? ' · ' + esc(m.note) : ''}</option>`).join('');
  }
  const m = $('#aiCfgModel');
  if (m && document.activeElement !== m) m.value = cur;
  const b = $('#aiCfgBase');
  if (b && document.activeElement !== b) b.value = cfg.base || '';
  const k = $('#aiKey');
  if (k) {
    k.value = '';
    k.placeholder = cfg.hasKey ? `${cfg.keyMasked || '已保存'}（已保存，留空不改）` : '粘贴 API Key';
  }
  // 设置面板：服务商下拉 + 对应提示
  const ps = $('#aiProvider');
  if (ps && Array.isArray(cfg.providers) && cfg.providers.length) {
    ps.innerHTML = cfg.providers.map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
    ps.value = cfg.provider || 'zhipu';
  }
  const curP = cfg.provider || 'zhipu';
  const meta = AI_PROVIDER_META[curP] || AI_PROVIDER_META.zhipu;
  const kh = $('#aiKeyHint'); if (kh) kh.innerHTML = meta.keyHint;
  const mh = $('#aiModelHint'); if (mh) mh.innerHTML = meta.modelHint;
  if (m) m.placeholder = meta.modelPlaceholder;
  if (b) b.placeholder = meta.basePlaceholder;
}

function aiSyncViews() {
  const needSetup = ai.setup || !aiHasKey();
  const chat = $('#aiChat');
  const setup = $('#aiSetup');
  if (chat) chat.hidden = needSetup;
  if (setup) setup.hidden = !needSetup;
  const model = $('#aiModel');
  if (model) model.disabled = needSetup;
  const btnNew = $('#aiNew');
  if (btnNew) btnNew.disabled = needSetup;
  const gear = $('#aiGear');
  if (gear) gear.classList.toggle('on', ai.setup);
  const back = $('#aiBackChat');
  if (back) back.hidden = !aiHasKey();
  if (needSetup && ai.cfgError) aiCfgStatus(ai.cfgError, true);
}

async function aiLoadCfg() {
  try {
    ai.cfg = await api('/api/ai/config');
    ai.cfgError = '';
  } catch (e) {
    const m = (e && e.message) || '';
    ai.cfgError = /404|接口不存在/.test(m)
      ? '后端服务还是旧版本：请关掉 Studio 窗口，重新双击 start.cmd 启动后再用助手。'
      : '读取 AI 配置失败：' + m;
  }
  aiFillModelOptions();
  aiSyncViews();
  aiRenderCtx();
  aiRenderQuick();
}

/* —— 渲染：输入区上下文 / 快捷动作 —— */

function aiCtx() {
  const hasArt = !!(state.current && state.vditor);
  const title = hasArt ? (($('#title').value || state.current.title || state.current.slug || '').trim()) : '';
  const sel = ai.sel && ai.sel.text ? ai.sel.text : '';
  return { hasArt, title, sel };
}

function aiRenderCtx() {
  const box = $('#aiCtx');
  if (!box) return;
  const { hasArt, title, sel } = aiCtx();
  const chips = [];
  const short = title.length > 12 ? title.slice(0, 12) + '…' : title;
  if (hasArt) {
    const on = ai.useArticle;
    chips.push(`<button type="button" class="ai-chip${on ? ' on' : ''}" data-ai-ctx="article" title="${on ? '发送时会带上当前文章的标题和正文（最多 ' + AI_ARTICLE_MAX + ' 字）' : '已关闭：发送时不带当前文章'}"
      >${on ? '✓ ' : ''}当前文章<span class="ai-chip-sub">${esc(short)}</span></button>`);
  } else {
    chips.push(`<button type="button" class="ai-chip" data-ai-ctx="article" disabled title="先打开一篇文章">当前文章 · 未打开</button>`);
  }
  if (sel) {
    chips.push(`<button type="button" class="ai-chip on" data-ai-ctx="sel" title="发送时带上选中的文字；点一下移除">已选中 ${countWords(sel)} 字 ✕</button>`);
  }
  const cap = aiThinkingSupport(aiModel());
  const on = ai.think && cap !== 'none';
  const tTitle = cap === 'none'
    ? '当前模型不支持思考模式；开启后切到支持思考的模型生效'
    : cap === 'always'
      ? '当前模型强制思考，关不掉'
      : '思考模式：开启后模型先推理再回答，更准但更慢（当前：' + (ai.think ? '开' : '关') + '）';
  chips.push(`<button type="button" class="ai-chip${on ? ' on' : ''}${cap === 'none' ? ' dim' : ''}" data-ai-ctx="think" title="${esc(tTitle)}"
    >思考${cap === 'always' ? ' · 强制' : cap === 'optional' ? (ai.think ? ' · 开' : ' · 关') : ''}</button>`);
  box.innerHTML = chips.join('');
}

function aiRenderQuick() {
  const box = $('#aiQuick');
  if (!box) return;
  const { hasArt, sel } = aiCtx();
  const list = sel ? AI_QUICK_SEL : AI_QUICK_ART;
  box.innerHTML = list.map(q => {
    const dis = q.needArticle && !hasArt;
    return `<button type="button" class="ai-q" data-ai-quick="${q.id}"${dis ? ' disabled' : ''} title="${esc(dis ? '先打开一篇文章' : q.tip)}">${esc(q.label)}</button>`;
  }).join('');
}

/* —— 渲染：消息 —— */

function aiInline(text) {
  let s = esc(text);
  const codes = [];
  s = s.replace(/`([^`\n]+)`/g, (_, c) => { codes.push(c); return '\u0000' + (codes.length - 1) + '\u0000'; });
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, t, u) => `<a href="${u}" target="_blank" rel="noopener">${t}</a>`);
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
  s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => '<code>' + codes[Number(i)] + '</code>');
  return s;
}

/** 极简 Markdown 渲染：先转义再加标签，模型输出里的 HTML 不会被执行 */
function aiMarkdown(md) {
  const lines = String(md || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let para = [];
  let list = null;
  const flushPara = () => { if (para.length) { out.push('<p>' + para.map(aiInline).join('<br>') + '</p>'); para = []; } };
  const flushList = () => {
    if (!list) return;
    out.push('<' + list.type + '>' + list.items.map(it => '<li>' + aiInline(it) + '</li>').join('') + '</' + list.type + '>');
    list = null;
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = line.match(/^\s*(```|~~~)\s*([\w+#.-]*)\s*$/);
    if (fence) {
      flushPara(); flushList();
      const mark = fence[1];
      const buf = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(mark)) { buf.push(lines[i]); i++; }
      i++;
      out.push('<pre><code>' + esc(buf.join('\n')) + '</code></pre>');
      continue;
    }
    if (!line.trim()) { flushPara(); flushList(); i++; continue; }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      flushPara(); flushList();
      const lv = Math.min(4, h[1].length);
      out.push(`<h${lv}>${aiInline(h[2].replace(/\s+#+\s*$/, ''))}</h${lv}>`);
      i++; continue;
    }
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { flushPara(); flushList(); out.push('<hr>'); i++; continue; }
    const bq = line.match(/^\s*>\s?(.*)$/);
    if (bq) { flushPara(); flushList(); out.push('<blockquote>' + aiInline(bq[1]) + '</blockquote>'); i++; continue; }
    const ul = line.match(/^\s*[-*+]\s+(.*)$/);
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ul || ol) {
      flushPara();
      const type = ul ? 'ul' : 'ol';
      if (list && list.type !== type) flushList();
      if (!list) list = { type, items: [] };
      list.items.push(ul ? ul[1] : ol[1]);
      i++; continue;
    }
    flushList();
    para.push(line);
    i++;
  }
  flushPara(); flushList();
  return out.join('\n') || '<p></p>';
}

function aiThinkHtml(m) {
  if (!m.reasoning) return '';
  const thinking = m.streaming && !m.content;
  return `<details class="ai-think"${thinking ? ' open' : ''}><summary>思考过程<span class="mono">${m.reasoning.length} 字${thinking ? ' · 思考中…' : ''}</span></summary>`
    + `<div class="ai-think-body">${esc(m.reasoning)}</div></details>`;
}

function aiMsgHtml(m, idx) {
  if (m.role === 'user') {
    const tags = (m.tags || []).map(t => `<span class="ai-tag">${esc(t)}</span>`).join('');
    return `<div class="ai-msg user" data-i="${idx}">
      <div class="ai-who">你${tags}</div>
      <div class="ai-text">${esc(m.content)}</div>
    </div>`;
  }
  const body = m.content
    ? `<div class="ai-md">${aiMarkdown(m.content)}${m.streaming ? '<span class="ai-cursor"></span>' : ''}</div>`
    : (m.streaming ? '<div class="ai-md"><span class="ai-cursor"></span></div>' : '');
  const err = m.err ? `<div class="ai-err">${esc(m.err)}</div>` : '';
  const note = m.stopped && m.content ? '<div class="ai-note">已停止生成</div>' : '';
  const acts = (!m.streaming)
    ? `<div class="ai-acts">
        ${m.content ? `<button type="button" data-ai-act="copy" data-i="${idx}">复制</button>
        <button type="button" data-ai-act="insert" data-i="${idx}" title="把这段内容写进正文光标处（没有光标就接在末尾）">插入正文</button>` : ''}
        ${m.mode === 'replace' ? `<button type="button" data-ai-act="replace" data-i="${idx}" title="用这段内容替换当初选中的文字">替换选中</button>` : ''}
        <button type="button" data-ai-act="retry" data-i="${idx}">重试</button>
        <span class="ai-meta mono">${esc(m.model || '')}</span>
      </div>`
    : '';
  return `<div class="ai-msg bot" data-i="${idx}">
    <div class="ai-who">助手</div>
    ${aiThinkHtml(m)}${body}${err}${note}${acts}
  </div>`;
}

function aiRenderMsgs(scroll) {
  const box = $('#aiMsgs');
  if (!box) return;
  if (!ai.messages.length) {
    box.innerHTML = `<div class="ai-empty">
      <div class="ai-empty-mark">✦</div>
      <p>随叫随到：<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>A</kbd> 或 <b>连按两下 Ctrl</b> 呼出 / 收起。</p>
      <ul>
        <li>直接打字提问，<b>Enter</b> 发送。</li>
        <li>在正文里<b>选中一段字</b>再唤出，可一键润色 / 改写 / 扩写 / 精简 / 续写。</li>
        <li>回答可以「插入正文」或「替换选中」直接写回编辑器。</li>
      </ul>
    </div>`;
    return;
  }
  box.innerHTML = ai.messages.map(aiMsgHtml).join('');
  if (scroll !== false) box.scrollTop = box.scrollHeight;
}

function aiScrollBottom(force) {
  const box = $('#aiMsgs');
  if (!box) return;
  if (!force && box.scrollHeight - box.scrollTop - box.clientHeight > 90) return; // 用户往上翻了就不抢滚动
  box.scrollTop = box.scrollHeight;
}

function aiPaintStream(m) {
  const box = $('#aiMsgs');
  if (!box) return;
  const idx = ai.messages.indexOf(m);
  const el = box.querySelector(`.ai-msg.bot[data-i="${idx}"]`);
  if (!el) { aiRenderMsgs(true); return; }
  const body = m.content
    ? `<div class="ai-md">${aiMarkdown(m.content)}<span class="ai-cursor"></span></div>`
    : '<div class="ai-md"><span class="ai-cursor"></span></div>';
  el.innerHTML = `<div class="ai-who">助手</div>${aiThinkHtml(m)}${body}${m.err ? `<div class="ai-err">${esc(m.err)}</div>` : ''}`;
  aiScrollBottom(false);
}

function aiSchedulePaint(m) {
  if (ai.paintTimer) return;
  ai.paintTimer = setTimeout(() => {
    ai.paintTimer = 0;
    if (m.streaming) aiPaintStream(m);
  }, 60);
}

/* —— 上下文拼装 —— */

function aiArticleBlock() {
  if (!state.current || !state.vditor) return '';
  const title = (($('#title') && $('#title').value) || state.current.title || state.current.slug || '').trim();
  let body = '';
  try { body = (state.vditor.getValue() || '').trim(); } catch { body = ''; }
  if (!body) return `【当前文章】\n标题：${title}\n（正文还是空的）`;
  const cut = body.length > AI_ARTICLE_MAX ? `\n…（正文较长，只截取前 ${AI_ARTICLE_MAX} 字，全文约 ${body.length} 字）` : '';
  return `【当前文章】\n标题：${title}\n正文：\n${body.slice(0, AI_ARTICLE_MAX)}${cut}`;
}

function aiArticleLabel() {
  const title = (($('#title') && $('#title').value) || (state.current && state.current.title) || '').trim();
  return '《' + (title.length > 14 ? title.slice(0, 14) + '…' : (title || '当前文章')) + '》';
}

function aiSelectionBlock() {
  const raw = ai.sel && ai.sel.text ? ai.sel.text : '';
  if (!raw.trim()) return null;
  return { text: `【选中的文字】\n${raw.slice(0, AI_SEL_MAX)}`, label: `选中 ${countWords(raw)} 字` };
}

function aiComposeFree(instruction) {
  const blocks = [];
  const tags = [];
  const sel = aiSelectionBlock();
  if (sel) { blocks.push(sel.text); tags.push(sel.label); }
  if (ai.useArticle && state.current && state.vditor) {
    blocks.push(aiArticleBlock());
    tags.push(aiArticleLabel());
  }
  blocks.push(instruction);
  return { apiText: blocks.join('\n\n'), tags };
}

/* —— 请求 / 流式接收 —— */

function aiPayloadMessages() {
  const sys = { role: 'system', content: `${AI_SYS}\n今天是 ${today()}。` };
  const list = [];
  for (const m of ai.messages) {
    if (m.streaming) continue;
    if (m.role === 'user') list.push({ role: 'user', content: String(m.api || m.content || '').slice(0, 20000) });
    else if (m.content && m.content.trim()) list.push({ role: 'assistant', content: m.content.slice(0, 14000) });
  }
  // 只带最近 8 条历史 + 当前这条
  return [sys, ...list.slice(-9)];
}

async function aiSend({ display, apiText, tags = [], mode = 'none' }) {
  if (!aiHasKey()) { ai.setup = true; aiSyncViews(); toast('先填一下 API Key', true); return; }
  const model = aiModel();
  const userMsg = { role: 'user', content: display, api: apiText, tags };
  const asstMsg = { role: 'assistant', content: '', reasoning: '', model, mode, streaming: true };
  ai.messages.push(userMsg, asstMsg);
  aiRenderMsgs(true);
  ai.streaming = true;
  ai.ctrl = new AbortController();
  aiUpdateSendBtn();

  const payload = {
    model,
    thinking: ai.think && aiThinkingSupport(model) !== 'none',
    messages: aiPayloadMessages(),
  };

  try {
    const res = await fetch('/api/ai/chat', {
      method: 'POST',
      headers: { 'X-Studio': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ai.ctrl.signal,
    });
    if (!res.ok || !res.body) {
      let msg = `请求失败（${res.status}）`;
      try { const j = await res.json(); if (j && j.error) msg = j.error; } catch { /* ignore */ }
      throw new Error(msg);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let j;
        try { j = JSON.parse(line); } catch { continue; }
        if (j.r) asstMsg.reasoning += j.r;
        if (j.t) asstMsg.content += j.t;
        if (j.e) asstMsg.err = j.e;
        aiSchedulePaint(asstMsg);
      }
    }
  } catch (e) {
    if (e && e.name === 'AbortError') asstMsg.stopped = true;
    else asstMsg.err = (e && e.message) ? e.message : '请求失败';
  } finally {
    if (ai.paintTimer) { clearTimeout(ai.paintTimer); ai.paintTimer = 0; }
    ai.streaming = false;
    ai.ctrl = null;
    asstMsg.streaming = false;
    if (!asstMsg.content && !asstMsg.err) asstMsg.err = asstMsg.stopped ? '已停止' : '模型没有返回内容';
    if (asstMsg.stopped && !asstMsg.content) asstMsg.err = '已停止';
    aiUpdateSendBtn();
    aiRenderMsgs(true);
    aiPersist();
  }
}

function aiUpdateSendBtn() {
  const b = $('#aiSend');
  if (!b) return;
  b.textContent = ai.streaming ? '停止' : '发送';
  b.classList.toggle('btn-accent', !ai.streaming);
  b.classList.toggle('btn-danger', ai.streaming);
  b.title = ai.streaming ? '停止生成' : '发送 (Enter)';
}

function aiStop() {
  if (ai.ctrl) { try { ai.ctrl.abort(); } catch { /* ignore */ } }
}

async function aiSubmit() {
  if (ai.streaming) { toast('还在生成，先等一下或点「停止」', true); return; }
  if (!aiHasKey()) { ai.setup = true; aiSyncViews(); toast('先填一下 API Key', true); return; }
  const input = $('#aiInput');
  const text = input.value.trim();
  if (!text) { input.focus(); return; }
  const { apiText, tags } = aiComposeFree(text);
  input.value = '';
  aiAutoGrow();
  await aiSend({ display: text, apiText, tags, mode: 'none' });
}

async function aiQuickRun(id) {
  if (ai.streaming) { toast('还在生成，先等一下或点「停止」', true); return; }
  if (!aiHasKey()) { ai.setup = true; aiSyncViews(); toast('先填一下 API Key', true); return; }
  const { hasArt, sel } = aiCtx();
  const q = (sel ? AI_QUICK_SEL : AI_QUICK_ART).find(x => x.id === id);
  if (!q) return;
  if (q.needArticle && !hasArt) { toast('先打开一篇文章', true); return; }
  const blocks = [];
  const tags = [];
  if (!q.needArticle) {
    if (!sel) { toast('先在正文里选中一段文字', true); return; }
    blocks.push(aiSelectionBlock().text);
    tags.push(`选中 ${countWords(sel)} 字`);
  } else {
    blocks.push(aiArticleBlock());
    tags.push(aiArticleLabel());
  }
  blocks.push(q.prompt);
  await aiSend({ display: q.label, apiText: blocks.join('\n\n'), tags, mode: q.mode });
}

async function aiRetry(i) {
  if (ai.streaming) { toast('还在生成，先等一下', true); return; }
  const a = ai.messages[i];
  const u = ai.messages[i - 1];
  if (!a || !u || a.role !== 'assistant' || u.role !== 'user') return;
  ai.messages.splice(i - 1, 2);
  await aiSend({ display: u.content, apiText: u.api || u.content, tags: u.tags || [], mode: a.mode || 'none' });
}

function aiNewChat() {
  if (ai.streaming) aiStop();
  ai.messages = [];
  ai.paintTimer = 0;
  aiPersist();
  aiRenderMsgs(true);
  aiScrollBottom(true);
  const input = $('#aiInput');
  if (input && ai.open && !$('#aiChat').hidden) input.focus();
}

/* —— 写回编辑器 —— */

function aiEditorEl() {
  const v = state.vditor && state.vditor.vditor;
  if (!v) return null;
  const mode = v.currentMode || 'ir';
  const obj = v[mode] || v.ir;
  return obj && obj.element ? obj.element : null;
}

/**
 * 把 AI 结果写进编辑器。
 * replace=true：替换当初选中的文字；否则插到正文（有光标就接在光标/选区后面，没有就接在文末）。
 */
function aiApply(text, replace) {
  if (!state.current) { toast('先打开一篇文章再写入', true); return false; }
  const content = String(text || '').trim();
  if (!content) { toast('内容是空的', true); return false; }
  const el = aiEditorEl();
  if (!state.vditor || !el) { toast('编辑器还没准备好', true); return false; }

  const saved = ai.sel && ai.sel.range && ai.sel.range.startContainer && ai.sel.range.startContainer.isConnected
    ? ai.sel.range : null;
  let ok = false;

  try { state.vditor.focus(); } catch { /* ignore */ }

  if (el.tagName === 'TEXTAREA') {
    const v = el.value || '';
    let s = v.length;
    let e = v.length;
    if (ai.sel && ai.sel.ta) {
      s = replace ? ai.sel.ta.start : ai.sel.ta.end;
      e = replace ? ai.sel.ta.end : ai.sel.ta.end;
    }
    try {
      el.focus();
      el.setSelectionRange(s, e);
      ok = document.execCommand('insertText', false, content);
    } catch { ok = false; }
    if (!ok) {
      el.value = v.slice(0, s) + content + v.slice(e);
      const pos = s + content.length;
      try { el.setSelectionRange(pos, pos); } catch { /* ignore */ }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      ok = true;
    }
  } else {
    const sel = window.getSelection();
    try {
      if (replace && saved) {
        sel.removeAllRanges();
        sel.addRange(saved);
      } else if (saved) {
        const r = saved.cloneRange();
        r.collapse(false);
        sel.removeAllRanges();
        sel.addRange(r);
      } else {
        const r = document.createRange();
        r.selectNodeContents(el);
        r.collapse(false);
        sel.removeAllRanges();
        sel.addRange(r);
      }
      ok = document.execCommand('insertText', false, content);
    } catch { ok = false; }
  }

  if (!ok) { toast('自动写入没成功，请点「复制」后手动粘贴', true); return false; }

  // 纯文本进来的 Markdown 在 IR 模式里会显示成 ** 原文；重渲染一遍让它变成带格式的节点
  // （setValue 不清滚动位置，已实测；源码模式本来就是 Markdown，不用重排）
  try {
    const v = state.vditor.vditor;
    if (v && v.currentMode !== 'sv') {
      state.vditor.setValue(state.vditor.getValue());
    }
  } catch { /* 重渲染失败也不影响已写入的内容 */ }

  // 这是 AI 写的，不算「自己敲键盘」的写作字数
  state.lastInputAt = 0;
  state.lastWords = editorWords();
  markDirty();
  if (replace) ai.sel = null;
  aiRenderCtx();
  aiRenderQuick();
  toast(replace ? '已替换选中文字' : '已写入正文');
  return true;
}

/* —— 选区跟踪 —— */

function aiCaptureSelection() {
  if (!state.vditor) return;
  const el = aiEditorEl();
  const sel = window.getSelection();
  if (!el || !sel) return;

  // 源码/文本域模式：没有 DOM 选区，记 textarea 的起止位置
  if (el.tagName === 'TEXTAREA') {
    if (document.activeElement !== el) return;
    const s = el.selectionStart || 0;
    const e = el.selectionEnd || 0;
    const next = e > s ? { text: (el.value || '').slice(s, e), range: null, ta: { start: s, end: e } } : null;
    if ((next && next.text) !== (ai.sel && ai.sel.text) || (!next !== !ai.sel)) {
      ai.sel = next && next.text.trim() ? next : null;
      aiRenderCtx();
      aiRenderQuick();
    }
    return;
  }

  if (!sel.rangeCount || !sel.anchorNode || !el.contains(sel.anchorNode)) return; // 面板里的选区：保留正文选区
  if (sel.isCollapsed) {
    if (ai.sel) { ai.sel = null; aiRenderCtx(); aiRenderQuick(); }
    return;
  }
  const text = sel.toString();
  if (!text.trim()) return;
  ai.sel = { text, range: sel.getRangeAt(0).cloneRange(), ta: null };
  aiRenderCtx();
  aiRenderQuick();
}

function aiClearSelection() {
  if (ai.sel) ai.sel = null;
  aiRenderCtx();
  aiRenderQuick();
}

/* —— 开关面板 —— */

function aiOpenPanel() {
  if (ai.open) return;
  ai.open = true;
  document.body.classList.add('ai-open'); // 让布局把右侧 400px 让给抽屉（见 app.css 末尾）
  const p = $('#aiPanel');
  p.classList.add('open');
  p.setAttribute('aria-hidden', 'false');
  const btn = $('#btnAi');
  if (btn) btn.classList.add('on');
  aiRenderCtx();
  aiRenderQuick();
  aiRenderMsgs(true);
  aiLoadCfg().catch(() => {});
  setTimeout(() => {
    if (!ai.open) return;
    if (aiHasKey() && !ai.setup) {
      const input = $('#aiInput');
      if (input) input.focus();
    }
  }, 40);
}

function aiClosePanel() {
  if (!ai.open) return;
  ai.open = false;
  document.body.classList.remove('ai-open');
  const p = $('#aiPanel');
  const hadFocus = p.contains(document.activeElement);
  p.classList.remove('open');
  p.setAttribute('aria-hidden', 'true');
  const btn = $('#btnAi');
  if (btn) btn.classList.remove('on');
  if (aiHasKey() && !ai.setup) aiPersist();
  // 从面板里收起的，把焦点还给编辑器，接着写
  if (hadFocus && state.vditor && state.current) {
    try { state.vditor.focus(); } catch { /* ignore */ }
  }
}

function aiToggle() { ai.open ? aiClosePanel() : aiOpenPanel(); }

/** 供全局 Esc 链调用：面板开着且没有更高优先级弹窗时，先收面板 */
function aiEscClose() {
  if (!ai.open) return false;
  const modalOpen = !$('#draftMask').hidden || !$('#newMask').hidden || !$('#ibAlbumMask').hidden;
  if (modalOpen) return false;
  aiClosePanel();
  return true;
}

function aiAutoGrow() {
  const ta = $('#aiInput');
  if (!ta) return;
  ta.style.height = 'auto';
  ta.style.height = Math.min(160, Math.max(34, ta.scrollHeight)) + 'px';
}

/* —— 设置视图 —— */

async function aiSaveCfg() {
  const key = ($('#aiKey').value || '').trim();
  const model = ($('#aiCfgModel').value || '').trim();
  const base = ($('#aiCfgBase').value || '').trim();
  const provider = ($('#aiProvider') && $('#aiProvider').value) || '';
  const body = { base };
  if (provider) body.provider = provider;
  if (key) body.key = key;
  if (model) body.model = model;
  try {
    const r = await api('/api/ai/config', { method: 'POST', body });
    ai.cfg = r;
    ai.cfgError = '';
    ai.setup = false;
    aiFillModelOptions();
    aiSyncViews();
    aiRenderCtx();
    aiRenderQuick();
    aiCfgStatus(r.hasKey ? `已保存 · ${r.providerName || ''} · Key ${r.keyMasked} · 模型 ${r.model}` : '已保存，但还没填 Key', !r.hasKey);
    toast('AI 助手配置已保存');
    if (aiHasKey()) setTimeout(() => { const i = $('#aiInput'); if (i) i.focus(); }, 40);
  } catch (e) {
    const m = (e && e.message) || '';
    aiCfgStatus(/404|接口不存在/.test(m) ? '后端服务还是旧版本：关掉 Studio 窗口后重新双击 start.cmd 启动。' : '保存失败：' + m, true);
  }
}

async function aiTestCfg() {
  const body = {};
  const key = ($('#aiKey').value || '').trim();
  const model = ($('#aiCfgModel').value || '').trim();
  const base = ($('#aiCfgBase').value || '').trim();
  const provider = ($('#aiProvider') && $('#aiProvider').value) || '';
  if (provider) body.provider = provider;
  if (key) body.key = key;
  if (model) body.model = model;
  if (base) body.base = base;
  const pname = ((ai.cfg && ai.cfg.providers) || []).find(p => p.id === (provider || (ai.cfg && ai.cfg.provider)))?.name || '服务商';
  aiCfgStatus('正在连接 ' + pname + '…');
  try {
    const r = await api('/api/ai/test', { method: 'POST', body });
    aiCfgStatus(r.message || (r.ok ? '连接正常' : '连接失败'), !r.ok);
  } catch (e) {
    const m = (e && e.message) || '';
    aiCfgStatus(/404|接口不存在/.test(m) ? '后端服务还是旧版本：关掉 Studio 窗口后重新双击 start.cmd 启动。' : m, true);
  }
}

/* —— 绑定 —— */

function aiBind() {
  const panel = $('#aiPanel');
  if (!panel) return;

  $('#btnAi').addEventListener('click', aiToggle);
  $('#aiClose').addEventListener('click', aiClosePanel);
  $('#aiNew').addEventListener('click', aiNewChat);
  $('#aiGear').addEventListener('click', () => {
    if (!ai.cfg) return;
    if (!ai.setup && !aiHasKey()) { ai.setup = true; }
    else ai.setup = !ai.setup;
    if (!ai.setup) aiCfgStatus('—');
    aiFillModelOptions();
    aiSyncViews();
    if (ai.setup) setTimeout(() => { const k = $('#aiKey'); if (k) k.focus(); }, 40);
  });

  $('#aiModel').addEventListener('change', async (e) => {
    const model = e.target.value;
    if (ai.streaming) aiStop();
    try {
      const r = await api('/api/ai/config', { method: 'POST', body: { model } });
      ai.cfg = r;
      aiFillModelOptions();
      aiRenderCtx();
      toast('模型已切换：' + model + (ai.think && aiThinkingSupport(model) === 'none' ? '（该模型不支持思考）' : ''));
    } catch (err) {
      toast('切换模型失败：' + err.message, true);
      aiFillModelOptions();
    }
  });

  const provSel = $('#aiProvider');
  if (provSel) provSel.addEventListener('change', async (e) => {
    const provider = e.target.value;
    if (ai.streaming) aiStop();
    try {
      const r = await api('/api/ai/config', { method: 'POST', body: { provider } });
      ai.cfg = r;
      aiFillModelOptions();
      aiSyncViews();
      aiRenderCtx();
      aiRenderQuick();
      aiCfgStatus(r.hasKey
        ? `已切到 ${r.providerName} · Key ${r.keyMasked} · 模型 ${r.model}`
        : `已切到 ${r.providerName}：还没填它的 API Key，填好点「保存」`, !r.hasKey);
    } catch (err) {
      toast('切换服务商失败：' + err.message, true);
      aiFillModelOptions();
    }
  });

  $('#aiSend').addEventListener('click', () => { if (ai.streaming) aiStop(); else aiSubmit(); });

  const input = $('#aiInput');
  input.addEventListener('input', aiAutoGrow);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      if (!ai.streaming) aiSubmit();
    }
  });

  $('#aiCtx').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-ai-ctx]');
    if (!btn || btn.disabled) return;
    const k = btn.dataset.aiCtx;
    if (k === 'article') {
      ai.useArticle = !ai.useArticle;
      try { localStorage.setItem('studio-ai-article', ai.useArticle ? '1' : '0'); } catch { /* ignore */ }
      aiRenderCtx();
      aiRenderQuick();
    } else if (k === 'sel') {
      aiClearSelection();
    } else if (k === 'think') {
      ai.think = !ai.think;
      try { localStorage.setItem('studio-ai-thinking', ai.think ? '1' : '0'); } catch { /* ignore */ }
      const cap = aiThinkingSupport(aiModel());
      aiRenderCtx();
      if (cap === 'none') toast(ai.think ? '已打开思考，但当前模型不支持：切到支持思考的模型后生效' : '已关闭思考');
      else if (cap === 'always') toast('当前模型强制思考，没法关；换一个可关思考的模型');
      else toast('思考模式：' + (ai.think ? '开（更准但更慢）' : '关（更快）'));
    }
  });

  $('#aiQuick').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-ai-quick]');
    if (!btn || btn.disabled) return;
    aiQuickRun(btn.dataset.aiQuick);
  });

  $('#aiMsgs').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-ai-act]');
    if (!btn) return;
    const m = ai.messages[Number(btn.dataset.i)];
    if (!m) return;
    const act = btn.dataset.aiAct;
    if (act === 'copy') ibCopy(m.content, '回答');
    else if (act === 'insert') aiApply(m.content, false);
    else if (act === 'replace') aiApply(m.content, true);
    else if (act === 'retry') aiRetry(Number(btn.dataset.i));
  });

  $('#aiKeyEye').addEventListener('click', (e) => {
    const k = $('#aiKey');
    const show = k.type === 'password';
    k.type = show ? 'text' : 'password';
    e.target.textContent = show ? '隐藏' : '显示';
  });
  $('#aiSaveCfg').addEventListener('click', aiSaveCfg);
  $('#aiTestCfg').addEventListener('click', aiTestCfg);
  $('#aiBackChat').addEventListener('click', () => {
    ai.setup = false;
    aiCfgStatus('—');
    aiFillModelOptions();
    aiSyncViews();
    setTimeout(() => { const i = $('#aiInput'); if (i) i.focus(); }, 40);
  });

  // 选区跟踪
  document.addEventListener('selectionchange', aiCaptureSelection);

  // 连按两下 Ctrl：随叫随到（不占任何组合键，写字时手不用离开键盘）
  let ctrlAlone = false;
  let lastCtrlUp = 0;
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Control') return;
    ctrlAlone = false;
  }, true);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Control' && !e.repeat) ctrlAlone = true;
  }, true);
  document.addEventListener('keyup', (e) => {
    if (e.key !== 'Control' || !ctrlAlone) return;
    ctrlAlone = false;
    if (!$('#draftMask').hidden || !$('#newMask').hidden || !$('#ibAlbumMask').hidden) { lastCtrlUp = 0; return; }
    const now = performance.now();
    if (now - lastCtrlUp < 380) { lastCtrlUp = 0; aiToggle(); }
    else lastCtrlUp = now;
  }, true);
}

function aiInit() {
  aiLoadState();
  aiBind();
  aiUpdateSendBtn();
  aiRenderMsgs(true);
  aiAutoGrow();
  return aiLoadCfg();
}

/* ─────────────────────── 启动 ─────────────────────── */

(async function boot() {
  window.addEventListener('error', (e) => toast('页面脚本错误: ' + (e.message || 'unknown'), true));
  initTheme();
  loadTags();
  bindEvents();
  await initVditor();
  await refreshEnv();

  renderMetaSegs();
  const cats = state.meta ? state.meta.categories : ['记录', '文学', '理论', '学习', '生活', '评论'];
  renderSeg($('#nCategory'), cats.map(c => ({ v: c, t: c })), () => {});
  setSeg($('#nCategory'), '记录');

  await loadPosts();
  checkBackendVersion();
  await loadHabit();
  loadDrafts().catch(() => {});
  loadImgbedConfig().catch(() => {});
  aiInit().catch(() => {});

  const last = localStorage.getItem('studio-last');
  const target = state.posts.find(p => p.slug === last) || state.posts[0];
  if (target) await openArticle(target.slug, { force: true });
  else $('#empty').hidden = false;

  startHabitTicker();
  applyTheme(document.documentElement.getAttribute('data-theme'));
})();
