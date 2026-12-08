// 对话正文：用户消息、各阶段、回答卡片，以及流式更新。
import { S, emit, info, prov, shortName, layoutTabs, EFFORT, findTurn } from './state.js';
import { h, icon, api, toast, menu, dialog, copyText, fmtTok, fmtDur, fmtCost, fmtSize, fmtTime } from './util.js';
import { renderMarkdown, codeTitle } from './md.js';
import { synthInstrItem } from './settings.js';
import { showTurnRules } from './rules.js';

let root, scroller, jump, hooks = {};
const refs = new Map();      // 回答 id → 卡片里各部分的节点
const timers = new Map();    // 回答 id → 待执行的重绘
let stick = true;

const MARK = '<svg viewBox="0 0 64 64" width="56" height="56" aria-hidden="true"><circle cx="32" cy="32" r="19" fill="none" stroke="currentColor" stroke-width="2.5" opacity=".35"/><circle cx="32" cy="13" r="6.500" fill="#d97757"/><circle cx="48.500" cy="41.500" r="6.500" fill="#10a37f"/><circle cx="15.500" cy="41.500" r="6.500" fill="#6d7cff"/></svg>';

export function initThread(opt) {
  ({ root, scroller, jump, hooks } = opt);
  scroller.addEventListener('scroll', () => { stick = nearBottom(); jump.hidden = stick; }, { passive: true });
  jump.addEventListener('click', () => toBottom());
  root.addEventListener('load', keep, true);
  root.addEventListener('click', codeClick);
  setInterval(() => {
    const now = Date.now() / 1000;
    for (const el of root.querySelectorAll('.elapsed')) el.textContent = fmtElapsed(now - Number(el.dataset.t0));
  }, 1000);
}

const nearBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 70;
function keep() { if (stick) scroller.scrollTop = scroller.scrollHeight; }
export { keep as stickBottom };
export function toBottom() { stick = true; scroller.scrollTop = scroller.scrollHeight; jump.hidden = true; }
const fmtElapsed = s => { s = Math.max(0, Math.round(s)); return s < 60 ? `${s} 秒` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const uiOf = id => { if (!S.ui.has(id)) S.ui.set(id, {}); return S.ui.get(id); };
function clearTimer(id) { if (timers.has(id)) { clearTimeout(timers.get(id)); timers.delete(id); } }

// ---------- 整体 ----------

export function renderThread() {
  refs.clear();
  for (const t of timers.values()) clearTimeout(t);
  timers.clear();
  if (!S.curId) { root.replaceChildren(hero()); return; }
  if (!S.cur) { root.replaceChildren(h('div', { class: 'loading' }, h('span', { class: 'spin' }), '载入中…')); return; }
  if (!S.cur.turns.length) { root.replaceChildren(h('div', { class: 'loading', text: '这个对话还没有内容' })); return; }
  root.replaceChildren(...S.cur.turns.map(turnEl));
}

function hero() {
  const ps = (S.settings.presets || []).filter(p => p && Array.isArray(p.models) && p.models.length);
  return h('div', { class: 'hero' },
    h('div', { class: 'hero-mark', html: MARK }),
    h('h1', { text: '今天想让谁来回答？' }),
    h('p', { text: '在下面选一个或几个模型。多个模型可以各答各的，也可以互相评审，最后合成一份结论。' }),
    S.map.size ? null : h('p', { class: 'hero-warn', text: '还没有可用的模型：Claude Code、Codex、CodeBuddy、OpenRouter 至少要配好一个。原因见左下角设置里的「用量」，配法见 docs/backends.md。' }),
    ps.length ? h('div', { class: 'hero-presets' }, ps.map(p => h('button', { class: 'preset', type: 'button', onclick: () => hooks.applyPreset(p) },
      h('span', { class: 'preset-dots' }, p.models.map(m => h('span', { class: 'dot', data: { prov: prov(m.key) } }))),
      h('span', { class: 'preset-name', text: p.name }),
      h('span', { class: 'preset-sub', text: p.models.map(m => shortName(m.key)).join(' + ') + (p.models.length > 1 ? (p.mode === 'review' ? ' · 互评' : ' · 各答各的') : '') })))) : null);
}

// ---------- 用户消息 ----------

function fileChip(f) {
  if (f.kind === 'image') {
    return h('button', { class: 'thumb', type: 'button', title: f.name, onclick: () => lightboxFile(f) },
      h('img', { src: `/api/files/${f.id}`, alt: f.name, loading: 'lazy' }));
  }
  const sub = f.kind === 'pdf' ? `PDF${f.pages ? ` · ${f.pages} 页` : ''}${f.scanned ? ' · 扫描件' : ''}`
    : `${f.chars != null ? fmtTok(f.chars) + ' 字' : fmtSize(f.size)}${f.truncated ? ' · 已截断' : ''}`;
  return h('a', { class: 'file-chip', href: `/api/files/${f.id}${f.kind === 'pdf' ? '' : '?dl=1'}`, target: '_blank', rel: 'noopener', title: f.name },
    icon('file'), h('span', { class: 'file-t' }, h('span', { class: 'file-name', text: f.name }), h('span', { class: 'file-sub', text: sub })));
}

function opBtn(ic, title, fn) {
  const b = h('button', { class: 'op', type: 'button', title, 'aria-label': title }, icon(ic));
  b.addEventListener('click', e => fn(e, b));
  return b;
}
function flashCopied(b) {
  const old = b.firstChild;
  b.replaceChildren(icon('check'));
  setTimeout(() => b.replaceChildren(old), 1200);
}

function userEl(t) {
  const text = t.user_text || '';
  const long = text.length > 1800 || text.split('\n').length > 28;
  const bubble = text ? h('div', { class: 'bubble' + (long ? ' clamp' : ''), text }) : null;
  const more = long ? h('button', { class: 'link-btn', type: 'button', text: '展开全文', onclick: () => {
    const c = bubble.classList.toggle('clamp');
    more.textContent = c ? '展开全文' : '收起';
  } }) : null;
  const used = ((t.config && t.config.rules) || []).filter(r => r && r.name);
  return h('div', { class: 'user' },
    t.attachments.length ? h('div', { class: 'user-atts' }, t.attachments.map(fileChip)) : null,
    bubble, more,
    used.length ? h('button', { class: 'rule-tag', type: 'button', title: '这一轮带了这些规则模板，点开看当时的内容', onclick: () => showTurnRules(t) },
      icon('rules'), h('span', { text: used.map(r => r.name).join('、') })) : null,
    h('div', { class: 'user-ops' },
      h('span', { class: 'time', text: fmtTime(t.created_at) }),
      text ? opBtn('copy', '复制', (e, b) => copyText(text).then(ok => ok && flashCopied(b))) : null,
      opBtn('edit', '编辑后重新发送', () => hooks.startEdit(t))));
}

// ---------- 阶段 ----------

function stageGroups(t) {
  const m = new Map();
  for (const r of t.responses) {
    const k = `${r.stage}:${r.round}`;
    if (!m.has(k)) m.set(k, { key: k, stage: r.stage, round: r.round, rs: [] });
    m.get(k).rs.push(r);
  }
  const gs = [...m.values()].sort((a, b) => a.round - b.round);
  const reviews = gs.filter(g => g.stage === 'review');
  const synths = gs.filter(g => g.stage === 'synth');
  for (const g of gs) {
    g.rs.sort((a, b) => a.pos - b.pos);
    if (g.stage === 'answer') g.title = g.rs.length > 1 ? '各自回答' : '回答';
    else if (g.stage === 'review') g.title = reviews.length > 1 ? `第 ${reviews.indexOf(g) + 1} 轮互评与修订` : '互评与修订';
    else g.title = synths.length > 1 ? `综合（第 ${synths.indexOf(g) + 1} 版）` : '综合结论';
  }
  return gs;
}

function stageIsOpen(t, g, groups) {
  const k = `${t.id}|${g.key}`;
  if (S.stageOpen.has(k)) return S.stageOpen.get(k);
  if (groups.length === 1) return true;
  if (g.rs.every(r => r.status === 'pending')) return false;
  if (S.live.has(t.id)) return true;
  const last = [...groups].reverse().find(x => x.rs.some(r => r.status !== 'pending' && r.status !== 'skipped'));
  return g === last;
}

function selTab(t, g) {
  const id = S.tabSel.get(`${t.id}|${g.key}`);
  return g.rs.some(r => r.id === id) ? id : g.rs[0].id;
}

function stageSummary(g) {
  const n = g.rs.length, c = st => g.rs.filter(r => r.status === st).length;
  const run = c('running'), pend = c('pending'), err = c('error');
  if (run) return n > 1 ? `生成中 · 已完成 ${n - run - pend}/${n}` : '生成中';
  if (pend === n) return '等上一步完成';
  if (pend) return `排队中 ${pend}`;
  const bits = [];
  if (n > 1) bits.push(`${n} 个模型`);
  if (err) bits.push(`${err} 个出错`);
  if (c('stopped')) bits.push('已停止');
  if (c('skipped') === n) bits.push('已跳过');
  return bits.join(' · ');
}

function decorateStage(t, g, groups, sEl) {
  const tabs = layoutTabs() && g.rs.length > 1;
  const open = stageIsOpen(t, g, groups);
  const k = `${t.id}|${g.key}`;
  sEl.className = `stage ${open ? 'open' : 'closed'} ${tabs ? 'tabs' : 'cols'}${groups.length > 1 ? ' titled' : ''}`;
  const parts = [];
  if (groups.length > 1) {
    const running = g.rs.some(r => r.status === 'running');
    parts.push(h('button', { class: 'stage-h', type: 'button', 'aria-expanded': String(open), onclick: () => { S.stageOpen.set(k, !open); refreshChrome(t); } },
      icon('chev', 'chev'), h('span', { class: 'stage-title', text: g.title }),
      h('span', { class: 'stage-dots' }, g.rs.map(r => h('span', { class: 'dot', data: { prov: prov(r.model) }, title: r.label }))),
      running ? h('span', { class: 'spin' }) : null,
      h('span', { class: 'stage-sum', text: stageSummary(g) })));
  }
  const sel = tabs ? selTab(t, g) : null;
  if (tabs && open) {
    parts.push(h('div', { class: 'tabbar', role: 'tablist' }, g.rs.map(r => h('button', {
      class: 'tab' + (r.id === sel ? ' sel' : ''), type: 'button', role: 'tab', data: { prov: prov(r.model) },
      onclick: () => { S.tabSel.set(k, r.id); refreshChrome(t); },
    }, h('span', { class: 'dot' }), h('span', { text: shortName(r.model, r.label) }),
    r.status === 'running' ? h('span', { class: 'spin' }) : r.status === 'error' ? h('span', { class: 'tab-err', text: '!' }) : null))));
  }
  sEl.querySelector(':scope > .stage-top').replaceChildren(...parts);
  for (const c of sEl.querySelectorAll(':scope > .stage-b > .resp')) c.classList.toggle('sel', !tabs || c.dataset.rid === sel);
}

function turnEl(t) {
  const groups = stageGroups(t);
  const wide = !layoutTabs() && groups.some(g => g.rs.length > 1);
  const solo = t.responses.length === 1;
  // --n = 这一轮里最多并排几列，app.css 用它决定这一轮能占多宽
  return h('section', { class: 'turn' + (wide ? ' wide' : ''), data: { tid: t.id }, style: `--n:${Math.max(...groups.map(g => g.rs.length))}` },
    userEl(t),
    h('div', { class: 'stages' }, groups.map(g => {
      const sEl = h('div', { class: 'stage', data: { sk: g.key } },
        h('div', { class: 'stage-top' }),
        h('div', { class: 'stage-b' + (g.rs.length === 1 ? ' n1' : ''), style: `--n:${g.rs.length}` }, g.rs.map(r => respEl(t, r, solo))));
      decorateStage(t, g, groups, sEl);
      return sEl;
    })),
    turnActions(t));
}

function refreshTurn(t) {
  const old = root.querySelector(`.turn[data-tid="${t.id}"]`);
  if (!old) return renderThread();
  for (const r of t.responses) clearTimer(r.id);
  old.replaceWith(turnEl(t));
}

function refreshChrome(t) {
  const el = root.querySelector(`.turn[data-tid="${t.id}"]`);
  if (!el) return;
  const groups = stageGroups(t);
  const els = [...el.querySelectorAll(':scope > .stages > .stage')];
  if (els.length !== groups.length || groups.some((g, i) => els[i].dataset.sk !== g.key)) return refreshTurn(t);
  groups.forEach((g, i) => decorateStage(t, g, groups, els[i]));
  el.querySelector(':scope > .turn-actions').replaceWith(turnActions(t));
}

// ---------- 回合下方的追加操作 ----------

async function extend(t, action, models) {
  S.live.add(t.id);
  stick = true;
  try { await api('POST', `/api/turns/${t.id}/extend`, { action, models }); } catch (e) { toast(e.message, 'err'); }
}

function turnActions(t) {
  const el = h('div', { class: 'turn-actions' });
  if (!S.cur || S.cur.turns[S.cur.turns.length - 1] !== t || t.busy) return el;
  const usable = t.responses.filter(r => r.stage !== 'synth' && (r.status === 'done' || r.status === 'stopped') && (r.text || (r.images || []).length))
    .sort((a, b) => a.round - b.round);
  const latest = new Map();
  for (const r of usable) latest.set(r.model, r);
  const ms = [...latest.values()].sort((a, b) => a.pos - b.pos).map(r => ({ key: r.model, effort: r.effort || '' }));
  const answered = new Set(t.responses.filter(r => r.stage === 'answer').map(r => r.model));
  const abtn = (ic, text, fn) => h('button', { class: 'act-btn', type: 'button', onclick: fn }, icon(ic), text);
  el.append(abtn('plus', '让其他模型也回答', e => hooks.openPicker(e.currentTarget, {
    multi: false, exclude: answered, place: 'auto', onPick: key => extend(t, 'answer', [{ key, effort: '' }]),
  })));
  if (ms.length >= 2) {
    const cands = [...ms];
    for (const m of S.cfg.models) if (!cands.some(c => c.key === m.key)) cands.push(m);
    el.append(abtn('swap', '再互评一轮', () => extend(t, 'review', ms)));
    el.append(abtn('merge', '综合成一份', e => menu(e.currentTarget, [{ label: '由谁来综合' },
      ...cands.map(m => ({ text: info(m.key).name, fn: () => extend(t, 'synth', [m]) })), '-', synthInstrItem()])));
  }
  return el;
}

// ---------- 回答卡片 ----------

function respEl(t, r, plain) {
  const el = h('article', { class: `resp ${plain ? 'plain' : 'card'}`, data: { rid: r.id, prov: prov(r.model) } });
  const ref = {
    el, status: h('span', { class: 'resp-st' }), think: h('div', { class: 'fold think' }), acts: h('div', { class: 'fold acts' }),
    md: h('div', { class: 'md' }), imgs: h('div', { class: 'imgs' }), outs: h('div', { class: 'outs', hidden: true }), err: h('div', { class: 'resp-err' }),
    foot: h('footer', { class: 'resp-f' }),
  };
  el.append(...[h('header', { class: 'resp-h' }, h('span', { class: 'dot' }),
    h('span', { class: 'resp-name', text: r.label || info(r.model).name }),
    r.effort ? h('span', { class: 'badge', text: '思考 ' + (EFFORT[r.effort] || r.effort) }) : null, ref.status),
  r.stage === 'synth' && r.instr ? h('button', { class: 'resp-instr', type: 'button', title: '这份综合稿是按这条要求写的（点一下展开 / 收起）',
    onclick: e => e.currentTarget.classList.toggle('open') }, h('span', { class: 'k', text: '要求' }), h('span', { class: 'v', text: r.instr })) : null,
  ref.think, ref.acts, ref.md, ref.imgs, ref.outs, ref.err, ref.foot].filter(Boolean));   // append(null) 会写出 “null” 四个字
  refs.set(r.id, ref);
  paintStatus(r); paintThink(r); paintActs(r); paintBody(r); paintImgs(r); paintOuts(r); paintFoot(t, r);
  return el;
}

function paintStatus(r) {
  const ref = refs.get(r.id);
  if (!ref) return;
  ref.el.dataset.st = r.status;
  const s = ref.status;
  if (r.status === 'running') {
    s.replaceChildren(h('span', { class: 'spin' }), h('span', { class: 'elapsed', data: { t0: r.started_at || Date.now() / 1000 },
      text: fmtElapsed(Date.now() / 1000 - (r.started_at || Date.now() / 1000)) }));
  } else s.textContent = { pending: '排队中', stopped: '已停止', error: '出错', skipped: '已跳过' }[r.status] || '';
  ref.err.hidden = !(r.status === 'error' && r.error);
  ref.err.textContent = r.error || '';
}

function fold(box, open, ic, label, side, onToggle, body) {
  box.replaceChildren(...[
    h('button', { class: 'fold-h' + (open ? ' open' : ''), type: 'button', 'aria-expanded': String(open), onclick: onToggle },
      icon('chev', 'chev'), icon(ic), h('span', { class: 'fold-label', text: label }), side),
    open ? body() : null].filter(Boolean));
}

function paintThink(r) {
  const ref = refs.get(r.id);
  if (!ref) return;
  const txt = r.thinking || '';
  ref.think.hidden = !txt;
  if (!txt) return;
  const ui = uiOf(r.id);
  const live = r.status === 'running' && !r.text;
  fold(ref.think, ui.think, 'brain', live ? '正在思考' : '思考过程',
    h('span', { class: 'fold-prev', text: live && !ui.think ? txt.slice(-140).replace(/\s+/g, ' ') : `${fmtTok(txt.length)} 字` }),
    () => { ui.think = !ui.think; paintThink(r); },
    () => {
      const b = h('div', { class: 'think-b', text: txt });
      if (r.status === 'running') requestAnimationFrame(() => { b.scrollTop = b.scrollHeight; });
      return b;
    });
}

const httpUrl = s => (typeof s === 'string' && /^https?:\/\//i.test(s) ? s : null);
function hostOf(u) { try { return new URL(u).host.replace(/^www\./, ''); } catch { return u; } }

const pretty = s => { try { return JSON.stringify(JSON.parse(s), null, 2); } catch { return s || ''; } };

// 一次 MCP 工具调用：点开看参数和结果
function mcpItem(r, ui, a) {
  const seen = (ui.mcp ||= new Set());
  const open = seen.has(a.id);
  const head = h('button', { class: 'act-item act-mcp' + (a.error ? ' err' : ''), type: 'button', 'aria-expanded': String(open),
    onclick: () => { if (open) seen.delete(a.id); else seen.add(a.id); paintActs(r); } },
  a.pending ? h('span', { class: 'spin' }) : icon('plug'), h('span', { text: a.text }),
  h('span', { class: 'act-host', text: a.pending ? '调用中' : a.error ? '失败' : a.ms != null ? fmtDur(a.ms) : '' }));
  if (!open) return head;
  return [head, h('div', { class: 'act-mcp-b' },
    h('div', { class: 'act-mcp-l', text: '参数' }), h('pre', { text: pretty(a.args) || '（无）' }),
    a.pending ? null : [h('div', { class: 'act-mcp-l', text: a.error ? '出错' : '结果' }), h('pre', { text: a.error || a.result || '（空）' })])];
}

function paintActs(r) {
  const ref = refs.get(r.id);
  if (!ref) return;
  const items = r.activity || [];
  ref.acts.hidden = !items.length;
  if (!items.length) return;
  const ui = uiOf(r.id);
  const n = k => items.filter(a => a.kind === k).length;
  const cites = [...new Map(items.filter(a => a.kind === 'cite' && a.url).map(a => [a.url, a])).values()];
  const bits = [];
  if (n('search')) bits.push(`搜索 ${n('search')} 次`);
  if (n('fetch')) bits.push(`读取 ${n('fetch')} 个网页`);
  if (cites.length) bits.push(`${cites.length} 个来源`);
  if (n('tool')) bits.push(`工具 ${n('tool')} 次`);
  if (n('mcp')) bits.push(`MCP 工具 ${n('mcp')} 次`);
  const last = items[items.length - 1];
  const calling = items.filter(a => a.kind === 'mcp' && a.pending).pop();
  const prev = r.status !== 'running' ? '' : calling ? `正在调用：${calling.text}` : last.kind === 'search' ? `正在搜索：${last.text}`
    : last.kind === 'fetch' ? `正在读取：${hostOf(last.text)}` : '';
  fold(ref.acts, ui.acts, items.every(a => a.kind === 'mcp') ? 'plug' : 'globe', bits.join(' · ') || '联网', prev ? h('span', { class: 'fold-prev', text: prev }) : null,
    () => { ui.acts = !ui.acts; paintActs(r); },
    () => h('div', { class: 'acts-b' }, [...items.filter(a => a.kind !== 'cite'), ...cites].map(a => {
      if (a.kind === 'mcp') return mcpItem(r, ui, a);
      const url = httpUrl(a.url) || (a.kind === 'fetch' ? httpUrl(a.text) : null);
      const label = a.kind === 'cite' ? (a.text || hostOf(a.url)) : a.kind === 'fetch' ? (url ? hostOf(url) + new URL(url).pathname.slice(0, 60) : a.text) : a.text;
      return h('div', { class: 'act-item' }, icon(a.kind === 'search' ? 'search' : a.kind === 'tool' ? 'gear' : 'globe'),
        url ? h('a', { href: url, target: '_blank', rel: 'noopener noreferrer nofollow', text: label || url }) : h('span', { text: label || '' }),
        a.kind === 'cite' && url ? h('span', { class: 'act-host', text: hostOf(url) }) : null);
    })));
}

function paintBody(r) {
  const ref = refs.get(r.id);
  if (!ref) return;
  const txt = r.text || '';
  const running = r.status === 'running';
  ref.md.classList.toggle('streaming', running && !!txt);
  ref.r = r;
  if (txt) { ref.md.innerHTML = renderMarkdown(txt, { img: imgFor(r) }); fixImgs(ref.md); fixLinks(ref.md, r); prepCodes(ref.md, running, r.id); }
  else if (running) ref.md.replaceChildren(h('div', { class: 'wait' }, h('i'), h('i'), h('i')));
  else if (r.status === 'skipped') ref.md.replaceChildren(h('p', { class: 'muted', text: '上一步没有可用的内容，这一步跳过了。' }));
  else if ((r.status === 'done' || r.status === 'stopped') && !(r.images || []).length) ref.md.replaceChildren(h('p', { class: 'muted', text: r.status === 'stopped' ? '（还没输出就停止了）' : '（没有输出）' }));
  else ref.md.replaceChildren();
}

function paintImgs(r) {
  const ref = refs.get(r.id);
  if (!ref) return;
  const imgs = r.images || [];
  ref.imgs.hidden = !imgs.length;
  ref.imgs.replaceChildren(...imgs.map(f => h('button', { class: 'gen-img', type: 'button', title: '点击放大', onclick: () => lightboxFile(f) },
    h('img', { src: `/api/files/${f.id}`, alt: f.name, loading: 'lazy', width: f.w || null, height: f.h || null }))));
}

function paintFoot(t, r) {
  const ref = refs.get(r.id);
  if (!ref) return;
  const kids = [];
  const post = url => api('POST', url).catch(e => toast(e.message, 'err'));
  if (r.status === 'running') {
    kids.push(h('button', { class: 'op txt', type: 'button', onclick: () => post(`/api/responses/${r.id}/stop`) }, icon('stop'), '停止'));
  } else if (r.status === 'done' || r.status === 'stopped' || r.status === 'error') {
    if (r.text) kids.push(opBtn('copy', '复制（Markdown 原文）', (e, b) => copyText(r.text).then(ok => ok && flashCopied(b))));
    if (!t.busy) {
      kids.push(opBtn('refresh', '重新生成', (e, b) => menu(b, [{ text: '重新生成（覆盖这条回答）', icon: 'refresh', fn: () => {
        S.live.add(t.id);
        post(`/api/responses/${r.id}/regenerate`);
      } }])));
    }
    const u = r.usage || {}, bits = [], tip = [];
    if (u.ms) bits.push(fmtDur(u.ms));
    if (u.in || u.out) bits.push(`${fmtTok(u.in || 0)} → ${fmtTok(u.out || 0)} tok`);
    if (u.cost) bits.push(`$${fmtCost(u.cost)}`);
    if (typeof u.credits === 'number') bits.push(`${+u.credits.toFixed(2)} 额度`);
    if (u.searches) bits.push(`搜索 ${u.searches} 次`);
    if (u.cached) tip.push(`其中缓存命中 ${fmtTok(u.cached)} tok`);
    if (u.reasoning) tip.push(`思考 ${fmtTok(u.reasoning)} tok`);
    if (u.cost_est) tip.push(`按 API 价折算约 $${fmtCost(u.cost_est)}（参考值；订阅登录不按这个收费）`);
    if (r.finished_at) tip.push(`完成于 ${fmtTime(r.finished_at)}`);
    if (bits.length) kids.push(h('span', { class: 'meta', text: bits.join(' · '), title: tip.join('\n') || null }));
  }
  ref.foot.hidden = !kids.length;
  ref.foot.replaceChildren(...kids);
}

function queuePaint(r) {
  if (timers.has(r.id)) return;
  const n = (r.text || '').length;
  timers.set(r.id, setTimeout(() => {
    timers.delete(r.id);
    const ref = refs.get(r.id);
    if (!ref) return;
    if (ref.len !== n || ref.len == null) paintBody(r);
    ref.len = (r.text || '').length;
    if (ref.tlen !== (r.thinking || '').length) { paintThink(r); ref.tlen = (r.thinking || '').length; }
    if (ref.len !== n) queuePaint(r);
    keep();
  }, n > 40000 ? 450 : n > 10000 ? 200 : 80));
}

// ---------- 服务器事件 ----------

const mine = ev => ev.conv_id === S.curId && S.cur;
function findResp(tid, rid) {
  const t = findTurn(tid);
  return t && t.responses.find(r => r.id === rid);
}

export function applyTurn(ev) {
  if (!mine(ev)) return;
  const t = ev.turn, ts = S.cur.turns;
  const i = ts.findIndex(x => x.id === t.id);
  if (i >= 0) {
    ts[i] = t;
    if (t.busy) S.live.add(t.id);
    refreshTurn(t);
  } else {
    if (ts.some(x => x.seq >= t.seq)) return emit('resync');
    ts.push(t);
    S.live.add(t.id);
    if (root.querySelector('.turn')) {
      root.append(turnEl(t));
      if (ts.length > 1) refreshChrome(ts[ts.length - 2]);
    } else renderThread();
  }
  keep();
  emit('busy');
}

export function applyResp(ev) {
  if (!mine(ev)) return;
  const t = findTurn(ev.turn_id);
  if (!t) return emit('resync');
  const r = ev.resp;
  const i = t.responses.findIndex(x => x.id === r.id);
  if (i < 0) { t.responses.push(r); refreshTurn(t); return keep(); }
  t.responses[i] = r;
  const ref = refs.get(r.id);
  if (ref && ref.el.isConnected) {
    clearTimer(r.id);
    ref.el.replaceWith(respEl(t, r, ref.el.classList.contains('plain')));
    refreshChrome(t);
  } else refreshTurn(t);
  keep();
}

export function applyDelta(ev) {
  if (!mine(ev)) return;
  const r = findResp(ev.turn_id, ev.id);
  if (!r) return emit('resync');
  const cur = r[ev.k] || '';
  if (ev.off === cur.length) r[ev.k] = cur + ev.s;
  else if (ev.off < cur.length) {
    if (ev.off + ev.s.length <= cur.length) return;
    r[ev.k] = cur + ev.s.slice(cur.length - ev.off);
  } else return emit('resync');
  queuePaint(r);
}

export function applyAct(ev) {
  if (!mine(ev)) return;
  const r = findResp(ev.turn_id, ev.id);
  if (!r) return;
  r.activity ||= [];
  const a = ev.item;
  const i = a.id ? r.activity.findIndex(x => x.id === a.id) : -1;      // MCP 调用：开始和结束是同一条
  if (i >= 0) r.activity[i] = a;
  else if (r.activity.some(x => x.kind === a.kind && x.text === a.text && x.at === a.at)) return;
  else r.activity.push(a);
  paintActs(r);
  keep();
}

export function applyImg(ev) {
  if (!mine(ev)) return;
  const r = findResp(ev.turn_id, ev.id);
  if (!r) return;
  r.images ||= [];
  if (r.images.some(f => f.id === ev.file.id)) return;
  r.images.push(ev.file);
  paintImgs(r);
  paintBody(r);
  keep();
}

export function applyTurnState(ev) {
  if (!mine(ev)) return;
  const t = findTurn(ev.turn_id);
  if (!t) return;
  t.busy = ev.busy;
  refreshChrome(t);
  for (const r of t.responses) paintFoot(t, r);
  keep();
  emit('busy');
}

// ---------- 代码块：卡片 / 预览 / 收起 / 下载 ----------
// 样子由 md.js 定（哪些是卡片、哪些要收起）。这里负责：
//   卡片的内容——网页：回答写完之后，在沙箱里（见 app.py 的 PREVIEW_CSP）跑一个缩小的“活”缩略图，滚到附近才载入；
//     文档：排好版的开头；SVG：当图片显示。
//   “打开”——网页在大弹窗里跑（可以新标签页打开），文档在阅读弹窗里看全文。
//   “源码”“预览”“展开全部”这几个开关：重绘回答之后保持原样。

const PREVIEW_SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads allow-forms';
// 缩略图先按一个“桌面宽度”排版再缩小到卡片宽：电脑上 1200，手机上 800（不然字小得看不清）
const thumbW = el => Math.min(1200, Math.max(800, Math.round(el.clientWidth * 1.5)));
const EXT = { html: 'html', htm: 'html', xhtml: 'html', markdown: 'md', md: 'md', svg: 'svg', xml: 'xml', python: 'py', py: 'py',
  javascript: 'js', js: 'js', typescript: 'ts', ts: 'ts', jsx: 'jsx', tsx: 'tsx', json: 'json', css: 'css', sql: 'sql', bash: 'sh',
  sh: 'sh', shell: 'sh', zsh: 'sh', powershell: 'ps1', yaml: 'yaml', yml: 'yaml', toml: 'toml', ini: 'ini', csv: 'csv', tsv: 'tsv',
  java: 'java', go: 'go', rust: 'rs', c: 'c', cpp: 'cpp', csharp: 'cs', cs: 'cs', ruby: 'rb', php: 'php', swift: 'swift',
  kotlin: 'kt', r: 'r', tex: 'tex', latex: 'tex', dockerfile: 'Dockerfile', makefile: 'Makefile' };

const codeOf = box => box.querySelector(':scope > pre code')?.textContent ?? '';
const topCodes = md => [...md.querySelectorAll('.code')].filter(b => !b.parentElement.closest('.code-view, .card-body'));

function codeName(box, text) {
  const kind = box.dataset.kind || '', lang = (box.dataset.lang || '').toLowerCase();
  const base = codeTitle(kind, text).replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || '代码';
  const ext = kind === 'markdown' ? 'md' : kind || EXT[lang] || 'txt';
  return /^[A-Z]/.test(ext) ? ext : `${base}.${ext}`;
}

function saveCode(box) {
  const text = codeOf(box), kind = box.dataset.kind;
  const type = kind === 'html' ? 'text/html' : kind === 'svg' ? 'image/svg+xml' : 'text/plain';
  const url = URL.createObjectURL(new Blob([text], { type: type + ';charset=utf-8' }));
  const a = h('a', { href: url, download: codeName(box, text) });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

// 同一段网页只存一次（重绘、再点预览都用同一个地址）
const saved = new Map();
function savePreview(text) {
  if (!saved.has(text)) saved.set(text, api('POST', '/api/preview', { html: text }).catch(e => { saved.delete(text); throw e; }));
  return saved.get(text);
}

const svgImg = text => h('img', { src: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(text), alt: 'SVG' });   // <img> 里的 SVG 不跑脚本

// 缩略图：滚到附近才载入；卡片宽度变了跟着缩放
let thumbIO = null, thumbRO = null;
function fitThumb(el) {
  const fr = el.querySelector('iframe');
  if (!fr || !el.clientWidth) return;
  const w = thumbW(el), k = el.clientWidth / w;
  Object.assign(fr.style, { width: w + 'px', height: Math.ceil(el.clientHeight / k) + 'px', transform: `scale(${k})` });
}
async function loadThumb(el) {
  let p = el.dataset.url ? { url: el.dataset.url } : null;     // 沙箱产出的网页：直接用它的地址
  if (!p) try { p = await savePreview(codeOf(el.closest('.code'))); } catch (e) { el.replaceChildren(h('div', { class: 'pv-thumb-wait', text: '缩略图没出来：' + e.message })); return; }
  // 只给 allow-scripts：缩略图里的页面不能弹窗、不能开新窗口；inert：抢不走键盘焦点
  el.prepend(h('iframe', { src: p.url, sandbox: 'allow-scripts', tabindex: '-1', 'aria-hidden': 'true', referrerpolicy: 'no-referrer', title: '网页缩略图' }));
  fitThumb(el);
  (thumbRO ||= new ResizeObserver(es => es.forEach(e => fitThumb(e.target)))).observe(el);
}

function fillCard(box, running) {
  const body = box.querySelector(':scope > .card-body');
  if (!body || body.dataset.done) return;
  const kind = box.dataset.kind, text = codeOf(box), open = () => openCode(box);
  if (kind === 'svg') { body.dataset.done = '1'; return body.replaceChildren(h('div', { class: 'card-svg' }, svgImg(text))); }
  if (kind === 'markdown') return body.replaceChildren(docPeek(text, optsFor(box)), hit('打开看全文', open));
  if (running) return body.replaceChildren(h('div', { class: 'pv-thumb-wait', text: `网页生成中…已写 ${box.dataset.lines} 行` }));
  body.dataset.done = '1';
  body.replaceChildren(thumbEl(), hit('打开网页', open));
}

const hit = (title, fn) => h('button', { class: 'card-hit', type: 'button', title, 'aria-label': title, onclick: fn });
function thumbEl(url) {
  const el = h('div', { class: 'pv-thumb', inert: '', data: url ? { url } : null });
  (thumbIO ||= new IntersectionObserver(es => es.forEach(e => {
    if (e.isIntersecting) { thumbIO.unobserve(e.target); loadThumb(e.target); }
  }), { rootMargin: '400px' })).observe(el);
  return el;
}
function docPeek(text, opts) {
  const peek = h('div', { class: 'md doc-peek' });
  peek.innerHTML = renderMarkdown(text.slice(0, 6000), opts);
  fixImgs(peek);
  return peek;
}

// 开关：card 的“源码”、短 Markdown/SVG 的“预览”、长代码的“展开全部”
function setSrc(box, on) {
  box.classList.toggle('src', on);
  const b = box.querySelector(':scope > .code-h [data-act="src"]');
  if (b) { b.textContent = on ? '收起源码' : '源码'; b.classList.toggle('on', on); }
}
function setOpen(box, on) {
  box.classList.toggle('open', on);
  const b = box.querySelector(':scope > .code-more');
  if (b) b.textContent = on ? '收起' : `展开全部 · 共 ${box.dataset.lines} 行`;
}
function setView(box, on) {
  const pre = box.querySelector(':scope > pre'), b = box.querySelector(':scope > .code-h [data-act="view"]');
  let view = box.querySelector(':scope > .code-view');
  if (on && !view) {
    const text = codeOf(box);
    if (box.dataset.kind === 'svg') view = h('div', { class: 'code-view svg' }, svgImg(text));
    else { view = h('div', { class: 'code-view md' }); view.innerHTML = renderMarkdown(text, optsFor(box)); fixImgs(view); prepCodes(view, false); }
    pre.after(view);
  }
  if (view) view.hidden = !on;
  if (pre) pre.hidden = on;
  box.classList.toggle('viewing', on);
  if (b) { b.textContent = on ? '源码' : '预览'; b.classList.toggle('on', on); }
}
const SWITCH = { src: setSrc, more: setOpen, view: setView };
const isOn = (box, act) => act === 'src' ? box.classList.contains('src') : act === 'more' ? box.classList.contains('open') : box.classList.contains('viewing');

// 重绘之后：填卡片，恢复开关（按代码块在回答里的顺序记）
function prepCodes(root, running, rid) {
  const st = rid && S.ui.get(rid)?.codeSw;
  topCodes(root).forEach((box, i) => {
    fillCard(box, running);
    for (const act of st?.get(i) || []) SWITCH[act](box, true);
  });
}

async function openCode(box) {
  const text = codeOf(box), title = codeTitle(box.dataset.kind, text);
  if (box.dataset.kind === 'markdown') return docDialog(title || '文档', text, optsFor(box), () => saveCode(box), '下载 .md');
  let p;
  try { p = await savePreview(text); } catch (e) { return toast(e.message, 'err'); }
  pageDialog(p.url, title || '网页预览', () => saveCode(box));
}

// 网页在大弹窗里跑（沙箱，见 app.py 的 PREVIEW_CSP）
function pageDialog(url, title, download) {
  const frame = h('iframe', { class: 'pv-frame', src: url, sandbox: PREVIEW_SANDBOX, allow: 'clipboard-write',
    referrerpolicy: 'no-referrer', title: '网页预览' });
  dialog(title, frame, { cls: 'preview', buttons: [
    { text: '新标签页打开', fn: () => { window.open(url, '_blank', 'noopener'); return false; } },
    { text: '下载', fn: () => { download(); return false; } },
    { text: '关闭', kind: 'primary' },
  ] });
}

// 文档阅读弹窗：排好版的全文，可以复制正文、下载
function docDialog(title, text, opts, download, dlText = '下载') {
  const body = h('div', { class: 'md doc-read' });
  body.innerHTML = renderMarkdown(text, opts);
  fixImgs(body);
  prepCodes(body, false);
  body.addEventListener('click', codeClick);
  const copy = async () => {
    const bars = [...body.querySelectorAll('.code-h, .code-more')];
    bars.forEach(x => { x.style.display = 'none'; });
    const ok = await copyText(body.innerText);
    bars.forEach(x => { x.style.display = ''; });
    toast(ok ? '已复制正文' : '复制失败', ok ? '' : 'err');
    return false;
  };
  return dialog(title, body, { cls: 'preview doc', buttons: [
    { text: '复制正文', fn: copy },
    { text: dlText, fn: () => { download(); return false; } },
    { text: '关闭', kind: 'primary' },
  ] });
}

// ---------- 回答里的图片：沙箱产出、网上的图 ----------
// 正文里 ![说明](图.png)：是这个回答在沙箱里生成的文件 → /out/<令牌>/<文件>；
// 网上的图（https://…）：打开了代取（ROUNDTABLE_REMOTE_IMAGES=proxy）→ /api/img?u=…，否则照旧显示成链接。

const outUrl = (r, f, dl) => `/out/${r.out_token}/${f.name.split('/').map(encodeURIComponent).join('/')}?v=${f.t}${dl ? '&dl=1' : ''}`;

function imgFor(r, base = '') {
  const local = outFor(r, base);
  return src => /^https?:\/\//i.test(src) ? (S.me?.remote_images === 'proxy' ? '/api/img?u=' + encodeURIComponent(src) : null) : local(src);
}

// 相对路径 → 这个回答的沙箱产出的地址（没有这个文件就 null）
function outFor(r, base = '') {
  const outs = new Map((r?.outputs || []).map(f => [f.name, f]));
  return src => {
    if (!r?.out_token || !outs.size || !src || src.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(src)) return null;
    let p = src.split(/[?#]/)[0];
    try { p = decodeURIComponent(p); } catch { /* 原样用 */ }
    p = p.replace(/^\/?work\//, '');
    const parts = [];
    for (const seg of ((p.startsWith('/') ? '' : base) + '/' + p).split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') parts.pop(); else parts.push(seg);
    }
    const f = outs.get(parts.join('/'));
    return f ? outUrl(r, f) : null;
  };
}

// 代码块所在的那个回答（找图片用）
function optsFor(el) {
  const card = el.closest('[data-rid]');
  return { img: imgFor(card && refs.get(card.dataset.rid)?.r) };
}

function fixImgs(root) {
  for (const sp of root.querySelectorAll('span.md-img')) {
    const src = sp.dataset.src || '', alt = sp.dataset.alt || '', orig = sp.dataset.orig || '';
    const remote = src.startsWith('/api/img?');
    if (!remote && !src.startsWith('/out/')) continue;
    const img = h('img', { class: 'md-img-el', src, alt, loading: 'lazy', title: remote ? orig : alt });
    img.addEventListener('error', () => img.replaceWith(remote && /^https?:/i.test(orig)
      ? h('a', { class: 'img-link', href: orig, target: '_blank', rel: 'noopener noreferrer nofollow', text: '🖼 ' + alt })
      : h('span', { class: 'img-stub', text: `[${alt}]` })), { once: true });
    img.addEventListener('click', () => lightbox(src, alt || orig, remote ? { orig } : { dl: src + '&dl=1' }));
    sp.replaceWith(img);
  }
}

// 正文里指向产出文件的相对链接（[报告.md](报告.md)）：网页、文档在弹窗里打开，别的直接下载
function fixLinks(root, r, base = '') {
  const find = outFor(r, base);
  for (const a of root.querySelectorAll('a[href]')) {
    const url = find(a.getAttribute('href'));
    if (!url) continue;
    const f = (r.outputs || []).find(x => url.startsWith(outUrl(r, x).split('?')[0] + '?'));
    a.setAttribute('href', url);
    if (f?.kind === 'page' || f?.kind === 'doc') {
      a.addEventListener('click', e => { e.preventDefault(); outOpen(r, f); });
    } else if (f && f.kind !== 'image') a.setAttribute('href', outUrl(r, f, 1));
  }
}

// ---------- 代码沙箱的产出 ----------

function paintOuts(r) {
  const ref = refs.get(r.id);
  if (!ref) return;
  const fs = r.outputs || [];
  const sig = r.out_token + JSON.stringify(fs.map(f => [f.name, f.t]));
  if (ref.outSig === sig) return;
  ref.outSig = sig;
  ref.outs.hidden = !fs.length || !r.out_token;
  if (ref.outs.hidden) return ref.outs.replaceChildren();
  const by = k => fs.filter(f => f.kind === k);
  const rest = fs.filter(f => !['image', 'page', 'doc'].includes(f.kind));
  const kids = [h('div', { class: 'outs-h' }, icon('code'), h('span', { text: `沙箱里生成了 ${fs.length} 个文件` }))];
  const imgs = by('image');
  if (imgs.length) kids.push(h('div', { class: 'imgs outs-imgs' }, imgs.map(f => h('button', { class: 'gen-img', type: 'button', title: f.name,
    onclick: () => lightbox(outUrl(r, f), f.name, { dl: outUrl(r, f, 1), name: f.name.split('/').pop() }) },
    h('img', { src: outUrl(r, f), alt: f.name, loading: 'lazy' }), h('span', { class: 'out-cap', text: f.name })))));
  for (const f of by('page')) kids.push(outCard(r, f, 'page'));
  for (const f of by('doc')) kids.push(outCard(r, f, 'doc'));
  if (rest.length) kids.push(h('div', { class: 'out-files' }, rest.map(f => h('a', { class: 'out-file', href: outUrl(r, f, 1),
    download: f.name.split('/').pop(), title: '下载' }, icon('download'), h('span', { class: 'out-name', text: f.name }),
    h('span', { class: 'out-size', text: fmtSize(f.size) })))));
  ref.outs.replaceChildren(...kids);
}

const outDl = (r, f) => () => { const a = h('a', { href: outUrl(r, f, 1), download: f.name.split('/').pop() }); document.body.append(a); a.click(); a.remove(); };
const outBase = f => f.name.includes('/') ? f.name.slice(0, f.name.lastIndexOf('/')) : '';

async function outOpen(r, f, text = null) {
  if (f.kind === 'page') return pageDialog(outUrl(r, f), f.name, outDl(r, f));
  try { text ??= await (await fetch(outUrl(r, f))).text(); } catch { return toast('读不到这个文件', 'err'); }
  docDialog(f.name, text, { img: imgFor(r, outBase(f)) }, outDl(r, f));
}

function outCard(r, f, kind) {
  const url = outUrl(r, f), dl = outDl(r, f), base = outBase(f);
  const body = h('div', { class: 'card-body' });
  let text = null;
  const open = () => outOpen(r, f, text);
  if (kind === 'page') body.append(thumbEl(url), hit('打开网页', open));
  else {
    body.append(h('div', { class: 'pv-thumb-wait', text: '读取中…' }), hit('打开看全文', open));
    fetch(url).then(x => x.text()).then(t => { text = t; body.firstChild.replaceWith(docPeek(t, { img: imgFor(r, base) })); })
      .catch(() => { body.firstChild.textContent = '读不到这个文件'; });
  }
  const btn = (t, fn) => h('button', { type: 'button', class: 'code-act', text: t, onclick: fn });
  return h('div', { class: 'code card out-card' },
    h('div', { class: 'code-h' }, h('span', { class: 'code-l' }, kind === 'page' ? '网页' : '文档', h('b', { text: f.name })),
      h('span', { class: 'code-acts' }, btn('打开', open), kind === 'page' ? btn('新标签页', () => window.open(url, '_blank', 'noopener')) : null,
        btn('下载', dl))), body);
}

export function applyOut(ev) {
  if (!mine(ev)) return;
  const r = findResp(ev.turn_id, ev.id);
  if (!r) return;
  r.outputs = ev.files;
  paintOuts(r);
  paintBody(r);                                  // 正文里引用的图片可能刚生成出来
  keep();
}

// 代码块上的按钮（对话正文和文档阅读弹窗共用）
function codeClick(e) {
  const b = e.target.closest('.code-act, .copy-code');
  if (!b) return;
  const box = b.closest('.code');
  if (!box) return;
  if (b.classList.contains('copy-code')) {
    copyText(codeOf(box)).then(ok => {
      b.textContent = ok ? '已复制' : '复制失败';
      setTimeout(() => { b.textContent = '复制'; }, 1200);
    });
    return;
  }
  const act = b.dataset.act;
  if (act === 'save') return saveCode(box);
  if (act === 'open') return openCode(box);
  if (act === 'view' && box.dataset.kind === 'html') return openCode(box);     // 不是整页的网页片段：也在沙箱里看
  if (!SWITCH[act]) return;
  const on = !isOn(box, act);
  SWITCH[act](box, on);
  if (act === 'more' && !on) box.scrollIntoView({ block: 'nearest' });
  const card = box.closest('[data-rid]'), ref = card && refs.get(card.dataset.rid);
  if (ref && ref.md.contains(box) && !box.parentElement.closest('.code-view, .card-body')) {
    const sw = (uiOf(card.dataset.rid).codeSw ||= new Map()), i = topCodes(ref.md).indexOf(box);
    const set = sw.get(i) || new Set();
    if (on) set.add(act); else set.delete(act);
    sw.set(i, set);
  }
}

// ---------- 看大图 ----------

export function lightboxFile(f) {
  lightbox(`/api/files/${f.id}`, f.name + (f.w ? ` · ${f.w}×${f.h}` : ''), { dl: `/api/files/${f.id}?dl=1`, name: f.name });
}

// src：图片地址；opt.dl：下载地址；opt.orig：网上的原图地址（代取来的图，给一个“原图”链接）
export function lightbox(src, label, opt = {}) {
  const back = h('div', { class: 'dlg-back lightbox' });
  const close = () => back.remove();
  back.append(h('img', { src, alt: label, onclick: close }),
    h('div', { class: 'lb-bar' }, h('span', { class: 'lb-name', text: label }),
      opt.orig ? h('a', { class: 'btn', href: opt.orig, target: '_blank', rel: 'noopener noreferrer nofollow' }, '原图') : null,
      opt.dl ? h('a', { class: 'btn', href: opt.dl, download: opt.name || label }, '下载') : null,
      h('button', { class: 'btn', type: 'button', onclick: close }, '关闭')));
  back.addEventListener('click', e => { if (e.target === back) close(); });
  document.body.append(back);
}
