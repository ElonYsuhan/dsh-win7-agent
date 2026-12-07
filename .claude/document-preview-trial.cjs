'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { createFixtureHandler } = require('../release/validation/office-engine-091-poc/directory-server.cjs')

const productHost = '127.0.0.1:18787'
const productOrigin = `http://${productHost}`
const fixtureHost = 'document-preview.localhost:18787'
const fixtureOrigin = `http://${fixtureHost}`
const prefix = '/__document-preview-trial/'
const handleFixture = createFixtureHandler([fixtureHost], productOrigin)
const activator = fs.readFileSync(path.join(__dirname, 'document-preview-trial.js'))
const wrapper = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>文档预览试用</title>
<style>html,body{height:100%;margin:0}iframe{display:block;width:100%;height:100%;border:0}</style>
<iframe sandbox="allow-scripts allow-same-origin" referrerpolicy="no-referrer" title="四种原件预览样本" src="${fixtureOrigin}/"></iframe></html>`

function fixture(request, response) {
  if (request.headers.host !== fixtureHost) return false
  if (request.socket.remoteAddress !== '127.0.0.1') {
    response.writeHead(403).end()
  } else {
    handleFixture(request, response)
  }
  return true
}

function product(request, response, pathname) {
  if (request.headers.host !== productHost || request.method !== 'GET' || request.socket.remoteAddress !== '127.0.0.1') return false
  if (pathname === prefix + 'activate.js') {
    response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' }).end(activator)
    return true
  }
  if (pathname !== prefix + 'frame') return false
  response.removeHeader('X-Frame-Options')
  response.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': `default-src 'none'; frame-src ${fixtureOrigin}; style-src 'unsafe-inline'; frame-ancestors ${productOrigin}; base-uri 'none'; form-action 'none'`,
  }).end(wrapper)
  return true
}

function inject(request, pathname, bytes) {
  if (request.headers.host !== productHost || request.socket.remoteAddress !== '127.0.0.1' || !['/', '/index.html'].includes(pathname)) return bytes
  return bytes.toString('utf8').replace('</body>', `<script src="${prefix}activate.js"></script>\n</body>`)
}

module.exports = { fixture, product, inject }
