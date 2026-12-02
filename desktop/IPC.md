# 桌面客户端 IPC 契约

主进程持有本地控制台的 `origin` 与 `token`，渲染进程永远拿不到它们。渲染进程只能通过
`window.bridge.invoke(channel, payload)` 请求数据，通道与参数由主进程校验。

## 返回信封

```json
{ "ok": true, "data": {} }
{ "ok": false, "error": { "code": "OFFLINE", "message": "无法连接本机服务", "retryable": true } }
```

错误码：

| code | 含义 | 是否可重试 |
| --- | --- | --- |
| `SESSION_LOST` | 服务端返回 401，令牌失效或服务重启 | 是（主进程会重建服务） |
| `ORIGIN_REJECTED` | 服务端返回 403，来源校验失败 | 否 |
| `NOT_FOUND` | 宿主、运行记录或注册项不存在 | 否 |
| `CONFLICT` | 配置版本冲突 | 是（重新拉取后重试） |
| `TIMEOUT` | 请求超过 8 秒 | 是 |
| `OFFLINE` | 连不上本地服务 | 是 |
| `INVALID` | 渲染层参数不合法 | 否 |
| `OPERATION_FAILED` | 其他服务端错误 | 视情况 |

`message` 只透传服务端返回的中文说明，不包含 token、堆栈或本地路径。

## 通道

| 通道 | 参数 | 返回 |
| --- | --- | --- |
| `hosts` | 无 | `{ hosts: Host[] }` |
| `dashboard` | `{ hostId }` | `Dashboard` |
| `run` | `{ hostId, runId }` | `Run` |
| `run-cancel` | `{ hostId, runId }` | `{ id, status, supported, requested, requestedAt? }` |
| `probe` | `{ hostId, adapterId }` | `{ ok, latencyMs, errorKind }` |
| `reward` | `{ hostId, platform, action }` | `{ rewards }` |
| `console` | 无 | `null`（在系统浏览器打开网页控制台） |
| `hide` | 无 | `null` |
| `quit` | 无 | `null` |

首版不提供 `settings` 写入；修改顺序与模型引导到网页控制台。

## 校验

- `hostId`：必须出现在最近一次 `hosts` 结果里。
- `adapterId`：`^[a-z0-9][a-z0-9._-]{0,63}$`。
- `runId`：`^[a-z0-9][a-z0-9_-]{1,119}$`。
- `platform`：`workbuddy`、`trae`、`qoder` 之一（与 `src/rewards.mjs` 的 `REWARD_IDS` 一致）。
- `action`：`confirm`、`clear`、`open` 之一。
- 请求体上限 96KB；未知通道直接拒绝。

## 事件（主进程 → 渲染进程）

| 事件 | 载荷 |
| --- | --- |
| `connection` | `{ state: "ok" \| "offline" \| "reconnecting", since }` |

## 视图类型

`Host`：`{ id, label, host, bridgeHome, sharedWith? }`

`Dashboard`：

```text
{
  revision: string,
  settings: { routing: { read: string[], write: string[] }, models: Record<string, { read: string[], write: string[] }>, lowQuotaStages: boolean },
  adapters: Array<{ id, label, installed, disabled, auth, ready, cooldown: { kind, until } | null, lastError: { kind } | null, transport, capabilities, permissions, source }>,
  runs: RunSummary[],
  recommendations: { read: unknown, write: unknown },
  rewards: { items: Array<{ id, label, appName, confirmed, ... }>, ... },
  reminder: { ... }
}
```

`RunSummary`：服务端 dashboard 中 `runs` 数组的元素（不含 `attempts`）。

打开运行详情时，每三秒刷新活动中的记录。只有详情的 `attempts` 可以带 `candidateReport` 正文。停止请求由同一主控确认，`requested` 表示请求已记录，实际结果从 `run` 的 `stopState` 读取。

## 刷新约定

面板可见时每 15 秒拉一次 `dashboard`；隐藏即停；同一时刻只允许一个进行中的请求；
失败按 2/4/8/30 秒退避，连续 3 次失败后显示离线状态。
