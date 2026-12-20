"""在网页上登录服务器上的 Claude Code（订阅账号），页面是 /claude-login。

服务器上没有浏览器。`claude auth login` 会打印一个授权地址，然后等人把授权页给的授权码贴回来。
这里替你在服务器上跑这个命令（放在一个伪终端里：它要有终端才肯等输入），把地址交给网页；
你在自己的浏览器里登录、拿到授权码，贴回网页，这里再原样交给它。

- 同一时间只有一个登录流程；FLOW_TTL 秒内没完成就结束它。页面刷新、换个标签页打开，拿到的还是同一个流程，
  先前打开的授权页不会因此作废。
- 授权码只写进那个进程的输入：不落盘、不进日志，命令回显出来的那份也马上抹掉。网页只看得到命令输出去掉控制符后的
  最后几行（授权地址本身不是秘密：没有你在授权页上的登录，它什么也换不来）。
- 登录状态用 `claude auth status` 看，只取“登没登录、哪个邮箱、什么套餐”，不读凭据文件。
"""
import asyncio
import fcntl
import json
import os
import pty
import re
import signal
import struct
import termios
import time

from . import backends, config

FLOW_TTL = 600
_URL_RE = re.compile(r"https://[^\s\"'<>]+/oauth/authorize\?[^\s\"'<>]+")
_ANSI_RE = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]")
_CODE_RE = re.compile(r"^[A-Za-z0-9._~#\-]{8,600}$")
_BUF_MAX = 64 * 1024


class LoginError(Exception):
    pass


class _Flow:
    def __init__(self, proc: asyncio.subprocess.Process, fd: int):
        self.proc = proc
        self.fd = fd
        self.buf = ""
        self.url = ""
        self.started = time.time()
        self.changed = asyncio.Event()
        self.expire: asyncio.TimerHandle | None = None

    @property
    def alive(self) -> bool:
        return self.proc.returncode is None

    def tail(self, lines: int = 6) -> str:
        text = _ANSI_RE.sub("", self.buf).replace("\r\n", "\n").replace("\r", "\n")
        rows = [r.rstrip() for r in text.split("\n") if r.strip() and not _URL_RE.search(r)]
        return "\n".join(rows[-lines:])[-800:]


_flow: _Flow | None = None
_lock = asyncio.Lock()
_status: dict = {"at": 0.0, "logged_in": None, "email": "", "plan": "", "method": ""}


# ---------- 登录状态 ----------

async def refresh_status(max_age: float = 0) -> dict:
    """`claude auth status` 的结果，max_age 秒内问过就用上次的。"""
    if max_age and time.time() - _status["at"] < max_age:
        return dict(_status)
    if not config.CLAUDE_BIN:
        _status.update(at=time.time(), logged_in=None, email="", plan="", method="")
        return dict(_status)
    code, out = await backends._run_quick([config.CLAUDE_BIN, "auth", "status"], timeout=20)
    try:
        d = json.loads(out[out.index("{"):out.rindex("}") + 1])
    except ValueError:
        d = None
    if not isinstance(d, dict) or "loggedIn" not in d:
        _status.update(at=time.time(), logged_in=None, email="", plan="", method="")     # 问不出来：别乱报“没登录”
    else:
        _status.update(at=time.time(), logged_in=bool(d.get("loggedIn")), email=str(d.get("email") or "")[:200],
                       plan=str(d.get("subscriptionType") or "")[:40], method=str(d.get("authMethod") or "")[:40])
    return dict(_status)


def cached_status() -> dict:
    return {k: _status[k] for k in ("logged_in", "email", "plan")}


def flow_info() -> dict:
    f = _flow
    if not f:
        return {"active": False}
    left = max(0, int(f.started + FLOW_TTL - time.time()))
    return {"active": f.alive and bool(f.url), "url": f.url if f.alive else "", "expires_in": left,
            "ended": not f.alive, "tail": f.tail()}


async def state() -> dict:
    st = await refresh_status(max_age=5)
    return {"cli": bool(config.CLAUDE_BIN), "logged_in": st["logged_in"], "email": st["email"], "plan": st["plan"],
            "method": st["method"], "flow": flow_info()}


# ---------- 登录流程 ----------

def _on_output(f: _Flow) -> None:
    try:
        data = os.read(f.fd, 65536)
    except (BlockingIOError, InterruptedError):
        return
    except OSError:
        data = b""
    if not data:                                    # 进程退出了，伪终端那头关了
        asyncio.get_running_loop().remove_reader(f.fd)
        f.changed.set()
        return
    f.buf = (f.buf + data.decode("utf-8", "replace"))[-_BUF_MAX:]
    if not f.url:
        m = _URL_RE.search(_ANSI_RE.sub("", f.buf))
        if m:
            f.url = m.group(0)
    f.changed.set()


async def _wait(f: _Flow, until, timeout: float) -> bool:
    """等到 until() 为真，或者进程退出，或者超时。"""
    end = time.monotonic() + timeout
    while not until():
        if not f.alive:
            return bool(until())
        left = end - time.monotonic()
        if left <= 0:
            return False
        f.changed.clear()
        try:
            await asyncio.wait_for(f.changed.wait(), min(left, 0.5))
        except asyncio.TimeoutError:
            pass
    return True


def _close(f: _Flow) -> None:
    if f.expire:
        f.expire.cancel()
    try:
        asyncio.get_running_loop().remove_reader(f.fd)
    except Exception:
        pass
    if f.alive:
        try:
            os.killpg(f.proc.pid, signal.SIGKILL)       # 自成一个进程组（新会话），连它的子进程一起
        except (ProcessLookupError, PermissionError):
            pass
    try:
        os.close(f.fd)
    except OSError:
        pass


def _expire(f: _Flow) -> None:
    global _flow
    if _flow is f:
        _close(f)
        _flow = None


async def start(fresh: bool = False) -> dict:
    """开始（或者接着用）一个登录流程，→ flow_info()。"""
    global _flow
    if not config.CLAUDE_BIN:
        raise LoginError("服务器上没有找到 claude 命令")
    async with _lock:
        if _flow and _flow.alive and _flow.url and not fresh:
            return flow_info()
        if _flow:
            _close(_flow)
            _flow = None
        master, slave = pty.openpty()
        # 终端开得很宽：授权地址很长，别让它被折成几行
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 2000, 0, 0))
        env = {**config.cli_env(), "TERM": "xterm-256color", "BROWSER": "true"}   # 服务器上不去开浏览器
        try:
            proc = await asyncio.create_subprocess_exec(
                config.CLAUDE_BIN, "auth", "login", "--claudeai", stdin=slave, stdout=slave, stderr=slave,
                env=env, cwd=str(config.EMPTY_DIR), start_new_session=True)
        except OSError as e:
            os.close(master)
            os.close(slave)
            raise LoginError(f"claude 命令起不来：{e}")
        os.close(slave)
        os.set_blocking(master, False)
        f = _Flow(proc, master)
        asyncio.get_running_loop().add_reader(master, _on_output, f)
        f.expire = asyncio.get_running_loop().call_later(FLOW_TTL, _expire, f)
        _flow = f
        if not await _wait(f, lambda: bool(f.url), 30):
            tail = f.tail()
            _close(f)
            _flow = None
            raise LoginError("没等到授权地址" + (f"。命令输出：\n{tail}" if tail else "（claude 没有输出）"))
        return flow_info()


async def submit(code: str) -> dict:
    """把授权码交给等着的 claude auth login，→ {ok, ...state()}。"""
    global _flow
    code = (code or "").strip()
    if not _CODE_RE.match(code):
        raise LoginError("这不像授权码。授权页上会显示一串字母数字（中间常有一个 #），整串复制过来。")
    async with _lock:
        f = _flow
        if not f or not f.alive:
            raise LoginError("登录流程已经结束或过期了，请重新点“打开 Claude 登录页”。")
        mark = len(f.buf)
        os.write(f.fd, code.encode())
        await asyncio.sleep(0.4)                   # 分两次写：一起写的话回车会被当成粘贴内容的一部分
        os.write(f.fd, b"\r")
        await _wait(f, lambda: not f.alive, 45)
        await asyncio.sleep(0.2)
        f.buf = f.buf.replace(code, "（授权码）")       # 输入框会把贴进去的码回显出来
        del code
        st = await refresh_status()
        tail = _ANSI_RE.sub("", f.buf[mark:]).strip()
        if f.alive and not st["logged_in"]:
            # 还在等：多半是码不对，它在让你重贴。流程留着，可以再贴一次
            return {"ok": False, "retry": True, "message": f.tail(4) or "claude 还在等，授权码可能不对，重新复制一次再贴。",
                    **await state()}
        _close(f)
        _flow = None
        if st["logged_in"]:
            return {"ok": True, **await state()}
        msg = "\n".join(r for r in _ANSI_RE.sub("", tail).replace("\r", "\n").split("\n")
                        if r.strip() and r.strip() not in ("（授权码）", "Signing in…"))[-600:]
        return {"ok": False, "retry": False, "message": msg or "登录没有成功（claude 没说原因）。", **await state()}


async def cancel() -> None:
    global _flow
    async with _lock:
        if _flow:
            _close(_flow)
            _flow = None


def shutdown() -> None:
    global _flow
    if _flow:
        _close(_flow)
        _flow = None
