/**
 * `lark-cli` subprocess adapter for `lark-ha-bridge`.
 * Uses bot identity (`--as bot`) exclusively for event consumption, replies, and group polling.
 */
import { execFile, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const MAX_BUFFER = 16 * 1024 * 1024
const CALL_TIMEOUT_MS = 60_000

export const CHILD_ENV = {
  ...process.env,
  LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
  LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
  LARK_CLI_NO_PROXY_WARN: '1',
}

export function parseFirstJson(text = '') {
  const trimmed = String(text).trim()
  if (!trimmed) return undefined
  const objIdx = trimmed.indexOf('{')
  const arrIdx = trimmed.indexOf('[')
  let start = -1
  if (objIdx >= 0 && arrIdx >= 0) start = Math.min(objIdx, arrIdx)
  else start = Math.max(objIdx, arrIdx)
  if (start < 0) return undefined
  try {
    return JSON.parse(trimmed.slice(start))
  } catch {
    return undefined
  }
}

export function makeIdempotencyKey(prefix = 'ha') {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

export class LarkClient {
  constructor({
    bin = 'lark-cli',
    profile = '',
    execFn = execFileAsync,
    spawnFn = spawn,
    log = (line) => console.error(line),
  } = {}) {
    this.bin = bin
    this.profile = profile
    this.execFn = execFn
    this.spawnFn = spawnFn
    this.log = log
  }

  buildArgs(subArgs) {
    if (this.profile) {
      return ['--profile', this.profile, ...subArgs]
    }
    return [...subArgs]
  }

  async callJson(subArgs) {
    const fullArgs = this.buildArgs(subArgs)
    let stdout = ''
    try {
      const res = await this.execFn(this.bin, fullArgs, {
        env: CHILD_ENV,
        maxBuffer: MAX_BUFFER,
        timeout: CALL_TIMEOUT_MS,
      })
      stdout = res.stdout
    } catch (err) {
      const parsed = parseFirstJson(err.stdout || '') || parseFirstJson(err.stderr || '')
      const msg = parsed?.error?.message || err.stderr?.trim() || err.message
      const wrapped = new Error(`lark-cli ${fullArgs.join(' ')} failed: ${msg}`)
      wrapped.envelope = parsed
      wrapped.consoleUrl = parsed?.error?.console_url
      wrapped.missingScopes = parsed?.error?.missing_scopes
      throw wrapped
    }

    const parsed = parseFirstJson(stdout)
    if (parsed === undefined) {
      throw new Error(`lark-cli returned non-JSON: ${stdout.slice(0, 300)}`)
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.ok === false) {
      const wrapped = new Error(parsed?.error?.message || 'lark-cli returned ok=false')
      wrapped.envelope = parsed
      wrapped.consoleUrl = parsed?.error?.console_url
      wrapped.missingScopes = parsed?.error?.missing_scopes
      throw wrapped
    }
    return parsed
  }

  async getBotInfo() {
    const auth = await this.callJson(['auth', 'status', '--json', '--verify'])
    const bot = auth?.identities?.bot || {}
    const user = auth?.identities?.user || {}
    return {
      appId: auth?.appId || null,
      brand: auth?.brand || 'feishu',
      ready: Boolean(bot.available && bot.verified !== false),
      appName: bot.appName || 'HA管家',
      openId: bot.openId || null,
      status: bot.status || 'unknown',
      message: bot.message || '',
      userReady: Boolean(user.available && user.verified !== false),
      userName: user.userName || null,
      userOpenId: user.openId || null,
    }
  }

  async listBotChats() {
    const res = await this.callJson(['im', '+chat-list', '--as', 'bot', '--page-size', '100', '--format', 'json'])
    return Array.isArray(res?.data?.chats) ? res.data.chats : []
  }

  async listChatMessages(chatId, { pageSize = 10, order = 'desc', as = 'user' } = {}) {
    const identity = as === 'bot' ? 'bot' : 'user'
    const res = await this.callJson([
      'im',
      '+chat-messages-list',
      '--as',
      identity,
      '--chat-id',
      chatId,
      '--order',
      order,
      '--page-size',
      String(pageSize),
      '--no-reactions',
      '--format',
      'json',
    ])
    return Array.isArray(res?.data?.messages) ? res.data.messages : []
  }

  async replyMessage({ messageId, text, markdown, replyInThread = false, idempotencyKey = makeIdempotencyKey('reply'), dryRun = false }) {
    const args = ['im', '+messages-reply', '--as', 'bot', '--message-id', messageId]
    if (markdown) args.push('--markdown', markdown)
    else args.push('--text', text || '')
    if (replyInThread) args.push('--reply-in-thread')
    if (idempotencyKey) args.push('--idempotency-key', idempotencyKey)
    if (dryRun) args.push('--dry-run')
    return this.callJson(args)
  }

  async sendMessage({ chatId, userId, text, markdown, idempotencyKey = makeIdempotencyKey('send'), dryRun = false }) {
    const args = ['im', '+messages-send', '--as', 'bot']
    if (chatId) args.push('--chat-id', chatId)
    if (userId) args.push('--user-id', userId)
    if (markdown) args.push('--markdown', markdown)
    else args.push('--text', text || '')
    if (idempotencyKey) args.push('--idempotency-key', idempotencyKey)
    if (dryRun) args.push('--dry-run')
    return this.callJson(args)
  }

  /**
   * Stream real-time events via `lark-cli event consume im.message.receive_v1 --as bot`.
   * Keeps stdin open for unbounded lifetime and shuts down gracefully on AbortSignal.
   */
  consumeMessages({ timeout = '', maxEvents = 0, onReady = () => {}, onEvent = async () => {}, signal } = {}) {
    const eventKey = 'im.message.receive_v1'
    const subArgs = ['event', 'consume', eventKey, '--as', 'bot']
    if (timeout) subArgs.push('--timeout', String(timeout))
    if (maxEvents > 0) subArgs.push('--max-events', String(maxEvents))
    const fullArgs = this.buildArgs(subArgs)

    return new Promise((resolve, reject) => {
      const child = this.spawnFn(this.bin, fullArgs, {
        env: CHILD_ENV,
        stdio: ['pipe', 'pipe', 'pipe'],
      })

      let settled = false
      let stderrTail = ''
      const pending = new Set()

      const gracefulStop = () => {
        if (child.exitCode !== null || child.killed) return
        try {
          child.stdin.end()
        } catch {}
        setTimeout(() => {
          if (child.exitCode === null && !child.killed) {
            child.kill('SIGTERM')
          }
        }, 400).unref?.()
      }

      if (signal) {
        if (signal.aborted) gracefulStop()
        else signal.addEventListener('abort', gracefulStop, { once: true })
      }

      const outRl = createInterface({ input: child.stdout })
      outRl.on('line', (line) => {
        const trimmed = line.trim()
        if (!trimmed) return
        let payload
        try {
          payload = JSON.parse(trimmed)
        } catch (err) {
          this.log(`[event] skipped malformed JSON line: ${err.message}`)
          return
        }
        const task = Promise.resolve(onEvent(payload)).catch((err) => {
          this.log(`[event] handler error: ${err.message}`)
        })
        pending.add(task)
        task.finally(() => pending.delete(task))
      })

      const errRl = createInterface({ input: child.stderr })
      errRl.on('line', (line) => {
        stderrTail = `${stderrTail}\n${line}`.slice(-4000)
        this.log(line)
        if (line.includes(`[event] ready event_key=${eventKey}`)) {
          onReady({ eventKey, pid: child.pid })
        }
      })

      child.on('error', (err) => {
        if (settled) return
        settled = true
        reject(err)
      })

      child.on('close', async (code, sig) => {
        await Promise.allSettled([...pending])
        if (settled) return
        settled = true
        if (code === 0 || signal?.aborted) {
          resolve({ code: code ?? 0, signal: sig, stderrTail })
          return
        }
        const errEnv = parseFirstJson(stderrTail)
        const err = new Error(errEnv?.error?.message || `event consume exited with code ${code}`)
        err.code = code
        err.envelope = errEnv
        err.consoleUrl = errEnv?.error?.console_url
        reject(err)
      })
    })
  }
}
