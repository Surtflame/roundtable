"""回答里引用的网上图片（![说明](https://…)）：由服务器代取、缓存，浏览器只从本站拿。
好处：浏览器不直接连对方网站（对方看不到你的 IP、也不知道你在看哪个页面），页面的内容安全策略也不用放开。
ROUNDTABLE_REMOTE_IMAGES=off 关掉（又变回只显示成链接）。

地址是模型写的，可能被网页里的内容“注入”过，所以要防它借服务器去访问内网（SSRF）：
  - 只取 http/https、只连 80/443 端口；
  - 解析出来的每个 IP 都必须是公网地址；连接钉死在检查过的那个 IP 上（防 DNS 重绑定），HTTPS 照常按域名校验证书；
  - 重定向自己跟（最多 3 次），每一跳重新检查；
  - 只收图片：看文件头认格式（不信对方说的 Content-Type），最大 10 MB，最多 15 秒。
"""
import asyncio
import hashlib
import ipaddress
import json
import os
import socket
import time
import urllib.parse
from pathlib import Path

import httpx

from . import config

CACHE = config.DATA / "imgcache"
MAX_BYTES = 10 * 1024 * 1024
TIMEOUT = 15
KEEP = 30 * 86400                     # 缓存放多久
CACHE_MAX = 300 * 1024 * 1024         # 缓存总共最多多大（超了删最旧的）
FAIL_TTL = 600                        # 失败的地址多久之内不再去试
UA = "Mozilla/5.0 (compatible; Roundtable image fetcher)"

_fails: dict[str, tuple[float, str]] = {}
_inflight: dict[str, asyncio.Future] = {}
_sem = asyncio.Semaphore(4)


class ImgError(Exception):
    pass


def _sniff(head: bytes) -> str | None:
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if head.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if head[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "image/webp"
    if head[4:12] in (b"ftypavif", b"ftypavis"):
        return "image/avif"
    if head.startswith(b"BM"):
        return "image/bmp"
    if head.startswith(b"\x00\x00\x01\x00"):
        return "image/x-icon"
    text = head[:1024].lstrip(b"\xef\xbb\xbf \t\r\n").lower()
    if text.startswith(b"<svg") or (text.startswith(b"<?xml") and b"<svg" in text):
        return "image/svg+xml"            # 只会放进 <img>（不跑脚本），响应头也是 sandbox
    return None


async def _public_ip(host: str, port: int) -> str:
    try:
        infos = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except socket.gaierror:
        raise ImgError("域名解析不了") from None
    ips = [ipaddress.ip_address(i[4][0].split("%")[0]) for i in infos]
    if not ips:
        raise ImgError("域名解析不了")
    for ip in ips:
        if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
            ip = ip.ipv4_mapped
        if not ip.is_global or ip.is_multicast:
            raise ImgError("只取公网上的图片")
    return str(ips[0])


async def _get(url: str) -> tuple[bytes, str]:
    async with httpx.AsyncClient(trust_env=False, follow_redirects=False, timeout=TIMEOUT) as client:
        for _ in range(4):
            u = urllib.parse.urlsplit(url)
            if u.scheme not in ("http", "https") or not u.hostname or u.username or u.password:
                raise ImgError("地址不对")
            port = u.port or (443 if u.scheme == "https" else 80)
            if port not in (80, 443):
                raise ImgError("只取 80/443 端口上的图片")
            ip = await _public_ip(u.hostname, port)
            netloc = (f"[{ip}]" if ":" in ip else ip) + (f":{u.port}" if u.port else "")
            target = urllib.parse.urlunsplit((u.scheme, netloc, u.path or "/", u.query, ""))
            host_hdr = u.hostname + (f":{u.port}" if u.port else "")
            req = client.build_request("GET", target, headers={"Host": host_hdr, "User-Agent": UA, "Accept": "image/*,*/*;q=0.5"},
                                       extensions={"sni_hostname": u.hostname} if u.scheme == "https" else {})
            r = await client.send(req, stream=True)
            try:
                if r.status_code in (301, 302, 303, 307, 308) and r.headers.get("location"):
                    url = urllib.parse.urljoin(url, r.headers["location"])
                    continue
                if r.status_code != 200:
                    raise ImgError(f"对方返回 {r.status_code}")
                buf = bytearray()
                async for chunk in r.aiter_bytes():
                    buf.extend(chunk)
                    if len(buf) > MAX_BYTES:
                        raise ImgError("图片太大")
            finally:
                await r.aclose()
            mime = _sniff(bytes(buf[:2048]))
            if not mime:
                raise ImgError("不是图片")
            return bytes(buf), mime
        raise ImgError("重定向太多")


def _paths(url: str) -> tuple[Path, Path]:
    h = hashlib.sha256(url.encode()).hexdigest()[:40]
    return CACHE / (h + ".bin"), CACHE / (h + ".json")


def _trim() -> None:
    items = []
    for p in CACHE.glob("*.bin"):
        try:
            st = p.stat()
        except OSError:
            continue
        items.append((st.st_mtime, st.st_size, p))
    total = sum(s for _, s, _ in items)
    now = time.time()
    for mt, size, p in sorted(items):
        if total <= CACHE_MAX and now - mt < KEEP:
            continue
        for q in (p, p.with_suffix(".json")):
            q.unlink(missing_ok=True)
        total -= size


async def fetch(url: str) -> tuple[Path, str]:
    """→ (缓存里的文件, 类型)。取不到抛 ImgError。"""
    if not isinstance(url, str) or len(url) > 2048 or not url.lower().startswith(("http://", "https://")):
        raise ImgError("地址不对")
    data_p, meta_p = _paths(url)
    try:
        meta = json.loads(meta_p.read_text())
        if data_p.is_file() and time.time() - meta["t"] < KEEP:
            return data_p, meta["mime"]
    except (OSError, ValueError, KeyError):
        pass
    bad = _fails.get(url)
    if bad and time.time() - bad[0] < FAIL_TTL:
        raise ImgError(bad[1])
    if url in _inflight:                       # 同一张图同时被要了好几次：只取一次
        return await asyncio.shield(_inflight[url])
    fut = asyncio.get_running_loop().create_future()
    _inflight[url] = fut
    try:
        async with _sem:
            try:
                data, mime = await asyncio.wait_for(_get(url), TIMEOUT + 5)
            except ImgError as e:
                _fails[url] = (time.time(), str(e))
                raise
            except (httpx.HTTPError, TimeoutError, OSError) as e:
                msg = "取图片超时" if isinstance(e, TimeoutError | httpx.TimeoutException) else "取图片失败"
                _fails[url] = (time.time(), msg)
                raise ImgError(msg) from None
        CACHE.mkdir(parents=True, exist_ok=True)
        os.chmod(CACHE, 0o700)
        tmp = data_p.with_suffix(".tmp")
        tmp.write_bytes(data)
        os.replace(tmp, data_p)
        meta_p.write_text(json.dumps({"mime": mime, "t": time.time(), "url": url}))
        if len(_fails) > 2000:
            _fails.clear()
        _trim()
        fut.set_result((data_p, mime))
        return data_p, mime
    except BaseException as e:
        if not fut.done():
            fut.set_exception(e if isinstance(e, ImgError) else ImgError("取图片失败"))
            fut.exception()                    # 没人等的话也别报“异常没被取走”
        raise
    finally:
        _inflight.pop(url, None)
