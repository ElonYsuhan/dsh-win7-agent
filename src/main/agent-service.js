'use strict'

// Loopback transport for the application's existing Cordis host and AgentPool.
const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { listenLocalLink } = require('./hesyn-local-link')
const DEFAULT_PORT = 18090
const LOOPBACK = '127.0.0.1'
const hash = value => crypto.createHash('sha256').update(value).digest('hex')

// 只把普通局域网 IPv4 暴露给可选的多机访问；回环、链路本地和 VPN 测试网段不参与。
function privateLan(ip) {
  const parts = String(ip || '').split('.').map(Number)
  if (parts.length !== 4 || parts.some(value => !Number.isInteger(value) || value < 0 || value > 255)) return false
  const [a, b] = parts
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}
function lanInterfaces() {
  const result = []
  let interfaces = {}
  try { interfaces = os.networkInterfaces() } catch (error) { return result }
  for (const name of Object.keys(interfaces)) {
    for (const info of interfaces[name] || []) {
      if (!info || info.internal || (info.family !== 'IPv4' && info.family !== 4)) continue
      if (!net.isIPv4(info.address) || !privateLan(info.address)) continue
      if (!result.some(item => item.address === info.address)) result.push({ address: info.address, netmask: info.netmask })
    }
  }
  // 常见局域网优先 192.168.x，其次 10.x、172.16-31.x，避免先把 VPN 网段报给用户。
  const rank = ip => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : 2)
  return result.sort((left, right) => rank(left.address) - rank(right.address) || left.address.localeCompare(right.address))
}
function lanAddresses() { return lanInterfaces().map(item => item.address) }

async function freePort(host) {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, host || LOOPBACK, () => { const port = server.address().port; server.close(() => resolve(port)) })
  })
}
async function preferredPort(preferred, host) {
  const probe = listenHost => new Promise(resolve => {
    const server = net.createServer()
    server.once('error', () => resolve(false))
    server.listen(preferred, listenHost || LOOPBACK, () => server.close(() => resolve(true)))
  })
  // Windows may accept a wildcard bind while a specific loopback listener owns
  // the same port. Local requests would then reach that other service.
  const free = await probe(host) && (host === LOOPBACK || await probe(LOOPBACK))
  return free ? preferred : freePort(host)
}
class AgentService {
  constructor(options) {
    this.root = options.root
    this.home = options.home
    this.settingsHome = options.settingsHome || ''
    this.plugins = options.plugins || null
    this.pool = options.pool || null
    this.directKey = ''
    this.localLink = options.localLink === true
    this.closeLocalLink = null
    this.service = null
    this.pending = Promise.resolve()
    this.state = { running: false, address: '', port: 0, startedAt: 0, error: '' }
  }
  attach(plugins, pool) {
    if (this.service) throw Error('AGENT_SERVICE_RUNNING')
    if (!plugins || !pool) throw Error('AGENT_SERVICE_RUNTIME_REQUIRED')
    this.plugins = plugins
    this.pool = pool
  }
  configPath() { return path.join(this.home, 'config.json') }
  ensureConfig(port) {
    fs.mkdirSync(this.home, { recursive: true })
    let config = null
    try { config = JSON.parse(fs.readFileSync(this.configPath(), 'utf8')) } catch (error) {
      if (error.code !== 'ENOENT') throw Error('AGENT_SERVICE_CONFIG_INVALID: ' + error.message)
    }
    if (config && (!Array.isArray(config.users) || !config.users.length || !Array.isArray(config.hosts) || !config.hosts.length)) throw Error('AGENT_SERVICE_CONFIG_INVALID')
    if (!config) {
      const userToken = crypto.randomBytes(32).toString('base64url')
      const hostToken = crypto.randomBytes(32).toString('base64url')
      config = { users: [{ id: 'local', tokenHash: hash(userToken), hosts: ['local'] }], hosts: [{ id: 'local', tokenHash: hash(hostToken), users: ['local'], tools: {} }] }
    }
    config.publicOrigin = 'http://' + LOOPBACK + ':' + port
    config.host = LOOPBACK
    // 默认面向局域网提供：有私有 IPv4 时监听全部网卡，并用局域网地址作为连接地址。
    const lan = this.localLink ? [] : lanAddresses()
    if (lan.length) {
      config.publicOrigin = 'http://' + lan[0] + ':' + port
      config.host = '0.0.0.0'
      config.allowInsecureLan = true
    } else {
      delete config.allowInsecureLan
    }
    config.port = port
    config.panelOrigins = ['*']
    delete config.settingsHome
    delete config.modelsFile
    if (this.settingsHome) { config.licensingHome = this.settingsHome; config.allowPanelSettings = true }
    if (typeof config.directKey !== 'string' || !/^[A-Za-z0-9_-]{16,256}$/.test(config.directKey)) config.directKey = crypto.randomBytes(24).toString('base64url')
    this.directKey = config.directKey
    fs.writeFileSync(this.configPath(), JSON.stringify(config, null, 2) + '\n')
    return config
  }
  start() {
    const action = this.pending.then(async () => {
      if (this.service) return this.status()
      if (!this.plugins || !this.pool) throw Error('AGENT_SERVICE_RUNTIME_REQUIRED')
      try {
        const listenHost = !this.localLink && lanAddresses().length ? '0.0.0.0' : LOOPBACK
        const port = await preferredPort(DEFAULT_PORT, listenHost)
        const config = this.ensureConfig(port)
        if (this.localLink) {
          config.directKey = crypto.randomBytes(32).toString('hex')
          config.panelOrigins = []
          config.allowDesktopFileOrigin = true
        }
        const candidates = [path.join(this.root, 'agent-service', 'index.js'), path.join(this.root, 'service', 'index.js')]
        const entry = candidates.find(file => fs.existsSync(file))
        if (!entry) throw Error('AGENT_SERVICE_ENTRY_MISSING')
        this.service = await require(entry).createService({ config, home: path.join(this.home, 'data'), plugins: this.plugins, pool: this.pool })
        const address = this.service.server.address()
        this.state = { running: true, address: address.address + ':' + address.port, port: address.port, startedAt: Date.now(), error: '' }
        if (this.localLink) {
          const mcp = this.plugins.get('mcp')
          void mcp.setLocalHesyn(null)
          this.closeLocalLink = await listenLocalLink({ port: address.port, key: config.directKey },
            peer => { void mcp.setLocalHesyn(peer) })
        }
        return this.status()
      } catch (error) {
        if (this.service) await this.service.close().catch(() => {})
        this.service = null
        this.state = { running: false, address: '', port: 0, startedAt: 0, error: error.message }
        throw error
      }
    })
    this.pending = action.catch(() => {})
    return action
  }
  stop() {
    const action = this.pending.then(async () => {
      const service = this.service
      this.service = null
      if (this.closeLocalLink) await this.closeLocalLink()
      this.closeLocalLink = null
      if (service) await service.close()
      this.state = { running: false, address: '', port: 0, startedAt: 0, error: '' }
      return this.status()
    })
    this.pending = action.catch(() => {})
    return action
  }
  status() {
    if (this.localLink) return { running: Boolean(this.service), port: this.state.port, error: this.state.error || '' }
    const lanUrls = this.state.port ? lanAddresses().map(ip => 'http://' + ip + ':' + this.state.port) : []
    const address = this.state.port ? (lanUrls[0] || 'http://' + LOOPBACK + ':' + this.state.port) : ''
    return { running: Boolean(this.service), address, port: this.state.port, ip: lanUrls.length ? lanUrls[0].replace(/^http:\/\//, '').replace(/:\d+$/, '') : LOOPBACK, key: this.directKey,
      connectUrl: address && this.directKey ? address + '/?key=' + this.directKey : '',
      error: this.state.error || '', configPath: this.configPath() }
  }
  dispose() { return this.stop() }
}
module.exports = { AgentService, DEFAULT_PORT, lanInterfaces }
