/**
 * Group-chat message poller fallback.
 *
 * Why this exists:
 * In Feishu, two bots cannot P2P-DM each other; they communicate inside a shared group chat.
 * Furthermore, Feishu's `im.message.receive_v1` WebSocket often does NOT deliver messages sent
 * by ANOTHER bot (or Custom Webhook Bot) in a group chat to our HA bot.
 *
 * Polling joined group chats via `lark-cli im +chat-messages-list --as bot` catches `/ha` and
 * `/ha-json` commands from ANY sender (user, another Feishu bot like Xiaodou, or webhook bot)
 * within ~3 seconds. Uses Feishu's monotonic `message_position` (not minute-truncated `create_time`)
 * so zero messages are ever missed.
 */

export function normalizeListedMessage(item, chatId) {
  if (!item || item.deleted) return null
  const sender = item.sender || {}
  const senderId = sender.open_bot_id || sender.open_id || sender.id || ''
  const senderAppId = sender.id_type === 'app_id' ? sender.id : ''
  const senderType =
    sender.sender_type === 'app' || sender.sender_type === 'bot' || Boolean(sender.open_bot_id)
      ? 'bot'
      : 'user'
  const pos = item.message_position !== undefined && item.message_position !== null
    ? Number(item.message_position)
    : Number.NaN
  const createMs = normalizeTimestampMs(item.create_time)

  return {
    message_id: item.message_id,
    chat_id: chatId,
    chat_type: 'group',
    sender_id: senderId,
    sender_app_id: senderAppId,
    sender_type: senderType,
    message_type: item.msg_type || 'text',
    content: typeof item.content === 'string' ? item.content : JSON.stringify(item.content ?? ''),
    mentions: Array.isArray(item.mentions) ? item.mentions : [],
    create_time: String(createMs),
    _pos: Number.isFinite(pos) ? pos : null,
    _createMs: createMs,
    _source: 'poll',
  }
}

export function normalizeTimestampMs(raw) {
  if (!raw) return 0
  if (typeof raw === 'number') return raw > 1e12 ? raw : raw * 1000
  const str = String(raw).trim()
  if (/^\d+$/.test(str)) {
    const n = Number(str)
    return n > 1e12 ? n : n * 1000
  }
  const parsed = Date.parse(str)
  return Number.isNaN(parsed) ? 0 : parsed
}

export class GroupPoller {
  constructor({
    larkClient,
    config,
    state,
    saveStateFn,
    onMessage,
    pollAs = 'user',
    startedAt = Date.now(),
    discoverIntervalMs = 15_000,
    log = console.error,
  }) {
    this.larkClient = larkClient
    this.config = config
    this.state = state
    this.saveStateFn = saveStateFn
    this.onMessage = onMessage
    this.pollAs = pollAs
    this.startedAt = startedAt
    this.discoverIntervalMs = discoverIntervalMs
    this.log = log
    this._discoveredChatIds = new Set()
    this._lastDiscoverAt = 0
    this._initialized = false
    this._warnedScope = false
    this._running = false
  }

  async refreshChatsIfNeeded() {
    if (!this.config.autoPollBotChats) return
    const now = Date.now()
    if (now - this._lastDiscoverAt < this.discoverIntervalMs) return
    this._lastDiscoverAt = now
    try {
      const chats = await this.larkClient.listBotChats()
      const next = new Set()
      for (const c of chats) {
        if (c?.chat_id && c.chat_status !== 'dissolved') {
          next.add(c.chat_id)
        }
      }
      for (const id of next) {
        if (!this._discoveredChatIds.has(id)) {
          this.log(`[poller] discovered joined group chat: ${id}`)
        }
      }
      this._discoveredChatIds = next
    } catch (err) {
      if (!this._warnedScope) {
        this._warnedScope = true
        this.log(`[poller] chat discovery skipped (${err.message}); real-time WebSocket still active`)
      }
    }
  }

  getTargetChatIds() {
    const ids = new Set([...this.config.pollChatIds, ...this._discoveredChatIds])
    if (this.config.allowedChatIds.size > 0) {
      for (const id of [...ids]) {
        if (!this.config.allowedChatIds.has(id)) ids.delete(id)
      }
    }
    return [...ids]
  }

  async pollOnce() {
    if (this._running) return
    this._running = true
    const isInitialStartupTick = !this._initialized
    try {
      await this.refreshChatsIfNeeded()
      const chatIds = this.getTargetChatIds()
      for (const chatId of chatIds) {
        try {
          const rawMessages = await this.larkClient.listChatMessages(chatId, {
            pageSize: 15,
            order: 'desc',
            as: this.pollAs,
          })
          const normalized = rawMessages
            .map((m) => normalizeListedMessage(m, chatId))
            .filter(Boolean)
            .sort((a, b) => {
              if (a._pos !== null && b._pos !== null) return a._pos - b._pos
              return a._createMs - b._createMs
            })

          const watermarkObj =
            this.state.chatWatermarks[chatId] && typeof this.state.chatWatermarks[chatId] === 'object'
              ? this.state.chatWatermarks[chatId]
              : null

          const maxPos = normalized.reduce((acc, m) => (m._pos !== null && m._pos > acc ? m._pos : acc), -1)

          // First time seeing this chat on daemon startup: set baseline so old history is not replayed.
          if (!watermarkObj && isInitialStartupTick) {
            this.state.chatWatermarks[chatId] = { pos: maxPos, updatedAt: Date.now() }
            this.saveStateFn(this.state)
            continue
          }

          // Newly joined group discovered AFTER startup: process recent messages (>= startedAt - 120s)
          const lastPos = watermarkObj ? Number(watermarkObj.pos ?? -1) : -1
          let nextPos = lastPos

          for (const msg of normalized) {
            const isNewByPos = msg._pos !== null ? msg._pos > lastPos : true
            const isRecent = !watermarkObj ? msg._createMs === 0 || msg._createMs >= this.startedAt - 120_000 : true
            if (msg._pos !== null && msg._pos > nextPos) nextPos = msg._pos
            if (!isNewByPos || !isRecent) continue
            await this.onMessage(msg)
          }

          this.state.chatWatermarks[chatId] = { pos: Math.max(lastPos, nextPos, maxPos), updatedAt: Date.now() }
          this.saveStateFn(this.state)
        } catch (err) {
          if (!this._warnedScope) {
            this._warnedScope = true
            this.log(`[poller] group poll warning for ${chatId}: ${err.message}`)
          }
        }
      }
      this._initialized = true
    } finally {
      this._running = false
    }
  }
}
