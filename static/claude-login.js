// /claude-login：在网页上登录服务器上的 Claude Code。后端见 roundtable/claude_login.py。
// 流程：页面一打开就在服务器上起好 `claude auth login`，拿到授权地址 → 你点按钮在新标签页登录、授权 →
// 授权页给一串授权码 → 贴回这里，服务器原样交给那个命令。
import { h, api, setAuthLostHandler } from './util.js';

setAuthLostHandler(() => { location.href = '/login'; });

const box = document.getElementById('box');
const PLAN = { max: 'Max', pro: 'Pro', team: 'Team', enterprise: 'Enterprise' };

const note = (text, ok) => h('p', { class: 'note' + (ok ? ' ok' : ''), role: 'alert', text });
const who = st => [st.email || '（没拿到邮箱）', st.plan ? ` · ${PLAN[st.plan] || st.plan}` : ''].join('');

function showLoggedIn(st, justNow) {
  box.replaceChildren(
    note(justNow ? '登录成功。圆桌里的 Claude 模型现在可以用了。' : 'Claude Code 已经登录。', true),
    h('p', { class: 'who' }, '账号：', h('b', { text: who(st) })),
    h('a', { class: 'btn', href: '/' }, '回到圆桌'),
    h('button', { class: 'btn ghost', type: 'button', onclick: () => startFlow(true) }, '换个账号重新登录'));
}

function showError(msg, again) {
  box.replaceChildren(note(msg),
    h('button', { class: 'btn', type: 'button', onclick: () => startFlow(again === 'fresh') }, '重新开始'));
}

const banner = loggedIn => loggedIn === false ? '服务器上的 Claude Code 现在没有登录。'
  : loggedIn == null ? '没问出服务器上 Claude Code 的登录状态，可以直接重新登录。' : '';

function showFlow(flow, top) {
  const input = h('input', { type: 'text', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false',
    placeholder: '把授权码粘贴到这里', 'aria-label': '授权码' });
  const submitBtn = h('button', { class: 'btn', type: 'submit' }, '② 提交授权码');
  const msg = h('div');
  let busy = false;

  const submit = async () => {
    const code = input.value.trim();
    if (busy || !code) return;
    busy = true;
    submitBtn.disabled = input.disabled = true;
    submitBtn.textContent = '正在登录…';
    msg.replaceChildren();
    try {
      const r = await api('POST', '/api/claude/login/code', { code });
      if (r.ok) return showLoggedIn(r, true);
      if (!r.retry) return showError(`没有登录成功：\n${r.message}`, 'fresh');
      msg.replaceChildren(note(`没有登录成功，可以重新复制授权码再贴一次：\n${r.message}`));
    } catch (e) {
      msg.replaceChildren(note(e.message));
    }
    busy = false;
    submitBtn.disabled = input.disabled = false;
    submitBtn.textContent = '② 提交授权码';
    input.select();
  };
  // 贴进来就直接提交，少点一下
  input.addEventListener('paste', () => setTimeout(submit, 50));

  const mins = Math.max(1, Math.round((flow.expires_in || 600) / 60));
  box.replaceChildren(
    top ? note(top) : null,
    h('div', { class: 'steps' },
      h('a', { class: 'btn', href: flow.url, target: '_blank', rel: 'noopener noreferrer',
        onclick: () => setTimeout(() => input.focus(), 300) }, '① 打开 Claude 登录页'),
      h('p', { class: 'step' }, '会在新标签页打开。登录你的 Claude 账号、点', h('b', { text: '授权' }),
        '，页面会给出一串', h('b', { text: '授权码' }), '，点复制，回到这里贴进下面的框。'),
      h('form', { onsubmit: e => { e.preventDefault(); submit(); } }, input, submitBtn),
      msg,
      h('p', { class: 'small' }, `这个登录链接 ${mins} 分钟内有效。过期了或者打不开：`,
        h('button', { type: 'button', onclick: () => startFlow(true) }, '换一个新链接'))));
}

async function startFlow(fresh, top = '') {
  box.replaceChildren(h('p', { class: 'hint', text: '正在服务器上准备登录…' }));
  try {
    showFlow(await api('POST', '/api/claude/login/start', { fresh: !!fresh }), top);
  } catch (e) {
    showError(e.message, 'fresh');
  }
}

async function load() {
  let st;
  try {
    st = await api('GET', '/api/claude/login');
  } catch (e) {
    return showError(`载入失败：${e.message}`);
  }
  if (!st.cli) return box.replaceChildren(note('服务器上没有找到 claude 命令，得先装 Claude Code。'));
  if (st.logged_in) return showLoggedIn(st, false);
  if (st.flow && st.flow.active) return showFlow(st.flow, banner(st.logged_in));
  return startFlow(false, banner(st.logged_in));
}

load();
