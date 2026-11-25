'use strict'

const VERSION = 1
// JSON envelope limit for host results carrying base64 artifacts.
const MAX_HOST_RESULT_BYTES = 8 * 1024 * 1024
const NAME = /^(?!.*__)[A-Za-z][A-Za-z0-9_-]{0,23}$/
const IMAGE_DATA_URL = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/
const MAX_MESSAGE_IMAGES = 4
const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const MAX_MESSAGE_IMAGE_BYTES = 20 * 1024 * 1024
/** @param {string} message */
function fail(message) {
  /** @type {Error & { status?: number }} */
  const error = new Error(message)
  error.status = 400
  throw error
}
function imageBytes(dataUrl) {
  return Math.floor((dataUrl.length - dataUrl.indexOf(',') - 1) * 3 / 4)
}
function tools(value) {
  if (!Array.isArray(value) || value.length > 64) fail('HOST_TOOLS_INVALID')
  const names = new Set()
  return value.map(tool => {
    if (!tool || !NAME.test(tool.name) || names.has(tool.name) || !['read', 'write', 'command'].includes(tool.permission)) fail('HOST_TOOL_INVALID')
    names.add(tool.name)
    if (!tool.parameters || tool.parameters.type !== 'object' || JSON.stringify(tool.parameters).length > 16000) fail('HOST_SCHEMA_INVALID')
    return { name: tool.name, description: String(tool.description || '').slice(0, 2000), permission: tool.permission, parameters: tool.parameters }
  })
}
function message(value) {
  if (!value || typeof value.text !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/.test(value.requestId || '')) fail('MESSAGE_INVALID')
  // 图片只接受内联 data URL，数量和字节都设上限；纯图片消息允许空文本。
  const images = value.images === undefined ? [] : value.images
  if (!Array.isArray(images) || images.length > MAX_MESSAGE_IMAGES) fail('MESSAGE_IMAGES_INVALID')
  let imageTotal = 0
  for (const image of images) {
    if (typeof image !== 'string' || !IMAGE_DATA_URL.test(image)) fail('MESSAGE_IMAGES_INVALID')
    const bytes = imageBytes(image)
    if (bytes > MAX_IMAGE_BYTES) fail('MESSAGE_IMAGE_TOO_LARGE')
    imageTotal += bytes
  }
  if (imageTotal > MAX_MESSAGE_IMAGE_BYTES) fail('MESSAGE_IMAGES_TOO_LARGE')
  if (!value.text.trim() && images.length === 0) fail('MESSAGE_INVALID')
  // 远程面板声明的渲染能力：只透传给 Agent 协商生成式 UI，不参与权限判断。
  const rendererCapabilities = value.rendererCapabilities === undefined ? null : value.rendererCapabilities
  if (rendererCapabilities !== null) {
    if (!rendererCapabilities || typeof rendererCapabilities !== 'object' || Array.isArray(rendererCapabilities)) fail('RENDERER_CAPABILITIES_INVALID')
    if (JSON.stringify(rendererCapabilities).length > 16000) fail('RENDERER_CAPABILITIES_INVALID')
  }
  // Serialized UTF-8 bytes are bounded at the HTTP boundary; do not reject an
  // otherwise valid long conversation because of a separate message-count cap.
  if (value.history !== undefined && (!Array.isArray(value.history) || value.history.some(item => !item || !['user', 'assistant', 'tool'].includes(item.role)))) fail('HISTORY_INVALID')
  return { text: value.text, requestId: value.requestId, history: value.history || [], memory: null, images, rendererCapabilities }
}
module.exports = { VERSION, MAX_HOST_RESULT_BYTES, NAME, tools, message, imageLimits: { maxImages: MAX_MESSAGE_IMAGES, maxImageBytes: MAX_IMAGE_BYTES, maxTotalBytes: MAX_MESSAGE_IMAGE_BYTES } }
