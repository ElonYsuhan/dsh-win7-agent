'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const trial = require('./document-preview-trial.cjs')
const standalone = require('../release/validation/office-engine-091-poc/directory-server.cjs')
const app = '127.0.0.1:18787'
const alias = 'document-preview.localhost:18787'
const request = (host, url, method = 'GET', remoteAddress = '127.0.0.1') => ({ headers: { host }, url, method, socket: { remoteAddress } })

function call(handler, req, ordinary = false) {
  const headers = Object.create(null)
  if (ordinary) headers['x-frame-options'] = 'DENY'
  let status, body
  const response = {
    setHeader(name, value) { headers[name.toLowerCase()] = value },
    removeHeader(name) { delete headers[name.toLowerCase()] },
    writeHead(code, values = {}) {
      status = code
      for (const [key, value] of Object.entries(values)) this.setHeader(key, value)
      return this
    },
    end(data) { body = data },
  }
  const handled = handler(req, response, req.url)
  return { handled, status, headers, body }
}

const wrapper = '/__document-preview-trial/frame'
const source = fs.readFileSync(path.join(__dirname, '../src/renderer/index.html'))
const html = trial.inject(request(app, '/'), '/', source)
assert.ok(html.includes('/__document-preview-trial/activate.js'))
assert.equal(html.match(/<meta http-equiv="Content-Security-Policy"[^>]*>/i)?.[0], source.toString().match(/<meta http-equiv="Content-Security-Policy"[^>]*>/i)?.[0])
assert.equal(trial.inject(request(alias, '/'), '/', source), source)
assert.equal(trial.inject(request(app, '/', 'GET', '192.0.2.1'), '/', source), source)
assert.equal(trial.inject(request(app, '/panel.js'), '/panel.js', source), source)

const frame = call(trial.product, request(app, wrapper), true)
assert.equal(frame.status, 200)
assert.ok(!('x-frame-options' in frame.headers))
assert.equal(frame.headers['content-security-policy'], `default-src 'none'; frame-src http://${alias}; style-src 'unsafe-inline'; frame-ancestors http://${app}; base-uri 'none'; form-action 'none'`)
assert.match(frame.body, /sandbox="allow-scripts allow-same-origin"/)
assert.ok(frame.body.includes(`src="http://${alias}/"`))
assert.equal(call(trial.product, request(alias, wrapper), true).handled, false)
assert.equal(call(trial.product, request(app, wrapper, 'POST'), true).handled, false)
assert.equal(call(trial.product, request(app, '/api/health'), true).headers['x-frame-options'], 'DENY')
assert.equal(call(trial.product, request(app, '/__document-preview-trial/activate.js')).status, 200)
assert.equal(call(trial.fixture, request(app, '/')).handled, false)
assert.equal(call(trial.fixture, request(alias, '/', 'GET', '192.0.2.1')).status, 403)

const demo = call(trial.fixture, request(alias, '/'))
assert.equal(demo.status, 200)
assert.ok(!('x-frame-options' in demo.headers))
assert.match(demo.headers['content-security-policy'], /frame-ancestors http:\/\/127\.0\.0\.1:18787$/)
assert.ok(!('access-control-allow-origin' in demo.headers))
for (const ext of ['docx', 'pptx', 'xlsx', 'pdf']) {
  const sample = call(trial.fixture, request(alias, '/sample.' + ext))
  assert.equal(sample.status, 200)
  assert.equal(sample.headers['x-frame-options'], 'DENY')
}
for (const url of ['/api/health', '/api/fs/raw', '/__document-preview-trial/frame', '/%2e%2e/settings.json']) {
  assert.equal(call(trial.fixture, request(alias, url)).status, 404)
}
assert.equal(call(trial.fixture, request(alias, '/api/shutdown', 'POST')).status, 405)
assert.equal(call(standalone.listeners('request')[0], request('127.0.0.1:18791', '/')).headers['x-frame-options'], 'DENY')
const configs = JSON.parse(fs.readFileSync(path.join(__dirname, 'launch.json'), 'utf8')).configurations
assert.deepEqual(configs.filter(entry => entry.runtimeArgs?.some(arg => arg.includes('DSH_DOCUMENT_PREVIEW_TRIAL'))).map(entry => entry.port), [18787])
console.log('PASS: synthetic-only origin, module serving, blocked native routes, exact frame policies and 18787-only launch flag; no browser automation or server startup.')
