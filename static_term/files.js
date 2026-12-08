// 侧边栏的“文件”：看目录、上传下载、看和改文本文件、新建、改名、删除。
import { S, localGet, localSet } from './state.js';
import { h, icon, api, toast, menu, dialog, confirmDialog, promptDialog, copyText, fmtSize, fmtTime, shortPath, baseName } from './util.js';
import { newMenu } from './tabs.js';

let root, pathEl, listEl, upInput, cur = null, data = null, hidden = false, loaded = false;
const join = (dir, name) => (dir === '/' ? '/' + name : dir + '/' + name);

export function initFiles(el) {
  root = el;
  pathEl = h('input', { class: 'input side-q mono', type: 'text', spellcheck: 'false', 'aria-label': '路径' });
  pathEl.addEventListener('keydown', e => { if (e.key === 'Enter') go(pathEl.value.trim()); });
  listEl = h('div', { class: 'side-list' });
  upInput = h('input', { type: 'file', multiple: true, hidden: true });
  upInput.addEventListener('change', () => { upload([...upInput.files]); upInput.value = ''; });
  const more = h('button', { class: 'icon-btn', type: 'button', title: '更多', onclick: () => menu(more, [
    { text: '新建文件…', icon: 'file', fn: newFile },
    { text: '新建文件夹…', icon: 'folder', fn: newDir },
    { text: '在这个目录开终端…', icon: 'term', fn: () => newMenu(more, cur) },
    '-',
    { text: '显示隐藏文件', checked: hidden, fn: () => { hidden = !hidden; go(cur); } },
    { text: '刷新', icon: 'refresh', fn: () => go(cur) },
    { label: '常用位置' },
    ...S.me.roots.map(r => ({ text: r.name, hint: r.path, fn: () => go(r.path) })),
  ], { align: 'right' }) }, icon('more'));
  root.append(h('div', { class: 'side-tools' },
    h('button', { class: 'icon-btn', type: 'button', title: '上一级', onclick: () => data?.parent && go(data.parent) }, icon('up')),
    pathEl,
    h('button', { class: 'icon-btn', type: 'button', title: '上传文件到这个目录（也可以把文件拖进来）', onclick: () => upInput.click() }, icon('upload')),
    more), listEl, upInput);
  root.addEventListener('dragover', e => { if (e.dataTransfer?.types?.includes('Files')) { e.preventDefault(); root.classList.add('drop'); } });
  root.addEventListener('dragleave', e => { if (!root.contains(e.relatedTarget)) root.classList.remove('drop'); });
  root.addEventListener('drop', e => { root.classList.remove('drop'); if (e.dataTransfer?.files?.length) { e.preventDefault(); upload([...e.dataTransfer.files]); } });
}

export function showFiles(path) {
  if (path) return go(path);
  if (!loaded) go(localGet('fsdir') || S.me.default_cwd);
}

async function go(path) {
  loaded = true;
  let d;
  try { d = await api('GET', `/api/fs/list?path=${encodeURIComponent(path)}&hidden=${hidden ? 1 : 0}`); } catch (e) {
    toast(e.message, 'err');
    if (!data) go(S.me.home);
    else pathEl.value = cur;
    return;
  }
  data = d;
  cur = d.path;
  localSet('fsdir', cur);
  pathEl.value = cur;
  pathEl.scrollLeft = pathEl.scrollWidth;          // 路径长的时候看得到的是末尾那一段
  draw();
}

function draw() {
  const rows = data.items.map(it => {
    const isDir = it.type === 'dir' || it.to_dir;
    const full = join(cur, it.name);
    const row = h('div', { class: 'file' + (isDir ? ' dir' : ''), tabindex: '0', title: `${full}\n${it.mode || ''}${it.target ? ' → ' + it.target : ''}` },
      icon(isDir ? 'folder' : it.type === 'link' ? 'link' : 'file'),
      h('span', { class: 'file-name', text: it.name }),
      h('span', { class: 'file-meta', text: isDir ? '' : fmtSize(it.size) }),
      h('button', { class: 'file-more', type: 'button', title: '操作', 'aria-label': '操作', onclick: e => { e.stopPropagation(); itemMenu(e.currentTarget, it, full, isDir); } }, icon('more')));
    const open = () => (isDir ? go(full) : openFile(full));
    row.addEventListener('click', open);
    row.addEventListener('keydown', e => { if (e.key === 'Enter') open(); });
    row.addEventListener('contextmenu', e => { e.preventDefault(); itemMenu(row.querySelector('.file-more'), it, full, isDir); });
    return row;
  });
  const notes = [];
  if (data.protected) notes.push(h('div', { class: 'pick-empty', text: '这个目录受保护：只能看，不能在这里改、删、上传。' }));
  if (data.total > data.items.length) notes.push(h('div', { class: 'pick-empty', text: `这个目录有 ${data.total} 项，只列了前 ${data.items.length} 项。` }));
  if (!rows.length) notes.push(h('div', { class: 'pick-empty', text: hidden ? '空目录' : '空目录（或者只有隐藏文件）' }));
  listEl.replaceChildren(...notes, ...rows);
  listEl.scrollTop = 0;
}

function itemMenu(anchor, it, full, isDir) {
  menu(anchor, [
    isDir ? { text: '在这里开终端…', icon: 'term', fn: () => newMenu(anchor, full) } : { text: '下载', icon: 'download', fn: () => download(full) },
    { text: '复制路径', icon: 'copy', fn: () => navigator.clipboard?.writeText(full).then(() => toast('已复制')) },
    { text: '改名…', icon: 'edit', fn: async () => {
      const n = await promptDialog('新名字', it.name, '改名');
      if (!n || n === it.name) return;
      if (n.includes('/')) return toast('名字里不能有 /', 'err');
      try { await api('POST', '/api/fs/rename', { src: full, dst: join(cur, n) }); go(cur); } catch (e) { toast(e.message, 'err'); }
    } },
    '-',
    { text: '删除…', icon: 'trash', danger: true, fn: () => remove(it, full, isDir && it.type === 'dir') },
  ], { align: 'right' });
}

async function remove(it, full, isDir) {
  if (!await confirmDialog(isDir ? '删除这个文件夹？' : '删除这个文件？', `${full}\n\n${isDir ? '连同里面的所有东西一起删，' : ''}删了找不回来（没有回收站）。`, '删除', true)) return;
  try { await api('POST', '/api/fs/delete', { path: full, recursive: isDir }); toast('已删除'); go(cur); } catch (e) { toast(e.message, 'err'); }
}

function download(full) {
  const a = h('a', { href: `/api/fs/download?path=${encodeURIComponent(full)}`, download: baseName(full) });
  document.body.append(a);
  a.click();
  a.remove();
}

async function upload(files) {
  if (!cur) return;
  let ok = 0;
  for (const [i, f] of files.entries()) {
    toast(`上传中 ${i + 1}/${files.length}：${f.name}`);
    const post = async over => {
      const fd = new FormData();
      fd.append('file', f, f.name);
      return api('POST', `/api/fs/upload?dir=${encodeURIComponent(cur)}&overwrite=${over ? 1 : 0}`, fd);
    };
    try { await post(false); ok++; } catch (e) {
      if (/已经有一个/.test(e.message) && await confirmDialog('覆盖同名文件？', `${cur} 里已经有 ${f.name} 了，要用新上传的盖掉它吗？`, '覆盖', true)) {
        try { await post(true); ok++; } catch (e2) { toast(`${f.name}：${e2.message}`, 'err'); }
      } else if (!/已经有一个/.test(e.message)) toast(`${f.name}：${e.message}`, 'err');
    }
  }
  if (ok) toast(`传好了 ${ok} 个文件`);
  go(cur);
}

async function newDir() {
  const n = await promptDialog('新文件夹的名字', '', '新建');
  if (!n) return;
  try { await api('POST', '/api/fs/mkdir', { path: join(cur, n) }); go(cur); } catch (e) { toast(e.message, 'err'); }
}

async function newFile() {
  const n = await promptDialog('新文件的名字', '', '新建');
  if (!n) return;
  try { await api('PUT', '/api/fs/write', { path: join(cur, n), text: '', create: true }); await go(cur); openFile(join(cur, n)); } catch (e) { toast(e.message, 'err'); }
}

// 打开一个文件：网页和 Markdown 先看效果（可以切到源文件改），文本可以改，图片直接看，别的只给下载
const PAGE = /\.(html?|xhtml)$/i, MARKDOWN = /\.(md|markdown|mdown|mkd)$/i;
const dirOf = p => p.slice(0, p.lastIndexOf('/')) || '/';

async function openFile(full) {
  let f;
  try { f = await api('GET', `/api/fs/read?path=${encodeURIComponent(full)}`); } catch (e) { return toast(e.message, 'err'); }
  const head = h('div', { class: 'fv-head mono', text: `${shortPath(full, S.me.home)}　${fmtSize(f.size)} · ${fmtTime(f.mtime)}` });
  if (f.kind === 'image') {
    return dialog(baseName(full), h('div', { class: 'fv' }, head, h('img', { class: 'fv-img', src: `/api/fs/download?path=${encodeURIComponent(full)}&inline=1`, alt: '' })),
      { cls: 'wide', buttons: [{ text: '下载', fn: () => { download(full); return false; } }, { text: '关闭' }] });
  }
  if (PAGE.test(full)) return openPage(full, f, head, 'html');
  if (MARKDOWN.test(full) && f.kind === 'text') return openPage(full, f, head, 'md');
  if (f.kind !== 'text') {
    return dialog(baseName(full), h('div', { class: 'fv' }, head, h('p', { class: 'dlg-msg', text: f.kind === 'big' ? '这个文件太大，不在网页里打开。可以下载，或者去终端里看。' : '这不是文本文件（或者不是 UTF-8 编码），不在网页里显示。' })),
      { buttons: [{ text: '关闭' }, { text: '下载', kind: 'primary', fn: () => download(full) }] });
  }
  const ed = editor(full, f);
  const d = dialog(baseName(full), h('div', { class: 'fv' }, h('div', { class: 'fv-bar' }, head, ed.state), ed.ta), { cls: 'wide tall', esc: false, buttons: [
    { text: '下载', fn: () => { download(full); return false; } },
    { text: '关闭', fn: ed.canClose },
    f.protected ? null : { text: '保存', kind: 'primary', fn: ed.save },
  ].filter(Boolean) });
  setTimeout(() => ed.ta.focus(), 30);
  return d;
}

// 文本编辑框：Ctrl/⌘+S 保存、Tab 输入制表符、保存时检查文件有没有被别的程序改过
function editor(full, f, onSaved) {
  const ta = h('textarea', { class: 'input fv-text mono', spellcheck: 'false', wrap: 'off', readonly: f.protected || null });
  ta.value = f.text;
  let mtime = f.mtime, dirty = false;
  const state = h('span', { class: 'fv-state' });
  ta.addEventListener('input', () => { dirty = true; state.textContent = '改过，还没保存'; });
  const save = async () => {
    try {
      const r = await api('PUT', '/api/fs/write', { path: full, text: ta.value, mtime });
      mtime = r.mtime; dirty = false; state.textContent = '已保存'; toast('已保存');
      onSaved?.();
    } catch (e) { toast(e.message, 'err'); }
    return false;
  };
  ta.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); save(); }
    if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); ta.setRangeText('\t', ta.selectionStart, ta.selectionEnd, 'end'); dirty = true; }
  });
  const canClose = async () => !dirty || await confirmDialog('不保存就关掉？', '改动还没保存。', '不保存', true);
  return { ta, state, save, canClose, dirty: () => dirty };
}

// 网页（在沙箱里跑，见 term/app.py 的 PREVIEW_CSP）和 Markdown（就地排版）：默认看效果，可以切到源文件改
function openPage(full, f, head, kind) {
  const ed = f.kind === 'text' ? editor(full, f, () => { if (mode === 'view') show('view'); }) : null;
  const pane = h('div', { class: 'fv-pane' });
  let mode = 'view', view = null, pv = null;
  // 网页的预览地址：一个短期令牌，管这个网页所在的目录（同目录的图片、样式能加载），见 term/fsapi.py 的 view_token
  const pageUrl = async () => (pv ||= await api('POST', '/api/fs/view-token', { path: full }));
  const seg = ed ? h('div', { class: 'fv-seg', role: 'tablist' },
    h('button', { type: 'button', class: 'on', text: kind === 'html' ? '网页' : '排版', onclick: () => show('view') }),
    h('button', { type: 'button', text: '源文件', onclick: () => show('src') })) : null;
  const note = h('span', { class: 'fv-state' });
  async function show(m) {
    mode = m;
    seg?.querySelectorAll('button').forEach((b, i) => b.classList.toggle('on', (i === 0) === (m === 'view')));
    if (m === 'src') { note.textContent = ''; pane.replaceChildren(ed.ta); setTimeout(() => ed.ta.focus(), 30); return; }
    note.textContent = kind === 'html' && ed?.dirty() ? '网页显示的是保存过的版本' : '';
    if (kind === 'html') {
      let p;
      try { p = await pageUrl(); } catch (e) { return pane.replaceChildren(h('p', { class: 'dlg-msg', text: '打不开：' + e.message })); }
      if (p.scope === 'file' && !note.textContent) note.textContent = '这个网页放在大目录里，同目录的图片、样式不会加载';
      view = h('iframe', { class: 'fv-frame', src: p.url + '?t=' + Date.now(), title: '网页预览', referrerpolicy: 'no-referrer',
        sandbox: 'allow-scripts allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads allow-forms', allow: 'clipboard-write' });
      return pane.replaceChildren(view);
    }
    pane.replaceChildren(h('div', { class: 'fv-md-wait', text: '排版中…' }));
    try {
      const { renderMarkdown } = await mdLib();
      view = h('div', { class: 'md fv-md' });
      view.innerHTML = renderMarkdown(ed ? ed.ta.value : f.text, { img: localImg(dirOf(full)), code: 'plain' });
      for (const sp of view.querySelectorAll('span.md-img')) {
        if (sp.dataset.src?.startsWith('/api/fs/download?')) sp.replaceWith(h('img', { class: 'md-img-el', src: sp.dataset.src, alt: sp.dataset.alt || '', loading: 'lazy' }));
      }
      if (mode === 'view') pane.replaceChildren(view);
    } catch (e) { pane.replaceChildren(h('p', { class: 'dlg-msg', text: '排版没成功：' + e.message })); }
  }
  pane.addEventListener('click', e => {           // 排版里代码块的“复制”
    const b = e.target.closest('.copy-code');
    if (!b) return;
    copyText(b.closest('.code').querySelector('pre code')?.textContent || '').then(ok => {
      b.textContent = ok ? '已复制' : '复制失败';
      setTimeout(() => { b.textContent = '复制'; }, 1200);
    });
  });
  const copyBody = async () => {
    let text;
    if (mode === 'src') text = ed.ta.value;
    else if (kind === 'md' && view) {             // 代码块顶上那一行（语言名、复制按钮）不算正文
      const bars = [...view.querySelectorAll('.code-h')];
      bars.forEach(x => { x.style.display = 'none'; });
      text = view.innerText;
      bars.forEach(x => { x.style.display = ''; });
    }
    else text = htmlText(ed ? ed.ta.value : '');
    const ok = !!text && await copyText(text);
    toast(ok ? (mode === 'src' ? '已复制源文件' : '已复制正文') : (text ? '复制失败' : '没有可复制的文字'), ok ? '' : 'err');
    return false;
  };
  const extra = kind === 'html' && f.kind !== 'text'
    ? h('div', { class: 'fv-head', text: f.kind === 'big' ? '文件较大，只能看网页，不能在这里改。' : '不是 UTF-8 编码，只能看网页，不能在这里改。' }) : null;
  const d = dialog(baseName(full), h('div', { class: 'fv fv-page' }, h('div', { class: 'fv-bar' }, head, h('div', { class: 'fv-tools' }, note, ed?.state, seg)), extra, pane), {
    cls: 'wide tall page', esc: !ed, buttons: [
      kind === 'html' ? { text: '新标签页打开', fn: () => {
        const w = window.open('', '_blank');                        // 先开窗口（拿到令牌要等一下，等完再开会被当成弹窗拦掉）
        pageUrl().then(p => { if (w) { w.opener = null; w.location = p.url; } }, e => { w?.close(); toast(e.message, 'err'); });
        return false;
      } } : null,
      ed || kind === 'md' ? { text: '复制正文', fn: copyBody } : null,
      { text: '下载', fn: () => { download(full); return false; } },
      { text: '关闭', fn: () => ed ? ed.canClose() : true },
      ed && !f.protected ? { text: '保存', kind: 'primary', fn: ed.save } : null,
    ].filter(Boolean) });
  show('view');
  return d;
}

// 对话那边的 Markdown 排版（md.js 和它依赖的几个库），第一次用到时才载入
let mdPromise = null;
function mdLib() {
  const load = (tag, attrs) => new Promise((ok, no) => {
    const el = h(tag, attrs);
    el.onload = ok;
    el.onerror = () => no(new Error('载入失败 ' + (attrs.src || attrs.href)));
    document.head.append(el);
  });
  mdPromise ||= (async () => {
    const V = '/static/chat/vendor/';
    await Promise.all([load('link', { rel: 'stylesheet', href: '/static/chat/md.css' }), load('link', { rel: 'stylesheet', href: V + 'katex.min.css' }),
      load('link', { rel: 'stylesheet', href: V + (document.documentElement.dataset.theme === 'dark' ? 'hljs-dark.css' : 'hljs-light.css') })]);
    for (const js of ['markdown-it.min.js', 'katex.min.js', 'texmath.js', 'highlight.min.js', 'purify.min.js']) await load('script', { src: V + js });
    return import('/static/chat/md.js');
  })().catch(e => { mdPromise = null; throw e; });
  return mdPromise;
}

// .md 里的图片：相对路径按 .md 所在的目录算，从本站的下载接口取（只认图片）；http 外链不加载，照常显示成链接
function localImg(dir) {
  return src => {
    if (!src || (/^[a-z][a-z0-9+.-]*:/i.test(src) && !/^file:/i.test(src))) return null;
    let p = src.replace(/^file:\/\//i, '').split(/[?#]/)[0];
    try { p = decodeURIComponent(p); } catch { /* 原样用 */ }
    if (!p) return null;
    const parts = [];
    for (const seg of (p.startsWith('/') ? p : dir + '/' + p).split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') parts.pop(); else parts.push(seg);
    }
    return `/api/fs/download?path=${encodeURIComponent('/' + parts.join('/'))}&inline=1`;
  };
}

// 网页 → 纯文本（复制正文用）。DOMParser 解析出来的文档是“死”的：不跑脚本、不加载图片
function htmlText(src) {
  const doc = new DOMParser().parseFromString(src, 'text/html');
  doc.querySelectorAll('script, style, noscript, template, button, svg, canvas').forEach(n => n.remove());
  const BLOCK = /^(P|DIV|SECTION|ARTICLE|HEADER|FOOTER|MAIN|ASIDE|NAV|H[1-6]|LI|UL|OL|DL|DT|DD|TR|TABLE|BLOCKQUOTE|HR|FIGURE|FIGCAPTION|DETAILS|SUMMARY)$/;
  const out = [];
  const walk = node => {
    for (const c of node.childNodes) {
      if (c.nodeType === 3) out.push(c.nodeValue.replace(/\s+/g, ' '));
      else if (c.nodeType !== 1) continue;
      else if (c.tagName === 'BR') out.push('\n');
      else if (c.tagName === 'PRE') out.push('\n', c.textContent, '\n');
      else if (/^T[DH]$/.test(c.tagName)) { walk(c); out.push('\t'); }
      else { const b = BLOCK.test(c.tagName); if (b) out.push('\n'); walk(c); if (b) out.push('\n'); }
    }
  };
  if (doc.body) walk(doc.body);
  return out.join('').replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
