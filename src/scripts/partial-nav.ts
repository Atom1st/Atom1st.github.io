/**
 * 渐进式站内导航
 *
 * L0 预取：站内链接进入视口 / 被 hover 时预热 HTML 到浏览器缓存。
 * L1 局部替换：替换 main.content，顶栏、侧栏、搜索、看板娘等全局组件及其脚本
 *    常驻不重新执行（标记 data-pn-global）；页面级脚本随导航重新执行。
 *    这让看板娘（Live2D）模型只加载一次，跨页面常驻。
 * 受保护文章（正文依赖 main 外的解密脚本）与留言板走整页导航。
 * 任何异常（超时 / 非 200 / 解析失败 / 跨域 / 新窗口 / 下载）一律降级为整页导航。
 */

// 需要整页导航的路径（正文依赖 main 之外的脚本，如留言板）
const FULL_LOAD_PATHS = new Set(['/guestbook']);
const PREFETCH_LIMIT = 12;
const FETCH_TIMEOUT = 8000;
const LEAVE_MS = 140;

type NavigateFn = (url: URL, skipAnimation?: boolean) => Promise<boolean>;

function normalize(pathname: string): string {
  const p = pathname.replace(/\/+$/, '');
  return p || '/';
}

function isSafePath(pathname: string): boolean {
  return !FULL_LOAD_PATHS.has(normalize(pathname));
}

function isOrdinaryLink(a: HTMLAnchorElement): URL | null {
  const raw = a.getAttribute('href') || '';
  if (!raw || raw.charAt(0) === '#' || /^(mailto:|tel:|javascript:|data:)/i.test(raw)) return null;
  if (a.target && a.target !== '_self') return null;
  if (a.hasAttribute('download')) return null;
  let url: URL;
  try {
    url = new URL(a.href, location.href);
  } catch {
    return null;
  }
  if (url.origin !== location.origin) return null;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.pathname === location.pathname && url.search === location.search) return null;
  if (url.pathname.indexOf('/pdf/') === 0) return null;
  if (/\.(xml|json)$/i.test(url.pathname)) return null;
  return url;
}

/* ---------------- L0：预取 ---------------- */

const prefetched = new Set<string>();
let linkObserver: IntersectionObserver | null = null;

function observeLinks(root: ParentNode = document): void {
  if (!linkObserver) return;
  root.querySelectorAll<HTMLAnchorElement>('a[href]').forEach((a) => linkObserver!.observe(a));
}

function prefetch(url: URL): void {
  const key = url.pathname + url.search;
  if (prefetched.has(key) || prefetched.size >= PREFETCH_LIMIT) return;
  prefetched.add(key);
  const link = document.createElement('link');
  link.rel = 'prefetch';
  link.href = url.href;
  document.head.appendChild(link);
}

function initPrefetch(): void {
  if ('IntersectionObserver' in window) {
    linkObserver = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          const url = isOrdinaryLink(entry.target as HTMLAnchorElement);
          if (url) prefetch(url);
          linkObserver?.unobserve(entry.target);
        });
      },
      { rootMargin: '120px 0px' }
    );
    observeLinks();
  }

  document.addEventListener(
    'mouseover',
    (e) => {
      const target = e.target as Element | null;
      const a = target?.closest?.('a[href]') as HTMLAnchorElement | null;
      if (!a) return;
      const url = isOrdinaryLink(a);
      if (url) prefetch(url);
    },
    { passive: true }
  );
}

/* ---------------- L1：局部替换 ---------------- */

function syncHead(doc: Document): void {
  const title = doc.head.querySelector('title');
  if (title?.textContent) document.title = title.textContent;

  const pairs: Array<[string, string]> = [
    ['meta[name="description"]', 'content'],
    ['link[rel="canonical"]', 'href'],
    ['meta[property="og:title"]', 'content'],
    ['meta[property="og:description"]', 'content'],
    ['meta[property="og:url"]', 'content'],
    ['meta[property="og:image"]', 'content'],
    ['meta[name="twitter:title"]', 'content'],
    ['meta[name="twitter:description"]', 'content'],
    ['meta[name="twitter:image"]', 'content'],
  ];
  pairs.forEach(([selector, attr]) => {
    const from = doc.head.querySelector(selector);
    const to = document.head.querySelector(selector);
    if (!from || !to) return;
    const value = from.getAttribute(attr);
    if (value !== null) to.setAttribute(attr, value);
  });
}

function syncActive(pathname: string): void {
  const current = normalize(pathname);
  document.querySelectorAll<HTMLAnchorElement>('.nav a[href], .header-nav a[href]').forEach((a) => {
    let href: string;
    try {
      href = normalize(new URL(a.href, location.href).pathname);
    } catch {
      return;
    }
    const active = href === '/' ? current === '/' : current === href || current.startsWith(href + '/');
    a.classList.toggle('active', active);
    if (active) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
}

interface FetchedPage {
  doc: Document;
  main: HTMLElement;
  /** 页面级脚本的 HTML 源码（需在替换正文后重新执行） */
  pageScripts: string[];
}

/** 提取 main 之后的页面级脚本（分类过滤/标签云/首页天数等）。
 *  main 内的脚本由 swapBody 就地激活；全局脚本带 data-pn-global，常驻不重跑。 */
function extractPageScripts(_doc: Document, main: HTMLElement): string[] {
  const out: string[] = [];
  let node: Element | null = main.nextElementSibling;
  while (node) {
    if (node.tagName === 'SCRIPT' && !(node as HTMLScriptElement).hasAttribute('data-pn-global')) {
      out.push((node as HTMLScriptElement).outerHTML);
    }
    node = node.nextElementSibling;
  }
  return out;
}

/** 把一个 script 元素"复活"为新元素（clone 属性 + 包裹 inline 代码）。
 *  inline 代码包进 IIFE，避免顶层 const/let 与已声明的全局标识符冲突。 */
function reviveScript(old: HTMLScriptElement): HTMLScriptElement {
  const s = document.createElement('script');
  Array.from(old.attributes).forEach((a) => s.setAttribute(a.name, a.value));
  const type = (old.getAttribute('type') || '').toLowerCase();
  const body = old.textContent || '';
  const plainInline = !old.hasAttribute('src') && body.trim() && (!type || type === 'text/javascript');
  s.textContent = plainInline ? '(function(){\n' + body + '\n})();' : body;
  return s;
}

async function fetchPage(url: URL): Promise<FetchedPage | null> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), FETCH_TIMEOUT);
  try {
    const res = await fetch(url.href, { signal: controller.signal, credentials: 'same-origin' });
    if (!res.ok) return null;
    const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
    const main = doc.querySelector<HTMLElement>('main.content');
    if (!main) return null;
    // 受保护文章：解密脚本在 main 之外，局部替换会使其失效 → 降级整页导航
    if (main.querySelector('#passwordPrompt') || main.querySelector('#decryptedContent')) return null;
    return { doc, main, pageScripts: extractPageScripts(doc, main) };
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}

/** 执行 main 之后的页面级脚本，追加到 body 末尾（分类过滤等不依赖 DOM 位置）。 */
function runPageScripts(sources: string[]): void {
  sources.forEach((html) => {
    const template = document.createElement('template');
    template.innerHTML = html;
    const original = template.content.firstElementChild as HTMLScriptElement | null;
    if (!original || original.tagName !== 'SCRIPT') return;
    document.body.appendChild(reviveScript(original));
  });
}

function swapBody(main: HTMLElement): boolean {
  const current = document.querySelector<HTMLElement>('main.content');
  if (!current) return false;
  current.replaceWith(main);
  observeLinks(main);
  main.classList.remove('is-leaving');
  // 重新触发进入动画（motion.css 的 .content 动画）
  main.style.animation = 'none';
  void main.offsetWidth;
  main.style.animation = '';
  return true;
}

function setProgress(active: boolean): void {
  document.getElementById('pageProgress')?.classList.toggle('is-active', active);
}

function setLeaving(active: boolean): void {
  document.querySelector('main.content')?.classList.toggle('is-leaving', active);
}

// 当前文档是否由局部导航产生；整页加载时按初始路径判断
let currentIsPartial = isSafePath(location.pathname);

const navigate: NavigateFn = async (url, skipAnimation = false) => {
  const page = await fetchPage(url);
  if (!page) return false;
  if (!swapBody(page.main)) return false;
  syncHead(page.doc);
  syncActive(url.pathname);
  // 先更新地址栏，再执行页面级脚本：Giscus 依赖 location 判断当前文章
  history.pushState({ partial: true }, '', url.href);
  currentIsPartial = true;
  // 正文已就位、URL 已更新后，复活脚本：
  //  1) main 内脚本就地替换（Giscus 评论框保持在评论区）
  //  2) main 后页面级脚本追加执行（分类过滤/标签云/首页天数）
  page.main.querySelectorAll('script').forEach((old) => {
    (old as HTMLScriptElement).replaceWith(reviveScript(old as HTMLScriptElement));
  });
  runPageScripts(page.pageScripts);
  window.scrollTo(0, 0);
  return true;
};

function initPartialNav(): void {
  document.addEventListener('click', async (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const target = e.target as Element | null;
    const a = target?.closest?.('a[href]') as HTMLAnchorElement | null;
    if (!a) return;
    const url = isOrdinaryLink(a);
    if (!url || url.hash) return;

    const partial = isSafePath(url.pathname);
    e.preventDefault();

    // 即时反馈：顶部进度线 + 主体淡出
    setProgress(true);
    if (!partial || !skipMotion()) setLeaving(true);

    if (!partial) {
      window.setTimeout(() => location.assign(url.href), skipMotion() ? 0 : LEAVE_MS);
      return;
    }

    const [ok] = await Promise.all([
      navigate(url, skipMotion()),
      new Promise<void>((resolve) => window.setTimeout(resolve, skipMotion() ? 0 : LEAVE_MS)),
    ]);

    setProgress(false);
    if (!ok) {
      setLeaving(false);
      // 兜底：局部替换失败就整页跳转
      location.assign(url.href);
    }
  });

  window.addEventListener('popstate', async () => {
    const url = new URL(location.href);
    // 从整页加载的页面后退时，避免把文章页的脚本状态带进局部替换
    if (!currentIsPartial || !isSafePath(url.pathname) || url.hash) {
      location.assign(url.href);
      return;
    }
    setProgress(true);
    const ok = await navigate(url, true);
    setProgress(false);
    if (!ok) location.assign(url.href);
  });
}

function skipMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

initPrefetch();
initPartialNav();
