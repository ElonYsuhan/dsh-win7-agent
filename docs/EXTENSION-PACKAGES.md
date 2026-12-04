# 统一离线扩展包（格式 1）

能力中心的三类包使用同一 ZIP32 容器与清单，分别采用：Skill `.skill.pgk`、MCP `.mcp.pgk`、插件 `.plugin.pgk`。后缀必须与清单 type 一致，安装检查和打包工具都会校验。旧 `.agentpkg`、`.zip` 包仍兼容。这是 Agent 的格式，不兼容 VS Code 的 VSIX 执行接口。不会扫描应用商店、联网安装 npm/pip 包、执行安装脚本或更新运行时。

## 使用

能力中心点击“安装离线扩展包”，或将一个包拖入能力中心。系统在隔离 worker 中检查后，展示类型、发布者、版本和能力信息；用户确认才安装。安装后默认停用，在对应栏目启用。已安装卡片提供停用和卸载。更新先停用旧版、安装同 ID 更高版本，再显式启用。拒绝同版本覆盖、降级和类型变更。

安装到当前连接的 Agent 服务主机的 `AGENT_HOME/extensions/`，浏览器上传文件内容，不传本机任意路径；开发态 Electron 使用 userData。远程连接时不会安装到浏览器所在主机。Skill 正文按需读取；本地 MCP 使用宿主的内嵌 Node；插件由原 Cordis 宿主加载。重启恢复已启用项，失败项保留错误供处理，不悄悄删除。

## 包结构与清单

根目录必须有 `manifest.json`，不能再包一层目录。示例：

```json
{
  "formatVersion": 1,
  "publisher": "example",
  "name": "report-guide",
  "displayName": "报告编写规范",
  "description": "资料分析与报告编写规范。",
  "version": "1.0.0",
  "type": "skill",
  "engines": { "extensionApi": 1, "node": "16", "electron": "22", "chromium": "108" },
  "targets": ["any"],
  "entry": "SKILL.md",
  "files": { "SKILL.md": "由打包工具生成的64位小写SHA256" }
}
```

- ID 为 `publisher.name`。两段都是小写字母开头，后接字母、数字或短横线，分别最多40字符。
- `version` 为不带前导零的 `x.y.z`。首版不接受预发布版本和版本范围。
- `targets` 为 `any`，或 `win32-x64`、`darwin-arm64`、`darwin-x64`、`linux-x64`、`linux-arm64` 的列表。`any` 是发布者对兼容性的声明，不等同于已经过所有平台验证。
- `files` 完整列出所有载荷文件及 SHA256，不包含 manifest 本身。不接受缺失、额外文件或大小写冲突文件。
- 文件名跨平台校验：禁止绝对路径、目录穿越、Windows 保留名、冒号、尾随点/空格及符号链接。

### Skill

`type: skill`，`entry` 指向 `SKILL.md`，保持现有 Markdown/frontmatter 习惯。可包含 references、scripts、assets；安装和加载技能不会自动运行脚本，执行仍经过现有工具授权。入口所在目录为 load_skill 的读取边界，附属资料应放在该目录内。稳定技能 ID：`extensions/<publisher.name>`，与内置技能隔离。

### MCP

手工配置的 stdio 客户端支持 MCP `2025-11-25` 的工具发现和调用，并接受已支持的旧版协商结果。HTTP 连接仍使用原有版本范围。同一份结构化结果同时以 JSON 文本出现时，工具输出只保留一份。

`type: mcp`，声明 `mcp.permission` 为 read/write/edit/command。

本地服务使用 `mcp: {"transport":"stdio","permission":"read","args":[]}` 和 CommonJS `entry`。命令固定为随包内嵌 Node，工作目录为扩展目录，开启 ELECTRON_RUN_AS_NODE；不通过命令行 shell，不运行 npx/npm install。依赖需预先离线放入包中。此版不支持自带 EXE、Python 环境或 Node native addon。

内网服务使用 `mcp: {"transport":"http","permission":"read","url":"http://server/mcp","bearerTokenEnv":"MCP_TOKEN"}`。令牌引用服务主机环境变量，不把令牌写入包。HTTP 包是连接配置，不包含服务端模型/引擎；实际调用需要内网服务可用。

现有手工配置的 MCP 继续使用，包管理项由扩展服务管理，不能在普通 MCP 编辑器中复制修改为第二份配置。

### 插件

`type: plugin`，CommonJS 入口导出 `name: 'publisher.name'`；推荐 `cordis: true`，声明 inject 并通过 ctx.effect 注册和释放资源。既有 apply/setup + PluginContext 插件仍兼容。

主进程插件代码受信任，与宿主拥有相同进程权限；包校验不是沙箱，也不是发布者签名。SHA256 用于内容完整性核对，不证明来源可信。不接受安装钩子。可选 Client 入口支持加载自定义前端页面（见下节）；不提供包依赖下载、跨扩展版本依赖求解、签名商店和新增原生二进制。

### Host/Client 双入口（API 1）

技术分层对齐 DeepSeek Harness：Host 插件负责业务与权威状态，Client 插件由浏览器
Cordis 装配，通过 Slots 提供真正的界面，通过公开 API 调用宿主。不是 DSH 包格式
兼容承诺，也不迁入其现代运行时或依赖。参考与固定源码提交见架构文档。

仍使用同一 formatVersion 1 / .plugin.pgk，可选字段如下：

```json
{
  "entry": "index.cjs",
  "client": {
    "apiVersion": 1,
    "root": "client",
    "entry": "client/index.js",
    "methods": ["list", "export"]
  }
}
```

- Host 入口保持 CommonJS 与真实 Cordis，公开方法通过导出的 clientMethods 对象提供；
  方法签名为 handler(input, { signal })，返回可 JSON 序列化的值，按既有业务权限检查
  实施，不在 Host 方法中绕过工具授权。停用时取消 signal 并等待在途调用清理。
- client.root 是明确公开的前端资源目录；浏览器入口必须在其中，宿主入口不得在其中。
  所有资源仍须列入 files 并通过摘要验证。Client 入口为 `.js` 经典脚本（下文 factory），
  不是直接 ESM；仅跳过 Host CommonJS 编译检查，实际加载错误明确显示。预构建
  离线分发，不在目标机安装依赖。
- Host 的 clientRead 接收 id、version、digest、path，仅返回该启用版本公开目录中
  已列入清单且摘要匹配的文件内容（Base64）。clientCall 接收同样的版本身份和
  method、input，仅派发声明过的本插件方法；输入、结果序列化 JSON 各最多
  1,048,576 个 UTF-16 代码单元（不是 UTF-8 字节数），每插件最多
  32个并发调用。停用、版本变化和关闭后拒绝新调用。
- 原生 Client 是可信代码，可以在同一文档组合自定义组件、页面、布局和交互，不能
  将其描述为权限沙箱；其能访问页面已有应用接口。安装确认必须明确该信任边界，
  不强制所有插件采用 iframe。Electron 的 sandbox、contextIsolation、禁止直接
  Node 访问和顶层 IPC 验证继续保留，优先使用现有 CSP 允许的同源离线资源加载。
- 合规插件（包括用户自行开发的插件）通过同一公开安装入口与校验规则，不要求
  作者白名单、官方签发、人工审批或额外的 UI 专属授权。沿用现有安装确认与启用
  配置，不把开发工具对源码安全修改的权限确认设计成产品使用门槛。
- Client 模块由同源脚本加 SRI 加载，不使用 eval、blob script 或运行时下载依赖。
  clientSource 返回当前启用版本入口与摘要；桌面为 file URL，HTTP 适配为同源资源。
  清单、资源、方法调用及启停清理已实现，AMF 已通过实际 HTTP 应用业务回归与
  Electron22 本地脚本加载专项；Win7 真机、其他平台及已安装应用升级未验收。

客户端预构建入口示例（包 ID 必须一致）：

```js
window.AgentClientModules.define('example.growth', {
  inject: ['slots'],
  async apply(ctx, api) {
    await api.assets.style('client/styles.css')
    ctx.effect(() => ctx.slots.register('capabilities.tabs', {
      id: 'example.growth',
      title: '自定义页面',
      mount(container) {
        const node = document.createElement('p')
        node.textContent = '插件自己的界面'
        container.append(node)
        return async () => { node.remove() }
      }
    }))
  }
})
```

当前公开 Slot 为 `capabilities.tabs`（能力中心标签页）、`composer.toolbar`（输入框
右侧工具栏）和 `document.preview`（文件右栏原件预览）。标签页贡献包含唯一 id、title、mount；工具栏贡献包含唯一 id、mount。
mount 同步返回可选的清理函数，函数可以异步。不是所有宿主界面均已插件化。

`document.preview` 按文件扩展名注册 `formats`，每种格式只允许一个已启用的提供者。宿主保留文件入口和权限校验；每次挂载通过 `read()` 读取当前文件的有界快照，通过 `paint()` 把字节与校验过的资源传给 `sandbox="allow-scripts"` 的专用 iframe。查看器不开同源权限，不接收文件路径、凭据或宿主 IPC，且其 CSP 禁止网络连接。插件的同页 Client 仍是受信任代码；只有独立查看器位于沙箱中。

`agent.office-preview` 固定使用 `@silurus/ooxml@0.91.0`，为 `.docx`、`.pptx`、`.xlsx` 提供独立的目录及内容区，原件读取上限为 8 MiB。PPT 按幻灯片顺序显示居中、自适应栏宽的缩略图和标题，缺少标题时显示编号。Excel 仅列可见表，使用已有公式缓存，不重算或打开外链。用 `scripts/pack-office-preview.js` 从已校验的离线归档构建，包内包含许可和资源清单；须在能力中心手动安装和启用，不预装、不联网转换。停用时 Word 和 PPT 自动回退到图文预览。预览栏不提供关联版式或手动切换图文的入口，既有 PDF 关联记录和服务接口保留。Office 包不包含独立 PDF 查看器。

Word、PPT、Excel、PDF 查看器通过已认证的帧端口注册目录开关。支持该协议的宿主在刷新旁显示目录图标，展开时高亮；宿主未提供目录开关或旧插件未注册时，保留查看器内的目录按钮。

`agent.pdf-preview` 是独立安装、启停和卸载的 PDF 原件查看器，不接管 Office 关联的版式 PDF。从固定的 Mozilla `pdfjs-dist@6.5.438` 离线归档使用 `scripts/pack-pdf-preview.js` 构建；脚本绑定源码提交和归档摘要，包内保留 Apache-2.0 及 CMap、字体、图片解码和色彩资源的相应许可，以及构建资源 SHA-256 清单。原件在不透明帧中由真实 classic Blob Worker 绘制，资源随包加载，不联网，不初始化交互批注、表单、XFA 或文档脚本。目录为书签目标页或页码绘制可见范围内的原件缩略图，与正文独立滚动；缩略图沿用同一个 Worker、串行绘制并回收远处画布。原件上限 8 MiB、3,000 页并限制滚动高度和画布占用。不提供密码输入或手动切换按钮；停用后自动回到既有浏览器预览。

Chromium 108 兼容性验证不代表 Win7 真机验收。

- `api.connection.call(method, input)` 调用本插件声明的 Host 方法，固定版本及摘要。
- `api.assets.bytes(path)`、`text(path)`、`url(path, mime)`、`style(path)` 读取本插件公开目录；
  样式与资源 URL 由加载器跟踪释放，组件自身事件及任务仍须注册 Cordis effect。
- `api.session.current()` 返回当前会话 id 与历史粗估 token（宿主按消息身份缓存，
  不返回消息正文），用于只读展示；插件不能借此写会话。
- `api.dialogs` 为共享应用弹窗 confirm/prompt/alert，密码 prompt 可传
  `{ type: 'password', maxLength: 256, signal }`；请求排队、支持取消。
- Host 插件所需的公开服务仍通过 inject 声明；例如 AMF 需要 secretProtection。
  旧宿主缺少 Client API 或服务时不能获得这些能力，需要更新宿主，不能假称装包即兼容。


## 打包

```sh
node scripts/pack-extension.js examples/extensions/report-skill /tmp/report-guide.skill.pgk
node scripts/pack-extension.js examples/extensions/echo-plugin /tmp/echo.plugin.pgk
node scripts/pack-extension.js examples/extensions/local-mcp /tmp/local-echo.mcp.pgk
node scripts/pack-extension.js examples/extensions/http-mcp /tmp/intranet.mcp.pgk
```

工具自动遍历普通文件、计算 hashes、检查清单、生成包并回读验证。输出放到源目录外。源模板无需手写 files，安装成品必须有它。附属 JS 需要 CommonJS 且语法兼容 Node16；对入口进行语法检查不能证明所有 API 或目标机行为兼容。

## 存储、事务与资源

- `installed.json`：版本1登记，临时文件/fsync/rename 发布，指向不可变版本目录。
- `packages/<id>/<version>-<digest>/`：载荷；升级不覆盖旧目录，停用卸载按 ID 删除自身载荷，不触碰会话、知识库、工作流产物。
- `staging/<token>/`：仅验证通过的待确认内容；令牌10分钟有效，最多4个。取消清理，重启清理未提交 staging。
- PID 所有权锁防止两个进程修改同一安装仓库。中断在登记提交前至多留下未引用载荷，不自动执行它。
- 首版限制压缩8MB、解压32MB、ZIP32 2048项、安装100个包；检查在有15秒时限和128MB JS heap限制的 worker 内完成。未确认内容不常驻主进程大对象缓存。
- 停用通过现有 Cordis/MCP 清理路径取消并等待在途工具；可信扩展仍须正确实现取消。不是任意代码强制终止或 OS 沙箱。

## 验证和兼容

`npm run check:extensions` 验证包完整性、跨平台路径、停用安装、升级、卸载、Skill 运行时隔离、真实 Cordis 插件、真实 stdio MCP 和重启恢复。`npm run check:extensions:browser` 验证实际 Chromium 文件选择、拖放、确认/取消与界面管理。`npm run check` 与 `npm run check:node16` 包含运行时回归。

没有新增生产依赖、网络下载或运行时版本升级。Electron22.3.27 / Node16.17.1 / Chromium108 的实际运行检查与 Win7 真机验证分别报告。当前未做 Win7 真机验收。平台适配可替换，包清单、安装仓储与 Cordis 能力边界不绑定特定 UI 或 IPC。

清单 JSON Schema：`docs/schemas/extension-manifest.schema.json`，供编辑器和开发工具使用；运行时仍以纯契约校验为准，包括 JSON Schema 不足以表达的 Windows 路径、文件哈希和平台检查。

包级 MCP 启停增量对比连接配置，仅注销受影响包的工具和连接，保留既有手工 MCP、其他包及内置文档工具的注册和在途调用；显式修改全局 MCP 配置时仍沿用原有重新加载行为。卸载插件前等待工具清理，并释放包目录中的 CommonJS 缓存。
