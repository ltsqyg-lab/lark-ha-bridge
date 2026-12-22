/**
 * Persistent runtime state for message deduplication and group-poll checkpoints.
 */
import fs from 'node:fs'
import path from 'node:path'

const MAX_SEEN_IDS = 1000

export function createEmptyState() {
  return {
    processedIds: [],
    sentIds: [],
    chatWatermarks: {},
  }
}

export function loadState(statePath) {
  try {
    if (!fs.existsSync(statePath)) return createEmptyState()
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    return {
      processedIds: Array.isArray(parsed.processedIds) ? parsed.processedIds.slice(-MAX_SEEN_IDS) : [],
      sentIds: Array.isArray(parsed.sentIds) ? parsed.sentIds.slice(-MAX_SEEN_IDS) : [],
      chatWatermarks:
        parsed.chatWatermarks && typeof parsed.chatWatermarks === 'object' ? parsed.chatWatermarks : {},
    }
  } catch {
    return createEmptyState()
  }
}

export function saveState(statePath, state) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true })
  const payload = {
    processedIds: (state.processedIds || []).slice(-MAX_SEEN_IDS),
    sentIds: (state.sentIds || []).slice(-MAX_SEEN_IDS),
    chatWatermarks: state.chatWatermarks || {},
  }
  const tmp = `${statePath}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  fs.renameSync(tmp, statePath)
}

export function markProcessed(state, messageId) {
  if (!messageId) return false
  if (state.processedIds.includes(messageId) || state.sentIds.includes(messageId)) {
    return false
  }
  state.processedIds.push(messageId)
  if (state.processedIds.length > MAX_SEEN_IDS) {
    state.processedIds = state.processedIds.slice(-MAX_SEEN_IDS)
  }
  return true
}

export function markSent(state, messageId) {
  if (!messageId) return
  if (!state.sentIds.includes(messageId)) {
    state.sentIds.push(messageId)
    if (state.sentIds.length > MAX_SEEN_IDS) {
      state.sentIds = state.sentIds.slice(-MAX_SEEN_IDS)
    }
  }
}
