// Markdown → 安全的 HTML。原始 HTML 一律不解析；外链图片不加载（改成链接）。
const esc = s => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const md = window.markdownit({ html: false, linkify: true, breaks: false });
md.linkify.set({ fuzzyLink: false, fuzzyEmail: false });
if (window.texmath && window.katex) md.use(window.texmath, {
  engine: window.katex, delimiters: ['dollars', 'brackets'],
  katexOptions: { throwOnError: false, strict: false, trust: false, maxExpand: 2000 },
});

// CommonMark 的强调规则不认中文：「**标题（说明）**后面」这种写法里，右边的 ** 夹在全角标点和汉字之间，
// 按原规则不算收尾，结果星号原样露出来。这里把紧挨着的中日韩字符也算作可以贴边。
const CJK = /[⺀-鿿가-힯豈-﫿︰-﹏＀-￯]/;
{
  const { isWhiteSpace, isPunctChar, isMdAsciiPunct } = md.utils;
  const State = md.inline.State;
  State.prototype.scanDelims = function (start, canSplitWord) {
    const max = this.posMax, marker = this.src.charCodeAt(start);
    const lastChar = start > 0 ? this.src.charCodeAt(start - 1) : 0x20;
    let pos = start;
    while (pos < max && this.src.charCodeAt(pos) === marker) pos++;
    const count = pos - start;
    const nextChar = pos < max ? this.src.charCodeAt(pos) : 0x20;
    const lastS = String.fromCharCode(lastChar), nextS = String.fromCharCode(nextChar);
    const lastPunct = isMdAsciiPunct(lastChar) || isPunctChar(lastS), nextPunct = isMdAsciiPunct(nextChar) || isPunctChar(nextS);
    const lastWs = isWhiteSpace(lastChar), nextWs = isWhiteSpace(nextChar);
    const lastCjk = CJK.test(lastS), nextCjk = CJK.test(nextS);
    const left = !nextWs && (!nextPunct || lastWs || lastPunct || lastCjk);
    const right = !lastWs && (!lastPunct || nextWs || nextPunct || nextCjk);
    const can_open = left && (canSplitWord || !right || lastPunct || lastCjk || nextCjk);
    const can_close = right && (canSplitWord || !left || nextPunct || lastCjk || nextCjk);
    return { can_open, can_close, length: count };
  };
}

// 代码块能“看效果”的三种：整页网页（在隔离的沙箱里跑，见 thread.js）、Markdown（就地排版）、SVG（当图片显示）
export function codeKind(lang, text) {
  lang = (lang || '').toLowerCase();
  const head = (text || '').slice(0, 400).replace(/^\uFEFF/, '').trimStart();
  if (lang === 'svg' || (['', 'xml', 'html', 'htm'].includes(lang) && /^(<\?xml[^>]*>\s*)?<svg[\s>]/i.test(head))) return 'svg';
  if (['html', 'htm', 'xhtml'].includes(lang) || (['', 'xml', 'text'].includes(lang) && /^(<!doctype html|<html[\s>])/i.test(head))) return 'html';
  if (['markdown', 'md'].includes(lang)) return 'markdown';
  return '';
}

// 代码块的样子（对话里）：
//   整页网页、长 Markdown 文档、SVG 是“卡片”：默认不露代码，显示效果（网页缩略图、文档开头、图片，由 thread.js 填进 .card-body），
//     点“打开”看全文，“源码”才展开代码；
//   别的代码超过 LONG 行就收起，只露出开头，底下一个“展开全部”；
//   env.code === 'plain'（终端里看 .md 文件）：只有语言名和“复制”，代码全显示。
const LONG = 18;
const btn = (act, text) => `<button type="button" class="code-act" data-act="${act}">${text}</button>`;
const COPY = '<button type="button" class="copy-code">复制</button>';

export function codeTitle(kind, text) {
  if (kind === 'html') return (/<title[^>]*>([^<]{1,80})<\/title>/i.exec(text)?.[1] || '').trim();
  if (kind === 'markdown') return (/^#{1,3}\s+(.{1,60})$/m.exec(text)?.[1] || '').replace(/[*_`#]/g, '').trim();
  return '';
}

md.renderer.rules.fence = (tokens, idx, opts, env) => {
  const t = tokens[idx];
  const lang = (t.info || '').trim().split(/\s+/)[0] || '';
  let body;
  try {
    body = lang && window.hljs?.getLanguage(lang)
      ? window.hljs.highlight(t.content, { language: lang, ignoreIllegals: true }).value
      : esc(t.content);
  } catch { body = esc(t.content); }
  const pre = `<pre><code class="hljs">${body}</code></pre>`;
  if (env?.code === 'plain') return `<div class="code"><div class="code-h"><span>${esc(lang || 'text')}</span>${COPY}</div>${pre}</div>`;
  const kind = codeKind(lang, t.content);
  const lines = t.content.replace(/\n$/, '').split('\n').length;
  const page = kind === 'html' && (/<!doctype|<(html|head|body)[\s>]/i.test(t.content) || lines >= 15);
  const doc = kind === 'markdown' && (lines >= 12 || t.content.length >= 800);
  const card = page || doc || kind === 'svg';
  const long = lines > LONG;
  const title = codeTitle(kind, t.content);
  const label = page ? '网页' : doc ? '文档' : kind === 'svg' ? 'SVG 图' : lang || 'text';
  const acts = (page || doc ? btn('open', '打开') : '') + (card ? btn('src', '源码') : kind ? btn('view', '预览') : '') + btn('save', '下载') + COPY;
  return `<div class="code${card ? ' card' : ''}${long ? ' long' : ''}"${kind ? ` data-kind="${kind}"` : ''} data-lang="${esc(lang)}" data-lines="${lines}">` +
    `<div class="code-h"><span class="code-l">${esc(label)}${title && card ? `<b>${esc(title)}</b>` : ''}</span><span class="code-acts">${acts}</span></div>` +
    (card ? '<div class="card-body"></div>' : '') + pre +
    (long ? `<button type="button" class="code-act code-more" data-act="more">展开全部 · 共 ${lines} 行</button>` : '') + '</div>';
};
md.renderer.rules.code_block = (tokens, idx) =>
  `<div class="code"><pre><code class="hljs">${esc(tokens[idx].content)}</code></pre></div>`;

const linkOpen = md.renderer.rules.link_open || ((t, i, o, e, self) => self.renderToken(t, i, o));
md.renderer.rules.link_open = (tokens, idx, opts, env, self) => {
  tokens[idx].attrSet('target', '_blank');
  tokens[idx].attrSet('rel', 'noopener noreferrer nofollow');
  return linkOpen(tokens, idx, opts, env, self);
};
md.renderer.rules.image = (tokens, idx, opts, env) => {
  const src = tokens[idx].attrGet('src') || '';
  const alt = tokens[idx].content || '图片';
  // 调用方给了 env.img（比如终端里看本机的 .md）：它认得的地址先放个占位，净化之后由调用方换成真的 <img>
  const own = env?.img?.(src);
  if (own) return `<span class="md-img" data-src="${esc(own)}" data-alt="${esc(alt)}" data-orig="${esc(src)}"></span>`;
  if (!/^https?:\/\//i.test(src)) return `<span class="img-stub">[${esc(alt)}]</span>`;
  return `<a class="img-link" href="${esc(src)}" target="_blank" rel="noopener noreferrer nofollow">🖼 ${esc(alt)}</a>`;
};
md.renderer.rules.table_open = () => '<div class="table-wrap"><table>';
md.renderer.rules.table_close = () => '</table></div>';

const PURIFY = {
  ADD_TAGS: ['eq', 'eqn'], ADD_ATTR: ['target'],
  FORBID_TAGS: ['style', 'form', 'input', 'textarea', 'select', 'iframe', 'object', 'embed', 'img', 'video', 'audio'],
  FORBID_ATTR: ['id', 'name'],
};

// opts.img(src) → 这张图该从哪儿取（只该返回本站自己的地址），不认得就返回空、照常显示成链接
// opts.code = 'plain'：代码块只带“复制”，不做卡片和收起（用在没有 thread.js 的地方）
export function renderMarkdown(src, opts = {}) {
  let html;
  try { html = md.render(src || '', { img: opts.img, code: opts.code }); } catch (e) { html = `<pre>${esc(src || '')}</pre>`; }
  return window.DOMPurify.sanitize(html, PURIFY);
}

export { esc };
