# DSH 模型请求监控插件技术方案

## 1. 文档信息

| 项目 | 内容 |
| --- | --- |
| 插件名称 | dsh-model-request-monitor |
| 当前版本 | 0.4.2 |
| 最近核对日期 | 2026-12-01 |
| 运行环境 | DeepSeek Harness（DSH）桌面版或 Web profile |
| 主要运行时 | Node.js >=22.13.0、SQLite、React；DSH >=0.2.2-rc.5 <0.3.0 |
| 数据存储 | 当前 profile 下的 model-request-monitor/requests.sqlite |
| 目标 | 观察模型 HTTP 请求、工具发起的外部请求、接口耗时和会话步骤 |

本文描述当前代码已经实现的方案，作为 GitHub 仓库中的设计、维护和扩展依据。文档中的行为以源码为准，重点文件包括 index.js、capture.js、privacy.js、policy.js、tools.js、async-store.js、store.js、projection.js 和 client.js。

## 2. 背景与目标

DSH 的模型调用和工具调用分布在多个运行链路中：

1. 模型适配器通常通过全局 fetch 发起 HTTP/SSE 请求。
2. web_fetch 等工具通过 DSH 的工具事件访问外部接口。
3. bash 工具可能在子进程中执行 curl，这类流量不会经过插件进程中的 Fetch 包装器。
4. DSH 自带的会话轨迹能够解释轮次、步骤和工具调用，但缺少统一的 HTTP 请求视图。

插件把这些信息汇聚到一个 profile 级 SQLite 数据库，并在 DSH 中提供两个视角：

- **会话视图**：从当前会话进入，只显示当前会话的模型请求和会话步骤。
- **profile 汇总视图**：从侧边栏进入，显示当前 profile 内所有会话的请求汇总。

两种视角共享同一套数据和查询服务，避免前端分别实现统计逻辑。

## 3. 非目标与边界

当前方案不修改 DSH 的模型适配器，不代理系统网络，也不尝试拦截任意子进程的全部网络流量。能否采集取决于请求是否出现在以下链路之一：

- 插件捕获范围内的全局 Fetch；
- DSH session/event 中的 web_fetch 工具调用；
- DSH session/event 中可识别的 bash + curl 命令。

工具事件提供工具参数和返回文本。web_fetch 的请求头和响应头缺失时，详情保留空列表；curl 请求头可从 -H 参数提取。工具输出作为工具响应预览，数据准确度取决于工具返回内容。

## 4. 总体架构

```mermaid
flowchart LR
    A[DSH agent/request] --> B[llm/stream]
    B --> C[Fetch capture]
    C --> P[统一脱敏及缓存策略]
    P --> W[存储 Worker]
    W --> D[(SQLite)]

    E[session/event: tool/call] --> F[工具解析器]
    F --> G[等待对应 tool/result]
    G --> P

    H[modelRequestMonitor/query] <--> W
    H --> I[会话视图]
    H --> J[侧边栏 profile 汇总]
    H --> K[请求详情]
```

插件由 Host 端和 Client 端组成：

- Host 端由 index.js 注册 Cordis 插件、安装采集器、接收 DSH 事件、提供 Typert RPC。
- capture.js 负责模型调用链路中的 Fetch 观测、SSE 终止识别和正文预览。
- policy.js 与 privacy.js 对所有来源统一执行入库脱敏、缓存开关和正文限长。
- tools.js 解析 web_fetch 参数及常见 curl 命令。
- async-store.js 通过消息序号及 Promise 封装专用存储 Worker，按接收顺序执行写入和查询。
- store.js 在 Worker 内负责 SQLite 初始化、迁移、写入、分页、聚合和清理，隔离同步 SQLite 操作对 Host 事件循环的影响。
- projection.js 将 DSH 会话历史事件投影为“轮次 / 步骤 / 尝试”。
- Client 端由 client.js 注册会话视图、侧边栏入口和 React 页面。

## 5. Host 端生命周期

### 5.1 插件注册

index.js 导出：

```js
export const name = 'model-request-monitor'
export const inject = ['llm', 'sessions', 'typert']
```

cordis.patch.yml 将插件插入 DSH bundle。安装时，DSH 根据 package.json 中的 dsh.bundle.patch 和 dsh.client.inject 加载 Host 与 Client 部分。

采集入口、查询入口和卸载回调在首次 await 之前同步注册。Worker 初始化及保留期限清理完成后，按等待顺序写入缓冲记录。初始化期间最多等待 1000 条记录，超出后通过 captureErrors 和日志报告。查询等待同一就绪 Promise。

卸载先设置 disposed 并还原 Fetch、清理定时器，再等待初始化结束关闭存储。初始化完成时再次检查 disposed，关闭迟到的 Worker。初始化失败保留经过脱敏及限长的错误原因。

### 5.2 profile 存储路径

插件通过当前模块路径推导 profile 目录：

- 正常安装在 .dsh/profiles/<profile>/node_modules/... 时，数据库目录为 .dsh/profiles/<profile>/model-request-monitor/requests.sqlite。
- 无法识别 profile 路径时，回退到 $DSH_HOME/model-request-monitor/requests.sqlite；未设置 DSH_HOME 时使用 ~/.dsh/model-request-monitor。

目录权限按 0700 创建，SQLite 文件按 0600 创建。数据库开启 WAL、busy_timeout 和正常同步模式，以降低读取统计时对写入链路的影响。

### 5.3 失败降级

采集和存储初始化错误通过 captureErrors 累计，首次错误输出警告，原因先脱敏再限制到 1024 个字符。模型和工具调用继续运行。

requests 查询中的 capturing 当前取值为 Boolean(store)，表示存储初始化是否成功。Fetch 采集器安装失败时，工具采集和查询仍可能可用，因此该字段的判读需要结合 captureErrors。存储初始化失败时，列表返回空数据，详情返回 null，清理返回零计数。已运行的 Worker 中发生查询错误时，对应 RPC 返回错误。

### 5.4 Worker 队列与资源边界

存储初始化期间的缓冲上限为 1000 条记录，按记录条数计量。正文在进入等待前已按当时配置执行脱敏和限长，整体缓冲内存仍随单条记录大小变化。

Worker 就绪后，写入、列表、详情和清理通过消息序号关联 Promise，在 Worker 中串行执行。Worker 错误或异常退出会拒绝尚未完成的请求。当前消息队列尚无显式容量限制，SQL 执行也没有查询取消机制。大范围聚合或清理会延迟队列中后续操作，容量规划需同时考虑数据库规模、请求速率和正文上限。

## 6. 模型 HTTP 请求采集

### 6.1 采集范围

插件在 agent/request 中记录当前 turn、step，并在 llm/stream 中通过 capture.run() 建立异步上下文：

```js
capture.run({
  sessionId,
  provider,
  model,
  turn,
  step,
  attempt,
}, next)
```

采集器使用 AsyncLocalStorage 仅在当前模型调用上下文内启用包装后的 globalThis.fetch。因此：

- DSH 其他无关 Fetch 不会进入模型请求列表；
- 并发模型调用可以通过各自的异步上下文区分；
- 请求会携带 sessionId、provider、model、turn、step、attempt。

### 6.2 请求观测

对每个 Fetch 请求，插件记录 HTTP 方法、主机和路径、查询参数、请求头、请求体预览、响应头、响应体或 SSE 事件、HTTP 状态、首字节耗时、完整响应耗时以及传输错误或取消原因。

Fetch 采用响应副本读取正文，模型适配器读取原始响应。非 SSE 响应达到预览预算后停止读取并取消副本分支，降低 tee 快分支持续推动慢分支积压的风险。关闭缓存时，非 SSE 副本不读取正文。

停止预览后，通过 Undici diagnostics_channel 的完成或错误事件完成观测，完整传输结束时记录真实 RT。自定义 Fetch 无底层观测且预览已提前结束时，duration_ms 留空，HTTP 2xx 的 outcome 为 unknown。读取到完整响应或 SSE 终止事件仍可计算 RT。

### 6.3 流式响应和 RT

对于 SSE：

1. 首包时间优先取 Undici 观测到的第一个非空正文块时间，缺少该观测时使用副本读取时间；
2. 正常 EOF、[DONE]、message_stop 或 response.completed 等协议终止事件可完成一次请求；
3. DSH 在收到终止事件后主动关闭读取器时，插件仍可将请求判定为完成；
4. 取消、连接错误或不完整断流不计入完整 RT 平均值。

协议终止识别独立于正文预览和缓存开关。读取流时持续解析 event 行与 data.type，记录终止时间和 protocolOutcome。即使结束事件出现在预览上限之后，也可完成判定。HTTP 状态保留原值，HTTP 200 搭配 response.failed 或 response.incomplete 时 outcome 为 failed。

检测器每行保留最多 64 KiB 前缀，支持跨数据块的结束事件及 CRLF。超长 data 行中位于前缀以外的 type 字段存在识别边界，event 行或行首 type 可被识别。

接口平均 RT 使用 duration_ms 非空的记录计算，平均首包使用 first_byte_ms 非空的记录计算。measurement_kind 将 HTTP 实测与工具总耗时分成不同分组。

## 7. 工具请求采集

### 7.1 事件关联

插件监听全局 session/event：

- tool/call：解析工具名和 JSON 参数，保存待完成调用；
- tool/result：通过 message.toolCallId 关联待完成调用，同时兼容旧字段 source.callId。

关联 key 是 `<session.id>\0<callId>`。待完成关联最多 1000 个，超过时移除最早加入的关联；每分钟清理已等待超过 1 小时的调用。工具结果携带调用时保存的工具名，兼容结果事件缺少 name 的情况。

### 7.2 web_fetch

DSH 的知乎热榜调用实际使用：

```json
{"url":"https://api.zhihu.com/topstory/hot-list?period=hour"}
```

插件对 web_fetch 记录：

- 方法：当前按 GET 处理；
- host、path、URL 参数；
- 工具原始参数，放入请求体详情；
- tool/result.meta.statusCode；
- tool/result.meta.url；
- 工具结果中的文本内容，放入响应体详情；
- 从 tool/call 到 tool/result 的耗时。

结果文本通常包含 DSH 的包装文字以及外部响应正文。仅在两个正文开关同时开启时，参数和结果文本才经统一脱敏、限长后保存。

### 7.3 bash + curl

对于 bash 参数中的命令，插件识别命令文本中的 curl，支持：

- -X / --request；
- -H / --header；
- -d、--data、--data-raw、--data-binary、--data-urlencode、--json；
- URL 查询参数；
- GET/POST/HEAD 方法推断、引号内分隔符、长参数等号和常见短参数附值。

每个 curl 生成独立 requestIndex，多个请求共享工具总耗时及工具返回文本。单次 HTTP 的实际耗时、状态及响应头需要底层遥测才能提供。没有工具状态元数据时，HTTP 状态码留空。

工具结果带有状态码时，200–399 且 isError 未标记为 true 的记录归为 success，其余归为 failed。缺少状态码时，isError 为 true 的记录归为 failed，其余归为 unknown。turn、step 缺失时保存 null。

开启工具正文缓存时保存可识别的内联正文；@file 仅标记省略。入库命令由脱敏后的 URL、方法、请求头和正文重建。解析器只解析文本，复杂 shell 变量展开、命令替换、重定向和 curl 参数的全部语义存在支持边界。

上述参数支持指参数文本识别。例如 --data-urlencode 保存识别出的参数值，--json 用于识别正文及方法，两者的编码转换和隐式请求头行为仍取决于实际 curl 执行。

## 8. 数据模型与 SQLite

核心表为 requests：

| 字段 | 含义 |
| --- | --- |
| id | 自增记录 ID，同时用于分页稳定排序 |
| started_at | 请求或工具调用开始时间，毫秒时间戳 |
| session_id | DSH 会话 ID，可为空 |
| provider / model | 模型提供方和模型名 |
| turn / step / attempt | DSH 轮次、步骤和尝试次数 |
| method | HTTP 方法 |
| origin | host，可包含端口 |
| path | URL 路径 |
| status | HTTP 状态码，工具请求可能为空 |
| outcome | success、failed、cancelled 或 unknown |
| duration_ms | 完整响应或工具调用耗时 |
| first_byte_ms | 首包耗时 |
| source | model_fetch、web_fetch 或 bash_curl |
| measurement_kind | http 实测或 tool 工具耗时 |
| protocol_outcome | SSE 终止事件结果，可为空 |
| tool_call_id / request_index | 工具调用 ID 及调用内的请求序号 |
| details | JSON 详情，包含 URL、headers、body、SSE 等 |

索引：

```sql
CREATE INDEX requests_time
  ON requests (started_at DESC, id DESC);

CREATE INDEX requests_session_time
  ON requests (session_id, started_at DESC, id DESC);
```

### 8.1 详情与摘要分离

列表查询只返回摘要字段，不返回 details，以降低页面刷新和 RPC 传输成本。用户展开某条记录时，前端再调用：

```text
modelRequestMonitor/query
{ "mode": "detail", "id": <request id> }
```

Host 从 SQLite 读取详情 JSON，并与摘要字段合并返回。

### 8.2 时间范围

支持近 1 分钟、近 5 分钟、近 10 分钟、近 1 小时、近 3 小时和全部时间。查询将 until 固定在当前时间或分页首次查询时的时间点，向后翻页时沿用该 until，避免新请求进入列表导致分页漂移。

until 固定查询的时间上界。后续完成并入库的旧请求、保留期限清理和手动删除仍可改变同一时间范围内的数据。

### 8.3 分页

每页 50 条，使用 (started_at, id) 作为复合游标：

```sql
AND (started_at, id) < (?, ?)
ORDER BY started_at DESC, id DESC
LIMIT 51
```

多取一条用于判断是否存在下一页，再将多余记录移除。接口统计不受当前页影响，始终按完整时间范围聚合。

### 8.4 重放去重与兼容迁移

启动时检查并补齐缺失字段。旧工具记录按 session_id、tool_call_id 分区及 id 顺序补齐 request_index，保留历史记录。工具数据通过部分唯一索引约束 `(session_id, tool_call_id, request_index)`，重复写入使用 ON CONFLICT DO NOTHING。同一次调用中的相同 URL 可因请求序号不同分别保存。

接口聚合按 method、origin、path、measurement_kind 分组，返回请求量最多的 100 个分组，并以 endpointsTruncated 告知前端。独立 totals 查询覆盖完整范围，单条请求列表支持持续分页。同步扫描在 Worker 内执行，数据库规模仍会影响查询完成时间。

数据库通过 monitor_migrations 记录一次性迁移。0.4.2 首次打开时移除已有记录的 shellCommand，保留其余正文和元数据，后续重启保留新生成的脱敏命令。该操作清理当前逻辑记录，外部备份中的旧数据需要独立管理。

### 8.5 指标语义

页面中的“轮次 / 步骤 / 尝试”直接来自 DSH 和执行链路的层级关系：

- **轮次（turn）**：一次用户输入触发的 Agent turn。
- **步骤（step）**：轮次内部的一次规划、模型请求或工具处理阶段。
- **尝试（attempt）**：同一轮次、同一步骤内的模型请求序号；重试会增加尝试次数。

工具请求可能没有完整的 turn/step/attempt 关系，页面会显示为“—”。接口统计指标如下：

| 指标 | 当前计算口径 |
| --- | --- |
| 请求数 | 时间窗和 session/profile scope 内的记录总数 |
| 失败数 | outcome = failed 的记录数 |
| 取消数 | outcome = cancelled 的记录数 |
| 重试数 | attempt > 1 的记录数 |
| 平均 RT | 所有 duration_ms 非空记录的算术平均值 |
| RT 样本 | duration_ms 非空记录数 |
| 平均首包 | 所有 first_byte_ms 非空记录的算术平均值 |

Fetch 请求的 RT 从发出请求开始，到完整响应或协议终止事件结束。工具请求的 RT 是整个工具调用的耗时，可能包含子进程启动、结果包装和其他处理时间，不能等同于其中单个 HTTP 请求的网络耗时。接口表按 measurement_kind 分组，并以 HTTP 和「工具耗时」标记。

HTTP 状态、outcome 和 RT 分别存储。SSE 的 response.failed 或 response.incomplete 可同时具有 HTTP 200、failed 结果和有效的终止耗时，该耗时会计入平均 RT。缺少完整观测且 duration_ms 为空的记录保留请求计数，并从 RT 样本中排除。

## 9. 会话步骤投影

projection.js 将 DSH 的历史事件归并为尝试记录，兼容不同版本的轨迹形态：

- step/start、request/context 等传统事件；
- compact assistant attempt；
- finish stop/error；
- assistant message；
- turn end；
- 取消、失败、重试和恢复。

投影结果包括 turn、step、attempt、provider/model、HTTP 状态、outcome、步骤耗时和错误码。

历史会话优先使用当前 live session 的事件；不存在时依次尝试 sessionQuery.observeSession 和 sessionPersistence.inspect。

## 10. RPC 查询接口

Host 通过 Typert 注册 modelRequestMonitor/query。请求有四种模式。

### requests

```json
{
  "mode": "requests",
  "minutes": 60,
  "sessionId": "session-..."
}
```

sessionId 为 null 表示 profile 汇总；非空 session id 表示单会话。

首次请求可省略 until 和 before。继续翻页时沿用响应的 until，并将响应的 next 游标作为 before 传回。minutes 为 0 表示全部时间。

### history

```json
{
  "mode": "history",
  "minutes": 60,
  "sessionId": "session-..."
}
```

会话步骤必须指定 session id。

### detail

```json
{ "mode": "detail", "id": 104 }
```

### purge

```json
{ "mode": "purge", "beforeMs": 1730000000000, "bodiesOnly": true }
```

清理 started_at 早于 beforeMs 的记录。bodiesOnly 为 true 时清空请求体、响应体及 shellCommand，否则删除整条记录。返回 deleted / updated 计数。

查询字段由 Zod schema 校验。

## 11. Client UI 设计

### 11.1 会话视图

在 conversation.view 注册“模型请求”：

- 默认打开 HTTP 请求；
- 可切换会话步骤；
- 当前会话固定使用注入的 sessionId；
- 不再显示“当前 profile / 当前会话”下拉；
- 请求列表支持详情展开；
- 会话步骤支持时间范围和分页。

### 11.2 侧边栏 profile 汇总

在 sidebar.panellist 注册“模型请求汇总”，同时注册 main 页面。该页面调用 sessionId: null，因此统计整个当前 profile：

- profile 内所有会话的请求；
- 接口维度请求数、失败数、取消数、重试数；
- 平均 RT、平均首包和完整详情；
- 时间窗口和分页。

侧边栏入口的作用是提供全局观察视角，避免把 profile 级统计选项混入某个会话的上下文。

### 11.3 页面状态与刷新

Client 根据 navigator.language 在中文和英文文案之间选择。页面使用 React state 管理当前模式、时间范围、当前分页游标、已展开的详情行、加载和错误状态。

实时 HTTP 列表每 5 秒刷新；历史模式和分页页面不自动刷新。

### 11.4 正文缓存配置

正文缓存通过插件的 Host 配置 schema 暴露到 DSH 插件配置页。默认值是关闭正文缓存、关闭工具正文缓存、正文上限 256 KiB、保留 7 天。

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| cacheBodies | false | 是否保存模型 Fetch 的请求体和响应体 |
| cacheToolBodies | false | 是否保存工具参数、可识别的内联正文和工具返回文本，需同时开启 cacheBodies |
| bodyLimitBytes | 262144 | 单段正文上限，范围 1 KiB–4 MiB |
| retentionDays | 7 | 启动及每小时清理早于该期限的记录；0 表示不自动清理 |

关闭正文缓存时，列表、状态、URL、headers（经过统一脱敏）、耗时和接口聚合仍然保留，正文字段写成空的 body preview。工具原始命令和工具返回文本也不会保存。

index.js 导出的 Config 字段标记为 volatile，Host 从 .get() 读取当前值。Client 配置卡片使用 npm 包名 dsh-model-request-monitor 注册，ConfigForms 控制器使用 Host 命名空间 model-request-monitor。页面订阅 getSnapshot / subscribe，经 set(field, value) 自动保存并反馈结果，whileServed 管理配置入口生命周期。

Fetch 在请求开始时读取配置，确定正文读取预算及缓存策略。提交记录时，统一入库层再次读取当前配置并执行脱敏和限长，因此在提交前关闭缓存可以移除已采集的正文。请求开始后再开启缓存，已跳过的正文无法补采。工具结果在处理和提交时读取当前策略。

已有数据通过「清理已缓存正文」按钮调用 purge RPC 清理。保留期限在启动清理及每小时清理时读取，修改后的值在下一次清理生效。

## 12. 脱敏与数据安全

所有来源在写库前经过 policy.js 与 privacy.js，处理：

- Authorization、Cookie、API key、token、secret、password、signature 等字段；
- Bearer / Basic 凭据；
- 常见 sk-、ghp_、github_pat_ 等令牌形态；
- URL 查询参数中的敏感 key；
- JSON 请求体和 SSE JSON 数据。

正文默认关闭，开启后默认上限为 256 KiB，可配置 1 KiB–4 MiB。采集读取预算使用配置值。完整 JSON 使用结构化脱敏。截断 JSON 先识别完整 token，丢弃未完成字符串，为缺失值补 null 并闭合容器，再通过 JSON.parse 和字段脱敏。嵌套恢复深度上限为 100，无法恢复时标记 omitted。预览中的 null 可能是恢复占位值，truncated 提示内容不完整；文本预览截断同样标记 truncated。凭据替换覆盖 URL、查询参数、请求头、响应头、JSON、表单、SSE、错误文本和重建的 curl 命令。

请求头和响应头在统一入库层执行 cleanHeaders，采集层仅提取头列表。关闭正文缓存时跳过请求体读取及正文预览保留，SSE 结束判定继续工作。脱敏依赖字段名称及令牌模式，用户自定义敏感字段和自由文本仍有识别边界。

脱敏并不等于不落盘。业务正文仍可能保存在 profile 本地 SQLite 中，因此数据库需要按敏感数据进行备份、清理和访问权限管理。

## 13. 打包、安装与升级

项目使用 npm pack 生成离线安装包。当前包名为 dsh-model-request-monitor-0.4.2.tgz。

macOS 桌面版安装：

```sh
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" \
  plugin --profile desktop add \
  "/absolute/path/dsh-model-request-monitor-0.4.2.tgz"
```

安装后需要完全退出并重启 DSH，使 Host bundle、Client bundle 和侧边栏注册重新加载。

包内文件包括 index.js、capture.js、privacy.js、policy.js、tools.js、async-store.js、store.js、projection.js、client.js、cordis.patch.yml、package.json、README.md 和本技术方案。@deepseek-ai/schemastery 和 zod 是运行依赖。

测试文件保留在源码仓库，通过 npm test 执行。package.json 的 files 白名单控制安装包内容，发布前需同步核对技术方案、版本号和实际打包文件。

## 14. 测试策略

当前使用 Node.js 内置测试运行器，执行 npm test。覆盖范围包括：

1. legacy finish 事件、失败和重试；
2. compact event 和取消；
3. 超过 100 条记录的历史分页；
4. SQLite 多 session、聚合、详情和重开数据库；
5. Fetch 请求捕获、响应流透传和脱敏；
6. SSE 终止事件后 adapter abort 仍能完成 RT。

回归测试另覆盖 URL 查询保留、工具脱敏、curl 引号与正文、表单及不完整 JSON、动态配置、正文上限、预览上限之后的 SSE 结束、协议失败、跨块终止事件、工具重放、数据库迁移、完整统计与接口展示上限、Worker 顺序及清理、Host 事件到查询链路，以及 Client 配置注册、保存和清理 RPC。

补充测试逐一覆盖嵌套 JSON 的所有字符截断位置、大 JSON 双向预览、非 SSE 预读上限、真实本地 HTTP 的 Undici 耗时、启动前缓冲、初始化期间卸载及一次性旧命令迁移。当前共 27 个测试。

Client 测试使用模拟 React/DSH 服务的 VM 环境。桌面配置页交互和实际模型调用由安装包使用者验证。

## 15. 已知限制与后续演进

当前限制：

- web_fetch 事件没有真实请求头和响应头；
- web_fetch 响应体是工具返回文本，可能包含 DSH 包装提示；
- bash + curl 的 HTTP 状态和响应头依赖工具元数据，正文预览来自共享的工具返回文本；
- curl 请求 RT 是整个工具调用耗时，不等同于单个网络请求的精确 RT；
- 进程重启前尚未完成的工具调用不会恢复为已完成记录；
- 数据库按 profile 存储，跨 profile 不做汇总；
- 依赖 DSH 的 slot、session/event、llm/stream 和 Typert API，运行时升级可能需要适配。

建议演进：

1. 如果 DSH 暴露 web_fetch 的 request/response headers，直接扩展工具事件映射。
2. 如果 DSH 提供统一的 tool network telemetry，将工具请求改为使用真实网络事件。
3. 扩展复杂 curl 参数和 shell 结构的解析覆盖。
4. 对更大规模数据库优化聚合查询和消息队列积压处理。
5. 在 profile 汇总页增加按 session、provider、model 和 host 的筛选。
6. 增加导出脱敏后的 JSON/CSV 能力。
7. 将 Client 文案抽离为独立 locale 文件，减少内嵌 bundle 体积。

## 16. 维护注意事项

- 修改 Host 查询 schema 时，同时修改 Client 查询参数和测试。
- 修改 details JSON 结构时，保持旧记录可读，必要时提供兼容读取。
- 不要把 details 加入列表查询，避免正文导致页面和 RPC 变慢。
- 修改 session 关联逻辑时必须保留 session.id + callId 复合 key。
- 修改脱敏规则时要补充正向和反向测试，防止凭据进入 SQLite。
- 生成发布包前确认版本号、README 安装命令和 tarball 文件名一致。
- 运行 git diff --check，并只暂存本次任务涉及的文件。
