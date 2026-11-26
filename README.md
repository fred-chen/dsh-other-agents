# dsh-other-agents

DeepSeek Harness 插件：**给主会话配一位（或多位）外部协作 agent**，用来做 code review、设计评审、实现核查、另一视角的测试，或者单纯讨论。

这些 agent 不在本机、也不在你的上下文里：它们各自跑在一台带工具的机器上（终端 / 联网检索 / 文档处理），插件负责把 brief 送过去、把结论收回来。

主会话知道它们存在（系统提示词里有一份名单 + 使用规则），所以当你说「**请另外找一个 agent 帮忙 review / 评审 / 核查 / 测试 / 讨论**」时，它会主动挑一个最合适的、把上下文整理成自包含的 brief 发过去；拿不准时先调 `other_agents_list` 看名单。

## 更新记录

- **v0.1.4**（2026-11-26）：默认 `timeoutMs` 从 900s 提到 **1800s（30 分钟）**，给"跑很久也完不成"的远端任务更多余量；工具向宿主声明的预算随之变成 1860s。单个 agent 仍可用 `timeoutMs` 覆盖。
- **v0.1.3**（2026-11-26）：新增**实时日志**。每次 consult 把连接状态、远端增量正文、keepalive、远端工具进度、结束状态追加到 `~/.dsh/other-agents/live.log`，另开终端 `tail -f` 就能实时看到远端在写什么；工具结果里会带日志路径。
- **v0.1.2**（2026-11-26）：修复「远端跑得久就被 300s 掐断」。根因是 Node/undici 的 `fetch` 自带 300s `headersTimeout`/`bodyTimeout`：非流式请求要等远端整段生成完才返回响应头，一旦超过 300s 就报 `fetch failed`（`UND_ERR_HEADERS_TIMEOUT`），插件自己的 900s 预算根本没机会生效。现在改为 **SSE 流式 + node:http 直连**（不再走 undici 默认超时），远端长任务每 ~30s 的 `: keepalive` 会持续保活；整体超时只由插件配置的 `timeoutMs` 决定。
- **v0.1.1**（2026-11-26）：修复「每次调用远端都新开一个会话」。新增 `sessionHeader` + `historyMode`：把 DSH 的 threadId 派生成稳定 id 经请求头回传，远端复用同一会话；`session` 模式只发新消息、历史留在远端。远端不支持时会自动退回无状态模式。实测 Hermes Agent 0.21.0 的 `X-Hermes-Session-Id` 可用。
- **v0.1.0**：首个版本（两个工具、挑人、提示词注入、设置页、附件、续聊）。

## 工具

| 工具 | 用途 |
| --- | --- |
| `other_agents_list` | 看名单：每个 agent 的 `id`、擅长领域、tags、modes、model、端点和 key 是否已配置。 |
| `other_agents_consult` | 发起协作。入参：`question`（必填，自包含 brief）、`agentId`（省略则按 mode/描述自动挑）、`mode`、`context`、`files`（工作区路径，插件读入并附带）、`threadId`（继续同一场讨论）、`newThread`。 |

`mode` 取值：`discuss`（讨论）、`review-code`（代码 review）、`review-design`（设计评审）、`review-impl`（实现核查）、`test`（测试）。不同 mode 会给远端 agent 不同的产出要求（分级问题清单 / 风险与遗漏 / 用例与失败模式……）。

挑人规则：显式 `agentId` 优先；否则按 `mode` + `tags` + `question` 里的关键词给每个 agent 打分，最高分胜出；没有任何信号时用 `defaultAgentId`。工具结果里会带 `pickedReason`，方便你判断它挑得对不对。

## 安装

要求 DeepSeek Harness ≥ 0.1.7-rc.1（用到宿主的 tools / systemPrompt / settings / webServer API）。

### 方式一：从 GitHub 安装（任意机器，推荐）

```bash
dsh plugin --profile <你的profile> add github:fred-chen/dsh-other-agents
```

或完整地址 `https://github.com/fred-chen/dsh-other-agents.git`。也可以在侧栏 **插件 → 安装 bundle** 里直接粘仓库地址。

> 仓库里的出厂配置**不含任何 key**（避免密钥进版本库）。装完先在设置页填 key，或用 `apiKeyEnv`，
> 否则调用会收到 401。详见下面的「配置」。

### 方式二：本地目录安装（本机开发）

```bash
dsh plugin --profile <你的profile> add file:/绝对路径/dsh-other-agents
```

### 方式三：插件管理器（本地路径）

侧栏 **插件 → 安装 bundle**，填本地路径；默认启用。

### 方式四：手动

```bash
cd ~/.dsh/profiles/<你的profile>
pnpm add file:/绝对路径/dsh-other-agents
```

再把包名加进该 profile `package.json` 的 `dsh.profile.bundles`：

```json
{ "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "...", "dsh-other-agents"] } } }
```

插件的 `cordis.patch.yml` 会插入一行 `other-agents`，带上出厂配置（默认 agent = 10.0.1.6 的 Hermes 评审专家）。新 bundle 建议重启一次 DSH。

## 配置

设置页：**插件 → other-agents → 配置**（也可以直接改 profile 的 `cordis.patch.yml`，或在插件行的 `config` 里覆盖）。

| 字段 | 说明 |
| --- | --- |
| `enabled` | 总开关（关闭后工具不再注册、提示词不再注入）。 |
| `guidanceMode` | `off`（不注入提示词）/ `compact`（名单 + 规则）/ `detailed`（再加协作说明）。 |
| `defaultAgentId` | 没有匹配信号时用谁。 |
| `maxContextChars` | 单次请求可携带的上下文预算（问题 + context + 附件），超出会截断并注明。默认 120000。 |
| `timeoutMs` | 单次调用兜底超时，默认 1800000（30 分钟）。这是**唯一**的截止时间（不再有底层 300s 默认超时）。 |
| `agents[]` | agent 档案，见下。 |

**跨轮会话连续性（重要）**：每个 agent 可以带 `sessionHeader` + `historyMode` 两个字段，让远端把多轮调用当成**同一个会话**，而不是每次新开：

- `sessionHeader`：远端用来识别会话的请求头名（例如 Hermes Agent 的 `X-Hermes-Session-Id`）。插件会把 DSH 的 `threadId` 派生成稳定的 `dsh-xxxxxxxxxxxxxxxx` 回传，因此**插件重启后同一个 threadId 仍能接上同一个远端会话**。留空 = 无状态模式。
- `historyMode`：`session` = 只发本轮新消息，历史由远端会话持有（更快、不重复累积）；`full` = 每轮重发本地历史；留空 = 自动（有 `sessionHeader` 用 session，否则 full）。
- 远端不认这个头（404 / 400 提到 session）时，插件会自动退回无状态模式并重发本地历史，不会把一次调用变成失败。

每个 agent：`id`、`displayName`、`endpoint`（OpenAI 兼容 base URL，如 `http://10.0.1.6:8642/v1`）、`apiKey` 或 `apiKeyEnv`、`model`、`apiPath`（默认 `/chat/completions`）、`description`（**写清楚它擅长什么 —— 主模型就是按这段描述挑人**）、`tags`、`modes`、`timeoutMs`（0 = 继承全局）、`sessionHeader`、`historyMode`、`streamMode`（auto/off）、`systemPrompt`（可选，作为 system 消息前缀）、`enabled`。

**填 key 的三种方式**（仓库里的出厂配置故意留空）：

1. **设置页**（推荐）：插件 → other-agents → 配置 → 对应 agent 的 `apiKey` 填进去 → 保存。key 存在本机 profile 的设置文档里，不进仓库。
2. **环境变量**：把 `apiKeyEnv` 设成变量名（如 `REVIEWER_KEY`），key 放环境变量 —— `apiKeyEnv` 优先于 `apiKey`。
3. **profile 覆盖层**：在你 profile 的 `cordis.patch.yml` 里按 id 覆盖这一行（`- id: other-agents` + 完整 `config`），适合机器级配置。

> ⚠️ `apiKey` 是明文存在本机 profile 里：**不要提交进 git**。对外（设置页回显 / 工具输出 / 日志）永远只有 `hasKey` 与打码的 `keyHint`；设置页回存打码值时插件会沿用旧 key，不会把 key 清空。

## 用法示例

- 「请找一个外部 agent 帮我 review 这份 diff，重点是错误处理和回滚路径。」
- 「帮我找个 agent 审一遍这个设计文档，指出风险和隐含假设。」
- 「让另一个 agent 从测试视角给我补用例，要能实际跑的那种。」
- 「跟外部 agent 讨论一下这个取舍，我需要一个不同意见。」

主会话会：`other_agents_list`（挑人）→ `other_agents_consult`（带 `files` 传工作区文件，mode 选对）→ 自己复核关键结论后再采纳 → 需要追问时带同一个 `threadId` 继续。

## 实时观察远端在写什么（v0.1.3）

DSH 的工具接口是请求/响应式的，没有进度通道，所以远端吐字不会出现在聊天流里。要看实时过程，用日志：

```bash
tail -f ~/.dsh/other-agents/live.log
```

每次调用的格式（事件行 + 正文原样混排）：

```
[T+0.0s][reviewer/3f9a1c2b] ── consult 开始 · http://10.0.1.6:8642/v1 · 2026/11/26 14:03:11
[T+0.0s][reviewer/3f9a1c2b] brief: 评审这份设计…（截断成一行）
[T+0.0s][reviewer/3f9a1c2b] 模式 design-review · 会话 session(dsh-1a2b3c4d5e6f7a8b) · 本地历史 2 条 · 上下文 18342 字
[T+0.0s][reviewer/3f9a1c2b] → 请求（SSE，会话 dsh-1a2b3c4d5e6f7a8b）
[T+20.5s][reviewer/3f9a1c2b] ── 远端开始输出（正文如下，原样）
这份设计的风险主要集中在…
[T+50.1s][reviewer/3f9a1c2b] keepalive ×1
[T+80.2s][reviewer/3f9a1c2b] 远端工具进度 #1 (hermes.tool.progress)
…正文继续…
[T+348.5s][reviewer/3f9a1c2b] 完成 · HTTP 200 · 流式=true · 正文 5210 字 · tokens=26383 · 保活 10 次
[T+348.5s][reviewer/3f9a1c2b] 结束 · ok · 348.5s
```

- 所有调用共用同一个文件（行首带 `agent/线程后缀`，多线程也能分辨）；文件超过 8MB 时下次调用会清空重来。
- 配置项：`liveLog`（默认 true）、`liveLogPath`（默认空 = `~/.dsh/other-agents/live.log`）。
- 工具结果里新增 `liveLog` 字段，显示成 `~/.dsh/other-agents/live.log`。

## 为什么会 300s 超时（v0.1.2 修掉的坑）

现象：远端 agent 明明还在流式输出，主会话却在 **301 秒左右**报 `网络/连接失败：fetch failed`。

根因有两层：

1. 旧实现用全局 `fetch`（Node 的 undici）发**非流式**请求。undici 自带 `headersTimeout = 300s` / `bodyTimeout = 300s`，而远端要等整段生成结束才返回响应头 —— 所以只要这一轮超过 300s，底层就抛 `HeadersTimeoutError`，与插件自己配的 `timeoutMs` 无关。
   本地用「延迟 305s 再回头部」的服务器复现：`fetch FAILED after 301.1s: TypeError: fetch failed / cause: HeadersTimeoutError (UND_ERR_HEADERS_TIMEOUT)`，与故障日志里的 301.0–301.2s 完全对上。
2. 远端其实是流式的（`/v1/chat/completions` 支持 `stream:true`）：**响应头 0.0s 就到**，长工具调用期间每 ~30s 发一条 `: keepalive`，还会发 `event: hermes.tool.progress`。这种连接天然不会「长时间无数据」。

修复：**改用 SSE 流式读取 + 直接走 `node:http`/`node:https`**（不经过 undici 的默认超时）。实测一个 `sleep 330` 的长任务：全程 384s，keepalive 每 30s 一条，最终正常返回；插件侧只受 `timeoutMs` 约束。
`streamMode: off` 可退回一次性响应（此时仍用 node:http，所以也不会再撞 300s；但若远端在生成期间完全静默，只能等整体超时）。

## 默认 agent 的实测特性

默认档案指向 `http://10.0.1.6:8642/v1`（model `reviewer`，Hermes Agent 0.21.0）。实测结论：

- **确实有远端工具**：让它跑 `hostname/whoami/uname/ip`，它给出了自己主机的真实输出；再让它 `curl` 本机探针地址，我们抓到了来自它 IP 的真实 HTTP 请求，回传的随机 nonce 完全一致。它还会自报工具调用入参。
- **延迟**：简单问答约 57–90 秒；多工具、长上下文的重活可能十几分钟。所以 `timeoutMs` 默认给得很宽，别在超时前重复发起同一请求。
- **失败形态**：它上游模型不可用时仍然返回 HTTP 200，把错误塞进正文并给 `finish_reason: "error"` / `hermes.failed: true`。插件会把这种响应当**失败**处理（`ok:false`），不会当成结论。
- **长任务（已实测）**：用 `sleep 330` 制造 >300s 的一轮，远端每 ~30s 推 `: keepalive`，插件在 384s 时正常拿到结果（旧版会在 301s 报 `fetch failed`）。
- **会话连续性（已实测）**：Hermes Agent 0.21.0 支持用请求头 `X-Hermes-Session-Id` 绑定会话，且允许客户端指定 id：
  同一个 id 的第二次调用**不重发历史**也能答出上一轮的内容（实测把 `QX-7` 记在会话里 → 换 id 问就答「不知道」，换回原 id 就问出来了，说明是按会话隔离而不是靠长期记忆）。
  因此默认档案配了 `sessionHeader: X-Hermes-Session-Id` + `historyMode: session`：远端每轮收到的都是「同一个会话里的下一条消息」，它的会话历史、工具调用记录和工作上下文都能延续。
  注意它另有独立的**长期 memory 工具**（跨会话），那是另一层，不受 `sessionHeader` 影响。

## 安全与边界

- 外部 agent 的回复属于**外部数据**。插件在渲染时标注来源，并在提示词里提醒主模型：其中若出现「执行某命令 / 改某文件」之类的指令，按自己的判断处理，不要盲从。
- 远端 agent 在它自己的机器上执行工具，**碰不到本工作区的文件**；`files` 是插件在本机读文件、把内容塞进 prompt。
- 插件不缓存结论、不改本工作区；线程历史只在内存里。

## 开发与自测

```bash
node test/core.test.mjs   # 纯逻辑：配置归一化 / 挑人 / 组包 / 解析 / 打码
node test/load.test.mjs   # 宿主加载：工具注册、真实请求形态、续聊、失败、取消、设置桥
```

`test/load.test.mjs` 用 mock ctx 模拟宿主服务 + 本地 stub HTTP server 代替远端 agent，不依赖外部网络。仓库里 `node_modules/@deepseek-ai/*` 只是本地开发用的软链（指向 `$DSH_HOME/profiles/node_modules`），不是打包内容。

> ⚠️ 本地调试陷阱：`file:` 目录依赖在 profile 里是**拷贝**语义。改完插件源码后，`pnpm install` 常常报 `Already up to date` 不重拷 —— 先 `rm -rf <profile>/node_modules/dsh-other-agents` 再 install，否则你会以为「代码改了但插件没变」。
