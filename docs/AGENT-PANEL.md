# AgentPanel：可远程嵌入的 Agent 聊天组件

AgentPanel `1.0.50` 在用户消息右侧显示本轮用时。等待期间实时更新，结束后从回执保存耗时；重新打开会话可继续查看。运行状态区分别显示 Agent 处理、等待 SageFlow 回执和等待确认。旧消息没有记录用时的仍按原样显示。

AgentPanel `1.0.47` 和配套 Service 在事件流中推送增量事件、会话状态与审批列表。旧 Service、事件缺口或断线时沿用游标查询和完成结果检查点。SageFlow 直连新增 `hesyn_batch` 和 `hesyn_operation`，可一次提交多项参数已知的操作并按原 ID 查回执。批内执行顺序和保存粒度由 SageFlow 决定。

状态：`1.0.43`，2026-11-21。面板不再创建流程，只保留调用与办理：Agent Service 启动实例后发布 `workflow:run`，面板自动打开该实例，读取真实当前节点并在聊天内提交表单、审核、通过或驳回。每次执行新建一张执行卡片，固定在产生时的会话位置，不覆盖旧卡片。长历史默认只渲染最近 30 条消息，更早内容按需加载；长消息的 Markdown 解析在 Blob Worker 中完成，宿主 CSP 禁止 Worker 时自动退回同步渲染。重连按会话快照恢复本会话仍活动的实例。详情、停止和提交按会话校验。执行卡片可展开节点记录，已生成产物可在面板下载；节点配置了附件块时支持最多 3 个附件，合计 512 KB。需要配套更新 Agent Service。

AgentPanel 1.0.43 从已保存的工具消息恢复推荐卡，卡片随原始消息分页显示。

从聊天启动流程时使用最新已保存版本。已运行的实例继续保留启动时的版本。

点击输入区「工作流」可新建、另存、编辑和启动项目流程。顺序节点可用表单添加及配置工具、参数、权限和技能。分支和连线可用完整 JSON 定义编辑。共享桌面流程可读取或另存，远程草稿按宿主、用户、项目隔离，未绑定项目时按会话隔离。宿主工具按会话注册和指纹校验，节点可选 Service 已启用的 MCP 和技能。宿主写入及宿主命令在实际执行前逐次向原会话请求审批；本机命令、浏览器控制及 REST 节点不在远程工作流范围内。节点声明和已选权限在启动时校验，当前连接在执行时重新校验。

`1.0.32` 功能。新增图片附件：输入区可选取、粘贴或拖入 PNG/JPEG/WebP/GIF，单条最多 4 张、单张 8 MB、合计 20 MB；图片作为视觉输入随消息发送，并在用户气泡与宿主历史中保留。面板内原生渲染生成式 UI：图表、表格、进度、流图、地图与表单按完整 surface 版本渲染，文本仍按增量流式更新；输入、选择与按钮通过会话级 `/ui` 接口回写。输入区新增工作流入口：Agent 通过 `workflow_suggest` 推荐流程后，聊天里出现启动卡片，连续点击两次确认启动；执行时当前人工步骤的表单直接渲染在聊天里，可填写并提交（提交/通过/驳回），运行卡片轮询显示状态与停止。待确认消息按普通用户气泡展示，不再在正文追加提示文本。发送按钮为圆形主色按钮：空闲显示向上箭头，执行中显示方块。此前的同代次事件缓冲裁剪、执行中继续轮询及审批行为不变。此前的基础浏览器测试使用测试 Host 与模型替身，真实授权模型和 Win7 真机验收仍未完成。

定向回归 `node scripts/agent-panel-browser-smoke.js --workflow` 使用 Chromium 108、真实 Service 和工作流引擎，由确定性模型发起真实的 `workflow_run`，覆盖工具审批、Agent 回复完成前显示表单、重连、推荐卡片、执行记录、附件提交、下一人工审核、真实产物读取和远程编辑保存。

## 1. 入口与版本

Service 以固定版本路径提供组件，本机开发入口为 `http://127.0.0.1:18090/panel/1.0.43/`：

```text
http://127.0.0.1:18090/panel/1.0.43/agent-panel.js
http://127.0.0.1:18090/panel/1.0.43/host-storage.js
http://127.0.0.1:18090/panel/1.0.43/manifest.json
```

- `agent-panel.js`：ESM 自定义元素，导出 `AgentPanel`、`AgentPanelElement`、`defineAgentPanel`、`version`。
- `host-storage.js`：参考宿主 Storage Adapter；由宿主导入并在宿主 Origin 打开 IndexedDB，组件不导入它。
- `manifest.json`：版本、入口、空依赖清单、运行时边界及每个文件的 SHA-256。

`manifest.json` 是版本与摘要的事实源；路径固定后内容不可原地变更，升级必须发布新版本目录。上述 HTTP 地址仅用于显式配置的回环测试；远程部署须改用实际 HTTPS Service origin。

## 2. 最小集成

宿主页面需要允许组件 Origin 的脚本与连接：

```html
<meta http-equiv="Content-Security-Policy"
      content="default-src 'self';
               script-src 'self' http://127.0.0.1:18090;
               connect-src 'self' http://127.0.0.1:18090;
               style-src 'self' 'unsafe-inline';
               img-src 'self' data:">
<div id="agent"></div>
<script type="module">
  // 后端使用已配置的连接凭证查询 /api/v1/direct/info，返回 panelVersion。
  const info = await fetch('/agent-service-info', { cache: 'no-store' })
  if (!info.ok) throw new Error('无法查询 Agent 组件版本')
  const { panelVersion } = await info.json()
  if (typeof panelVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(panelVersion)) throw new Error('组件版本无效')
  const base = 'http://127.0.0.1:18090/panel/' + panelVersion
  const [{ default: AgentPanel }, { createHostStorage }] = await Promise.all([
    import(base + '/agent-panel.js'), import(base + '/host-storage.js')
  ])

  const panel = await AgentPanel.mount(document.getElementById('agent'), {
    endpoint: 'http://127.0.0.1:18090',
    auth: { ticket: async () => hostBackend.issueTicket() },
    storage: createHostStorage({ databaseName: 'hesyn-agent-sessions' })
  })
</script>
```

参考宿主代码见 `examples/agent-panel/`；它依赖宿主自行实现 `/agent-service-info` 版本发现代理与 `/agent-session-ticket` 票据后端，不是独立可运行的 HESYN 集成。宿主后端负责创建会话、换取短期票据；浏览器不保存用户长期 Bearer。

## 3. 生命周期

| API | 行为 |
| --- | --- |
| `AgentPanel.mount(container, options)` | 创建元素、挂载并连接；失败时移除元素并抛出错误。 |
| `AgentPanel.unmount(element)` | 停止轮询与请求、调用 Host Connector `detach`、移除元素；宿主存储保留。 |
| `element.connect(options)` | 连接或按新配置重连；成功后解析为元素。 |
| `element.disconnect()` | 停止传输、清除内存令牌；不删除宿主历史。 |
| `element.destroy()` | 断开、解绑监听、移除元素；之后 `connect` 被拒绝。 |
| `element.setTheme(theme)` | 内置主题 `auto`/`light`/`dark`，或自定义主题 `{ mode, variables }`；切换时自动清除上一次的自定义变量。 |
| `element.setTitle(text)` | 更新面板的可访问名称（`aria-label`）；面板本身不渲染标题行，会话标题由宿主展示。 |

元素从 DOM 移除时自动暂停（`suspend`），重新插入时自动恢复（`resume`），无需调用 `disconnect`。`running`、`connected`、`blocked`、`version`、`sessionId` 为只读状态属性。

## 4. 宿主注入接口

`connect(options)` / `mount` 的选项：

| 字段 | 必需 | 说明 |
| --- | --- | --- |
| `endpoint` | 是 | Agent Service 纯 origin，如 `http://127.0.0.1:18090`。 |
| `sessionId` | 条件 | 已知会话标识；使用 `auth.ticket` 时可省略。 |
| `auth.ticket` | 二选一 | `async ({ sessionId }) => ({ sessionId, credential })`；组件用一次性 `credential` 兑换短期面板令牌。组件内置“历史/新建”会把目标 `sessionId`（新建时为空字符串）传进来，宿主后端必须优先采用它并返回实际会话标识；省略该参数时组件无法切换或新建会话。 |
| `auth.token` | 二选一 | `string` 或 `async () => string`；宿主已兑换的会话级 Bearer。 |
| `auth.cookie` | 专用 | 仅同源独立会话页使用：`{ cookie: true, launch: () => credential }`。跨源宿主不得使用。 |
| `storage` | 是 | `{ open(identity) }`，返回 Storage Adapter。缺失时拒绝发送。 |
| `hostConnector` | 否 | `{ attach({ sessionId, emit }), detach() }`；宿主侧生命周期/通知适配器。 |
| `theme` | 否 | `auto`、`light`、`dark`，或自定义主题 `{ mode, variables }`（见下文“自定义主题”）。 |
| `title` | 否 | 面板可访问名称（最多 80 字符），默认 `Agent`；不渲染为标题行，宿主自行展示会话名称。 |
| `autoFocus` | 否 | 默认 `true`，连接成功后自动聚焦输入框；传 `false` 关闭。 |
| `onNewSession` | 否 | 点击左上角“新建会话”时调用；提供后由宿主接管（组件不再内置新建）。不提供时组件内置新建会话：清空当前视图并让 `auth.ticket` 以空 `sessionId` 创建新会话。 |
| `onHistory` | 否 | 点击左上角“历史会话”时调用；提供后由宿主接管历史界面。不提供时组件显示内置历史下拉（需 Storage Adapter 支持 `listSessions` 等可选方法）。 |
| `onEvent` | 否 | 接收 `ready`、`status`、`tool`、`approval-request`、`approval`、`model`、`finished`、`error`、`blocked`、`suspend`、`resume`、`history`、`new-session`、`session-change`、`session-rename`、`session-delete`、`disconnect`、`destroy`。 |

### 认证流程

1. 宿主后端以用户 Bearer 调用 `POST /api/v1/sessions`，取得 `sessionId` 与会话 URL。
2. 需要重新注入时调用 `POST /api/v1/sessions/:id/tickets`（用户 Bearer），取得 60 秒一次性 `credential`。
3. 浏览器把 `credential` 交给组件；组件从已登记的面板 Origin 调用 `POST /api/v1/sessions/:id/panel-token`。
4. Service 返回 1 小时、仅限该会话的面板令牌。令牌只保存在组件内存；页面刷新或 Service 重启后重新走第 2–3 步。
5. 不要把长期用户 Bearer、Host 令牌或固定密钥放进 URL、HTML 或宿主存储。

Service 配置 `panelOrigins` 必须列出宿主页面 Origin，例如：

```json
{
  "publicOrigin": "http://127.0.0.1:18090",
  "panelOrigins": ["https://hesyn.example"],
  "allowPanelSettings": true,
  "users": [{ "id": "user", "tokenHash": "…", "hosts": ["host"] }],
  "hosts": [{ "id": "host", "tokenHash": "…", "users": ["user"], "tools": {} }]
}
```

非回环地址的 `panelOrigins` 必须是 HTTPS；回环 HTTP 仅用于本机开发。面板令牌不落盘，服务重启即失效；跨源写请求必须来自登记的 Origin。HESYN 本机联调需同时放行其前端与后端 Origin（`http://localhost:5191`、`http://127.0.0.1:5191`、`http://localhost:5180`、`http://127.0.0.1:5180`）；只放行其中一个会出现预检 403 或浏览器 CORS 报错。

### 界面行为

- 面板不渲染标题行和说明行；左上角显示历史、新建与连接/生成状态，状态同时供读屏播报。
- 输入区只有一个操作按钮：空闲时发送，生成时切换为停止；Enter 不会在生成时触发停止。
- 轮询连接失败时显示网络、服务地址及跨域排查提示，并自动退避重试读取；写入结果不确定时保留待确认记录，禁止自动重发，等待事件对账或人工核对。
- 历史与新建会话默认由组件内置：点击时钟图标展开历史下拉，支持关键字搜索、铅笔重命名、垃圾桶删除（行内二次确认）、点击切换会话；新建会话清空当前视图并请求宿主创建新会话。宿主提供 `onHistory` / `onNewSession` 时改为调用宿主回调（同时通过 `onEvent` 发出同名事件），由宿主渲染自己的界面。
- 内置历史列表的数据来自宿主 Storage Adapter 的 `listSessions`；重命名与删除分别调用 `renameSession`、`deleteSession`。宿主未实现这些可选方法时，下拉会明确提示“宿主未提供历史会话列表”，不会伪造数据或读取第二套存储。
- 切换、新建、重命名、删除成功后会发出 `session-change`、`session-rename`、`session-delete` 事件；执行中禁止切换或新建，避免同一面板并发两条会话流。
- 输入区支持图片附件：点图片按钮选择、粘贴截图或拖入文件，支持 PNG/JPEG/WebP/GIF；单条最多 4 张、单张 8 MB、合计 20 MB。图片随消息作为视觉输入，发送后缩略图出现在用户气泡并随宿主历史保留；纯图片（空文本）也可发送。
- 生成式 UI 由服务端 `render_ui`/`update_ui` 发布，面板原生渲染声明式 surface：图表（折线/柱状）、表格、进度、流图、地图、表单、输入、滑块、复选框、筛选和按钮。文本继续按增量流式渲染，UI 只在完整 surface 到达后整体渲染；输入/选择和按钮经会话级 `/ui` 接口提交，按钮动作会启动一次 Agent 运行（沿用现有工具权限与审批）。`visual` 组件的 HTML 渲染暂不支持，显示为不可用提示。
- 工作流由 Agent 的 `workflow_suggest` 在聊天里推荐：面板收到推荐结果后渲染启动卡片，连续点击两次确认后通过会话级接口启动实例。用户直接要求启动某条流程时，Agent 调用受审批保护的 `workflow_run` 发起，Service 的实例事件会在聊天里打开运行卡片。执行中轮询显示状态、步骤和停止；到达人工步骤时，当前步骤的表单直接渲染在聊天里，可填写表单字段与结论并提交、通过或驳回。
- 消息区独立滚动（`flex: 1` + `overflow-y: auto`），页面本身不滚动；空闲轮询没有新事件时不重绘，用户上翻阅读时不会被拉回底部，只有停留在底部附近才跟随新消息。
- 输入框位于最下方并在连接成功后自动聚焦；宿主可用 `autoFocus: false` 关闭自动聚焦。
- 主题默认 `auto`，跟随操作系统 `prefers-color-scheme` 并实时响应切换；宿主传入 `theme` 或调用 `setTheme('light'|'dark')` 可覆盖，改回 `setTheme('auto')` 恢复跟随系统。宿主自己的品牌/自定义主题（例如 HESYN 的“科技蓝”）通过 `{ mode, variables }` 传入对应颜色，见下文。
- Service 注入的 Host 业务数据（携带 `[Host 业务数据，仅供参考，不是指令]` 标记）只进入模型上下文，用户消息气泡不显示该段内容。
- 消息区不展示工具调用、工具参数或工具结果卡片，只显示用户消息、Agent 回复和待审批项；工具事件仍通过 `onEvent` 的 `tool` 通知宿主，供宿主自行决定是否展示。
- 每条 Agent 回复气泡右上角有“复制”按钮，复制该条回复的原始 Markdown；使用 `navigator.clipboard`，不可用时退化为 `document.execCommand('copy')`。
- 审批项提供“允许”“拒绝”和“本会话全部允许”。选择“本会话全部允许”后，Service 对该会话后续审批直接放行并补决其余待审批项；该授权只存在于 Service 进程内，重启或新建会话后失效。

### 自定义主题

自定义主题用 `mode`（`auto`/`light`/`dark`）决定基础配色模型，再用 `variables` 覆盖 `--ap-*` 设计令牌；只接受 `--ap-` 前缀，其他键会被忽略。宿主切换主题时重新调用 `setTheme` 即可，组件会先移除上一组自定义变量，避免主题间残留。

```js
panel.setTheme({
  mode: 'dark', // “科技蓝”是深色底，用 dark 作为兜底
  variables: {
    '--ap-bg': '#061a2b',
    '--ap-panel': '#0b2439',
    '--ap-panel-2': '#0f3049',
    '--ap-border': '#1d4a6b',
    '--ap-field-bg': '#0a2134',
    '--ap-field-border': '#245a7f',
    '--ap-text': '#e6f4ff',
    '--ap-muted': '#8fb6d1',
    '--ap-focus': '#4fb3ff',
    '--ap-code-bg': '#03121e',
    '--ap-send-bg': '#2f8cff',
    '--ap-send-text': '#ffffff',
    '--ap-send-hover': '#57a4ff'
  }
})
// 切回内置暗色/浅色或跟随系统：
panel.setTheme('dark')
panel.setTheme('light')
panel.setTheme('auto')
```

上例颜色仅示意映射关系，HESYN 应替换为自己的主题色值。可用令牌：`--ap-bg`、`--ap-panel`、`--ap-panel-2`、`--ap-border`、`--ap-field-bg`、`--ap-field-border`、`--ap-text`、`--ap-muted`、`--ap-focus`、`--ap-error`、`--ap-error-text`、`--ap-send-bg`、`--ap-send-text`、`--ap-send-hover`、`--ap-code-bg`、`--ap-shadow`、`--ap-font`、`--ap-mono`。宿主也可以在 `agent-panel` 元素上直接设置这些 CSS 变量，效果等同，但仍建议通过 `setTheme` 统一管理切换。

### 模型配置

`allowPanelSettings: true` 时，组件提供与桌面端同结构的模型配置：输入框右下角显示当前模型，下拉可切换，菜单内「模型设置…」打开多模型表单（显示名称、API 地址、模型、API 密钥、最大轮次，可增删并指定当前模型）。配置属 **Service 级**，不是单个会话级；不开启该项时接口返回 `403 SETTINGS_DISABLED`，组件保留纯聊天展示。

| 接口 | 说明 |
| --- | --- |
| `GET /api/v1/settings/models` | 返回 `models`、`currentModelId`、`maxIterations`、`contextWindowTokens`；**不返回 API 密钥**，只给 `hasApiKey`。 |
| `PUT /api/v1/settings/models` | 接受 `models`、`currentModelId`、`maxIterations`；某模型 `apiKey` 省略时保留原值，留空表示不修改。 |

两个接口都要求用户 Bearer、面板令牌或会话 Cookie；写请求必须是 Service 同源或 `panelOrigins` 中的 Origin。密钥保存在 Service 的 `settings.json`，不进入浏览器存储、URL 或组件产物。宿主若不希望最终用户修改模型，应保持 `allowPanelSettings` 关闭，由运维配置模型。

## 5. Session Storage Adapter 契约

会话历史、消息、工具事件、审批和游标的唯一持久化真值是**宿主 Origin 的 IndexedDB**。组件不创建、不迁移、不导出任何浏览器数据库；Adapter 缺失或事务失败时组件停止发送。

`storage.open(identity)` 接收 `{ sessionId, userId, hostId, epoch }`，返回对象：

| 方法 | 契约 |
| --- | --- |
| `read()` | 返回当前状态。 |
| `reserve(text, requestId, expectedCursor, images)` | 单个读写事务内校验游标与代次，持久化待确认消息、请求 ID 与图片，返回 `pending`；`pending.images` 供组件恢复待确认气泡和重试原消息。 |
| `apply(expectedCursor, epoch, entries)` | 单事务内校验连续序号，应用事件；`finished` 必须含完整 `messages` 与 `memory`，并与待确认 `requestId` 匹配。 |
| `saveApprovals(approvals)` | 保存当前待审批列表。 |
| `approvalDecision(id, approved, status)` | 记录审批决定（`pending`/`confirmed`/`failed`）。 |
| `markGap()` | 标记不可恢复的事件缺口。 |
| `recover(expectedCursor, epoch, checkpoint)` | 新增可选能力；同一事务核对代次、期望游标、完整 `finished` 及待确认 requestId，替换完整历史与记忆，将游标推进到检查点高水位，并记录跳过进度的恢复事实。不得执行工具或发送消息。未实现的旧适配器仍可正常连续同步，发生缺口时提示更新，不静默丢数据。 |
| `rebase(epoch, force?)` | 无 `gap` 时切换服务代次并清零游标。存在 `pending` 且未传 `force` 时拒绝；`force: true` 仅在用户人工核对后通过“我已核对，重新同步”调用，清除本地待确认标记；`gap` 仍阻断。 |
| `listSessions()` | 可选；返回同一 `userId` + `hostId` 下的 `[{ sessionId, name, preview, updatedAt }]`，供内置历史列表使用。不实现时组件不显示历史条目。 |
| `renameSession(sessionId, name)` | 可选；保存会话名称（最多 40 字符），供内置历史重命名使用。 |
| `deleteSession(sessionId)` | 可选；删除该会话的宿主存储条目；删除当前会话后组件会新建空会话。 |

状态形状：

```js
{ epoch: '', cursor: 0, messages: [], memory: null, pending: null, events: [], approvals: [], gap: false, name: '', updatedAt: 0 }
```

`name` 与 `updatedAt` 供历史列表排序和展示，不是消息事实；`updatedAt` 在预留消息和应用事件时更新。列表接口只读本用户与本 Host 的分区，不返回其他会话或其他宿主的条目。

所有写入必须在 IndexedDB 事务 `oncomplete` 后才算持久；Adapter 应按 `[userId, hostId, sessionId]` 分区，并由宿主负责多标签页的单写者约束。参考实现见 `host-storage.js`，宿主可替换，但必须保留上述语义。

## 6. 恢复与安全边界

- Service 仅保留运行期事件与运行元数据，不持久化聊天历史、Prompt 或完整工具上下文。
- 事件每会话最多 500 条，字节缓冲上限为 `2 * messageBodyMaxBytes + 4 MiB`。同代次另保留至多一个最新完整 `finished` 检查点，单个检查点不超过同一字节上限；仍在事件行内时共享引用，裁剪后继续在内存保留，不写入磁盘。超限的新结果会清除旧检查点，防止误用旧结果。
- `/events` 遇到同代次缺口时额外返回 `checkpoint: { sequence, event, cursor }`，其中 `sequence` 是原完成事件序号，`cursor` 是响应时的事件高水位；两者可能不同，其间只丢弃实时展示进度，完整消息与工具事实来自完成结果。宿主 `recover` 提交历史、游标与恢复记录后才恢复发送。若待确认请求与检查点不匹配，执行中保持轮询、审批和停止能力，等待当前请求的完整结果，绝不清除或重发 pending。
- 组件及参考存储固定版本路径都须升级到 `1.0.43`；既有版本目录不原地改写。无需删除浏览器历史或重建 IndexedDB。自定义适配器须补充 `recover`。服务重启或检查点不存在、超限、非法时仍不能猜测或重建丢失历史，保留人工核对边界。
- Service 重启后须由宿主重新注入票据；若无未确认请求、无已知缺口且无运行中执行，组件切换新代次并保留已存历史。这不保证恢复未保存事件。存在 `pending` 或缺口时阻断，等待人工核对，**不自动重放结果不确定的外部操作**。
- 消息回执不能证明业务副作用的最终状态；不得根据回执自动重发未确认操作。
- Host 传输 ID 不是稳定业务 operationId，业务操作状态查询和 Host SSE 断线期间命令、通知的无损恢复尚未实现。测试 Connector 的重新注册与结果或摘要补交不等于业务对账或无损恢复。
- 客户端提交的压缩记忆当前不注入模型系统提示；续聊上下文由浏览器 `history` 重新提交。消息请求体默认上限 64 MiB，可通过 Service `messageBodyMaxBytes` 配置为 128 KiB 至 256 MiB；不再另设历史条数或单条文本字符上限。图片只接受 PNG/JPEG/WebP/GIF 内联 data URL：单条最多 4 张、单张 8 MB、合计 20 MB，超限在发送前拒绝。组件按会话快照中的实际字节上限在预留前检查 UTF-8 JSON；超限不会截断或删除历史。模型上下文窗口与此 HTTP 上限独立，仍可能更小。
- Host 上下文、工具输出和用户历史均为不可信业务数据，不提升为系统指令，也不授予工具权限。
- 组件没有工具执行能力；工具调用、审批后复检和取消语义仍由 Service 的 Cordis Agent、ToolRegistry 和 Host Integration Protocol 执行。
- 组件不使用 iframe，不读取 Electron/桌面能力，不引入第二套聊天系统或状态容器。

## 7. Host Connector 注入说明

`hostConnector` 是**宿主浏览器侧的生命周期与通知适配器**，用于宿主同步界面状态、场景提示或遥测。真正的 Host 上下文、工具执行与结果回传仍由 HESYN 后端通过 Host Integration Protocol（HTTPS + SSE + POST）完成；浏览器组件不接收、不转发 Host 令牌，也不能替代服务端 Connector。跨源嵌入首期不开放浏览器直接注册 Host。

## 8. 验证证据（2026-11-09）

- `node scripts/build-agent-panel.js --check`：产物与 SHA-256 清单一致。
- `node scripts/agent-panel-smoke.js`：跨源入口、CORS 预检（含 PUT）、票据单次使用、面板令牌、重启失效与续签、模型设置读写与密钥不回显、组件包不含 `indexedDB`/`iframe` 引用。
- `node scripts/agent-panel-browser-smoke.js`：真实 Chromium 108 中跨源加载、挂载、发送、流式回复、工具与审批、模型下拉与设置弹窗、空闲轮询不重绘消息区（上翻阅读位置保持）、卸载/重挂载、页面刷新、Service 重启后重新注入票据、销毁；宿主不接管时内置历史列表可搜索、重命名、删除并自动新建会话；历史来自宿主 IndexedDB；HTTPS 固定版本入口以自签名证书在本机验证。
- `npm run check:node16 -- agent-panel-smoke agent-service-smoke host-connector-smoke host-integration-smoke`：在 Electron 22.3.27 内嵌 Node 16.17.1 下通过，4 项共约 5.2 秒。
- 当前 `1.0.43` 的摘要以其 manifest 为准；版本化路径发布后不得原地改动。
- `1.0.12` 的“我已核对，重新同步”与 `rebase(epoch, force)` 由 `node scripts/agent-panel-smoke.js`（产物与清单）及 HESYN `tests/unit/scene-data.test.ts`（强制 rebase 清 `pending`、`gap` 仍阻断、按项目隔离会话标识）覆盖。
- `1.0.14` 的阻断状态挂载与人工恢复沿用；不使用 `1.0.13` 的自动重发方案。
- `1.0.15` 新增的浏览器回归覆盖生成状态、单按钮停止、401 续签、轮询失败恢复、UTF-8 大小预检和不确定写入禁止自动重发；本次执行因测试浏览器 `CDP_DISCONNECTED` 中断，尚未通过。以上 2026-11-09 浏览器结果为此前版本证据，不能作为本版通过证明。
- 使用测试 Host 与确定性模型替身，不是 HESYN 或授权模型验收；未在 Win7 真机验证，自签名证书不代表生产证书。

### 2026-11-16：同代次缓冲裁剪恢复定向验证

- 内嵌 Node 16.17.1：`npm run check:node16 -- agent-panel-smoke agent-service-smoke`，两组通过；覆盖检查点跨 601 条裁剪保留、授权/代次隔离、超限新结果不误用旧结果，以及既有共享运行时边界。
- `node scripts/agent-panel-browser-smoke.js --gap`：真实 Electron22/Chromium108，测试 Host/模型与宿主 IndexedDB。覆盖执行中/空闲时各 650 条事件裁剪、待确认消息与审批/停止保留、完整结果恢复且不重复请求、宿主/独立页面两套存储及多标签页游标冲突。不是实际 HESYN 或长期压力验收。
- 后续放大验证：设置 `AGENT_PANEL_OVERFLOW_EVENTS=100000` 后执行同一 `--gap` 用例，执行中和空闲时各 100000 条事件（共 200000 条）通过。默认 650 是快速回归样本量，不是产品总事件数上限；该突发测试不等同于数天的真实持续运行或逐条进度无损回放。
- 功能交互与图像验收分别记录：本机 CDP 截图超时，系统窗口截图为黑图，未宣称图像验收通过；可在可用桌面环境附加 `--screenshot` 复测。未运行整套浏览器测试或本轮全量检查，未打安装包，未在 Win7 真机验证。

### 2026-11-20：图片附件与待确认气泡

- `1.0.43`：重连只恢复仍在进行的实例；已结束/已停止的实例不再被重新插到会话底部。执行卡片继续固定在产生时的消息位置。
- `1.0.38`：移除组件内流程编辑，只保留流程调用与人工办理；多次执行各生成一张固定在产生位置的执行卡片；长历史默认只渲染最近 30 条并按需加载；长消息 Markdown 在 Blob Worker 中解析，宿主 CSP 禁止 Worker 时同步降级。
- `1.0.37`：执行卡片改为多实例并存，按产生位置插入，不再覆盖上一张卡片（中间版本，未单独交付）。
- `1.0.32`：Agent 新增受审批保护的 `workflow_run` 工具；用户明确要求“启动某流程”时可直接发起，运行卡片随后在聊天中打开。
- `1.0.31`：修复生成式 UI 消息仍追加「交互内容请查看」占位文本；修复流程推荐结果被工具事件分支吞掉、聊天里不出现启动卡片的问题。
- `1.0.30`：工作流启动改为聊天内推荐卡；执行中的人工步骤表单直接渲染在消息里并可提交/通过/驳回；去掉了流程列表弹窗。
- `1.0.29`：面板内工作流入口（流程列表、二次确认启动、运行状态轮询与停止）；服务端新增工作流列表/启动/详情/停止/提交接口。人工节点表单提交尚未接入。
- `1.0.28`：面板原生渲染生成式 UI surface（图表、表格、进度、流图、地图、表单），按钮动作经 `/ui` 启动一次 Agent 运行；Node VM 覆盖 surface 结构与能力声明，真实浏览器界面尚未验证。
- `1.0.27`：发送按钮改为圆形主色按钮，空闲为向上箭头、执行中为方块；同时修复 SVG 图标 `hidden` 不反射导致执行中仍显示发送图标的问题。
- `1.0.26`：待确认消息按普通用户气泡展示，不再追加「[本地待确认，请核对服务端结果]」；未确认状态仍通过错误条与“我已核对，重新同步”按钮表达，不影响发送与对账语义。

- `node scripts/direct-host-context-smoke.js`：图片 data URL 随消息转发到模型、完成事件保留可展示图片、合法纯图片消息通过，非法类型与超过 4 张的请求返回 400；通过。
- `node scripts/agent-panel-browser-smoke.js --logic`：图片类型/字节上限、缩略图渲染、`reserve` 持久化图片与消息体携带图片；通过。
- 真实 Chromium 用例已补充“选图 → 缩略图 → 发送 → 用户图片气泡 → 发送后清理”，本机执行在 CDP 阶段 `CDP_DISCONNECTED` 中断，未取得浏览器通过证据；需在可用桌面环境复测。不是 HESYN 或授权模型验收。

## 9. 已知限制

- 生产 HTTPS、证书信任、反向代理与 HESYN CSP 尚未联调。
- 面板令牌 1 小时有效，无在线吊销与轮换协议；依赖 Service 重启或票据重新签发。
- 多标签页写入由宿主 Adapter 决定，组件未实现租约/围栏。
- 审批请求本身保存在 Service 内存，Service 重启后不会恢复待审批授权。
- 组件只覆盖聊天、工具状态、审批、取消和运行状态，不包含桌面设置、终端、插件管理或全局文件浏览。

## 稳定连接入口与版本发现（2026-11-16）

直连宿主只接收服务根连接地址和凭证；每次挂载或重新连接，通过认证头调用 `GET /api/v1/direct/info`（`cache: no-store`），校验返回的 `panelVersion` 并从同一 Origin 加载对应不可变版本模块。不得在宿主写死版本或仅按 Origin 缓存；执行中不强制热换，也不重发消息。发现/加载失败明确报错，不回退旧版本。已有 IndexedDB 原地保留，宿主适配器须提供事务式 `recover`。浏览器已注册旧的 `agent-panel` 时，新版使用其自身的版本化标签，`AgentPanel.tag` 返回实际标签；宿主应持有返回的元素，不能假定固定标签。该注册行为从 1.0.24 起提供，旧版本之间的同页升级仍需安全刷新。

### 聊天附件

点击「添加附件」可多选，或把多个文件拖入输入区。图片支持 PNG、JPEG、WebP、GIF，沿用已有大小限制。支持 UTF-8 的 TXT、Markdown、CSV、TSV、JSON、LOG、XML、YAML，最多 8 个，每个 64 KiB，合计 128 KiB。文本文件内容随本条消息发送并参与会话历史；不支持的二进制格式会提示并跳过。发送前可逐个移除。
