# Agent Service 与 Host Integration Protocol（建设中）

## Windows 同机自动连接

桌面 Agent 随启动开启回环 Agent Service。SageFlow 桌面版通过当前用户会话的 Windows 命名管道发现服务端口和临时凭证，并按服务返回的版本与摘要加载 AgentPanel。Agent 自动接入 HESYN 的项目 MCP 和窗口 MCP，能力中心以一张 HESYN 卡片展示地址、状态和工具。连接项随进程维护，无需复制地址或在设置里填入密钥。独立网络部署沿用原有配置。

## HESYN 本机联调（开发用途，含写入）

固定航点工作流示例可通过 `node examples/hesyn-path-workflow.cjs <测试实体ID> <宿主ID>` 生成 JSON 草稿。宿主 ID 默认 `host`，用于匹配会话可见的 `host__<宿主ID>__hesyn_call`。将草稿提交给已绑定 HESYN 测试场景的工作流草稿入口。人工预览列出三处虚构航点，确认后调用 `animation.preset.add`，再通过 `animation.get` 回读该实体的动画轨道。宿主的工具审批仍生效。示例只处理当前工作台的路径动画，独立航路数据与求解器留待后续接入。

`service/hesyn-development.js` 在回环地址启动独立 Service 和 HESYN 桥接，默认端口分别为 18090、18100；`HESYN_ORIGIN` 默认 `http://127.0.0.1:5180`。桥接通过既有 HostConnector 注册只读工具 `get_context`、`list_equipment`、`get_selected_entity`、`entity_list`、`hesyn_capabilities`，写入工具 `entity_create`、`entity_update`、`entity_delete`，以及通用能力入口 `hesyn_call`（`command`）。写工具在服务会话中强制人工审批；执行经 HESYN Capability Registry 落到其业务服务，桥接本身不复制业务校验或持久化。能力发现与执行走 SSE 下行 + `/tool-result` HTTP 上行，HESYN 侧通过内部 Host Adapter 模块调用正式协议，不使用页面全局对象作为接口。结果回传区分业务提交（`committed`、`entityId`、`entityRevision`、`receipt`）与渲染观察（`renderStatus`），写入以 Host 命令 ID 作为稳定 operationId 实现重试幂等。本机桥接一次只允许一个活跃工作台；面板会话与该工作台绑定，关闭、过期或被其他工作台接管后，旧会话不能读取或操作新工作台。桌面版“服务 → 连接地址”的按键直连模式不经过此桥接，支持多个面板同时在线，见下文“direct 浏览器上下文”。面板不接触 Host 或用户长期令牌。令牌每次启动随机生成、只存在进程内；Service 和 Host 各自使用 `HESYN_AGENT_HOME` 下独立目录。

Host 重新注册工具时，Service 会同步刷新该 Host 下所有已存在会话的工具表；下一条消息即可看到新工具，无需新建会话。若面板仍显示旧状态，刷新页面或重新打开面板即可。

面板审批卡提供「本会话全部允许」：批准当前请求并为该会话建立内存级全量授权，后续同一会话的工具调用不再逐个弹审批。授权在 Service 重启或会话结束后失效，审计记录 `approval.granted`。服务会话中的非只读工具仍受此审批闸口约束；该选项不改变工具白名单。

消息按宿主生成的 `requestId` 去重，回执不能替代业务操作状态查询。存在未确认操作时必须先人工核对，不自动重发。

2026-11-10 长会话请求修复：原 128 KiB 消息体限制会在超限时直接断连接，导致 `ERR_EMPTY_RESPONSE` / `Failed to fetch`。消息接口默认改为 64 MiB，`messageBodyMaxBytes` 可配置 128 KiB–256 MiB，实际值随会话快照返回；去掉独立的历史条数和文本字符数限制，不静默裁剪历史。Host 工具结果回传接口单独允许 8 MiB（包含 Base64 和 JSON 开销），用于场景截图等产物。其余使用默认解析器的接口仍保持 128 KiB；超限正常返回 JSON 413 与 CORS 响应头。已有事件缓冲字节预算同步为消息限额的两倍加 4 MiB，仍保留 500 事件的运行期边界。模型上下文窗口限制独立存在。

HESYN 编辑流程通过 Service 自有系统提示注入现有 Agent：先列实体/参数及动画/参数计划并等待明确确认；确认后依次完成实体部署与参数修改、动画编辑与参数修改及回读。保持现有工具审批，不新增 Agent Loop、业务 Store 或自动重放。该流程是模型行为策略，不是额外的事务执行器；系统提示范围和内容已有测试，真实授权模型完整遵循仍需验收。

项目隔离：本机桥接将会话与 `sceneId` 持久绑定到 Host 数据目录的 `session-scenes.json`（仅路由元数据，不含聊天）。取票支持 `projectId` 并与当前上下文核对，工具执行也再次核对会话项目；切换项目时中止旧项目待回传调用。无法确定归属的旧会话不自动迁入当前项目。`scripts/hesyn-bridge-smoke.js` 覆盖同一浏览器从 A 切至 B 后旧凭证读取被拒、跨项目续票被拒，以及返回 A 后正常使用。

2026-11-10 修复 Service 发送前误访问桌面知识库：`AgentPool.run` 对 `serviceBinding` 会话不调用桌面 `knowledge.sessionContext`，保持其显式工作区和 Host 权限边界；桌面会话仍按原逻辑查询知识库。故障注入让该方法固定抛出 `KNOWLEDGE_DB: attempt to write a readonly database`，Service smoke 在 Node 24/16 下均通过且断言访问次数为 0，面板浏览器测试也通过。预览沿用原数据目录重启，未删除数据库或改写其权限；真实授权模型回复仍未作为此次测试证据。

2026-11-10 修复异常终止事件：Host 上下文失败或 Agent 执行抛错时，`finished` 同样包含 `messages` 和 `memory`。Agent 已存在时在清理前保留其内存历史；尚未创建 Agent 时保留客户端历史及本次用户消息，并追加明确的失败说明。该事件只说明本轮执行停止，不声称业务写入已回滚或成功。服务回归和真实面板浏览器故障注入均通过（测试 Host、确定性模型，非授权模型验收）。

先执行 `node scripts/build-agent-panel.js`，指定一个**独立测试数据目录**并启动：

```powershell
$env:HESYN_AGENT_HOME = 'C:\agent-hesyn-test-data'
node service/hesyn-development.js
```

HESYN 侧以相同 Origin 启动开发服务器。端口被占用时，在启动服务前设置 `HESYN_SERVICE_PORT`、`HESYN_BRIDGE_PORT`，并分别在 HESYN 启动前设置 `VITE_AGENT_SERVICE_ORIGIN`、`HESYN_AGENT_BRIDGE_ORIGIN`。模型须在隔离 Service 中自行配置；此启动器不内置模型或密钥。

这是本机 Web 开发桥，不是生产部署或桌面交付：工作台状态（场景、装备、选中对象）变化时才推送新快照，不按固定周期轮询；读取上下文时刷新 `observedAt`。SSE 长连接断开时立即清空快照、解除会话绑定并让未回传的能力调用失败，后续读取直接失败，不会继续使用旧数据。场景切换与快照送达之间仍有延迟。装备只包含标识、名称、类别、显隐和版本，不传自定义属性。源校验与本机隔离不能阻止本机其他进程伪造请求；不得用于敏感数据或多用户生产环境。无离线事件补发，Service 重启后须重新取得票据。仅使用显式授权的测试数据。`node scripts/hesyn-bridge-smoke.js` 和 `scripts/hesyn-integration-fixture.js` 分别用于边界与浏览器联调；后者默认使用确定性模型，可显式使用已有模型配置在隔离测试项目中验证真实调用。

2026-11-09 验证：现代 Windows 的真实 HESYN 测试项目、Agent Service 与确定性模型替身完成两个只读工具调用和一次 `entity_create` 写入闭环（审批 → 创建 → 装备列表回读 → 结果回传），浏览器 E2E 分别 11.7 s 和 5.0 s 通过；桥接定向测试在 Electron 内嵌 Node 16.17.1 通过。真实授权模型驱动的写入联调、桌面联调、生产安全、Win7 实机和完整 `npm run check` 仍未验证。

本文描述首期目标契约，不代表功能已经实现或验收通过。Agent Service 属于本项目，复用现有 Cordis Runtime、AgentPool、agentLoop、Session Repository、ToolRegistry、权限和消息展示能力。HESYN 是独立的 Host 实现，不承载 Agent 会话状态或执行循环。

字段级现状、请求响应样例与待双方确认事项见 [Host Integration Protocol v1 开发草案](HOST-INTEGRATION-PROTOCOL.md)。独立 Service 的会话历史迁移至浏览器 IndexedDB；当前实现和未验证的恢复边界见该草案中的“客户端会话历史”章节。可嵌入宿主页面的聊天组件见 [AgentPanel](AGENT-PANEL.md)，宿主通过 `GET /api/v1/direct/info` 的 `panelVersion` 发现版本化入口。该地址仅用于显式启用的回环 HTTP 测试；远程部署需要 HTTPS。

## 协议边界

清单回执送入模型前，在临时视图中将逐项重复的全局观察合并为末次观察；每项业务结果、回执、目标和未开始列表保持完整。浏览器聊天和 `history_read` 仍保留原始消息。若后续还需要按预算整理，嵌套 `result` 内的 ID、版本与保存标志继续保留。该整理沿用已有自动压缩开关，不新增条数、字符或操作限制。

清单编译默认使用一次 execute，只有当前模型一次输出确实容纳不了时才 stage；不按对象类别或业务阶段人为增加模型轮次，最后一片直接 execute。`host.plan.staged` 和 `host.plan.compiled` 记录新增/累计动作数及参数字节数，`message.model.result.toolCallCount` 记录模型实际产生的工具数，便于区分生成清单、RPC 和业务执行时间。

有序清单在确认前按已声明输出字段归一引用，兼容唯一的大小写差异，例如 `trackID → trackId`；精确匹配优先，歧义和不存在的字段不猜测。`capabilityCatalog.resultFields` 提供真实返回字段，减少重复发现请求。宿主严格等待每项业务与必要的页面就绪处理完成，再启动下一项。执行阶段不回到模型逐项调度。

逐项遥测包括序号、总数、operationId、开始/完成、引用纠正，以及引用解析、等待就绪、业务执行和后处理耗时。实时进度沿既有上下文事件通道合批上报，完整终态随回执记录审计，补齐较快执行时未实时显示的项目；这部分遥测不再塞入模型上下文。模型请求次数、首响应和耗时复用既有 telemetry collector，不记录提示词或参数正文。相关审计为 `host.plan.progress`、`host.plan.receipts`、`host.plan.reference.corrected` 与 `message.model.*`。

Host Integration Protocol v1 是 Service 与 Host 之间的业务协议，首期使用 Host 主动发起的 HTTPS、SSE 和 POST：Host 注册并保持 SSE 接收指令，使用 POST 回传上下文、工具执行结果和心跳；Host 不开放本地业务监听端口。Host 工具的上下文、输入和结果是不可信业务数据，不得提升为系统指令。MCP 是独立的标准工具接入协议，不能把此传输称为 MCP。WSS 不属于首期实现，后续另行评估。

### 局域网访问（默认）

桌面启动的 Service 默认监听 `0.0.0.0`，并按私有 IPv4（优先 `192.168.*`，其次 `10.*`、`172.16–31.*`）生成连接地址；设置页只显示一个「连接地址」，本机和其他设备都用它连接。没有可用局域网地址时回退 `http://127.0.0.1:<端口>`。

该模式下私有 IPv4 允许明文 HTTP（配置项 `allowInsecureLan`，由桌面启动器自动写入），公网地址仍强制 HTTPS。连接密钥随每个请求明文传输，只应在可信局域网使用；HESYN 页面若为 HTTPS，浏览器会拦截对 `http://` 服务地址的请求。Windows 防火墙需放行该端口；VPN/虚拟网卡不参与自动选择，多网卡时优先 `192.168.*`。

### direct 浏览器上下文

direct 浏览器宿主与标准 Node HostConnector 使用不同的上下文适配：前者通过已认证的 `POST /api/v1/direct/context` 按 `clientId` 上报快照，消息直接使用该面板的最新快照；后者继续通过 `context.get` RPC 取值。不得要求 direct 浏览器额外实现 Node 宿主的上下文回包。

完整能力契约可在首次连接时通过 `capabilityDefinitions` 同步（沿用宿主结果协议大小），服务端按连接缓存并与后续 `capabilities` 索引合并。切页仅更新目标与就绪状态，不会丢失参数定义。同项目内的已认证新代次在调用前更新；成功的单项、批量或清单导航回执允许本轮切换项目，其他跨项目及旧连接目标仍拒绝。L2/L3 的整份方案等待用户确认期间不设置固定倒计时；断线、取消和宿主目标改变仍会终止。浏览器回报 `approvalMs`、`executionMs`，避免将用户阅读方案的时间计入执行耗时。

模型收到完整 `capabilityCatalog` 与 `routeKinds`，`planWriteCapabilities` 是所有登记的可写项；可在完整清单中声明导航之后才生效的能力，实时直接调用仍按当前路由可用项判断。方案校验复用本轮已展示的完整正文，不要求每个工具调用重发模板。`hesyn_plan(action=stage)` 用同一 planId 准备分片，不请求确认、不发宿主操作；最后 `action=execute` 合并全清单，在消息区显示一次确认卡片。确认后下发绑定该 planId 的批准标识，宿主仅对这份固定参数清单跳过地图弹窗。不同清单不得借用已获批准的计划，已提交后本轮不再拆出新计划反复询问。

方案已展示或已确认时，下一次模型请求改用简短执行说明，不再注入完整规划模板。执行阶段的正文先判定再展示：重复方案随工具调用一起返回时只保留实际调用，纯重复正文使用既有纠偏机制；重复内容不写入历史。清单仍在准备或模型要求输入「继续」就收尾时，使用既有纠偏重试自动推进；仍无法推进时在同一会话显示「继续执行／停止本次任务」选择卡，点击继续不扩大原授权范围，停止不提交尚未执行的动作。跨轮「继续」从同项目原始回执派生续接信息，只用于核对已完成项，不授予新写入权限。新项目方案明确包含对象部署时，不能只提交建项目和导航充当整单确认。定向浏览器用例覆盖一份方案、一次整单确认、重复正文过滤和跨轮继续；模型为可控测试服务，真实模型行为仍需用户验收。

`request_user_choice` 提供通用选择卡片，使用同一审批通道等待点击后返回已核实的 choiceId，拒绝伪造选项。确认和选择不会生成额外用户文本消息；取消任务释放等待。完整方案确认不受会话全权授权自动跳过。Node16 定向测试覆盖正文复用、分片合并、一次确认、无效选项与旧通道隔离；实际浏览器使用非军事标记演示验证跨页 11 项操作及保存回读，不截图。

聊天面板显式开启文字选择，隔离宿主 `user-select:none`；消息区使用原生滚动条，支持鼠标点击轨道、拖动滑块与键盘滚动，移除原来不接收鼠标事件的浮动指示条。聊天重绘保留可见消息锚点，长 Markdown 的异步排版完成后恢复同一阅读位置；主动发送跟随最新消息。Worker 不可用时完成待处理文本的回退渲染，不遗留空气泡。定向验证：`scripts/agent-panel-browser-smoke.js --scroll`（真实浏览器，不截图）；`scripts/check-node16.js direct-host-context-smoke` 覆盖分级、方案约束、上下文恢复及契约缓存。

同一个 Agent 服务允许多个 HESYN 页面/面板同时在线。每个面板用自己的 `clientId` 保持一条 `/api/v1/direct/stream` 连接和一份快照；`POST /api/v1/direct/context` 要求该 `clientId` 已有活动连接，否则返回 `409 HOST_NOT_ACTIVE`。`/api/v1/direct/info` 的 `clients` 给出当前连接数，`online` 表示至少有一个面板在线。会话在创建或续票（`POST /api/v1/direct/session`）时绑定该 `clientId` 和项目，工具调用、工具事件只发给所属面板；某个面板断开只影响它自己的上下文和会话，其他面板继续工作。

`/api/v1/direct/session` 可用请求体 `clientId`、请求头 `x-agent-client` 或查询参数 `clientId` 指明发起面板；宿主若只发送自己的窗口标识（`x-client-id`、`x-window-id` 或请求体 `windowId`），只有能对上已连接面板时才采用。未提供时先按请求项目匹配在线面板；无法唯一匹配时绑定**刚刚上报上下文**的面板——宿主在创建会话前会刷新本页上下文（HESYN 的 `refreshHost`），因此每个页面取票时都会落到自己的窗口，不再返回 `HOST_CLIENT_AMBIGUOUS`；完全没有上下文时才退回最近建立的连接。多窗口需要绝对精确时，宿主仍应在 `/api/v1/direct/session` 携带 `clientId`。会话创建后绑定该面板，消息阶段按绑定面板取上下文；续票时由持票面板接管该会话；工具结果只能由收到该调用的面板回传，其他面板代答返回 `409 HOST_RESULT_UNKNOWN`。

快照缺失返回 `HOST_CONTEXT_UNAVAILABLE`；会话已绑定项目时，快照的 `sceneId` 必须与绑定项目一致，否则返回 `HOST_SESSION_PROJECT_MISMATCH`。两种情况均在模型/工具执行前失败，不使用空上下文、不复用其他面板或其他连接的快照。某个面板断线只清除它自己的上下文；它的会话须重新上报后才能继续，其他面板不受影响。标准工具权限、审批与结果不确定性规则不变。

全局会话新建或续票时，要求指定窗口已连接并上报本次连接的上下文，否则返回 `409 HOST_CONTEXT_UNAVAILABLE`。空闲会话在发票前准备 Worker，同一窗口恢复正在执行的会话时沿用原 Worker。重连后快照尚未恢复时，消息入口在接收前返回 `412 HOST_CONTEXT_UNAVAILABLE`，请求可以在同步后重新发送。

## SageFlow 会话扩展

SageFlow Agent 使用执行回执和必要的状态回读核对结果。已移除 `scene_capture`，直连、批量、计划和 HTTP 能力网关均拒绝旧截图操作 `scene.capture`。用户上传的图片按原方式处理。

SageFlow 直连聊天在每次模型请求前按当前模型配置估算上下文，计入工具 Schema 和输出预留。达到压缩阈值（默认八成）时，将更早的对话整理为任务进度卡，保留最近三轮及当前轮的对话原文。进度卡包括目标、约束、进展、下一步及带原文行号的关键报错。本轮新增的大工具结果同样参与检查，必要时只在发给模型的视图中整理为摘要，保留对象 ID、名称、版本、分页元数据和关键错误，标明原始消息位置。

Agent 可通过 `history_read` 在同一会话中按编号和行号回查完整原文。明确的上下文错误，以及带有“engine rejected”和“prompt fits the context”的引擎拒绝，在请求确实能缩小时重试当前模型步骤。相同错误仍存在且无法进一步缩小时保留实际失败信息。重试期间已完成的工具调用不重放，完整原始回执和会话历史继续保留。审计中的 `message.context_compressed` 记录压缩范围、数量和估算节省量，`message.context_rejected` 记录被拒绝请求的估算输入、配置窗口、输出预留和重试决策，不记录正文。

自动恢复期间显示“正在整理上下文，随后继续执行”。确实无法继续时，聊天说明进度已保留及任务尚未完成，原始引擎诊断保存在审计中。主入口按级别加载：L1 使用即时操作说明，L2 使用对象编辑与可升级的场景策划说明，L3 使用完整场景模板；共同的能力核对、整单确认和压缩后续做规则统一维护。

按名称打开项目或查看单个项目描述使用 SageFlow 返回的完整目录，匹配唯一名称后执行。无匹配或有重名时直接提示。模型可使用上下文中已经同步的项目能力参数。逐轮审计事件 `message.timing` 记录总耗时、分流、Agent 处理、宿主和工具等待、Agent 面板的审批等待。宿主回执若提供确认和执行耗时，分别记录在 `hostApprovalMs` 和 `hostExecutionMs`，两项都已包含在 `hostMs` 内。审计不记录消息正文。

明确的返回主页、切换当前项目模块、首页按序号（包括最后一个）或唯一名称打开项目，直接发出导航指令并在收到回执后结束。序号按首页当前可见列表计算。模型处理多步请求时，导航成功后向同一个宿主窗口读取一次新目标，核对回执路由、项目及代次，后续命令使用已核对的目标。验证失败时仍保留原绑定并在工具回执中标明上下文未同步。

全局会话使用内置 `01-app-builtin/sageflow-work-entry` 作为统一入口。简单指令由入口直接派发项目列表或首页按序号导航。一般操作把主 Skill 和当前模式交给模型，按宿主现有授权执行。明确提出工作流或有依赖的多步请求进入复杂流程，复用现有流程工具与确认机制。Agent 在启动时加载主 Skill，缺失时明确报错。

默认只提供这一项 Skill。可在 Agent Service 的 `config.json` 通过 `skillIds` 追加授权项，填写完整技能 ID，保存后重启服务。空列表保留主入口，已停用的额外 Skill 不对会话开放。

简单指令通过 `hesyn_call` 下发能力 ID、操作 ID 和参数。支持清单的窗口使用 `hesyn_plan` 组织一般操作和复杂流程，独立批量操作也可用 `hesyn_batch`。所有当前页面可用的宿主能力按实时目录接入，包括对象编辑、动画、图层、相机和目录操作。完整参数合同按 capabilityId 查询，页面切换后重新核实可用状态。

清单优先使用 `steps:[{key?,use,params,note?}]`：`use` 引用真实能力或前端动画面板共享的 `actionCatalog` 动作 ID；`params` 保留业务选择，`{from:"步骤key",field?:"准确结果路径"}` 引用前序业务结果。纯编译器生成按本次请求隔离、重试稳定的操作 ID，按真实结果 Schema 关联实体/轨道 ID 和版本依赖，需要时插入只读版本查询，并在动画修改末尾安排一次保存。这些步骤全部包含在用户确认的最终清单内。旧 `operations` 格式继续兼容，不与 `steps` 混填。新建运动使用已有平移/路径等动作，底层 `entity.position` 不能包装成“关键帧位移”；缺少真实动作、参数或引用字段时在派发前报出具体缺项。

长会话中的历史整单回执在每次请求前投影去重，近期用户与助手原文、完整原始回执仍保留；不等到上下文接近满额才携带重复场景快照。模型因 `finish_reason=length` 截断普通正文时保留片段并自动从断点补全，不把截断当完成，不让用户输入继续。跨片段的完整方案合并校验，不要求重印全部表格。仅截断的工具参数仍不执行。模型审计增加请求上下文的纯数值估算、完成原因和规范化 token 用量，区分服务端生成慢与本地执行慢；不修改用户模型和输出上限。

准备阶段按 L2/L3 随本轮上下文提供 `planningContracts`（常用能力的真实参数和返回 Schema），避免逐项查询相同合同；完整能力目录和其他能力的按需查询继续保留，L1 不注入额外规划合同。引用解析只识别独立且符合引用形状的 `{from:"别名",field?:"字段"}` 对象，`params.from` 起点坐标及合同声明的业务 `from` 字段原样保留。联合参数合同先按 `kind` 选择真实分支，再按步骤集中报告本段所有参数问题；失败段不暂存、不执行，已暂存段保持，不以删动作或删起点绕过错误。

整单回执与原清单顺序、操作 ID、能力 ID 完全匹配且全部成功时，运行时通过已注册的 `render_ui` 生成并保存结果卡，省去最终模型总结请求；客户端不支持卡片或 UI 插件不可用时显示简短文字。保存状态只来自真实保存回执。部分成功、失败、未知结果或仍有用户追补要求时继续原核对流程，不假报整单完成。

清单按顺序列出全部原子动作，每项包含 `operationId`、`capabilityId`、`summary` 和 `input`；独立 batch 仍以 100 项为边界。前序依赖通过 `{"$ref":"操作ID","path":["字段"]}` 指向实际成功回执的业务结果，例如项目 ID 使用 `["id"]`。额外的 `result` 外层仅在没有同名业务字段时兼容，真实业务字段优先。提交确认前检查引用格式、先后顺序和已声明的输出字段；无输出 Schema 的字段仍以真实回执为准。L1 直接执行。L2、L3 必须先在聊天正文展示方案，再由用户批准整份清单，包括完全权限模式。批准后按原计划执行各项，包括清单内的高风险编辑。前序全部成功、未开始列表与原清单后缀完全一致且依赖能用真实回执解析时，Agent 自动续做该后缀，沿用原 operationId，不再次确认或让模型重写参数；累计回执统一返回原 planId。零进展、失败、拒绝、未知结果及导航上下文未同步时停止自动续做，避免重放。回执保留逐项结果及未开始列表，参数、版本和窗口目标继续由宿主校验。

入口先以本地规则处理明确请求，含糊的场景需求最多调用一次无工具的轻量模型完成分级和意图识别。审计记录级别及本地或模型来源。L3 正文必须包含场景意图与范围、对象部署表、阶段与动作表、独立字幕轨道表和镜头轨道表；缺少方案时先返回内部纠正信息，宿主不执行操作。

项目 ID 使用 SageFlow 已发送的稳定项目 ID，资料库 ID 使用 Agent 本地知识库 ID。MCP 写已启用服务器提供的完整工具名。通用 MCP 工具和本地资料库由配置授权。桌面已接入的 SageFlow MCP 沿用原策略。

```json
{
  "sageflowExtensions": {
    "skillIds": ["01-app-builtin/workflow-process-designer"],
    "mcpTools": ["mcp__example__search"],
    "projectKnowledge": { "sageflow-project-id": "0123456789abcdef0123456789abcdef" }
  }
}
```

已授权的全局会话可通过 `GET /api/v1/sessions/{id}/extensions` 查看当前 Skill ID、扩展工具名和权限。接口不返回密钥、运行路径或资料原文。项目资料从已映射的本地库检索，用原始 `sourceId` 回查与引用。会话另行绑定的 RAGFlow 仍按该会话的密钥与数据集权限检索。MCP 写入沿用现有审批。

全局会话每轮只使用一种成长包来源。已启用 AMF 时优先使用 AMF，否则使用运行时已有的核心记忆。独立 Service 若两者均未加载则不提供成长包工具。仅在用户明确要求或确认持久记忆时写入，并走现有审批。独立直连密钥代表同一套会话权限，管理员应只关联同一授权范围内的库和工具。

## 首期接口目标

全局会话的当前窗口声明 `hostApproval` 后，标准 `hesyn_call` 携带完整窗口目标，由 SageFlow 完成业务批准。Agent 的只读权限仍生效，旧版宿主、旧工具和工作流沿用原授权。主窗口等待批准最多 90 秒，连接器最多等待回执 120 秒，取消通过原 SSE 通知宿主。服务审计以操作 ID 关联派发往返、批准等待和实际执行耗时。已明确的项目列表和按序号导航请求可直接走宿主回执。

统一前缀为 `/api/v1`；具体字段以实现和自动化回归为准，部署前必须核验。所有接口必须先鉴权和检查资源归属，不允许将现有未隔离的 `/api` 管理接口暴露给远程用户。

- `POST /hosts/register`：Host 用独立凭证注册协议版本和工具定义。
- `GET /hosts/self/stream`：已认证 Host 接收 SSE 指令（`context.get`、`tools.call`）及工具开始、结果和结束事件；事件通知当前是在线尽力投递，不保证断线期间补发。
- `POST /hosts/self/results`：同一 Host 返回上下文、工具结果、状态或心跳。
- `POST /sessions`：使用 `{hostId, requestId}` 创建用户、Host、权限和工具集合绑定，返回 `{sessionId, sessionUrl, launchCredential, expiresAt}`；同一创建请求重复提交返回冲突，不重新发放已交付的一次性凭证。
- `POST /sessions/:id/launch`：兑换仅限该会话的浏览器授权。
- `POST /sessions/:id/tickets`：宿主后端以用户 Bearer 续发 60 秒一次性面板票据。
- `POST /sessions/:id/panel-token`：已登记面板 Origin 用一次性票据兑换 1 小时会话级面板令牌。
- `GET /panel/:version/agent-panel.js`、`/panel/:version/host-storage.js`、`/panel/:version/manifest.json`：固定版本嵌入组件、宿主存储参考实现与摘要清单。
- `GET|PUT /settings/models`：仅在配置 `allowPanelSettings: true` 时开放；读取/更新 Service 级模型列表、当前模型与最大轮次，密钥永不回显。写请求必须来自 Service 同源或 `panelOrigins`。关闭时返回 `403 SETTINGS_DISABLED`。
- `GET /sessions/:id`：返回经授权的会话身份、运行状态及事件代次，不返回聊天历史。
- `POST /sessions/:id/ui`：`{action:"read"|"change"|"dispatch", request, capabilities?}`，读写该会话的生成式 UI 状态；`dispatch` 会启动一次 Agent 运行，仍走现有工具权限与审批。需要 Service 加载生成式 UI 插件，否则返回 `404 GENERATIVE_UI_UNAVAILABLE`。
- `GET /sessions/:id/workflows`：列出已保存流程（名称、描述、版本、节点标题）与最近实例。
- `POST /sessions/:id/workflows/run`：`{workflowId, confirmed:true}` 启动流程实例；缺少显式确认返回 `400 WORKFLOW_CONFIRM_REQUIRED`。
- `GET /sessions/:id/workflows/runs/:runId`：读取实例详情（状态、步骤、人工视图与产物）；`POST .../stop` 停止，`POST .../submit` 提交人工节点（结论、决定、表单值、附件）。运行使用宿主已绑定的 workflow Agent 池，继续受流程确认与工具白名单约束。
- `POST /sessions/:id/messages`、`POST /sessions/:id/cancel`：发送消息和取消当前执行。消息可附带最多 4 张内联图片（PNG/JPEG/WebP/GIF，单张 8 MB、合计 20 MB），作为视觉输入随消息发送；非法或超限图片在模型执行前返回 400。消息还可携带 `rendererCapabilities`（面板声明支持的 UI 版本与组件），用于协商 `render_ui`。
- 成长包：全局 SageFlow 会话使用单一记忆来源，按需检索。旧式服务会话保留原工具权限。
- 宿主能力网关：HESYN 可在 direct context 里附带 `hostApi: {baseUrl, sessionId, projectId, token}`（凭据只保存在 Service 内存，不落盘，断开或 `active:false` 时清除）。随后可用 `GET /sessions/:id/host/capabilities` 发现能力、`POST /sessions/:id/host/call`（`{capabilityId,input,confirmed,dryRun}`）调用并轮询 `operationId` 直到终态；凭据放在查询串，不要求 Authorization 头。绑定缺失或未携带 `hostApi` 时返回 `409 HOST_API_UNAVAILABLE`。
- 远程 Agent 与工作流 tool 节点可使用 `hesyn_host_call` 工具走同一条 HTTP 网关（`{capabilityId,input,confirmed,dryRun}`），高风险管理由网关按 `confirmed` 校验；绑定到会话的工作流实例自动使用该会话的 `hostApi`。
- `GET /sessions/:id/events`：按游标读取该会话事件。
- `GET /sessions/:id/approvals`、`POST /sessions/:id/approvals/:approvalId`：查看和处理该会话的待审批请求。

Tools 的可见性和执行均须受同一会话策略限制；审批后重新检查授权。调用前记录持久事实，断线或重启后的不确定副作用不得自动重放。当前传输调用 ID 不是稳定业务 operationId，业务操作状态查询和安全重试尚未实现；标准测试 Connector 可以重连和补交保留的结果或摘要，但 Host SSE 没有离线补发，不能保证断线无损恢复。取消不能保证撤销已产生的外部副作用，不声称通用 exactly-once。任务、工作流和产物完整 API 不属于本次最小闭环。

## 开发态启动与配置

独立入口为 `service/index.js`，通过 `AGENT_SERVICE_CONFIG` 指定配置文件、`AGENT_HOME` 指定独立数据目录；不加载旧桌面 HTTP 管理路由。配置须由运维预置用户和 Host 的 SHA-256 凭证摘要、双向授权关系以及各 Host 的工具名和权限白名单，例如：

```json
{
  "publicOrigin": "http://127.0.0.1:18090",
  "host": "127.0.0.1",
  "port": 18090,
  "panelOrigins": ["http://127.0.0.1:5190"],
  "allowPanelSettings": true,
  "users": [{ "id": "user", "tokenHash": "用户令牌的64位十六进制SHA256", "hosts": ["host"] }],
  "hosts": [{ "id": "host", "tokenHash": "Host令牌的64位十六进制SHA256", "users": ["user"], "tools": { "lookup": "write" } }]
}
```

`panelOrigins` 是允许跨源加载 AgentPanel 并调用会话 API 的宿主 Origin；非回环地址必须为 HTTPS。桌面启动的 Agent Service 固定把它设为 `*`，即对所有来源放行：面板是公开静态资源，调用接口仍需每会话票据与令牌。需要收紧时可在配置中改为显式列表。服务默认监听 `127.0.0.1:18090`（被占用时顺延，实际地址以设置页为准），前端代理应指向该地址。

令牌必须是至少 32 位随机字符；示例中的文字不是有效摘要。远程连接必须使用 HTTPS 和配置 `tls.key`、`tls.cert` 文件；明文 HTTP 仅限服务端和客户端均显式配置的回环测试。模型配置复用现有 SettingsStore，不内置或猜测真实模型接口。Host 可调用 `src/main/host-connector/client.js` 暴露的 `HostConnector`，提供本地上下文和工具实现；该类不是 HESYN 实现。

开发验证入口：

```bash
node scripts/agent-service-smoke.js
```

```bash
node scripts/host-connector-smoke.js
```

```bash
node scripts/host-integration-smoke.js
```

```bash
node scripts/agent-panel-smoke.js
```

```bash
node scripts/build-agent-panel.js --check
```

```bash
node scripts/agent-panel-browser-smoke.js
```

这些检查使用确定性模型替身或测试 Host，不是 HESYN 或真实模型验收。组件浏览器检查需要 Electron 22 运行时，并会启动临时 Chromium 窗口。桌面和 Service 不得共享同一数据目录；首期不支持多进程共享和高可用。认证与权限不构成对同进程插件的沙箱。当前实现仍需完善连接恢复、审计覆盖和安全验证，不应作为生产服务暴露。

## 当前状态与验收门禁

已具备测试 Host 与真实 Cordis Agent 的最小开发链路及远程页面，但尚未完成生产安全和目标环境验证，不能用于生产部署。2026-11-09 在 Node 24 构建机执行 `npm run check:host-integration` 通过，覆盖测试 Host 注册、会话、上下文、Agent 工具调用、人工审批、结果和隔离；隔离浏览器使用测试 Host 与确定性模型替身完成发送、审批、结果展示和主题切换。桌面 renderer、web bridge、Agent、Cordis 和并发定向检查通过。

固定版本 AgentPanel 组件已在真实 Chromium 108 中验证跨源加载、挂载、流式回复、工具与审批、卸载/重挂载、页面刷新、Service 重启后的票据重新注入、销毁，以及宿主 IndexedDB 历史恢复；HTTPS 入口使用自签名证书在本机验证。它们仍使用测试 Host 与确定性模型替身，不代表真实 HESYN、授权模型或生产证书验收。

`npm run check` 在 Cordis vendor 摘要检查失败：工作树文件为 CRLF，其 SHA-256 与 LF 清单不同；只读核对 LF 规范化后的摘要与清单一致，未修改 vendor。内嵌 Node16 定向检查的默认探测未找到 Electron；显式指定上级工程目录中的 Electron 22 后，三项 Host/Service 定向 smoke 在 Node 16.17.1 通过；真实 HTTPS/TLS 部署、断线故障注入、恶意输入全面安全审计和真实 Win7 均未完成。确定性模型替身和示例 Host 仅用于协议开发及自动化测试。真实授权模型调用、真实 HESYN 上下文和工具执行与结果回传，以及 Win7 真机验证均待独立验收；任何模拟测试均不能替代。未要求打包、提交、推送或合并。

### 远程项目工作流

会话级 `/workflows` 返回可见流程及可选工具与技能；`/workflows/drafts` 创建项目草稿，`/workflows/drafts/:id` 读取或匹配 revision 后更新。启动回执只确认接收，最新状态以实例详情为准。固定工具及 Headless Agent 共用已绑定的宿主连接和节点工具策略，MCP 与技能沿用 Cordis 注册和能力快照。宿主断开或切换项目会阻断调用，未确认结果不自动重放。

SageFlow 首页的明确序号导航命令继续走已注册的 Host 能力。只有进入模型流程的请求才刷新模型配置并按模型上下文窗口裁剪历史。项目绑定、Host 回执校验和请求幂等继续由原流程处理。

完成结果恢复：实时事件环形缓存继续按原配置淘汰进度，但每个会话最新的一份完整 finished 检查点独立保留在内存，不再因超过事件缓存字节数而被丢弃。检查点用于同代次、同会话、同请求的只读恢复，后续完成结果替换旧结果；服务端不新增对话历史落盘。恢复不触发业务重发。

模型工具参数截断恢复：供应商以 `length` 中断工具生成时，适配器仍拒绝该响应内的全部调用，避免把半截参数或同响应的部分调用送到宿主。运行循环自动重新生成尚未下发的调用；SageFlow 长清单在同一计划下逐步缩小准备分片，保留既有回执和已暂存动作，最终仍只确认一次完整清单。恢复期间支持取消，遵守既有请求重试及显式无人值守预算；不会自动重放失败前已执行的业务操作。遥测将此原因标为 `tool-call-length`，与输入上下文超限区分。

验证：内嵌 Node 16.17.1 的输出恢复与模型流两项 smoke 通过，覆盖连续截断、已成功调用后截断、取消及显式任务预算。真实浏览器配合可控模型故障分别验证了已有暂存分片、方案正文与工具同响应截断，两组均只展示一份方案、确认一次，按序完成 11／13 项且无重复，刷新后结果保留。运行时边界、核心类型和遥测插件检查通过；真实 Qwen 服务的同一案例未自动重跑，Win7 实机未验证。

默认场景方案改为意图、部署、阶段动作、字幕四个小节；不再强制镜头表，默认不新增镜头轨道或相机关键帧，明确要求镜头编排时仍可调用原有能力。字幕默认使用宿主已有 `subtitle.text` 字符串入口，并在宿主转成可编辑叠加字幕；有自定义布局时，`overlay.content` 的字幕值在清单编译阶段预检完整字段、数值百分比及可确定的范围，不猜测或强制转换文案。真实浏览器配合可控模型验证 36 条字幕写入、保存、回读及零镜头轨，共 50 项严格顺序操作，只确认一次且无重复；内嵌 Node16 编译器回归通过，Direct Host 回归首跑出现 `SERVICE_STORAGE_FAILED`，未变更存储逻辑，独立重跑通过，失败日志保留，存储失败原因未定位。核心类型和运行时边界检查通过；未重放用户原场景，未执行 Win7 实机验证。

已确认计划的补齐：`sageflow-plan-repair` 纯策略复用原清单和可信逐项回执，仅补安全失败项与明确未开始后缀；失败项使用新的内部执行 ID，成功前缀引用从真实结果解析，后续引用统一更新，最终按原逻辑 ID 合并。参数修正须保持能力、对象和业务内容不变，不再次审批、不要求继续输入；只提交需改的一项即可由程序接上其余后缀。已批准后模型提前交回任务会自动纠正。整单取消保持终态；通用持久化错误、未知副作用不能换 ID 盲重发。丢失回执通过现有 `hesyn_operation` 按原 wire ID 对账，真实成功归并后继续。相同参数修正无进展时不做无限内部重试。

本轮定位并修复前端动画错误粘滞：SageFlow `animationState()` 不再把上次 UI 提示错误当成当前项目不可读取或后续命令必然失败的证据，实际命令仍正常抛出失败。HESYN 输入 schema 校验失败新增已有 `error.details` 的 `executionPhase:"validation",sideEffects:"none"`，只在执行前设置，避免 Agent 根据普通 failed 状态猜测副作用。浏览器使用受控故障模型配合真实 HESYN，三组分别覆盖字幕格式错误、模型修正（含提前要求继续的纠偏）、已成功但丢失回执，均一次确认、按序完成 50 项、36 条字幕回读成功且成功项无重复；三组保存后刷新及续接不重放通过。Node16 编译/修复策略、Direct Host、输出恢复三项回归通过；HESYN runtime 39 项单测通过。未重跑用户原任务，未进行 Win7 实机验收。

方案与执行单同步就绪：L1 识别唯一意图后直接调用已登记能力，按真实回执简短反馈。L2/L3 集中核实必需的现场数据与资源后，在同一次模型响应中产出人可读方案和完整结构化 `hesyn_plan`；正文在准备期间保留，完整清单编译、参数与引用校验通过后，再将原正文和一张内联确认卡同时发布。编译纠错或必要分片不重新构思或重印方案，也不先单发一份方案让用户等待下一轮补齐参数。确认后沿用原单按序执行、对账和安全补齐，不重复成功项、不再次确认、不要求输入继续。L3 仍采用四个必需小节，字幕默认生成，镜头默认不加；动作来自宿主与前端共用的现有目录，不扩造动作。

模型请求与耗时：只有本地模型的健康信息明确声明支持对应思考参数时，才按已核实的接口传递关闭思考设置；不根据模型名称猜测参数，不改写用户保存的模型配置。执行参数准备阶段要求产生真实工具调用，不能把仅有文字承诺当作清单就绪。遥测分别记录路由、只读核实、模型首包与生成、清单编译和发布、用户确认等待、宿主执行及补齐，供应商未提供的 token 数据保持未知；不以总耗时代替模型耗时，不承诺所有规模任务瞬时完成。

同步就绪验证（2026-12-02）：内嵌 Node16 的本地请求协商、Direct Host、输出恢复与遥测专项通过；延迟工具参数时方案和审批均不提前出现，完整编译后原正文和审批在同一同步轮发布，批准前无业务调用，L1 保持零额外健康查询。真实浏览器配合可控模型完成 13 项整单及 50 项故障修正流程，均一次执行确认、按序完成、不重复成功项；全量能力连接实测为 113 项、动作目录 38 项。核心类型与运行时边界通过。预览服务已在旧任务完成后更新；本地 Qwen 新版本的实际生成速度仍需下一次真实输入采样，未重跑用户任务、未截图、未做 Win7 实机验收。各开发阶段未独立计时，验证耗时以 validation/logs 对应日志为准。

## 助手消息计时与直达导航

聊天以每条用户消息显示已处理时间，完成事件到达后冻结。SageFlow 的明确页面与模块切换复用 Host 的导航能力、目标校验和回执。

SageFlow 直连聊天中的简短执行确认需要绑定执行计划。当前聊天文本没有这个绑定，服务会在模型和宿主调用前拦截该确认，并保留可查询的阻止回执。工作流表单和逐次审批仍各自使用已绑定的操作入口。
