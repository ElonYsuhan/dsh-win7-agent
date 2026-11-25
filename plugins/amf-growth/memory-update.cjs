'use strict'

const crypto = require('crypto')
const { text } = require('./protocol.cjs')

function topicId(kind, topic) {
  const key = text(topic, 120).normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ')
  return crypto.createHash('sha256').update(`${kind}:${key}`).digest('hex').slice(0, 40)
}

// Versioned IDs keep history and ordering in AMF v1 exports without changing the payload schema.
function activeMemories(memories) {
  const topics = new Map()
  const legacy = new Set()
  for (const memory of memories) {
    const match = /^amfu\.([a-f0-9]{40})\.(\d{12})$/.exec(memory.id)
    if (!match) {
      legacy.add(memory)
      continue
    }
    const [, topic, revision] = match
    const previous = topics.get(topic)
    if (!previous || previous.memory.id < memory.id) topics.set(topic, { memory, revision: Number(revision) })
  }
  return { topics, legacy }
}

function updateMemory(memories, kind, content, topic) {
  const { topics, legacy } = activeMemories(memories)
  if (topic === undefined) {
    if ([...topics.values()].some(entry => entry.memory.kind === kind && entry.memory.content === content) ||
        [...legacy].some(memory => memory.kind === kind && memory.content === content)) return null
    return crypto.randomBytes(16).toString('hex')
  }
  const key = topicId(kind, topic)
  const previous = topics.get(key)
  if (previous && previous.memory.content === content) return null
  const revision = String(previous ? previous.revision + 1 : 1).padStart(12, '0')
  if (revision.length !== 12) throw Error('AMF_MEMORY_REVISION_LIMIT')
  return `amfu.${key}.${revision}`
}

module.exports = { activeMemories, topicId, updateMemory }
