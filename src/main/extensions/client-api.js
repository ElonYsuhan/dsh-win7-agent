'use strict'
const fs = require('fs'), path = require('path'), crypto = require('crypto')
const { relativeFile } = require('../contracts/extensions')
// Namespace/version gates, not a sandbox for trusted main-process plugins.
class ClientApi {
  constructor(record, directory, plugin) { this.record = record; this.directory = directory; this.plugin = plugin; this.calls = new Map(); this.closing = new Set() }
  current(data) {
    const record = data && this.record(data.id)
    if (!record || !record.manifest.client || this.closing.has(data.id)) throw Error('PLUGIN_CLIENT_INACTIVE')
    if (record.digest !== data.digest || record.manifest.version !== data.version) throw Error('PLUGIN_CLIENT_STALE')
    return record
  }
  read(data) {
    const record = this.current(data), file = relativeFile(data.path), client = record.manifest.client
    if (!file.startsWith(client.root + '/') || !Object.prototype.hasOwnProperty.call(record.manifest.files, file)) throw Error('PLUGIN_CLIENT_FILE_FORBIDDEN')
    const root = fs.realpathSync(this.directory(record)), filename = path.join(root, ...file.split('/')), real = fs.realpathSync(filename)
    if (!real.startsWith(root + path.sep) || !fs.lstatSync(filename).isFile()) throw Error('PLUGIN_CLIENT_FILE_FORBIDDEN')
    const bytes = fs.readFileSync(filename)
    if (crypto.createHash('sha256').update(bytes).digest('hex') !== record.manifest.files[file]) throw Error('PLUGIN_CLIENT_FILE_TAMPERED')
    return { data: bytes.toString('base64') }
  }
  source(data) {
    const record = this.current(data), entry = record.manifest.client.entry
    this.read({ ...data, path: entry })
    return { url: require('url').pathToFileURL(path.join(this.directory(record), ...entry.split('/'))).href,
      integrity: 'sha256-' + Buffer.from(record.manifest.files[entry], 'hex').toString('base64'), path: entry }
  }
  async call(data) {
    const record = this.current(data)
    if (!record.manifest.client.methods.includes(data.method)) throw Error('PLUGIN_CLIENT_METHOD_FORBIDDEN')
    const plugin = this.plugin(data.id), handlers = plugin && plugin.clientMethods
    if (!handlers || !Object.prototype.hasOwnProperty.call(handlers, data.method) || typeof handlers[data.method] !== 'function') throw Error('PLUGIN_CLIENT_METHOD_UNAVAILABLE')
    const input = JSON.stringify(data.input === undefined ? null : data.input)
    if (input.length > 1024 * 1024) throw Error('PLUGIN_CLIENT_INPUT_TOO_LARGE')
    const calls = this.calls.get(data.id) || new Set()
    if (calls.size >= 32) throw Error('PLUGIN_CLIENT_BUSY')
    this.calls.set(data.id, calls)
    const controller = new AbortController(), item = { controller, done: null }
    item.done = Promise.resolve().then(() => handlers[data.method](JSON.parse(input), { signal: controller.signal })).then(result => {
      if (controller.signal.aborted) throw Error('ABORTED')
      const value = JSON.stringify(result === undefined ? null : result)
      if (value.length > 1024 * 1024) throw Error('PLUGIN_CLIENT_RESULT_TOO_LARGE')
      return JSON.parse(value)
    }).finally(() => { calls.delete(item); if (!calls.size) this.calls.delete(data.id) })
    calls.add(item)
    return item.done
  }
  activate(id) { this.closing.delete(id) }
  async deactivate(id) {
    this.closing.add(id)
    const calls = [...(this.calls.get(id) || [])]
    for (const item of calls) item.controller.abort()
    await Promise.allSettled(calls.map(item => item.done))
  }
  async close() { await Promise.all([...this.calls.keys()].map(id => this.deactivate(id))) }
}
module.exports = { ClientApi }
