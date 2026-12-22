#!/usr/bin/env node
/**
 * CLI entry point for `lark-ha-bridge`.
 *
 * Commands:
 *   watch [--dry-run] [--timeout 30s] [--no-poll]       Start real-time Feishu -> Home Assistant bridge daemon
 *   status                                              Inspect lark-cli auth, HA connectivity, and config
 *   exec "<command>"                                    Run any `/ha ...` or `/ha-json ...` locally against HA
 *   set-token (<HA_LONG_LIVED_TOKEN> | --stdin)         Save HA_TOKEN to .env (0600) and immediately verify HA API
 *   allow-chat <oc_xxx>                                 Add a Feishu chat_id to ALLOWED_CHAT_IDS
 *   list-chats                                          List Feishu groups joined by the HA bot
 *   generate-guide [--agent-name 小豆] [--chat-id oc_] [--out <path>] [--template]
 *                                                       Generate a personalized control manual for your cloud agent
 *   help                                                Show usage
 */
import fs from 'node:fs'
import path from 'node:path'
import { loadConfig, upsertEnvKey } from './config.mjs'
import { extractGuideEntities, renderAgentControlGuide, SAMPLE_TEMPLATE_DATA } from './guide-generator.mjs'
import { HaClient } from './ha-client.mjs'
import { LarkClient } from './lark-client.mjs'
import { parseCommand } from './parser.mjs'
import { GroupPoller } from './poller.mjs'
import { executeCommand, handleIncomingMessage } from './router.mjs'
import { loadState, saveState } from './state.mjs'

function parseArgv(argv) {
  const flags = {}
  const positionals = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) {
      positionals.push(arg)
      continue
    }
    const eq = arg.indexOf('=')
    if (eq > 0) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1)
      continue
    }
    const key = arg.slice(2)
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) {
      flags[key] = next
      i += 1
    } else {
      flags[key] = true
    }
  }
  return { command: positionals[0] || 'help', positionals: positionals.slice(1), flags }
}

function printHelp() {
  console.log(`lark-ha-bridge — Zero-public-port Feishu (lark-cli) to Home Assistant control bridge

Usage:
  node src/cli.mjs watch [--dry-run] [--timeout <dur>] [--no-poll]
      Start real-time Feishu WebSocket listener + group fallback poller.

  node src/cli.mjs status
      Check lark-cli bot/user identity, Home Assistant connectivity, and safety settings.

  node src/cli.mjs exec "/ha ping"
      Execute a bridge command directly from terminal without sending Feishu messages.

  node src/cli.mjs set-token <HA_LONG_LIVED_TOKEN>
  printf '%s' "$TOKEN" | node src/cli.mjs set-token --stdin
      Write HA_TOKEN securely into .env (chmod 600) and verify connection to Home Assistant.

  node src/cli.mjs allow-chat <oc_xxx>
      Restrict bridge execution to specific Feishu chat_id(s) (appends to ALLOWED_CHAT_IDS).

  node src/cli.mjs list-chats
      Show Feishu group chats this bot has joined (with chat_id).

  node src/cli.mjs generate-guide [--agent-name 小豆] [--chat-id oc_xxx] [--out ./AGENT_CONTROL_GUIDE.md] [--template]
      Auto-discover live Feishu group + Home Assistant devices and render a ready-to-use manual
      to hand directly to your cloud Feishu agent (e.g. Xiaodou / 小豆).
`)
}

async function cmdStatus() {
  const config = loadConfig()
  const haClient = new HaClient({ baseUrl: config.haUrl, token: config.haToken })
  const larkClient = new LarkClient({ bin: config.larkBin, profile: config.larkProfile })

  const ha = await haClient.checkHealth()
  let lark = { configured: false, ready: false, error: null }
  try {
    const info = await larkClient.getBotInfo()
    lark = { configured: Boolean(info.appId), ...info }
  } catch (err) {
    lark = { configured: false, ready: false, error: err.message }
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        lark,
        homeAssistant: ha,
        config: {
          envPath: config.envPath,
          haUrl: config.haUrl,
          haDisplayUrl: config.haDisplayUrl,
          haTokenConfigured: Boolean(config.haToken),
          larkProfile: config.larkProfile || '(default)',
          blockedDomains: [...config.blockedDomains],
          allowedChatIds: [...config.allowedChatIds],
          allowedSenderIds: [...config.allowedSenderIds],
          autoPollBotChats: config.autoPollBotChats,
          pollChatIds: [...config.pollChatIds],
          pollIntervalMs: config.pollIntervalMs,
          commandSecretEnabled: Boolean(config.commandSecret),
        },
      },
      null,
      2
    )
  )
}

async function cmdSetToken(positionals, flags) {
  let token = positionals[0] || ''
  if (flags.stdin || token === '-') {
    token = fs.readFileSync(0, 'utf8').trim()
  }
  if (!token) {
    console.error('Usage: node src/cli.mjs set-token <HA_LONG_LIVED_TOKEN>  OR  printf "%s" "$TOKEN" | node src/cli.mjs set-token --stdin')
    process.exitCode = 2
    return
  }
  const envPath = upsertEnvKey('HA_TOKEN', token.trim())
  const config = loadConfig({ envPath })
  const haClient = new HaClient({ baseUrl: config.haUrl, token: config.haToken })
  const health = await haClient.checkHealth()
  console.log(
    JSON.stringify(
      {
        ok: health.apiAuthenticated,
        savedTo: envPath,
        homeAssistant: health,
      },
      null,
      2
    )
  )
  if (!health.apiAuthenticated) {
    process.exitCode = 1
  }
}

async function cmdAllowChat(positionals) {
  const chatId = positionals[0]
  if (!chatId || !chatId.startsWith('oc_')) {
    console.error('Usage: node src/cli.mjs allow-chat <oc_xxx>')
    process.exitCode = 2
    return
  }
  const config = loadConfig()
  config.allowedChatIds.add(chatId.trim())
  const nextVal = [...config.allowedChatIds].join(',')
  const envPath = upsertEnvKey('ALLOWED_CHAT_IDS', nextVal)
  console.log(JSON.stringify({ ok: true, savedTo: envPath, allowedChatIds: [...config.allowedChatIds] }, null, 2))
}

async function cmdListChats() {
  const config = loadConfig()
  const larkClient = new LarkClient({ bin: config.larkBin, profile: config.larkProfile })
  const chats = await larkClient.listBotChats()
  console.log(
    JSON.stringify(
      {
        ok: true,
        count: chats.length,
        chats: chats.map((c) => ({ chat_id: c.chat_id, name: c.name, chat_mode: c.chat_mode })),
      },
      null,
      2
    )
  )
}

async function cmdGenerateGuide(flags) {
  const agentName = typeof flags['agent-name'] === 'string' && flags['agent-name'] ? flags['agent-name'] : '小豆'
  const outPath = typeof flags.out === 'string' && flags.out ? flags.out : ''

  let markdown
  if (flags.template) {
    markdown = renderAgentControlGuide({ ...SAMPLE_TEMPLATE_DATA, agentName })
  } else {
    const config = loadConfig()
    const haClient = new HaClient({ baseUrl: config.haUrl, token: config.haToken })
    const larkClient = new LarkClient({ bin: config.larkBin, profile: config.larkProfile })

    let botName = '<你的HA控制机器人名称>'
    let appId = '<cli_xxxxxxxxxxxx>'
    let chatName = '<你的智能家居控制群名>'
    let chatId = typeof flags['chat-id'] === 'string' && flags['chat-id'] ? flags['chat-id'] : '<oc_xxxxxxxxxxxxxxxx>'

    try {
      const bot = await larkClient.getBotInfo()
      if (bot.appName) botName = bot.appName
      if (bot.appId) appId = bot.appId
      const chats = await larkClient.listBotChats()
      const targetChat =
        (chatId.startsWith('oc_') && chats.find((c) => c.chat_id === chatId)) ||
        (config.allowedChatIds.size > 0 && chats.find((c) => config.allowedChatIds.has(c.chat_id))) ||
        chats[0]
      if (targetChat) {
        chatId = targetChat.chat_id
        chatName = targetChat.name || chatName
      }
    } catch (err) {
      console.error(`[generate-guide] warning reading lark-cli info: ${err.message}`)
    }

    let devices = []
    let sensors = []
    if (haClient.hasToken()) {
      try {
        const states = await haClient.getStates({ fresh: true })
        ;({ devices, sensors } = extractGuideEntities(states, { blockedDomains: config.blockedDomains }))
      } catch (err) {
        console.error(`[generate-guide] warning reading Home Assistant states: ${err.message}`)
      }
    }

    markdown = renderAgentControlGuide({
      agentName,
      botName,
      appId,
      chatName,
      chatId,
      blockedDomains: [...config.blockedDomains],
      devices,
      sensors,
      commandSecretEnabled: Boolean(config.commandSecret),
    })
  }

  if (outPath) {
    const resolved = path.resolve(outPath)
    fs.mkdirSync(path.dirname(resolved), { recursive: true })
    fs.writeFileSync(resolved, markdown, 'utf8')
    console.log(JSON.stringify({ ok: true, output: resolved, bytes: Buffer.byteLength(markdown, 'utf8') }, null, 2))
  } else {
    process.stdout.write(markdown)
  }
}

async function cmdExec(positionals) {
  const raw = positionals.join(' ').trim()
  if (!raw) {
    console.error('Usage: node src/cli.mjs exec "/ha ping"')
    process.exitCode = 2
    return
  }
  let config = loadConfig()
  const haClient = new HaClient({ baseUrl: config.haUrl, token: config.haToken })
  const parsed = parseCommand(raw, { chatType: 'p2p', senderType: 'user' })
  if (!parsed) {
    console.error('输入不是合法的 /ha 或 /ha-json 指令')
    process.exitCode = 2
    return
  }
  const res = await executeCommand(parsed, {
    config,
    haClient,
    reloadConfig: () => {
      config = loadConfig()
      haClient.token = config.haToken
      haClient.baseUrl = config.haUrl
    },
  })
  console.log(res.text)
  if (!res.ok) process.exitCode = 1
}

async function cmdWatch(flags) {
  let config = loadConfig()
  const dryRun = Boolean(flags['dry-run'])
  const timeout = typeof flags.timeout === 'string' ? flags.timeout : ''
  const disablePoll = Boolean(flags['no-poll'])

  const haClient = new HaClient({ baseUrl: config.haUrl, token: config.haToken })
  const larkClient = new LarkClient({ bin: config.larkBin, profile: config.larkProfile })
  const state = loadState(config.statePath)

  const botInfo = await larkClient.getBotInfo()
  if (!botInfo.ready) {
    throw new Error(
      `lark-cli 机器人未就绪（appId=${botInfo.appId || '无'}，状态=${botInfo.status}）。请先完成 lark-cli config init --new 扫码配置。`
    )
  }

  const reloadConfig = () => {
    config = loadConfig()
    haClient.baseUrl = config.haUrl
    haClient.token = config.haToken
  }

  // Hot-reload .env whenever token was added after daemon startup
  const refreshTokenIfNeeded = () => {
    const latest = loadConfig()
    if (latest.haToken !== haClient.token || latest.haUrl !== haClient.baseUrl) {
      config = latest
      haClient.baseUrl = latest.haUrl
      haClient.token = latest.haToken
      haClient.invalidateCache()
      console.error('[lark-ha-bridge] Detected updated .env configuration, reloaded HA client.')
    }
  }

  const pollAs = botInfo.userReady ? 'user' : 'bot'
  const haHealth = await haClient.checkHealth()
  console.error(
    `[lark-ha-bridge] Starting bridge: appId=${botInfo.appId} bot="${botInfo.appName}" openId=${botInfo.openId} HA=${haHealth.url}(auth=${haHealth.apiAuthenticated}) poll=${!disablePoll && (config.autoPollBotChats || config.pollChatIds.size > 0)}(as=${pollAs}) dryRun=${dryRun}`
  )

  const ac = new AbortController()
  const onSignal = (sig) => {
    console.error(`[lark-ha-bridge] Received ${sig}, shutting down gracefully...`)
    ac.abort()
  }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)

  const dispatchMessage = async (event) => {
    refreshTokenIfNeeded()
    await handleIncomingMessage(event, {
      config,
      haClient,
      larkClient,
      state,
      saveStateFn: (s) => saveState(config.statePath, s),
      selfBotOpenId: botInfo.openId || '',
      selfAppId: botInfo.appId || '',
      selfBotName: botInfo.appName || '',
      reloadConfig,
      dryRun,
      log: (line) => console.error(line),
    })
  }

  let pollTimer = null
  if (!disablePoll && (config.autoPollBotChats || config.pollChatIds.size > 0)) {
    const poller = new GroupPoller({
      larkClient,
      config,
      state,
      saveStateFn: (s) => saveState(config.statePath, s),
      onMessage: dispatchMessage,
      pollAs,
      startedAt: Date.now(),
      log: (line) => console.error(line),
    })
    poller.pollOnce().catch((err) => console.error(`[poller] initial warning: ${err.message}`))
    pollTimer = setInterval(() => {
      if (ac.signal.aborted) return
      poller.config = config
      poller.pollOnce().catch((err) => console.error(`[poller] warning: ${err.message}`))
    }, config.pollIntervalMs)
    pollTimer.unref?.()
  }

  let backoffMs = 1500
  try {
    while (!ac.signal.aborted) {
      try {
        await larkClient.consumeMessages({
          timeout,
          signal: ac.signal,
          onReady: ({ pid }) => {
            backoffMs = 1500
            console.error(`[lark-ha-bridge] WebSocket ready (pid=${pid}), listening for Feishu commands...`)
          },
          onEvent: dispatchMessage,
        })
        if (timeout || ac.signal.aborted) break
      } catch (err) {
        if (ac.signal.aborted) break
        console.error(`[lark-ha-bridge] Consumer error: ${err.message}`)
        if (err.consoleUrl) {
          console.error(`[lark-ha-bridge] Console URL: ${err.consoleUrl}`)
        }
        if (timeout) {
          process.exitCode = 1
          break
        }
        console.error(`[lark-ha-bridge] Reconnecting in ${backoffMs}ms...`)
        await new Promise((r) => setTimeout(r, backoffMs))
        backoffMs = Math.min(30_000, backoffMs * 2)
      }
    }
  } finally {
    if (pollTimer) clearInterval(pollTimer)
    saveState(config.statePath, state)
  }
}

async function main() {
  const { command, positionals, flags } = parseArgv(process.argv.slice(2))
  switch (command) {
    case 'watch':
      await cmdWatch(flags)
      break
    case 'status':
      await cmdStatus()
      break
    case 'exec':
      await cmdExec(positionals)
      break
    case 'set-token':
      await cmdSetToken(positionals, flags)
      break
    case 'allow-chat':
      await cmdAllowChat(positionals)
      break
    case 'list-chats':
      await cmdListChats()
      break
    case 'generate-guide':
      await cmdGenerateGuide(flags)
      break
    case 'help':
    case '-h':
    case '--help':
      printHelp()
      break
    default:
      console.error(`Unknown command: ${command}`)
      printHelp()
      process.exitCode = 2
  }
}

main().catch((err) => {
  console.error(`[lark-ha-bridge] Fatal: ${err.message}`)
  process.exitCode = 1
})
