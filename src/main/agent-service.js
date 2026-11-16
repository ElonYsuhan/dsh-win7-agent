'use strict'

// Loopback transport for the application's existing Cordis host and AgentPool.
const fs = require('fs')
const net = require('net')
const path = require('path')
const crypto = require('crypto')
const DEFAULT_PORT = 18090
const LOOPBACK = '127.0.0.1'
const hash = value => crypto.createHash('sha256').update(value).digest('hex')

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, LOOPBACK, () => { const port = server.address().port; server.close(() => resolve(port)) })
  })
}
async function preferredPort(preferred) {
  const free = await new Promise(resolve => {
    const server = net.createServer()
    server.once('error', () => resolve(false))
    server.listen(preferred, LOOPBACK, () => server.close(() => resolve(true)))
  })
  return free ? preferred : freePort()
}
class AgentService {
  constructor(options) {
    this.root = options.root
    this.home = options.home
    this.settingsHome = options.settingsHome || ''
    this.plugins = options.plugins || null
    this.pool = options.pool || null
    this.directKey = ''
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
        const port = await preferredPort(DEFAULT_PORT)
        const config = this.ensureConfig(port)
        const candidates = [path.join(this.root, 'agent-service', 'index.js'), path.join(this.root, 'service', 'index.js')]
        const entry = candidates.find(file => fs.existsSync(file))
        if (!entry) throw Error('AGENT_SERVICE_ENTRY_MISSING')
        this.service = await require(entry).createService({ config, home: path.join(this.home, 'data'), plugins: this.plugins, pool: this.pool })
        const address = this.service.server.address()
        this.state = { running: true, address: address.address + ':' + address.port, port: address.port, startedAt: Date.now(), error: '' }
        return this.status()
      } catch (error) {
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
      if (service) await service.close()
      this.state = { running: false, address: '', port: 0, startedAt: 0, error: '' }
      return this.status()
    })
    this.pending = action.catch(() => {})
    return action
  }
  status() {
    const address = this.state.address ? 'http://' + this.state.address : ''
    return { running: Boolean(this.service), address, port: this.state.port, ip: LOOPBACK, key: this.directKey,
      connectUrl: address && this.directKey ? address + '/?key=' + this.directKey : '', error: this.state.error || '', configPath: this.configPath() }
  }
  dispose() { return this.stop() }
}
module.exports = { AgentService, DEFAULT_PORT }
