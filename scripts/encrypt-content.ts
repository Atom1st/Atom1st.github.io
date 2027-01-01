/**
 * 构建脚本：加密受保护文章 + 生成元数据
 *
 * 用法：npx tsx scripts/encrypt-content.ts
 *
 * 流程：
 * 1. 读取 src/content/posts/ 下所有 md 文件
 * 2. 提取元数据 → 写入 src/data/articles.json
 * 3. 受保护文章：加密正文 → 写入 public/encrypted/{slug}.json
 * 4. 更新 .gitignore 忽略受保护的 md 文件
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { join, basename } from 'node:path';
import { encryptContent, hashPassword } from '../src/lib/content-crypto';

const POSTS_DIR = join(import.meta.dirname, '..', 'src', 'content', 'posts');
const ENCRYPTED_DIR = join(import.meta.dirname, '..', 'public', 'encrypted');
const METADATA_FILE = join(import.meta.dirname, '..', 'src', 'data', 'articles.json');
const GITIGNORE = join(import.meta.dirname, '..', '.gitignore');

interface ArticleMeta {
  id: string;
  title: string;
  date: string;
  category: string;
  description: string;
  type: string;
  origin: string;
  access: string;
  passwordHash: string;
  hot: boolean;
  pdf?: string;
  tags?: string[];
}

function parseFrontmatter(content: string): { data: Record<string, any>; body: string } {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!match) return { data: {}, body: content };

  const fm: Record<string, any> = {};
  for (const line of match[1].split('\n')) {
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const key = line.slice(0, colonIdx).trim();
    let val = line.slice(colonIdx + 1).trim();

    // 解析数组 [a, b, c]
    if (val.startsWith('[') && val.endsWith(']')) {
      val = val.slice(1, -1);
      fm[key] = val.split(',').map((s: string) => s.trim().replace(/^['"]|['"]$/g, ''));
    }
    // 解析布尔值
    else if (val === 'true') fm[key] = true;
    else if (val === 'false') fm[key] = false;
    // 去引号
    else fm[key] = val.replace(/^['"]|['"]$/g, '');
  }

  return { data: fm, body: match[2] };
}

/** 日期统一补零为 YYYY-MM-DD，避免列表按字符串排序时 2026-9-11 排在 2026-10-18 之前 */
function normalizeDate(val: unknown): string {
  if (!val) return '2026-01-01';
  const s = String(val).trim();
  const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  return s.slice(0, 10);
}

function main() {
  // 读取所有 md 文件
  const mdFiles = readdirSync(POSTS_DIR)
    .filter(f => f.endsWith('.md'))
    .map(f => join(POSTS_DIR, f));

  const allMeta: ArticleMeta[] = [];
  /** 所有 access: protected 的文件名（用于 .gitignore，与是否成功加密无关） */
  const protectedIds: string[] = [];
  let protectedCount = 0;

  // 确保 encrypted 目录存在
  if (!existsSync(ENCRYPTED_DIR)) {
    mkdirSync(ENCRYPTED_DIR, { recursive: true });
  }

  for (const filePath of mdFiles) {
    const raw = readFileSync(filePath, 'utf-8');
    const { data, body } = parseFrontmatter(raw);
    const slug = basename(filePath, '.md');

    const meta: ArticleMeta = {
      id: slug,
      title: data.title || slug,
      date: normalizeDate(data.date),
      category: data.category || '未分类',
      description: data.description || '',
      type: data.type || 'article',
      origin: data.origin || 'original',
      access: data.access || 'public',
      passwordHash: '',
      hot: data.hot === true,
    };
    if (data.pdf) meta.pdf = String(data.pdf);
    if (Array.isArray(data.tags) && data.tags.length) {
      meta.tags = data.tags.map(String);
    }

    if (data.access === 'protected') protectedIds.push(slug);

    // 加密受保护文章
    if (data.access === 'protected' && data.password) {
      const password = String(data.password);
      meta.passwordHash = hashPassword(password);

      const encrypted = encryptContent(body, password);
      const encPath = join(ENCRYPTED_DIR, `${slug}.json`);
      writeFileSync(encPath, JSON.stringify(encrypted, null, 2), 'utf-8');
      protectedCount++;
      console.log(`  ✓ 已加密: ${slug} → public/encrypted/${slug}.json`);
    } else if (data.access === 'protected') {
      // 标了 protected 却没写密码：正文加密不了，源文件也不会提交，
      // 若仍写进索引就会在线上变成死链，所以直接排除。
      console.warn(`  ! 跳过: ${slug} 标记 protected 但缺少 password，未写入文章索引`);
      continue;
    }

    allMeta.push(meta);
  }

  // 按日期倒序排列
  allMeta.sort((a, b) => b.date.localeCompare(a.date));

  // 确保 data 目录存在
  const dataDir = join(import.meta.dirname, '..', 'src', 'data');
  if (!existsSync(dataDir)) {
    mkdirSync(dataDir, { recursive: true });
  }

  // 写入元数据
  writeFileSync(METADATA_FILE, JSON.stringify(allMeta, null, 2), 'utf-8');
  console.log(`\n  ✓ 元数据已写入: src/data/articles.json (${allMeta.length} 篇文章)`);

  // 更新 .gitignore（用 protectedIds 而不是 allMeta：被跳过的受保护文章同样不能提交明文）
  updateGitignore(protectedIds);

  console.log(`  ✓ 加密完成: ${protectedCount} 篇受保护文章`);
}

function updateGitignore(protectedIds: string[]) {
  let content = existsSync(GITIGNORE) ? readFileSync(GITIGNORE, 'utf-8') : '';

  // 只替换受保护文章忽略规则块本身（兼容 CRLF），原位更新、不吞掉后面追加的其他规则
  // （尤其不能删掉 API 密钥文件的忽略规则，否则一键发布 git add -A 会泄露明文 Key）
  const blockRe = /# 受保护文章源文件[^\r\n]*\r?\n(?:src\/content\/posts\/[^\r\n]+\r?\n)*/g;
  if (protectedIds.length > 0) {
    const patterns = protectedIds.map(id => `src/content/posts/${id}.md`).join('\n');
    const block = `# 受保护文章源文件（构建时加密，不提交明文）\n${patterns}\n`;
    content = blockRe.test(content)
      ? content.replace(blockRe, block)
      : content.trimEnd() + `\n\n${block}`;
  } else {
    content = content.replace(blockRe, '').trimEnd() + '\n';
  }

  writeFileSync(GITIGNORE, content, 'utf-8');
}

main();
