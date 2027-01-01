import { defineConfig } from 'astro/config';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { remarkLatexBrackets } from './src/lib/remark-latex-brackets.mjs';
import { remarkEmbeds } from './src/lib/embed-syntax.mjs';

// https://astro.build/config
export default defineConfig({
  site: 'https://guiyihan.top',
  markdown: {
    // remarkEmbeds 必须在 remarkLatexBrackets 之后：后者会重解析全文树
    remarkPlugins: [remarkLatexBrackets, remarkMath, remarkEmbeds],
    rehypePlugins: [rehypeKatex],
  },
});
