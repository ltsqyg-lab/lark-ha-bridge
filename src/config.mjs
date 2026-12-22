/**
 * Configuration loader for `lark-ha-bridge`.
 * Reads `.env` from project root (hot-reloadable via `loadConfig()`),
 * overlaid with process.env values when explicitly set.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const PROJECT_ROOT = path.resolve(__dirname, '..')
export const DEFAULT_ENV_PATH = path.join(PROJECT_ROOT, '.env')
export const DEFAULT_STATE_PATH = path.join(PROJECT_ROOT, 'state', 'state.json')

export function parseEnvFile(text = '') {
  const out = {}
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    let val = line.slice(eq + 1).trim()
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1)
    }
    out[key] = val
  }
  return out
}

export function parseCsvSet(value = '') {
  return new Set(
    String(value || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  )
}

export function parseBool(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback
  const low = String(value).trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(low)) return true
  if (['0', 'false', 'no', 'off'].includes(low)) return false
  return fallback
}

export function loadConfig({ envPath = DEFAULT_ENV_PATH, env = process.env } = {}) {
  let fileEnv = {}
  if (envPath && fs.existsSync(envPath)) {
    fileEnv = parseEnvFile(fs.readFileSync(envPath, 'utf8'))
  }
  const get = (key, fallback = '') => {
    if (env[key] !== undefined && env[key] !== '') return env[key]
    if (fileEnv[key] !== undefined && fileEnv[key] !== '') return fileEnv[key]
    return fallback
  }

  const haUrl = get('HA_URL', 'http://127.0.0.1:8123').replace(/\/+$/, '')
  const haDisplayUrl = get('HA_DISPLAY_URL', '').replace(/\/+$/, '') || haUrl
  const pollIntervalMs = Math.max(1500, Number(get('POLL_INTERVAL_MS', '3000')) || 3000)

  return {
    envPath,
    statePath: get('STATE_PATH', DEFAULT_STATE_PATH),
    haUrl,
    haDisplayUrl,
    haToken: get('HA_TOKEN', ''),
    larkBin: get('LARK_BIN', 'lark-cli'),
    larkProfile: get('LARK_PROFILE', ''),
    blockedDomains: parseCsvSet(get('BLOCKED_DOMAINS', 'lock,alarm_control_panel,camera')),
    allowedChatIds: parseCsvSet(get('ALLOWED_CHAT_IDS', '')),
    allowedSenderIds: parseCsvSet(get('ALLOWED_SENDER_IDS', '')),
    autoPollBotChats: parseBool(get('AUTO_POLL_BOT_CHATS', 'true'), true),
    pollChatIds: parseCsvSet(get('POLL_CHAT_IDS', '')),
    pollIntervalMs,
    commandSecret: get('COMMAND_SECRET', ''),
    includeJsonReply: parseBool(get('INCLUDE_JSON_REPLY', 'true'), true),
  }
}

/**
 * Safely upsert a key=value line inside `.env` (creates `.env` from `.env.example` if missing)
 * with 0600 permissions so secrets are never world-readable.
 */
export function upsertEnvKey(key, value, { envPath = DEFAULT_ENV_PATH } = {}) {
  let content = ''
  if (fs.existsSync(envPath)) {
    content = fs.readFileSync(envPath, 'utf8')
  } else {
    const examplePath = path.join(PROJECT_ROOT, '.env.example')
    if (fs.existsSync(examplePath)) {
      content = fs.readFileSync(examplePath, 'utf8')
    }
  }
  const safeVal = /[\s#"'`]/.test(String(value)) ? JSON.stringify(String(value)) : String(value)
  const lines = content ? content.split(/\r?\n/) : []
  let replaced = false
  const nextLines = lines.map((line) => {
    const trimmed = line.trim()
    if (trimmed.startsWith(`${key}=`)) {
      replaced = true
      return `${key}=${safeVal}`
    }
    return line
  })
  if (!replaced) {
    nextLines.push(`${key}=${safeVal}`)
  }
  const finalText = `${nextLines.join('\n').replace(/\n+$/, '')}\n`
  fs.mkdirSync(path.dirname(envPath), { recursive: true })
  fs.writeFileSync(envPath, finalText, { encoding: 'utf8', mode: 0o600 })
  try {
    fs.chmodSync(envPath, 0o600)
  } catch {}
  return envPath
}
