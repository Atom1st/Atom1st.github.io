/**
 * 渐进式站内导航
 *
 * L0 预取：站内链接进入视口 / 被 hover 时预热 HTML 到浏览器缓存。
 * L1 局部替换：仅对「主体无脚本」的白名单页面替换 main.content，
 *    顶栏、侧栏、搜索等全局组件及其脚本保持原样，不重新执行。
 * 任何异常（超时 / 非 200 / 解析失败 / 跨域 / 新窗口 / 下载）一律降级为整页导航。
 */

const SAFE_PATHS = new Set(['/about', '/archive', '/friends', '/resources', '/reward']);
const PREFETCH_LIMIT = 12;
const FETCH_TIMEOUT = 8000;
const LEAVE_MS = 140;

type NavigateFn = (url: URL, skipAnimation?: boolean) => Promise<boolean>;

function normalize(pathname: string): string {
  const p = pathname.replace(/\/+$/, '');
  return p || '/';
}

function isSafePath(pathname: string): boolean {
  return SAFE_PATHS.has(normalize(pathname));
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
    return { doc, main };
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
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
  history.pushState({ partial: true }, '', url.href);
  currentIsPartial = true;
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
