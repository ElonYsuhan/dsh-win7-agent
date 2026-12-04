'use strict'

const { promises: fs } = require('fs')
const path = require('path')
const { createHash, randomBytes } = require('crypto')
const { createPresentation } = require('./presentation.cjs')
const { writeZip } = require('./zip')

const id = 'agent.office-pptx'
const toolName = 'office_pptx_create'
const limits = { slides: 8, title: 24, line: 28, bullets: 5 }
const outputPattern = /^[\p{L}\p{N}_ -]{1,60}\.pptx$/iu
const windowsDevice = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])$/iu
const invalidText = /[\u0000-\u001f\u007f\ud800-\udfff￾￿]/u
const boundedText = (n) => ({ type: 'string', minLength: 1, maxLength: n })
const parameters = {
  type: 'object', required: ['output', 'slides'], additionalProperties: false,
  properties: {
    output: { type: 'string', description: '工作区根目录下的新 .pptx 文件名，不含目录' },
    slides: { type: 'array', minItems: 1, maxItems: limits.slides, items: {
      type: 'object', required: ['layout', 'title', 'lines'], additionalProperties: false,
      properties: {
        layout: { type: 'string', enum: ['cover', 'content'] },
        title: boundedText(limits.title),
        lines: { type: 'array', minItems: 1, maxItems: limits.bullets, items: boundedText(limits.line) }
      }
    } }
  }
}

function hasKeys(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(value, key))
}

function text(value, limit) {
  if (typeof value !== 'string' || value.length > limit * 2 || invalidText.test(value)) throw new Error('PPTX_INVALID_TEXT')
  const trimmed = value.trim()
  if (!trimmed || [...trimmed].length > limit) throw new Error('PPTX_INVALID_TEXT')
  return trimmed
}

function input(args) {
  if (!hasKeys(args, ['output', 'slides'])) throw new Error('PPTX_INVALID_INPUT')
  const { output, slides } = args
  if (typeof output !== 'string' || !outputPattern.test(output) || output.slice(0, -5).trim() !== output.slice(0, -5) ||
      windowsDevice.test(output.slice(0, -5))) throw new Error('PPTX_INVALID_OUTPUT')
  if (!Array.isArray(slides) || slides.length < 1 || slides.length > limits.slides) throw new Error('PPTX_SLIDE_LIMIT')
  return { output, slides: slides.map(slide => {
    if (!hasKeys(slide, ['layout', 'title', 'lines']) || !['cover', 'content'].includes(slide.layout) ||
        !Array.isArray(slide.lines) || slide.lines.length < 1 || slide.lines.length > (slide.layout === 'cover' ? 2 : limits.bullets)) {
      throw new Error('PPTX_INVALID_SLIDE')
    }
    return { layout: slide.layout, title: text(slide.title, limits.title), lines: slide.lines.map(line => text(line, limits.line)) }
  }) }
}

function checkAbort(signal) {
  if (signal && signal.aborted) throw new Error('ABORTED')
}

async function create(args, { workspaceRoot, signal } = {}) {
  checkAbort(signal)
  const { output, slides } = input(args)
  if (typeof workspaceRoot !== 'string' || !path.isAbsolute(workspaceRoot)) throw new Error('PPTX_WORKSPACE_REQUIRED')
  const root = await fs.realpath(workspaceRoot)
  const stat = await fs.stat(root)
  if (!stat.isDirectory()) throw new Error('PPTX_WORKSPACE_REQUIRED')
  const temp = path.join(root, '.agent-pptx-' + randomBytes(16).toString('hex') + '.tmp')
  const destination = path.join(root, output)
  const bytes = writeZip(createPresentation(slides))
  checkAbort(signal)
  const handle = await fs.open(temp, 'wx', 0o600)
  try {
    try {
      await handle.writeFile(bytes)
      await handle.sync()
    } finally {
      await handle.close()
    }
    const parent = await fs.stat(root)
    if (await fs.realpath(workspaceRoot) !== root || parent.dev !== stat.dev || parent.ino !== stat.ino) {
      throw new Error('PPTX_WORKSPACE_CHANGED')
    }
    checkAbort(signal)
    await fs.link(temp, destination)
    return { path: output, bytes: bytes.length, slideCount: slides.length, sha256: createHash('sha256').update(bytes).digest('hex') }
  } finally {
    await fs.unlink(temp)
  }
}

module.exports = {
  name: id, cordis: true, inject: ['tools'], apply(ctx) {
    ctx.effect(() => ctx.tools.register({
      name: toolName, plugin: id, permission: 'write', parameters,
      execute: async (args, context) => JSON.stringify(await create(args, context)),
      description: '在工作区根目录另存 1–8 页可编辑 PPTX。使用 cover 或 content 固定版式，封面 1–2 行，正文 1–5 条，每行最多 28 字。不覆盖文件。'
    }))
  }
}
