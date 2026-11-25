'use strict'

const contract = require('../../contracts/mcp')
const policy = require('../../flow/mcp-policy')
const { McpManager } = require('../../mcp/manager')
const { createDocumentHost } = require('../../mcp/documents/host')

module.exports = {
  name: 'core/mcp',
  inject: ['agentConfig', 'tools', 'prompts', 'contracts'],
  apply(ctx) {
    const manager = new McpManager()
    const localManager = new McpManager()
    const localDisposers = []
    const localTools = new Set()
    let localEnabled = false
    let localPeer = null
    const documents = createDocumentHost()
    const unregister = []
    const packageUnregister = new Map()
    let chain = Promise.resolve()
    let closed = false
    let lastError = ''
    let packageServers = []

    function settingsData() {
      const settings = ctx.agentConfig.settings
      if (not(settings)) return {}
      if (typeof settings.all === 'function') return settings.all()
      return settings.data || {}
    }

    function status() {
      const value = manager.status()
      const enabled = !(settingsData().disabledBuiltinMcp || []).includes('documents')
      const builtin = documents.status(enabled)
      for (const server of value.servers) { const item=packageServers.find(p=>p.id===server.id);if(item)server.packageId=item.packageId }
      value.servers.unshift(builtin)
      if (localEnabled) {
        const services = localManager.status().servers
        const connected = services.filter(server => server.status === 'connected')
        const urls = services.map(server => server.config.url)
        const tools = connected.flatMap(server => server.tools.map(tool => ({ ...tool, service: server.name })))
        value.servers = value.servers.filter(server => !urls.includes(server.config?.url))
        value.servers.unshift({
          id: 'hesyn-local', name: 'HESYN', transport: 'http', managed: true, enabled: true,
          status: connected.length === 2 ? 'connected' : connected.length ? 'partial' : services.length ? 'error' : 'offline',
          error: services.map(server => server.error).filter(Boolean).join('；'),
          config: { url: urls[0] || '' },
          services: services.map(server => ({ name: server.name, url: server.config.url, status: server.status })),
          tools,
        })
        if (connected.length) value.connected++
        value.tools += tools.length
      }
      value.tools += builtin.tools.length
      value.available = value.connected + (enabled ? 1 : 0)
      value.error = lastError
      value.protocolVersion = contract.PROTOCOL_VERSION
      value.httpProtocolVersion = contract.HTTP_PROTOCOL_VERSION
      value.supportedProtocolVersions = contract.SUPPORTED_PROTOCOL_VERSIONS.slice()
      return value
    }

    async function unregisterTools() {
      const pending = unregister.splice(0, unregister.length).concat(...packageUnregister.values())
      packageUnregister.clear()
      for (const off of pending) {
        try { await off() } catch (error) {}
      }
    }

    async function sync() {
      if (closed) return status()
      await unregisterTools()
      lastError = ''
      const servers = contract.normalizeServers(settingsData().mcpServers)
      if (servers.length + packageServers.length > contract.MAX_SERVERS) throw Error('MCP 服务总数不能超过32个')
      await manager.start(servers.concat(packageServers))
      if (closed) return status()
      if (!(settingsData().disabledBuiltinMcp || []).includes('documents')) {
        for (const tool of documents.definitions) {
          unregister.push(ctx.tools.register({
            name: contract.toolName('documents', tool.name), plugin: 'core/mcp',
            permission: tool.permission, description: '[内置文档 MCP / Document Tools] ' + tool.description,
            parameters: tool.inputSchema,
            execute: async (args, toolCtx) => {
              try { return await documents.execute(tool, args, toolCtx) }
              catch (error) { if (toolCtx.signal.aborted) throw new Error('ABORTED'); return 'ERROR: ' + error.message }
            }
          }))
        }
      }
      for (const server of manager.status().servers) {
        if (server.status !== 'connected') continue
        for (const tool of policy.exposedTools(server.config, server.tools)) {
          const off = ctx.tools.register({
            name: tool.name,
            plugin: 'core/mcp',
            permission: server.permission,
            description: '[MCP:' + server.name + '] ' + (tool.description || tool.rawName),
            parameters: tool.parameters,
            execute: async (args, toolCtx) => {
              try {
                return await manager.call(server.id, tool.rawName, args, { signal: toolCtx && toolCtx.signal })
              } catch (error) {
                if (String(error && error.message) === 'ABORTED') throw error
                return 'ERROR: ' + String((error && error.message) || error)
              }
            }
          })
          if(packageServers.some(item=>item.id===server.id)){if(!packageUnregister.has(server.id))packageUnregister.set(server.id,[]);packageUnregister.get(server.id).push(off)}else unregister.push(off)
        }
      }
      return status()
    }


    async function syncPackages(items) {
      if(closed)throw Error('MCP_CLOSED')
      const manual=contract.normalizeServers(settingsData().mcpServers)
      if(manual.length+items.length>contract.MAX_SERVERS)throw Error('MCP 服务总数不能超过32个')
      if(items.some(item=>manual.some(server=>server.id===item.id)))throw Error('MCP 扩展标识与手工配置冲突')
      lastError=''
      const keep=new Set(items.filter(item=>packageServers.some(old=>old.id===item.id&&JSON.stringify(old)===JSON.stringify(item))).map(item=>item.id))
      for(const [id,disposers] of packageUnregister){if(keep.has(id))continue;for(const off of disposers)await off();packageUnregister.delete(id)}
      packageServers=items.slice()
      await manager.reconcile(manual.concat(packageServers))
      if (closed) return status()
      for(const server of manager.status().servers){
        if(!packageServers.some(item=>item.id===server.id)||packageUnregister.has(server.id)||server.status!=='connected')continue
        const disposers=[];packageUnregister.set(server.id,disposers)
        for(const tool of policy.exposedTools(server.config,server.tools))disposers.push(ctx.tools.register({name:tool.name,plugin:'core/mcp',permission:server.permission,description:'[MCP:'+server.name+'] '+(tool.description||tool.rawName),parameters:tool.parameters,execute:async(args,toolCtx)=>{try{return await manager.call(server.id,tool.rawName,args,{signal:toolCtx&&toolCtx.signal})}catch(error){if(error.message==='ABORTED')throw error;return 'ERROR: '+error.message}}}))
      }
      return status()
    }

    function schedule() {
      chain = chain.then(() => sync()).catch((error) => {
        lastError = String((error && error.message) || error).slice(0, 2000)
        return status()
      })
      return chain
    }

    async function syncLocalHesyn(peer) {
      if (closed) return status()
      localEnabled = true
      if (localPeer?.port === peer?.port && localPeer?.mcpKey === peer?.mcpKey &&
          (!peer || localManager.status().connected === 2)) return status()
      localTools.clear()
      for (const off of localDisposers.splice(0)) await off()
      const origin = peer ? 'http://127.0.0.1:' + peer.port : ''
      const configs = peer ? [
        { id: 'hesyn_local_projects', name: '项目 MCP', url: origin + '/api/v1/projects/mcp' },
        { id: 'hesyn_local_host', name: '窗口 MCP', url: origin + '/api/v1/host/mcp' },
      ].map(item => contract.normalizeServer({
        ...item, transport: 'http', permission: 'write', timeoutMs: 10000,
        headers: { Authorization: 'Bearer ' + peer.mcpKey }
      })) : []
      await localManager.start(configs)
      if (closed) return status()
      localPeer = peer
      for (const server of localManager.status().servers) {
        if (server.status !== 'connected') continue
        for (const tool of policy.exposedTools(server.config, server.tools)) {
          localDisposers.push(ctx.tools.register({
            name: tool.name, plugin: 'core/mcp',
            permission: server.tools.find(item => item.name === tool.rawName)?.readOnly ? 'read' : 'write',
            description: '[HESYN ' + server.name + '] ' + (tool.description || tool.rawName),
            parameters: tool.parameters,
            execute: (args, toolCtx) => localManager.call(server.id, tool.rawName, args, { signal: toolCtx?.signal })
          }))
          localTools.add(ctx.tools.get(tool.name))
        }
      }
      return status()
    }

    let connectionChange = Promise.resolve()
    ctx.effect(() => ctx.tools.register({
      name: 'mcp_connect',
      plugin: 'core/mcp',
      permission: 'command',
      description: '在本地对话中连接用户要求使用的 MCP。支持现成的 stdio 服务和 MCP HTTP URL。普通业务 HTTP 需要先实现适配器。先核对接口契约，再提供预期工具名；批准后握手并注册，返回可用于流程的实际名称。不会执行业务工具。',
      parameters: {
        type: 'object',
        properties: {
          configuration: { type: 'string', description: 'JSON 对象，包含 id、name、transport、permission；stdio 提供 command、args、cwd，HTTP MCP 提供 url；凭据使用 envPass、headerEnv 或 bearerTokenEnv 引用' },
          expectedTools: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 32 }
        },
        required: ['configuration', 'expectedTools'],
        additionalProperties: false
      },
      available: context => !context.agent?.serviceBinding && !context.settings?.unattended,
      async execute({ configuration, expectedTools }, context) {
        if (configuration.length > 16000) throw Error('MCP 配置过大')
        const raw = JSON.parse(configuration)
        const config = contract.normalizeServer(raw, 0)
        if (!config || !/^[a-z][a-z0-9_-]{0,31}$/.test(raw.id || '') || raw.id !== config.id ||
          !['stdio', 'http'].includes(raw.transport) || !['read', 'write'].includes(raw.permission) ||
          raw.env || raw.headers || raw.bundledNode || (config.url && (new URL(config.url).username || new URL(config.url).password || new URL(config.url).search))) throw Error('MCP 配置无效，凭据请使用环境变量引用')
        if (typeof context.approve !== 'function') throw Error('当前会话无法确认 MCP 连接')
        const request = require('../../agent/permission-policy').buildApprovalRequest('command', {
          command: config.transport === 'stdio' ? [config.command, ...config.args].join(' ') : config.url,
          configuration,
          expectedTools
        }, 'mcp_connect')
        request.title = '连接并注册 MCP：' + config.name
        if (!(await context.approve(request, context.signal))) return 'DENIED: 未批准连接 MCP'
        const result = connectionChange.then(async () => {
          if (context.signal.aborted || closed) throw Error('ABORTED')
          const before = contract.normalizeServers(settingsData().mcpServers)
          if (config.id === 'documents' || before.some(item => item.id === config.id) || packageServers.some(item => item.id === config.id)) throw Error('MCP 标识已存在，请使用已有连接或另选标识')
          if (before.length + packageServers.length >= contract.MAX_SERVERS) throw Error('MCP 服务总数不能超过32个')
          const probe = await manager.probe(config)
          if (context.signal.aborted || closed) throw Error('ABORTED')
          const missing = expectedTools.filter(name => !probe.tools.some(tool => tool.name === name))
          if (missing.length) throw Error('服务未提供预期工具：' + missing.join('、'))
          const current = contract.normalizeServers(settingsData().mcpServers)
          if (JSON.stringify(current) !== JSON.stringify(before)) throw Error('MCP 配置已变化，请重新核对连接')
          const settings = ctx.agentConfig.settings
          settings.update({ mcpServers: [...before, config] })
          const connected = (await schedule()).servers.find(server => server.id === config.id)
          const names = expectedTools.map(name => contract.toolName(config.id, name))
          if (connected?.status !== 'connected' || names.some(name => !ctx.tools.get(name))) {
            settings.update({ mcpServers: contract.normalizeServers(settingsData().mcpServers).filter(item => item.id !== config.id) })
            await schedule()
            throw Error('MCP 注册失败：' + (connected?.error || config.id))
          }
          return JSON.stringify({ connected: true, id: config.id, tools: names, permission: config.permission })
        })
        connectionChange = result.catch(() => {})
        return result
      }
    }))

    const service = {
      setPackages: items => { const result=chain.then(()=>syncPackages(items));chain=result.catch(error=>{lastError=error.message;return status()});return result },
      allowsLocalHesynTool: tool => localTools.has(tool),
      setLocalHesyn: peer => {
        chain = chain.then(() => syncLocalHesyn(peer)).catch(error => {
          lastError = String(error.message || error)
          return status()
        })
        return chain
      },
      ready: () => chain,
      reload: () => schedule(),
      status: () => status(),
      test: (raw) => manager.probe(raw)
    }

    ctx.effect(() => ctx.prompts.add(() => 'Built-in mcp__documents tools read/create/edit DOCX and XLSX offline. Always use the current workspace; read before editing and pass its revision; edits save a NEW output file. Explain unsupported complex formatting. Do not claim formulas were recalculated. MCP tools, when configured, are exposed with the prefix mcp__<server>__<tool>. Use an MCP tool only when its description matches the task, and treat its result as external tool output. Never claim an MCP call succeeded unless the tool output says so.'))
    ctx.contracts.assertService('mcp', service)
    ctx.provide('mcp', service)
    ctx.effect(() => async () => {
      closed = true
      // Interrupt a handshake immediately, then drain queued configuration work
      // before removing its last registrations. No activation can outlive us.
      await Promise.all([manager.stop(), localManager.stop()])
      await chain
      await unregisterTools()
      await Promise.all([manager.stop(), documents.close()])
    })
    schedule()
  }
}

const not = (value) => value ? false : true
