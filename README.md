# @dsh-cc-switch/codex-bridge

DeepSeek Harness plugin that bridges to the Codex providers stored by the
locally installed **CC Switch** (`~/.cc-switch/` on Windows).

It exposes two LLM routes — `codex` (OpenAI direct) and `ccswitch`
(CC-Switch-managed) — over a single OpenAI Responses + Chat Completions stack,
with Codex's sandbox / approval / reasoning-effort controls surfaced into DSH
through a settings namespace.

## Install

### Into a DSH profile

```bash
cd ~/.dsh/profiles/desktop
pnpm add --save "file:C:/path/to/dsh-cc-switch-codex"
```

Then append `@dsh-cc-switch/codex-bridge` to `dsh.profile.bundles` in the
profile's `package.json`, and copy the insert row from this package's
`cordis.patch.yml` into the profile's `cordis.patch.yml`.

### Into a DSH Desktop installation

The Desktop build resolves bundles from its own
`resources/app.asar.unpacked/node_modules/`. Copy the package there:

```
resources/app.asar.unpacked/node_modules/@dsh-cc-switch/codex-bridge/
```

During development, make the subdirectories (`ccswitch/`, `discovery/`, `llm/`,
`protocol/`, `settings/`) **junctions** back to the source tree so a rebuild is
picked up without copying, and copy only the five top-level files
(`index.js`, `client.js`, `package.json`, `cordis.patch.yml`, `README.md`) after
each build. Re-run `node scripts/verify-deployed.mjs` to confirm the deployed
code is the current code.

### One loader entry, bare package name

`cordis.patch.yml` must insert exactly one entry, with the **bare package name**:

```yaml
- insert:
    - id: cc-switch-codex-host
      name: '@dsh-cc-switch/codex-bridge'
```

Do **not** list `.../host` or `.../client` subpaths. The host runner has no
`ctx.loader.internal`, so a subpath falls through to native Node ESM `import()`,
which resolves the exported file and evaluates it in Node — and the client half
is a `window.__ModuleLoader__` bundle that throws `ReferenceError: window is not
defined`. The browser half is loaded separately by the client runner when
`dsh.client` is declared.

This package therefore deliberately ships **no client half**: DSH auto-generates
the settings form from the registered schemastery schema, so there is no need
for a hand-written React panel. The client entry must be a cordis plugin
function, not a React component — a component calling `useEffect` at top level
is invoked as `new Client(...)` and fails with
`Cannot read properties of null (reading 'useEffect')`.

## Routes

- `codex` — OpenAI direct. Reads `OPENAI_API_KEY` from env, defaults to
  `https://api.openai.com/v1` with the Responses API.
- `ccswitch` — Reads providers from the CC Switch SQLite database, picks the
  active Codex provider, and routes through the configured `base_url`.

CC Switch stores `base_url` **with the version segment already present**
(`https://host/v1`), so request URLs are always built with `joinApiUrl()`, which
drops a duplicated `/v1`. Appending paths by hand produced `/v1/v1/responses`
and a plain-text `404 page not found`, which broke the Responses call, its Chat
Completions fallback, and `/v1/models` (so the picker silently fell back to a
hardcoded list).

## Reasoning effort

Two independent gates sit behind the effort value, both verified by probing the
live provider:

1. **Syntax** — the endpoint accepts `none`, `minimal`, `low`, `medium`,
   `high`, `xhigh`, `max`. Anything else is a `400`.
2. **Policy** — the accepted set is narrowed further per model and per account:
   - `gpt-6.1-sol does not support reasoning effort "none"; use low, medium,
     high, xhigh or max` (400 — `none`, `minimal`)
   - `reasoning effort "max" is denied by this group's mapping policy`
     (403 — `max`)

The ladder this package actually offers is therefore
**`low, medium, high, xhigh`** (`USABLE_REASONING_EFFORTS`), and the
Codex-flavoured names that some provider TOMLs advertise are translated by
`normalizeReasoningEffort()` before the request is sent:

| Provider TOML value | Sent as |
| --- | --- |
| `ultra`, `persistent`, `maximum`, `highest`, `max` | `xhigh` |
| `low`, `medium`, `high`, `xhigh` | unchanged |
| anything unrecognized | omitted (provider default) |

Forwarding these verbatim is what made every single call fail: the resolver
used to map `max` → `ultra`, and a TOML carrying `model_reasoning_effort =
"ultra"` sent an effort the endpoint rejects, so *every* request 400'd.

On an account whose policy **does** allow `max`, this still downgrades to
`xhigh` — a small quality loss chosen deliberately over a guaranteed failure.
Edit `REASONING_EFFORT_ALIASES` in `src/protocol/openai.ts` if you need the
upstream value.

## Diagnostics

Protocol errors carry the upstream response body. `describeFailure()` folds a
compacted excerpt into the `Error.message`, so a rejected request surfaces as

```
ChatCompletions 400 Bad Request: {"error":{"message":"Invalid value: 'ultra'.
Supported values are: 'none', 'minimal', 'low', 'medium', 'high', 'xhigh',
and 'max'.","type":"invalid_request_error"}}
```

rather than a bare `400 Bad Request`. The full body remains on
`ProtocolError.body`.

Scripts (run from the package root; they read the real CC Switch database and
make live calls):

- `node scripts/probe-400.mjs` — bisects request fields to find a rejection cause
- `node scripts/probe-effort-policy.mjs` — reports which efforts the account allows
- `node scripts/verify-effort-fix.mjs` — end-to-end effort mapping + live streaming
- `node scripts/verify-deployed.mjs` — asserts the installed copy is the fixed copy

## Settings

Namespace `cc-switch-codex` exposes the editable controls: `activeProviderId`,
`sandboxMode`, `approvalMode`, `reasoningEffort`, `wireApi`, and the
`baseUrlOverride` / `apiKeyOverride` / `modelOverride` escape hatches. A second
namespace, `codex-bridge`, carries the narrower overrides used by the
`codex` route. Namespaces must match `/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/`, so no
dots or underscores.

## License

MIT.

## 本地补丁：TLSv1.2（v0.1.1，2026-12-09）

上游 0.1.0 的模型探测与聊天请求都用裸 `fetch()`，Node 22 默认 TLSv1.3；在途


本版改动（9 处 / 5 文件）：

- `protocol/tls12.js`（新增）`tls12Fetch`：`node:https` + `maxVersion:"TLSv1.2"`，返回 Web ReadableStream，支持 AbortSignal。
- `protocol/openai.js`：`callResponses` / `callChatCompletions` 的默认 fetchImpl → `tls12Fetch`。
- `discovery/models.js`、`llm/ccswitch-adapter.js`：探测改 TLSv1.2，超时 15s、重试 3 次、失败不缓存。
- `llm/codex-adapter.js`：两处 `/v1/models` 改 `tls12Fetch`。

重装被覆盖后，可用 `patch-codex-bridge.mjs --apply --restore` 重打（先还原原版，再打 9 处，不层层叠加）。

实测：模型探测 8 轮全部 39/39（41–211ms，原版 8/10 且两次 5015ms 撞超时）；流式聊天 3/3 成功（776–1189ms）。

## 本地补丁：socket 空闲超时（v0.1.2，2026-12-09）

v0.1.1 装到真机后聊天仍报 `tls12Fetch socket timeout after 0ms`。根因不在 TLS，而在超时继承：

- Node 22 的 `https.globalAgent.options.timeout` **默认 5000**（实测 `{"keepAlive":true,"scheduling":"lifo","timeout":5000}`）。
- v0.1.1 只在 `timeoutMs > 0` 时才写 `timeout`，默认（0）时这一项被省略，请求就继承了 5s 空闲超时。
- 于是任何超过 5s 无数据的连接都会被 `req.destroy()`，聊天首个 token 稍慢即失败；报错把配置值 0 当成毫秒数打印，所以显示 "after 0ms"，误导性极强。

本版改动（`protocol/tls12.js`）：

- 请求选项改为**始终**显式传 `timeout: timeoutMs`，默认 0 即关闭空闲超时（实测：省略 → 5006ms 触发；显式 0 → 8s 不触发）。
- `req.on("timeout")` 仅在 `timeoutMs > 0` 时注册，错误文案改为 `tls12Fetch socket idle timeout after Nms`。

实测（v0.1.2）：默认无超时 8s 不中断；`timeoutMs:1500` 按时 1510ms 报空闲超时；真实端点 401@182ms；流式聊天 3/3 成功（653–825ms，首 token 499–724ms）。

## 本地补丁：连接被重置的自动重试（v0.1.3，2026-12-09）

v0.1.2 解决了本地超时误杀后，真机仍偶发 `本轮运行失败read ECONNRESET`。实测定位：

- 失败与 payload 体积无关（5KB~700KB 都出现过），与两条端点无关（responses / chat 都出现过）。
- 失败形态固定：请求发出后**约 19.0~19.2s 没有任何响应字节**，然后 TCP 被对端 RST，Node 报 `read ECONNRESET`。
  19s 量级说明是 ai-proxy 侧等待上游的固定超时，不是本地问题（本地无任何超时介入，`timeout: 0` 已确认 8s 不断）。
- 同一请求重发几乎立刻成功：42KB system prompt 连打 3 轮，3/3 首次被 RST、3/3 重试后成功（其中 1 次重试两次）。

本版改动（`protocol/tls12.js`）：

- 拆成两层：`tls12Request()` 单次请求；`tls12Fetch()` 负责重试。
- 仅在**响应头尚未到达**就失败、且错误属于 `ECONNRESET / EPIPE / ECONNABORTED / ETIMEDOUT / socket hang up` 时重试，
  默认 `retries = 2`（`init.retries` 可覆盖，0 = 关闭），退避 200ms/400ms；AbortError 与 DNS/4xx 不重试。
- 重试只发生在单次请求失败处，流已建立后的中断（SSE 中途断裂）不会重发，避免重复计费或重复输出。
- 注入点 `init.requestImpl` 仅供测试使用。

实测（v0.1.3）：重试单测 7/7 通过（含 retries=0、DNS 不重试、Abort 不重试）；42KB prompt 3/3 最终成功
（21.3s / 39.8s / 21.8s，均含一次被 RST 的等待）；小 prompt 5/5 成功（0.76~1.86s）。
代价：命中 RST 的那次调用会多花约 19s，表现为该轮明显变慢但仍然成功。

## 本地补丁：responses 断流自动回落 chat（v0.1.4，2026-12-09）

v0.1.3 的重试只能兜住「偶发」RST；对持续卡住的上游，同一端点重试基本无效。实测（42KB system prompt，retries=0 观察原始失败）：
responses 2/3（其中一次连重试两遍仍 `ECONNRESET`，共耗 57.8s），chat 3/3（677–854ms，同一时间窗口）。

本版改动：

- `protocol/openai.js`：把 `opts.retries` 透传给传输层（默认仍 2，流式可下调）。
- `llm/ccswitch-adapter.js`：
  - responses 用 `retries: 0`（命中 RST 要空等约 19s，重试同端点多半无效）；
  - 手动驱动 responses 迭代器，**只有还没吐出任何 chunk** 时才回落 chat，已输出则直接抛错（避免重复输出）；
  - 回落条件放宽到传输类错误：`ECONNRESET / EPIPE / ECONNABORTED / ETIMEDOUT / UND_ERR_SOCKET / socket hang up / other side closed`；
  - chat 用 `retries: 2`，回落失败时同时报告两条错误。

实测（v0.1.4）：42KB prompt 4 轮全成功（20.4s / 1.3s / 0.8s / 1.0s）——首轮命中 RST 后回落 chat 成功；chat 端点单独验证：纯文本 3/3（0.86–1.17s）、带工具 3/3（1.2–1.3s，工具参数正确）、长输出 2/2（2.5s）。
代价：命中 RST 的那轮约 20s（等 responses 超时），但不再以失败告终。
## 本地补丁：无限重试 + 重试提示（v0.1.5，2026-12-09）

v0.1.4 的「回落 chat」仍会失败（实测 42KB prompt 4 轮里有一轮连 chat 也被 RST，91.8s 后报错）。按用户要求改成：

- **不再放弃**：只要这次尝试还没吐出任何内容，就持续重试（responses ↔ chat 交替），上限 30 次 / 15 分钟；已吐出内容则如实报错（避免重复输出）。
- **重试可见**：每次重试都会在会话里插一条提示块，写明「连接被中断、正在第 N 次重试、已改用 chat 端点、本回合已等待 Xs」，并把后续内容的 index 整体后移，不会顶掉正式回答。
- 退避 1s→2s→3s→4s（封顶 4s）。
- 只有传输类错误（`ECONNRESET / EPIPE / ECONNABORTED / ETIMEDOUT / UND_ERR_SOCKET / ERR_SOCKET_CLOSED / EAI_AGAIN / server / socket hang up`）才重试；`client`/`endpoint-missing` 只允许第 1 次（用于换端点），其余 4xx 立即报错。

实测（v0.1.5）：42KB prompt 4 轮 **4/4 成功**；第 1 轮重试 1 次（20s 后成功）、第 2 轮重试 5 次（110s 后成功，期间插了 5 条提示）、第 3/4 轮未重试（1.2s / 1.7s）。单元校验：`shiftChunkIndex` 与 `isRetryableTransportError` 共 10 例全通过。
代价：代理端持续卡顿时，该回合会明显变慢（最长 15 分钟才放弃），但不会静默失败。

<!-- dsh-cc-switch-0.1.6:readme:changelog -->
## 本地补丁：Codex 专属拒绝的识别与自动回退（v0.1.6，2026-12-14）

上游网关有时会这样拒绝请求：HTTP 200，SSE 里塞一个 `response.failed` 帧，内容是
`{"error":{"message":"This account only allows Codex official clients","type":"forbidden_error"}}`。
实测：同样的请求体、同样的 key、同样的分钟，结果会在「放行」和「拒绝」之间整体翻转，
跟随的是请求落到哪个上游座位，**不是** payload 形状——所以改 payload 解决不了。

### 拒绝为什么一直漏掉

网关把拒绝写成一行**没有 `data:` 前缀**的裸行，还和下一个 `event:` 粘在一起：

```
:

{"error":{"message":"This account only allows Codex official clients",...}}event: response.failed
data: {"type":"response.failed",...}
```

原版 SSE 读取器只收 `data:` 行，这段被丢掉了；而真正收到的 `response.failed` 帧只说
"Upstream request failed"，不含拒绝措辞，于是被归类成普通 client 错误——拒绝从未被识别。
本补丁让裸行也作为帧参与解析，并在 `JSON.parse` **之前**先探测原始帧文本
（粘在一起的行会让 `JSON.parse` 抛错，落进 `catch { continue; }` 把拒绝静默吞掉）。

### 改动内容

- `protocol/openai.js`：新增 `markCodexOnly` / `isCodexOnlyError`，HTTP 错误路径与流内错误
  路径统一标记 `code = "codex-only"`、`status = 403`。
- `llm/fallback.js`（新增）：备用模型列表解析、重试次数钳制、容错读取 settings。
- `llm/ccswitch-adapter.js` / `llm/codex-adapter.js`：命中 `codex-only` 时，先按
  `codexOnlyRetries` 次重试**同一模型**（座位会轮换），再按 `fallbackModels` 顺序**换模型**
  继续本轮，每次都会插一条可见提示。
- `protocol/messages.js`：可选的规范 Responses content parts（`[{type:"input_text",text}]`），
  默认关闭——拒绝不是 payload 驱动的。
- `settings/namespace.js` + `index.js`：新增 `fallbackModels` / `codexOnlyRetries` /
  `canonicalResponses` 三个开关，接进 schema、RPC 白名单和状态快照。
- `protocol/tls12.js`：按 URL scheme 选择 http / https（原来写死 https，纯 http 网关不通）。

### 不伪装客户端

补丁**不会**伪造 `originator` / `User-Agent` / `session_id` 等任何请求头——与原版的
请求头逐字相同。恢复路径只改变「这一轮用哪个模型」，不改变「请求看起来像谁」。

### 新设置项

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| `fallbackModels` | `deepseek-v4.1-flash,deepseek-v4-pro,qwen3.8-max` | 备用模型顺序，逗号/分号/空格分隔 |
| `codexOnlyRetries` | `2` | 同模型重试次数（0–5） |
| `canonicalResponses` | `false` | 是否发送规范 content parts |

### 实测

- 用 2026-12-14 实抓的**真实字节**喂给解析器：补丁版识别为 `codex-only` / 403；
  未打补丁的对照版只看到 "Upstream request failed" / `client`——因果关系成立。
- 端到端假上游：永久被拒 → 自动换备用模型并跑完本轮；被拒两次后放行 → 同模型自动恢复。
  两场景全通过；未打补丁的对照版在同一场景失败（只重试 2 次即放弃）。
- 补丁脚本幂等：二次运行 `applied 0 / skipped 24`。
