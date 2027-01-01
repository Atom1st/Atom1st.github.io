/**
 * Markdown 自定义嵌入语法（零依赖 remark 插件）
 *
 * 语法（独立成行）：
 *   ::netease{id=123456}
 *   ::netease{id=123456 type=playlist}
 *   ::netease{id=123456 type=song height=330}
 *   ::bilibili{bvid=BV1xx411c7mD}
 *
 * 要扩展新平台：在 EMBED_HANDLERS 里加一条 (attrs) => html 即可。
 * 加密文章在浏览器端用 marked 渲染，见 src/pages/articles/[...slug].astro 中的
 * renderEmbeds()，两侧 URL 规则保持一致。
 */

const DIRECTIVE_RE = /^::([a-z][a-z0-9_-]*)\{([^}\n]*)\}$/;

/** 网易云外链播放器：type 1=歌单 2=单曲 3=专辑 */
const NETEASE_TYPES = {
  song: { type: 2, height: 66 },
  playlist: { type: 1, height: 430 },
  album: { type: 3, height: 330 },
};

function parseAttrs(str) {
  const attrs = {};
  for (const m of str.matchAll(/([a-zA-Z][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s]+))/g)) {
    attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4];
  }
  return attrs;
}

function escapeAttr(v) {
  return String(v).replace(/["&<>]/g, (c) => ({ '"': '&quot;', '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}

function wrapEmbed(kind, title, iframe) {
  return `<div class="embed embed-${kind}">${iframe}</div>`;
}

const EMBED_HANDLERS = {
  netease(attrs) {
    const id = String(attrs.id || '').trim();
    if (!/^\d+$/.test(id)) return null;
    const kind = NETEASE_TYPES[attrs.type || 'song'] || NETEASE_TYPES.song;
    const height = /^\d{2,4}$/.test(attrs.height || '') ? Number(attrs.height) : kind.height;
    const src = `https://music.163.com/outchain/player?type=${kind.type}&id=${id}&auto=0&height=${height}`;
    return wrapEmbed(
      'netease',
      '网易云音乐',
      `<iframe src="${escapeAttr(src)}" title="网易云音乐" width="100%" height="${height}" frameborder="0" allowfullscreen="true" loading="lazy"></iframe>`
    );
  },
  bilibili(attrs) {
    const bvid = String(attrs.bvid || '').trim();
    const aid = String(attrs.aid || '').trim();
    if (!/^BV[0-9A-Za-z]+$/.test(bvid) && !/^\d+$/.test(aid)) return null;
    const page = /^\d+$/.test(attrs.page || '') ? attrs.page : '1';
    const query = new URLSearchParams({ autoplay: '0', page });
    if (bvid) query.set('bvid', bvid);
    else query.set('aid', aid);
    return wrapEmbed(
      'bilibili',
      '哔哩哔哩',
      `<iframe src="https://player.bilibili.com/player.html?${escapeAttr(query.toString())}" title="哔哩哔哩视频" width="100%" frameborder="0" allowfullscreen="true" loading="lazy"></iframe>`
    );
  },
};

export function buildEmbedHtml(kind, attrs) {
  return EMBED_HANDLERS[kind]?.(attrs) ?? null;
}

/** @type {import('unified').Plugin<[], import('mdast').Root>} */
export function remarkEmbeds() {
  const transform = (node) => {
    if (
      node.type === 'paragraph' &&
      node.children?.length === 1 &&
      node.children[0].type === 'text'
    ) {
      const m = node.children[0].value.trim().match(DIRECTIVE_RE);
      if (m) {
        const html = buildEmbedHtml(m[1], parseAttrs(m[2]));
        if (html) return { type: 'html', value: html };
      }
    }
    if (Array.isArray(node.children)) {
      node.children = node.children.map(transform);
    }
    return node;
  };
  return (tree) => transform(tree);
}
