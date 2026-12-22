/**
 * Command parser for `lark-ha-bridge`.
 * Supports:
 *   1. `/ha <cmd> [args...]` / `#ha <cmd> [args...]` / `ha: <cmd> [args...]`
 *   2. `/ha-json <JSON>` / `#ha-json <JSON>` (structured protocol for AI agents like Xiaodou)
 *   3. Optional shared secret prefix `/ha@<secret> ...` or `/ha-json@<secret> ...`
 *   4. In P2P DM from human users: bare `help`/`帮助`/`ping`/`status`/`状态`
 */

export function escapeRegex(str = '') {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function stripMentions(rawText = '', { mentions = [], selfBotOpenId = '', selfBotName = '' } = {}) {
  let text = String(rawText ?? '').trim()
  if (!text) return ''

  const namesToStrip = new Set()
  if (selfBotName) namesToStrip.add(selfBotName)
  if (Array.isArray(mentions)) {
    for (const m of mentions) {
      if (!m) continue
      const isSelf = !selfBotOpenId || m.id === selfBotOpenId || m.open_id === selfBotOpenId
      if (isSelf) {
        if (m.name) namesToStrip.add(String(m.name).replace(/^@/, ''))
        if (m.key) namesToStrip.add(String(m.key).replace(/^@/, ''))
      }
    }
  }
  for (const name of namesToStrip) {
    if (!name) continue
    text = text.replace(new RegExp(`@${escapeRegex(name)}\\s*`, 'g'), '')
  }

  // Also strip a leading `@_user_N` placeholder if present right before an explicit HA prefix
  text = text.replace(/^@_user_\d+\s+(?=(?:\/|#)?ha(?:-json|@|:|：|\s|$))/i, '')
  return text.trim()
}

/**
 * Shell-like tokenizer supporting double/single quoted Chinese or English strings.
 */
export function tokenizeArgs(input = '') {
  const tokens = []
  let current = ''
  let quote = null
  let escape = false

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]
    if (escape) {
      current += ch
      escape = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      escape = true
      continue
    }
    if (quote) {
      if (ch === quote) {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (current.length > 0) tokens.push(current)
  return tokens
}

export function coerceScalar(raw) {
  const s = String(raw).trim()
  if (s === 'true') return true
  if (s === 'false') return false
  if (s !== '' && /^-?\d+(?:\.\d+)?$/.test(s)) return Number(s)
  return s
}

export function parseKeyValueArgs(tokens = []) {
  const params = {}
  const rest = []
  for (const tok of tokens) {
    const eq = tok.indexOf('=')
    if (eq > 0) {
      const k = tok.slice(0, eq).trim()
      const v = tok.slice(eq + 1).trim()
      params[k] = coerceScalar(v)
    } else {
      rest.push(tok)
    }
  }
  return { params, rest }
}

function extractJsonObject(raw = '') {
  let s = String(raw).trim()
  const fence = s.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i)
  if (fence) s = fence[1].trim()
  const start = s.indexOf('{')
  const end = s.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  return JSON.parse(s.slice(start, end + 1))
}

/**
 * Parse a normalized message text into a structured command object, or return `null`
 * if the message is not an HA command.
 */
export function parseCommand(
  rawText = '',
  { chatType = 'p2p', senderType = 'user', mentions = [], selfBotOpenId = '', selfBotName = '' } = {}
) {
  const cleaned = stripMentions(rawText, { mentions, selfBotOpenId, selfBotName })
  if (!cleaned) return null

  // Prevent replying to our own formatted bridge output
  if (/^(?:\[HA-BRIDGE\]|✅\s*\[HA\]|❌\s*\[HA\]|ℹ️\s*\[HA\])/u.test(cleaned)) {
    return null
  }

  // 1. Machine JSON protocol: `/ha-json[@secret] {...}` or `#ha-json[@secret] {...}`
  const jsonMatch = cleaned.match(/^(?:\/|#)?ha-json(?:@([^\s]+))?(?:\s+([\s\S]+))?$/i)
  if (jsonMatch) {
    const [, secret = '', body = ''] = jsonMatch
    if (!body.trim()) {
      return {
        kind: 'error',
        mode: 'json',
        secret,
        error: '`/ha-json` 后面需要跟合法的 JSON 对象，例如：/ha-json {"action":"ping"}',
      }
    }
    try {
      const payload = extractJsonObject(body)
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('JSON 顶层必须是对象')
      }
      return {
        kind: 'json',
        mode: 'json',
        secret: secret || (typeof payload.token === 'string' ? payload.token : ''),
        reqId: payload.req_id ? String(payload.req_id) : null,
        payload,
        raw: cleaned,
      }
    } catch (err) {
      return {
        kind: 'error',
        mode: 'json',
        secret,
        error: `JSON 解析失败：${err.message}`,
      }
    }
  }

  // 2. Human / Agent CLI protocol: `/ha[@secret] ...` | `#ha[@secret] ...` | `ha: ...` | `ha：...`
  const cliMatch = cleaned.match(/^(?:(?:\/|#)ha(?:@([^\s]+))?|ha\s*[:：])(?:\s+([\s\S]*))?$/i)
  let secret = ''
  let body = ''
  let explicit = false

  if (cliMatch) {
    explicit = true
    secret = cliMatch[1] || ''
    body = (cliMatch[2] || '').trim()
  } else if (chatType === 'p2p' && senderType === 'user') {
    const low = cleaned.toLowerCase()
    if (['help', '帮助', '菜单', '?'].includes(low)) {
      return { kind: 'cli', mode: 'cli', explicit: false, secret: '', action: 'help', args: [], raw: cleaned }
    }
    if (['ping', '测试'].includes(low)) {
      return { kind: 'cli', mode: 'cli', explicit: false, secret: '', action: 'ping', args: [], raw: cleaned }
    }
    if (['status', '状态'].includes(low)) {
      return { kind: 'cli', mode: 'cli', explicit: false, secret: '', action: 'status', args: [], raw: cleaned }
    }
    if (['id', 'whoami', '我的id'].includes(low)) {
      return { kind: 'cli', mode: 'cli', explicit: false, secret: '', action: 'whoami', args: [], raw: cleaned }
    }
    return null
  } else {
    return null
  }

  if (!body) {
    return { kind: 'cli', mode: 'cli', explicit, secret, action: 'help', args: [], raw: cleaned }
  }

  // Check if body has trailing JSON payload (for `/ha call domain.service {...}` or `/ha set target {...}`)
  const firstWs = body.search(/\s/)
  const rawAction = (firstWs < 0 ? body : body.slice(0, firstWs)).toLowerCase()
  const restStr = firstWs < 0 ? '' : body.slice(firstWs).trim()

  const actionAliases = {
    help: 'help',
    帮助: 'help',
    ping: 'ping',
    status: 'status',
    状态: 'status',
    whoami: 'whoami',
    id: 'whoami',
    reload: 'reload',
    重载: 'reload',
    list: 'list',
    ls: 'list',
    列表: 'list',
    设备: 'list',
    summary: 'summary',
    概览: 'summary',
    state: 'state',
    get: 'state',
    查询: 'state',
    on: 'on',
    turn_on: 'on',
    开: 'on',
    打开: 'on',
    off: 'off',
    turn_off: 'off',
    关: 'off',
    关闭: 'off',
    toggle: 'toggle',
    切换: 'toggle',
    set: 'set',
    设置: 'set',
    call: 'call',
    service: 'call',
    调用: 'call',
    scene: 'scene',
    场景: 'scene',
    script: 'script',
    脚本: 'script',
  }

  const action = actionAliases[rawAction]
  if (!action) {
    return {
      kind: 'error',
      mode: 'cli',
      explicit,
      secret,
      error: `未知子命令 "${rawAction}"。发送 /ha help 查看全部支持指令。`,
    }
  }

  return {
    kind: 'cli',
    mode: 'cli',
    explicit,
    secret,
    action,
    restStr,
    args: tokenizeArgs(restStr),
    raw: cleaned,
  }
}
