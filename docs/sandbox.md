# 代码沙箱（可选，默认关）

打开之后，输入框下面多一个「沙箱」开关。勾上它提问，模型就多了两个工具：

- **run_python**：在这次回答专用的工作目录里跑一段 Python；
- **write_file**：往工作目录里写一个文本文件（Markdown、网页、CSV……）。

工作目录里的文件就是这次回答的产出，显示在回答下面：图片直接显示（点开放大、下载），网页显示成缩略图（点开在沙箱里跑），Markdown 显示成排好版的文档，别的文件给下载链接。回答正文里写 `![说明](图.png)`、`[报告](报告.md)` 也能直接引用这些文件。这一轮上传的附件会拷到工作目录的 `inputs/` 下，代码可以直接读（比如分析一个 Excel）。

四种后端都能用（OpenRouter 上不支持工具调用的模型除外），走的是和 [MCP](mcp.md) 同一条路：圆桌在本机网关上多挂一个“代码沙箱”服务器。

## 怎么打开

1. 装 bubblewrap（`apt install bubblewrap`；Ubuntu 24.04 要先处理 AppArmor，见 [deploy.md](deploy.md)）。
2. 单独建一个 Python 环境，装上常用的库：

   ```bash
   python3 -m venv /opt/roundtable-sandbox
   /opt/roundtable-sandbox/bin/pip install numpy pandas matplotlib openpyxl
   ```

   这个目录会被只读地挂进沙箱。装了什么库，模型就能用什么库（启动时会检测并告诉模型）。

3. 画中文图要有中文字体：`apt install fonts-noto-cjk`（或者 `fonts-wqy-zenhei`）。沙箱里的 matplotlib 已经配好按顺序找 Noto Sans CJK、思源黑体、文泉驿。
4. `.env` 里：

   ```
   ROUNDTABLE_SANDBOX=on
   ROUNDTABLE_SANDBOX_PYTHON=/opt/roundtable-sandbox/bin/python
   ```

   重启后启动日志里有一行「代码沙箱: 可用 Python 3.x（numpy pandas matplotlib …）」。

可调的：

| 配置 | 默认 | 说明 |
|---|---|---|
| `ROUNDTABLE_SANDBOX_TIMEOUT` | 60 | 一段代码最多跑多少秒，超时整组杀掉 |
| `ROUNDTABLE_SANDBOX_MEM_MB` | 1024 | 一段代码最多用多少内存（地址空间上限） |
| `ROUNDTABLE_SANDBOX_CONCURRENCY` | 1 | 同一时间最多跑几段代码（别的排队） |
| `ROUNDTABLE_SANDBOX_MAX_MB` | 50 | 一个回答的产出文件总共最多多大 |
| `ROUNDTABLE_SANDBOX_NET` | off | 代码能不能联网 |

## 隔离

模型本身的权限**一点没变**：Claude Code、Codex、CodeBuddy 仍然没有命令行、不能读写文件（见 [security.md](security.md)）。代码是圆桌自己拿去跑的，放在 bubblewrap 里：

- 只看得到：系统目录 `/usr` 等（只读）、几个必要的 `/etc` 文件（字体配置、动态库缓存、用户名表）、沙箱的 Python 目录（只读）、这次回答的工作目录（可写，挂在 `/work`）、一个最多 256 MB 的 `/tmp`。**家目录、命令行工具的登录文件（`~/.claude`、`~/.codex`）、圆桌的数据目录和数据库、`.env` 都不在里面。**
- 所有命名空间都隔开（`--unshare-all`）：看不到宿主的进程，默认没有网络。
- 环境变量清空，只给几个必要的。
- 每段代码：地址空间 `ROUNDTABLE_SANDBOX_MEM_MB`、CPU 时间（超时 + 5 秒）、单个文件 `ROUNDTABLE_SANDBOX_MAX_MB`、最多 256 个打开的文件；墙钟超时就把整组进程杀掉。
- 每次运行都是新进程，变量不保留；工作目录里的文件保留到这个回答被删掉或重新生成。

产出文件的地址是 `/out/<令牌>/<文件名>`，**不需要登录**、只认令牌（32 个随机字符，每次生成换一个）。原因：网页产出在沙箱里显示（opaque origin），它去取同目录的图片时浏览器不会带 Cookie。所以：知道这个地址的人能看到这个回答的产出文件（只有产出，附件和别的都不给）；点「新标签页打开」得到的链接也一样，能转给别人看，重新生成之后作废。

## 没防住的

1. **工作目录会被写满到什么程度**：单个文件有上限，但一段代码在超时之前可以写很多个文件。跑完之后如果总大小超了上限，这次新写的文件从大到小删掉，直到不超；跑的那一小会儿里磁盘确实可能被占用较多。
2. **打开联网（`ROUNDTABLE_SANDBOX_NET=on`）之后**，代码能把它读得到的东西发出去：也就是工作目录里的文件（含这一轮的附件）和系统目录里本来就公开的东西。默认关着。
3. **CPU**：同一时间默认只跑一段，但一段代码在限额之内可以把一个核跑满几十秒。小机器上和别的回答会互相拖慢。
4. 模型写的网页产出也会自动跑一个缩略图，和代码块的预览一样（见 [security.md](security.md) 第四节）。
5. 只在 Linux（Ubuntu 24.04、bubblewrap 0.9）上测过。macOS 没有 bubblewrap，打开了也会被检测为不可用。

## 性能

沙箱本身（bubblewrap）几乎不占资源，花在代码上：空的 Python 约 10 MB，导入 numpy 25 MB，再导入 matplotlib 约 65 MB，画一张 2000×1200 的图并保存约 80 MB、一秒左右；用 pandas 读数据再多几十 MB。真正占内存的是模型的命令行工具（Claude Code 每个进程约 300 MB）。经验值：1 GB 内存的机器能跑，但同时开两个模型就会用到交换空间；用沙箱建议 2 GB 起步、`ROUNDTABLE_SANDBOX_CONCURRENCY=1`。
