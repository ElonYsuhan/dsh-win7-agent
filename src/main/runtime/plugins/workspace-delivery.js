'use strict'

const path = require('path')
const { promises: fs } = require('fs')
const { isInside } = require('../../agent/path-guard')
const { createWorkspaceLayouts } = require('./workspace-layouts')

const plugin = 'core/workspace-delivery'
const maxPaths = 12
const maxPathLength = 512

// Use a portable workspace-relative spelling, not an absolute path, URL or NTFS stream.
function receiptPath(value) {
  if (typeof value !== 'string' || !value || value.length > maxPathLength || /[\x00-\x1f\x7f:*?"<>|]/.test(value)) return null
  const relative = value.replace(/\\/g, '/').replace(/^\.\//, '')
  return relative.split('/').every(part => part && part !== '.' && part !== '..' && !/[. ]$/.test(part) &&
    !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?: *\.|$)/i.test(part)) ? relative : null
}

function checkAbort(signal) {
  if (signal?.aborted) throw new Error('ABORTED')
}

const identity = stat => [stat.dev, stat.ino, stat.birthtimeNs].join(':')

async function publishFiles({ paths }, { workspaceRoot, signal }) {
  checkAbort(signal)
  if (typeof workspaceRoot !== 'string' || !path.isAbsolute(workspaceRoot)) throw new Error('WORKSPACE_NOT_SET')
  if (!Array.isArray(paths) || paths.length < 1 || paths.length > maxPaths) throw new Error('PUBLISH_FILES_LIMIT')
  const relativePaths = paths.map(receiptPath)
  if (relativePaths.some(p => !p)) throw new Error('PUBLISH_FILES_INVALID_PATH')
  const root = await fs.realpath(workspaceRoot).catch(() => { throw new Error('WORKSPACE_NOT_SET') })
  const rootStat = await fs.stat(root, { bigint: true }).catch(() => { throw new Error('WORKSPACE_NOT_SET') })
  if (!rootStat.isDirectory()) throw new Error('WORKSPACE_NOT_SET')
  const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep
  const files = new Map()
  for (const [index, relative] of relativePaths.entries()) {
    checkAbort(signal)
    const target = path.resolve(root, relative)
    if (!isInside(root, target)) throw new Error('PUBLISH_FILES_OUTSIDE_WORKSPACE')
    try {
      const real = await fs.realpath(target)
      if (!isInside(root, real) || !real.startsWith(rootPrefix)) throw new Error('PUBLISH_FILES_OUTSIDE_WORKSPACE')
      const name = path.relative(root, real).split(path.sep).join('/')
      const stat = await fs.stat(real, { bigint: true })
      if (receiptPath(name) !== name || !stat.isFile() || await fs.realpath(real) !== real || !Number.isSafeInteger(Number(stat.size))) {
        throw new Error('PUBLISH_FILES_NOT_REGULAR_FILE')
      }
      files.set(name, { path: name, bytes: Number(stat.size), fileIdentity: identity(stat) })
    } catch (error) {
      // Report the input index rather than leaking paths through native error text.
      const reason = error.message.startsWith('PUBLISH_FILES_') ? error.message : 'PUBLISH_FILES_UNAVAILABLE'
      throw new Error(reason + ': paths[' + index + ']')
    }
  }
  const currentRoot = await fs.realpath(workspaceRoot).catch(() => '')
  const currentStat = currentRoot === root && await fs.stat(root, { bigint: true }).catch(() => null)
  const rootIdentity = identity(rootStat)
  if (!currentStat?.isDirectory() || identity(currentStat) !== rootIdentity) throw new Error('PUBLISH_FILES_WORKSPACE_CHANGED')
  checkAbort(signal)
  return JSON.stringify({ type: 'workspace-files', version: 1, rootIdentity, files: [...files.values()] })
}

module.exports = {
  name: plugin,
  inject: ['tools', 'agentConfig'],
  apply(ctx) {
    const { home, settings } = ctx.agentConfig
    const layouts = createWorkspaceLayouts(home || (settings?.file ? path.dirname(settings.file) : ''))
    ctx.provide('workspaceLayouts', layouts)
    ctx.effect(() => () => layouts.close())
    ctx.effect(() => ctx.tools.register({
      name: 'publish_files',
      plugin,
      permission: 'read',
      available: context => Boolean(context.workspaceRoot || context.agent?.workspaceRoot),
      description: 'Publish existing workspace deliverables (including scripts) as file actions in chat. Only checks existing regular files; never creates, modifies or uploads files. Pass up to 12 workspace-relative paths.',
      parameters: {
        type: 'object', additionalProperties: false, required: ['paths'], properties: {
          paths: { type: 'array', minItems: 1, maxItems: maxPaths, items: { type: 'string', minLength: 1, maxLength: maxPathLength } }
        }
      },
      execute: publishFiles
    }))
  }
}
