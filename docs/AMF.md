# AMF 成长记忆协议 1.0

## 边界

AMF（Agent Memory Format）是**纯数据格式**，不是插件执行格式。成长记忆插件使用既有
formatVersion 1 的 `.plugin.pgk` 安装，Host/Client 双入口由同一个 Cordis 插件管理。
安装并启用后热加载“成长记忆”标签页，重启恢复启用状态；不需要作者审批或 UI 专属授权。
成长包使用 `.amf`，只由插件读取，不执行脚本、不安装依赖，也不构成第二套插件安装器。

当前协议由本次需求定义；不声称兼容未提供的其他 AMF 草案或第三方同名格式。

## 包结构

UTF-8 JSON，最多256KiB；规范化 payload 最多170KiB，以保证加密信封不超过总上限。
无 ZIP、路径或可执行资源。未加密的交换包示例：

```json
{
  "format": "AMF",
  "formatVersion": 1,
  "protection": { "type": "none" },
  "payload": {
    "package": { "id": "example.writing", "name": "写作经验", "version": "1.0.0", "description": "经人工整理的经验" },
    "memories": [
      { "id": "concise", "kind": "preference", "content": "先给出结论，再列出依据。", "confidence": 1 }
    ]
  },
  "sha256": "工具计算的规范化payload SHA256"
}
```

- 未识别的格式版本、字段、重复 JSON 记忆 ID、超限数据、非法版本和摘要不符必须拒绝。
- 包 ID 为2到80字符的小写字母、数字、点、短横线，首字符为字母；名称1到64个Unicode
  字符，描述最多2000字符；版本是无前导零的 `x.y.z`。
- 每包最多500条记忆；条目只有 id、kind、content、confidence。id 为1到80个字母、
  数字、点、下划线或短横线；kind 为 fact/preference/profile/experience；content 为
  非空、最多4000个Unicode字符的文本；confidence 是0到1的有限数值。
- SHA256 输入为 payload 的规范化 UTF-8 JSON：对象键按字符序排序，数组保持次序，
  无空白，字符串采用 JSON 标准转义。摘要只验证完整性，不证明发布者身份或内容可信。
- 包仅包含用户级可移植记忆，不包含会话、工作区路径、模型凭据、工具授权、插件代码
  或系统指令。不得自动复制既有长期记忆数据库。导入内容只作不可信参考，不能提升权限。

## 保护与导出

本地仓储使用随机256位密钥逐次 AES-256-GCM 加密；密钥由可替换的宿主系统凭据保护
服务包裹。Windows 桌面和独立 Node 服务统一使用当前用户 DPAPI（不因入口切换
封装格式）；原生 Electron 的其他平台可用安全 safeStorage 后端，拒绝 Linux basic_text
或无法确认安全后端。Node-only 非 Windows 暂无原生适配器时明确失败。系统凭据不可用
或解密失败明确报错，
不回退明文，不生成可绕过保护的客户端开关。其他平台必须提供等价适配器才能启用。

导出包含个人记忆的成长包时必须输入8到256字符的口令，以便跨设备安装。交换信封为：
`protection.type = passphrase`，算法固定 AES-256-GCM，KDF 固定 scrypt（N=16384、r=8、
p=1），salt32字节、iv12字节、tag16字节，均为标准Base64；data 为密文Base64。
明文是规范化 payload JSON。参数不由外部包任意调大；口令不持久化、不写入日志。
开发者可以制作 protection.type=none 的非敏感公开包。加密包的身份信息在解密前不可信。

## 仓储与状态

数据位于服务主机 AGENT_HOME/plugin-data/agent.amf-growth/，与插件安装载荷目录分离。
仓储单进程所有权锁；变更按顺序执行。先校验完整数据，再写加密临时文件、fsync、原子
替换登记，不先删除唯一旧数据。失败不部分安装，不留下明文临时文件。

首次启用自动创建唯一默认包：默认包身份持久化、始终启用、不可删除，支持添加记忆与
口令导出。导出保持包ID；其他设备可安装为普通包。

本人导出的默认包可以重新导入本机：只补充缺失的记忆标识，已有记忆不覆盖、不重复
添加，包名和描述保持默认包自身内容，导入不会修改默认包名称、启用状态或无变化数据。
没有新增记忆时不写事务、不改变修订号。同一记忆标识内容不一致、或合并后超限时整包
拒绝，不部分写入。别人导出的默认包在其他设备作为普通包安装。

普通包导出后可原样再导入：内容完全一致时不写事务，已启用的包保持启用。内容不同时
沿用原有约束：必须停用旧包且只接受同ID更高版本，不静默覆盖、降级或合并。
至多100个包，本地登记最多32MiB。

停用/卸载 AMF 插件只释放 UI、工具与服务，不删除成长数据或系统保护材料。重新安装
并启用恢复原数据。显式删除普通成长包才移除该包，不能误删默认包。

## 插件服务与界面

Host 通过 Cordis 注入 agentConfig、secretProtection、tools、prompts；提供 amfGrowth。
包数据、事务和迁移属于插件。Client 通过公开 capabilities.tabs slot 注册“成长记忆”，
使用本插件的 list/inspect/install/discard/toggle/remove/export 方法，不写专属宿主路由。
插件 1.0.1 的管理页只保留搜索框、安装成长包按钮和紧凑包卡片，不重复显示页面标题
和说明，不提供记忆查看、手动添加或编辑表单。卡片支持口令加密导出；普通包保留启停
和删除管理，默认包只有导出操作。搜索仅匹配包名、ID 与描述，不搜索或下发记忆正文。
list 及安装/启停/删除的返回值只有包元信息、数量、保护状态和修订号，不返回 selected
或 memories；Client 不再暴露 remember。AI 工具的检索与经确认写入保持不变。
导入预览不安装或启用；确认后安装，令牌5分钟有效、最多4个。加密包先输入导出口令。
预览区分默认包补充导入与普通包安装。包名与描述按文本渲染，记忆正文不返回界面。

AI 通过 amf_search / amf_remember 使用同一仓储；写入必须有用户明确要求或确认，并
经过既有 write 工具权限。不会因安装包而自动执行任务或把包内容当成系统指令。

## 验证状态

已通过真实 Cordis .plugin.pgk 安装、启用、停用、卸载保留与重装恢复；默认包保护、
AMF 明文/加密协议、导入/升级、检索、口令导出、原子写入失败与系统凭据不可用回归。
Node16 测试在 Windows 实际调用当前用户 DPAPI，其他平台使用的测试封装不代表
系统凭据验收。缺失密钥时拒绝创建新密钥，不改写原密文。

Chromium108 实际 HTTP 应用已覆盖文件安装、热加载标签、记忆写入、成长包预览/安装/
启用、文本注入防护、加密下载、密码遮罩/排队/组字、深浅主题布局、停用样式清理与
真实服务重启恢复。另有 Electron22 沙箱的 file URL + SRI 加载专项，CSP 不放宽。
该专项不冒充完整桌面 IPC 或已安装应用升级验收；截图采集失败，无截图视觉证据。
Win7 真机、其他平台凭据和真实模型调用未验收，不生成应用安装器或发版。

## 开发与安装

```sh
node scripts/pack-extension.js plugins/amf-growth release/desktop/extensions/amf-growth-1.0.2.plugin.pgk
node plugins/amf-growth/pack.cjs payload.json output.amf
npm run check:amf
npm run check:node16 -- amf-smoke plugin-client-smoke
npm run check:amf:browser
```

先创建输出目录。第一条使用统一扩展打包器，第二条只生成非敏感公开数据包。能力中心
“插件”入口安装 .plugin.pgk，然后启用；“成长记忆”中安装 .amf。启用后可立即看到
标签，重启后自动恢复。普通成长包默认停用，须明确启用。已有 1.0.0/1.0.1 时先停用 AMF
插件，再安装 1.0.2 并确认升级、重新启用；默认包身份与原有记忆保留，无数据格式迁移。
此界面更新只安装插件即可，不需要重新安装主程序。

宿主必须包含本次 Client API 1、浏览器 Cordis/Slots 与 secretProtection 服务。最新 Windows 安装器已包含这些能力；较早的同版本
构建不包含，不能仅将本插件安装到旧宿主就宣称可用。
本协议不改变应用授权或升级策略，也不自动重启用户服务。
