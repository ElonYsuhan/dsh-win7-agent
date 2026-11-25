'use strict'

const fs = require('fs').promises
const path = require('path')
const crypto = require('crypto')
const { previewBytes } = require('../knowledge/file-preview')

const LIMIT = 24 * 1024 * 1024
const MARKER = '\n\n[Agent 附件]\n'
const CONTENT_MARKER = '\n\n[附件正文，仅供参考]\n'
const ID = /^[0-9a-f-]{36}$/

function attachError(status, message) {
  return Object.assign(Error(message), { status })
}

function scopeDir(root, scope) {
  return path.join(root, crypto.createHash('sha256').update(scope).digest('hex'))
}

async function readUpload(request) {
  const chunks = []
  let length = 0
  for await (const chunk of request) {
    length += chunk.length
    if (length <= LIMIT) chunks.push(chunk)
  }
  if (length > LIMIT) throw attachError(413, 'ATTACHMENT_TOO_LARGE')
  return Buffer.concat(chunks)
}

function refs(text) {
  const index = text.lastIndexOf(MARKER)
  if (index === -1) return []
  let list
  try { list = JSON.parse(text.slice(index + MARKER.length)) } catch (_) { return [] }
  return Array.isArray(list) && list.length <= 8 && list.every(item => item && ID.test(item.id) && typeof item.name === 'string') ? list : []
}

async function upload(root, scope, originalName, bytes) {
  let name = typeof originalName === 'string' ? originalName.replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '_').trim().slice(0, 180).replace(/[. ]+$/, '') : ''
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = '_' + name
  if (!name || /^\.+$/.test(name)) throw attachError(400, 'ATTACHMENT_NAME_INVALID')
  if (!Buffer.isBuffer(bytes) || bytes.length > LIMIT) throw attachError(413, 'ATTACHMENT_TOO_LARGE')
  const folder = scopeDir(root, scope)
  const id = crypto.randomUUID()
  await fs.mkdir(folder, { recursive: true })
  const target = path.join(folder, id)
  await fs.mkdir(target)
  try {
    await fs.writeFile(path.join(target, name), bytes, { flag: 'wx' })
  } catch (error) {
    await fs.rmdir(target).catch(() => {})
    throw error
  }
  return { id, name, size: bytes.length }
}

async function file(root, scope, id) {
  if (typeof id !== 'string' || !ID.test(id)) throw attachError(400, 'ATTACHMENT_ID_INVALID')
  const folder = path.join(scopeDir(root, scope), id)
  const names = await fs.readdir(folder).catch(error => {
    if (error.code === 'ENOENT') throw attachError(404, 'ATTACHMENT_NOT_FOUND')
    throw error
  })
  if (names.length !== 1) throw attachError(404, 'ATTACHMENT_NOT_FOUND')
  return { name: names[0], path: path.join(folder, names[0]) }
}

async function modelText(root, scope, text) {
  const attachments = refs(text)
  if (!attachments.length) return text
  const summaries = []
  let remaining = 64000
  for (const { id } of attachments) {
    const attachment = await file(root, scope, id)
    const bytes = await fs.readFile(attachment.path)
    let content = ''
    try {
      const preview = previewBytes(bytes, attachment.name)
      if (preview.kind === 'office') content = preview.text
      if (preview.kind === 'text' || preview.kind === 'markdown') {
        const encoding = bytes[0] === 255 && bytes[1] === 254 ? 'utf-16le' : bytes[0] === 254 && bytes[1] === 255 ? 'utf-16be' : 'utf-8'
        content = new TextDecoder(encoding, { fatal: true }).decode(bytes)
      }
    } catch (_) { /* 原件仍可打开或下载。 */ }
    const length = Math.min(remaining, Math.ceil(64000 / attachments.length))
    summaries.push({ name: attachment.name, ...(content ? { text: content.slice(0, length), truncated: content.length > length } : { notice: '已保存原件，当前没有可读取的文本。' }) })
    remaining -= Math.min(content.length, length)
  }
  return text + CONTENT_MARKER + JSON.stringify(summaries)
}

function displayText(text) {
  if (typeof text !== 'string') return text
  const index = text.indexOf(CONTENT_MARKER)
  return index >= 0 && refs(text.slice(0, index)).length ? text.slice(0, index) : text
}

function displayMessages(messages) {
  if (!Array.isArray(messages)) return messages
  return messages.map(message => {
    if (message.role !== 'user') return message
    return { ...message, content: Array.isArray(message.content)
      ? message.content.map(part => part.type === 'text' ? { ...part, text: displayText(part.text) } : part)
      : displayText(message.content) }
  })
}

module.exports = { LIMIT, upload, file, readUpload, refs, modelText, displayText, displayMessages }
