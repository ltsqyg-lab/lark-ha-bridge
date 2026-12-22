import assert from 'node:assert/strict'
import test from 'node:test'
import { extractGuideEntities, renderAgentControlGuide, SAMPLE_TEMPLATE_DATA } from '../src/guide-generator.mjs'
import { HaClient } from '../src/ha-client.mjs'
import { parseCommand, stripMentions, tokenizeArgs } from '../src/parser.mjs'
import { GroupPoller, normalizeListedMessage } from '../src/poller.mjs'
import { executeCommand, handleIncomingMessage } from '../src/router.mjs'
import { createEmptyState } from '../src/state.mjs'

function createMockHa(initialStates = []) {
  const states = new Map(initialStates.map((s) => [s.entity_id, structuredClone(s)]))
  const calls = []

  const fetchFn = async (url, opts = {}) => {
    const u = new URL(url)
    const method = opts.method || 'GET'
    const body = opts.body ? JSON.parse(opts.body) : null

    if (u.pathname === '/api/onboarding') {
      return new Response(JSON.stringify([{ step: 'user', done: true }]), { status: 200 })
    }
    if (u.pathname === '/api/') {
      return new Response(JSON.stringify({ message: 'API running.' }), { status: 200 })
    }
    if (u.pathname === '/api/config') {
      return new Response(
        JSON.stringify({ version: '2026.12.0', location_name: 'Home', components: ['light', 'xiaomi_home'] }),
        { status: 200 }
      )
    }
    if (u.pathname === '/api/states' && method === 'GET') {
      return new Response(JSON.stringify([...states.values()]), { status: 200 })
    }
    if (u.pathname.startsWith('/api/states/') && method === 'GET') {
      const eid = decodeURIComponent(u.pathname.slice('/api/states/'.length))
      const found = states.get(eid)
      if (!found) return new Response(JSON.stringify({ message: 'Entity not found' }), { status: 404 })
      return new Response(JSON.stringify(found), { status: 200 })
    }
    if (u.pathname.startsWith('/api/services/') && method === 'POST') {
      const [, , , domain, service] = u.pathname.split('/')
      calls.push({ domain, service, body })
      const eid = body?.entity_id
      const changed = []
      if (eid && states.has(eid)) {
        const cur = states.get(eid)
        if (service === 'turn_on') cur.state = 'on'
        if (service === 'turn_off') cur.state = 'off'
        if (service === 'toggle') cur.state = cur.state === 'on' ? 'off' : 'on'
        if (service === 'set_temperature' && body.temperature !== undefined) {
          cur.attributes.temperature = body.temperature
          if (body.hvac_mode) cur.state = body.hvac_mode
        }
        if (body.brightness_pct !== undefined) {
          cur.attributes.brightness = Math.round((body.brightness_pct / 100) * 255)
        }
        changed.push(cur)
      }
      return new Response(JSON.stringify(changed), { status: 200 })
    }
    return new Response('Not Found', { status: 404 })
  }

  return {
    haClient: new HaClient({ baseUrl: 'http://127.0.0.1:8123', token: 'test-token', fetchFn }),
    calls,
  }
}

const SAMPLE_STATES = [
  {
    entity_id: 'light.living_room_main',
    state: 'off',
    attributes: { friendly_name: '客厅主灯' },
  },
  {
    entity_id: 'light.bedroom_lamp',
    state: 'on',
    attributes: { friendly_name: '卧室台灯', brightness: 128 },
  },
  {
    entity_id: 'climate.bedroom_ac',
    state: 'off',
    attributes: { friendly_name: '卧室空调', current_temperature: 23, temperature: 25 },
  },
  {
    entity_id: 'lock.front_door',
    state: 'locked',
    attributes: { friendly_name: '入户门锁' },
  },
  {
    entity_id: 'scene.movie_night',
    state: 'scening',
    attributes: { friendly_name: '观影模式' },
  },
]

const BASE_CONFIG = {
  blockedDomains: new Set(['lock', 'alarm_control_panel', 'camera']),
  allowedChatIds: new Set(),
  allowedSenderIds: new Set(),
  commandSecret: '',
  includeJsonReply: true,
}

test('parser handles mentions, CLI prefixes, quoted args, and /ha-json', () => {
  assert.equal(
    stripMentions('@HA管家 /ha on 客厅主灯', {
      mentions: [{ id: 'ou_bot', name: 'HA管家', key: '@_user_1' }],
      selfBotOpenId: 'ou_bot',
      selfBotName: 'HA管家',
    }),
    '/ha on 客厅主灯'
  )

  assert.deepEqual(tokenizeArgs('"客厅 主灯" brightness_pct=60'), ['客厅 主灯', 'brightness_pct=60'])

  const cli = parseCommand('@HA管家 #ha on 客厅主灯', {
    chatType: 'group',
    senderType: 'bot',
    mentions: [{ id: 'ou_bot', name: 'HA管家' }],
    selfBotOpenId: 'ou_bot',
  })
  assert.equal(cli.kind, 'cli')
  assert.equal(cli.action, 'on')
  assert.equal(cli.restStr, '客厅主灯')

  const jsonCmd = parseCommand('/ha-json {"action":"set","target":"卧室空调","data":{"temperature":26},"req_id":"r9"}', {
    chatType: 'group',
    senderType: 'bot',
  })
  assert.equal(jsonCmd.kind, 'json')
  assert.equal(jsonCmd.reqId, 'r9')
  assert.equal(jsonCmd.payload.action, 'set')

  // Normal chatter from another bot in a group must be ignored
  assert.equal(parseCommand('今天天气不错', { chatType: 'group', senderType: 'bot' }), null)
  // Bridge's own replies must be ignored
  assert.equal(parseCommand('✅ [HA] 已打开 客厅主灯', { chatType: 'group', senderType: 'bot' }), null)
})

test('executeCommand controls devices by Chinese friendly_name and supports /ha set + /ha-json batch', async () => {
  const { haClient, calls } = createMockHa(SAMPLE_STATES)

  // Fuzzy Chinese name control
  const onRes = await executeCommand(parseCommand('/ha on 客厅主灯'), { config: BASE_CONFIG, haClient })
  assert.equal(onRes.ok, true)
  assert.equal(onRes.payload.entity_id, 'light.living_room_main')
  assert.equal(onRes.payload.state, 'on')
  assert.equal(calls.at(-1).service, 'turn_on')

  // Smart climate set
  const setRes = await executeCommand(
    parseCommand('/ha set 卧室空调 temperature=26 hvac_mode=cool'),
    { config: BASE_CONFIG, haClient }
  )
  assert.equal(setRes.ok, true)
  assert.equal(calls.at(-1).domain, 'climate')
  assert.equal(calls.at(-1).service, 'set_temperature')
  assert.equal(calls.at(-1).body.temperature, 26)
  assert.equal(calls.at(-1).body.hvac_mode, 'cool')

  // Batch JSON command from Xiaodou
  const batchRes = await executeCommand(
    parseCommand(
      '/ha-json {"action":"batch","req_id":"sleep-1","steps":[{"action":"off","target":"客厅主灯"},{"action":"scene","target":"观影模式"}]}'
    ),
    { config: BASE_CONFIG, haClient }
  )
  assert.equal(batchRes.ok, true)
  assert.equal(batchRes.payload.succeeded, 2)
  assert.equal(batchRes.payload.req_id, 'sleep-1')
})

test('safety blocklist prevents remote unlocking of lock domain', async () => {
  const { haClient, calls } = createMockHa(SAMPLE_STATES)

  const blocked = await executeCommand(parseCommand('/ha on 入户门锁'), { config: BASE_CONFIG, haClient })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.payload.code, 'DOMAIN_BLOCKED')
  assert.equal(calls.length, 0)

  const blockedCall = await executeCommand(
    parseCommand('/ha call lock.unlock {"entity_id":"lock.front_door"}'),
    { config: BASE_CONFIG, haClient }
  )
  assert.equal(blockedCall.ok, false)
  assert.equal(blockedCall.payload.code, 'DOMAIN_BLOCKED')
  assert.equal(calls.length, 0)
})

test('handleIncomingMessage accepts another bot (Xiaodou), ignores self bot, and deduplicates', async () => {
  const { haClient } = createMockHa(SAMPLE_STATES)
  const state = createEmptyState()
  const replies = []
  const larkClient = {
    replyMessage: async (args) => {
      replies.push(args)
      return { ok: true, data: { message_id: `om_reply_${replies.length}` } }
    },
  }

  // 1. Self bot message is ignored
  const selfRes = await handleIncomingMessage(
    { message_id: 'om_self', chat_id: 'oc_1', chat_type: 'group', sender_id: 'ou_ha_bot', sender_type: 'bot', content: '/ha ping' },
    { config: BASE_CONFIG, haClient, larkClient, state, selfBotOpenId: 'ou_ha_bot' }
  )
  assert.equal(selfRes.status, 'ignored')
  assert.equal(selfRes.reason, 'self_bot_message')

  // 2. Xiaodou bot message in group IS executed and replied
  const xdMsg = {
    message_id: 'om_xd_1',
    chat_id: 'oc_1',
    chat_type: 'group',
    sender_id: 'ou_xiaodou_bot',
    sender_type: 'bot',
    content: '/ha-json {"action":"on","target":"客厅主灯","req_id":"xd-1"}',
  }
  const xdRes = await handleIncomingMessage(xdMsg, {
    config: BASE_CONFIG,
    haClient,
    larkClient,
    state,
    selfBotOpenId: 'ou_ha_bot',
    log: () => {},
  })
  assert.equal(xdRes.status, 'executed')
  assert.equal(xdRes.ok, true)
  assert.equal(replies.length, 1)
  assert.match(replies[0].text, /"req_id":"xd-1"/)

  // 3. Duplicate delivery (e.g. from poller after WebSocket) is skipped
  const dupRes = await handleIncomingMessage(xdMsg, {
    config: BASE_CONFIG,
    haClient,
    larkClient,
    state,
    selfBotOpenId: 'ou_ha_bot',
    log: () => {},
  })
  assert.equal(dupRes.status, 'ignored')
  assert.equal(dupRes.reason, 'duplicate_message_id')
  assert.equal(replies.length, 1)
})

test('GroupPoller uses monotonic message_position (immune to minute-truncated create_time) and skips startup history', async () => {
  const now = Date.now()
  const received = []
  let tick = 0
  const larkClient = {
    listBotChats: async () => [{ chat_id: 'oc_ctrl', name: '智能家居控制群', chat_status: 'normal' }],
    listChatMessages: async () => {
      tick += 1
      if (tick === 1) {
        return [
          {
            message_id: 'om_old',
            message_position: '5',
            msg_type: 'text',
            create_time: '2026-12-22 18:00',
            sender: { open_bot_id: 'ou_xiaodou', sender_type: 'app' },
            content: '/ha off 客厅主灯',
            deleted: false,
          },
        ]
      }
      return [
        {
          message_id: 'om_new',
          message_position: '6',
          msg_type: 'text',
          create_time: '2026-12-22 18:00',
          sender: { open_bot_id: 'ou_xiaodou', sender_type: 'app' },
          content: '/ha ping',
          deleted: false,
        },
        {
          message_id: 'om_old',
          message_position: '5',
          msg_type: 'text',
          create_time: '2026-12-22 18:00',
          sender: { open_bot_id: 'ou_xiaodou', sender_type: 'app' },
          content: '/ha off 客厅主灯',
          deleted: false,
        },
      ]
    },
  }

  const poller = new GroupPoller({
    larkClient,
    config: { ...BASE_CONFIG, autoPollBotChats: true, pollChatIds: new Set() },
    state: createEmptyState(),
    saveStateFn: () => {},
    onMessage: async (m) => received.push(m),
    startedAt: now,
    log: () => {},
  })

  // First tick sets startup baseline (pos=5), does not replay old history
  await poller.pollOnce()
  assert.equal(received.length, 0)

  // Second tick sees pos=6 (even with identical minute-truncated create_time!) and executes it
  await poller.pollOnce()
  assert.equal(received.length, 1)
  assert.equal(received[0].message_id, 'om_new')
  assert.equal(received[0].sender_type, 'bot')
  assert.equal(received[0].sender_id, 'ou_xiaodou')

  const norm = normalizeListedMessage(
    { message_id: 'om_del', deleted: true, content: '/ha ping' },
    'oc_ctrl'
  )
  assert.equal(norm, null)
})

test('Xiaomi Home primary-entity ranking resolves main switch over indicator light & blocks destructive format button', async () => {
  const { haClient, calls } = createMockHa([
    { entity_id: 'switch.cuco_cn_1_on_p_2_1', state: 'off', attributes: { friendly_name: '房间灯  开关 开关' } },
    { entity_id: 'light.cuco_cn_1_s_13_indicator_light', state: 'on', attributes: { friendly_name: '房间灯  指示灯' } },
    { entity_id: 'switch.cuco_cn_1_physical_controls_locked_p_7_1', state: 'off', attributes: { friendly_name: '房间灯  物理控制锁' } },
    { entity_id: 'button.midr_cn_1_format_a_7_1', state: 'unknown', attributes: { friendly_name: '小米智能门铃 4  存储卡管理 格式化' } },
  ])

  const onRes = await executeCommand(parseCommand('/ha on 房间灯'), { config: BASE_CONFIG, haClient })
  assert.equal(onRes.ok, true)
  assert.equal(onRes.payload.entity_id, 'switch.cuco_cn_1_on_p_2_1')
  assert.equal(calls.length, 1)

  const listRes = await executeCommand(parseCommand('/ha list'), { config: BASE_CONFIG, haClient })
  assert.equal(listRes.ok, true)
  assert.equal(listRes.payload.total, 1)
  assert.equal(listRes.payload.entities[0].entity_id, 'switch.cuco_cn_1_on_p_2_1')

  const fmtRes = await executeCommand(
    parseCommand('/ha call button.press {"entity_id":"button.midr_cn_1_format_a_7_1"}'),
    { config: BASE_CONFIG, haClient }
  )
  assert.equal(fmtRes.ok, false)
  assert.equal(fmtRes.payload.code, 'DESTRUCTIVE_BLOCKED')
  assert.equal(calls.length, 1)
})

test('guide-generator extracts primary devices, flags sensitive power plugs, and renders clean cloud-agent guide', () => {
  const { devices, sensors } = extractGuideEntities(
    [
      { entity_id: 'light.living_main', state: 'off', attributes: { friendly_name: '客厅主灯' } },
      { entity_id: 'light.plug_indicator_light', state: 'on', attributes: { friendly_name: '插座 指示灯' } },
      { entity_id: 'switch.pc_power', state: 'on', attributes: { friendly_name: '电脑 开关' } },
      { entity_id: 'lock.front_door', state: 'locked', attributes: { friendly_name: '入户门锁' } },
      { entity_id: 'sensor.room_temp', state: '22.5', attributes: { friendly_name: '客厅温度' } },
      { entity_id: 'sensor.sn_code', state: 'ABC123', attributes: { friendly_name: '设备 * 滤芯标签SN' } },
    ],
    { blockedDomains: new Set(['lock']) }
  )

  assert.equal(devices.length, 2)
  assert.equal(devices[0].entity_id, 'light.living_main')
  assert.equal(devices[0].caution, false)
  assert.equal(devices[1].entity_id, 'switch.pc_power')
  assert.equal(devices[1].caution, true)

  assert.equal(sensors.length, 1)
  assert.equal(sensors[0].entity_id, 'sensor.room_temp')

  const md = renderAgentControlGuide({
    ...SAMPLE_TEMPLATE_DATA,
    agentName: '测试助手',
    botName: '家庭中枢机器人',
    appId: 'cli_sample0001',
    chatName: '家庭智能控制群',
    chatId: 'oc_sample0001',
    devices,
    sensors,
  })
  assert.match(md, /# 测试助手控制 Home Assistant 飞书指令手册/)
  assert.match(md, /oc_sample0001/)
  assert.match(md, /light\.living_main/)
  assert.match(md, /高敏感设备保护/)
  assert.match(md, /sensor\.room_temp/)
})
