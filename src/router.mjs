/**
 * Command execution router with safety guardrails and structured replies for Xiaodou & humans.
 */
import {
  CONTROLLABLE_DOMAINS,
  PRIMARY_CONTROL_DOMAINS,
  getEntityDomain,
  getFriendlyName,
  isPrimaryControllableEntity,
  summarizeEntity,
} from './ha-client.mjs'
import { parseCommand, parseKeyValueArgs, tokenizeArgs } from './parser.mjs'
import { markProcessed, markSent } from './state.mjs'

const MAX_LIST_ITEMS = 40
const MAX_REPLY_CHARS = 3600

export function formatHelpText() {
  return [
    'ℹ️ [HA] Home Assistant 飞书控制指令速查（本地桥接）',
    '',
    '1) 基础与查询：',
    '  /ha ping                          检查服务与 HA 连通状态',
    '  /ha status                        查看 HA 版本、设备数与安全配置',
    '  /ha whoami                        查看当前 chat_id / sender_id（方便配置白名单）',
    '  /ha summary                       按类别汇总可控设备',
    '  /ha list [domain] [关键词]         列出设备，如 /ha list light 客厅',
    '  /ha state <entity_id或中文名>      查看设备当前状态与属性',
    '',
    '2) 设备控制：',
    '  /ha on <entity_id或中文名>         打开设备，如 /ha on 客厅主灯',
    '  /ha off <entity_id或中文名>        关闭设备',
    '  /ha toggle <entity_id或中文名>     切换开关',
    '  /ha set <设备> k=v [k2=v2]         设参数，如 /ha set 卧室空调 temperature=25 hvac_mode=cool',
    '  /ha scene <场景名或entity_id>      激活场景',
    '  /ha script <脚本名或entity_id>     运行脚本',
    '  /ha call <domain.service> <JSON>  调用任意 HA 服务',
    '',
    '3) AI Agent（小豆）推荐结构化 JSON 协议：',
    '  /ha-json {"action":"list","domain":"light","req_id":"r1"}',
    '  /ha-json {"action":"on","target":"客厅主灯","req_id":"r2"}',
    '  /ha-json {"action":"set","target":"卧室空调","data":{"temperature":26,"hvac_mode":"cool"},"req_id":"r3"}',
    '  /ha-json {"action":"batch","steps":[{"action":"off","target":"客厅灯"},{"action":"on","target":"夜灯"}],"req_id":"r4"}',
  ].join('\n')
}

function truncateReply(text = '') {
  if (text.length <= MAX_REPLY_CHARS) return text
  return `${text.slice(0, MAX_REPLY_CHARS - 30)}\n...（结果过长已截断）`
}

function formatStructuredReply({ ok, headline, details = [], jsonPayload = null, includeJson = true }) {
  const prefix = ok ? '✅ [HA]' : '❌ [HA]'
  const lines = [`${prefix} ${headline}`]
  for (const d of details) {
    if (d !== undefined && d !== null && d !== '') lines.push(d)
  }
  if (includeJson && jsonPayload) {
    const compact = JSON.stringify(jsonPayload)
    if (compact.length < 2200) {
      lines.push('', '```json', compact, '```')
    }
  }
  return truncateReply(lines.join('\n'))
}

const DESTRUCTIVE_ENTITY_RE = /(?:^|_)(?:format|factory_reset|reset_filter_life)(?:_|$)|格式化|恢复出厂|重置滤芯/i

function assertDomainAllowed(domain, blockedDomains, entity = null) {
  const d = String(domain || '').toLowerCase()
  if (d && blockedDomains.has(d)) {
    const err = new Error(
      `安全拦截：域 "${d}" 位于默认禁止远程控制列表（BLOCKED_DOMAINS）。如确需放行，请在部署主机的 .env 中手动移除。`
    )
    err.code = 'DOMAIN_BLOCKED'
    throw err
  }
  if (entity) {
    const eid = typeof entity === 'string' ? entity : entity.entity_id || ''
    const fname = typeof entity === 'string' ? '' : getFriendlyName(entity)
    if (DESTRUCTIVE_ENTITY_RE.test(eid) || DESTRUCTIVE_ENTITY_RE.test(fname)) {
      const err = new Error(`安全拦截：实体 "${fname || eid}" 属于高风险破坏性操作（格式化/重置），已禁止远程触发。`)
      err.code = 'DESTRUCTIVE_BLOCKED'
      throw err
    }
  }
}

function extractInlineJson(str = '') {
  const s = String(str || '').trim()
  const brace = s.indexOf('{')
  if (brace < 0) return null
  const jsonPart = s.slice(brace)
  return {
    before: s.slice(0, brace).trim(),
    json: JSON.parse(jsonPart),
  }
}

function formatCandidateLines(candidates = []) {
  return candidates.slice(0, 12).map((e) => `- ${getFriendlyName(e)} -> \`${e.entity_id}\` (${e.state})`)
}

/**
 * Execute a normalized command payload against `HaClient`.
 * Pure execution layer — usable both from Feishu messages and local `cli.mjs exec`.
 */
export async function executeCommand(parsed, { config, haClient, msgMeta = {}, reloadConfig = null }) {
  const blockedDomains = config.blockedDomains || new Set()
  const includeJson = parsed.mode === 'json' || Boolean(config.includeJsonReply)
  const reqId = parsed.reqId || null

  const wrapErr = (action, err) => {
    const payload = { ok: false, req_id: reqId, action, error: err.message, code: err.code || 'ERROR' }
    if (err.candidates) payload.candidates = err.candidates.map(summarizeEntity)
    return {
      ok: false,
      payload,
      text: formatStructuredReply({
        ok: false,
        headline: err.message,
        details: err.candidates ? ['匹配到多个设备，请改用精确 entity_id：', ...formatCandidateLines(err.candidates)] : [],
        jsonPayload: payload,
        includeJson,
      }),
    }
  }

  if (parsed.kind === 'error') {
    const payload = { ok: false, req_id: reqId, action: 'parse', error: parsed.error, code: 'PARSE_ERROR' }
    return {
      ok: false,
      payload,
      text: formatStructuredReply({ ok: false, headline: parsed.error, jsonPayload: payload, includeJson }),
    }
  }

  // Normalize CLI command into a unified action descriptor
  let spec
  if (parsed.kind === 'json') {
    spec = { ...parsed.payload, action: String(parsed.payload.action || '').toLowerCase() }
  } else {
    spec = { action: parsed.action, args: parsed.args || [], restStr: parsed.restStr || '' }
  }

  const action = spec.action
  try {
    if (action === 'help') {
      return {
        ok: true,
        payload: { ok: true, req_id: reqId, action: 'help' },
        text: formatHelpText(),
      }
    }

    if (action === 'whoami') {
      const info = {
        sender_id: msgMeta.sender_id || 'local-cli',
        sender_type: msgMeta.sender_type || 'user',
        chat_id: msgMeta.chat_id || 'local-cli',
        chat_type: msgMeta.chat_type || 'p2p',
        bot_open_id: msgMeta.selfBotOpenId || null,
      }
      const payload = { ok: true, req_id: reqId, action: 'whoami', data: info }
      return {
        ok: true,
        payload,
        text: formatStructuredReply({
          ok: true,
          headline: '当前会话标识信息',
          details: [
            `- chat_id: ${info.chat_id} (${info.chat_type})`,
            `- sender_id: ${info.sender_id} (${info.sender_type})`,
            `- bot_open_id: ${info.bot_open_id || '未知'}`,
          ],
          jsonPayload: payload,
          includeJson,
        }),
      }
    }

    if (action === 'reload') {
      if (typeof reloadConfig === 'function') reloadConfig()
      haClient.invalidateCache()
      const health = await haClient.checkHealth()
      const payload = { ok: true, req_id: reqId, action: 'reload', ha: health }
      return {
        ok: true,
        payload,
        text: formatStructuredReply({
          ok: true,
          headline: `已重载配置与设备缓存（HA=${health.apiAuthenticated ? '已认证' : health.httpReachable ? '可达但待配令牌' : '不可达'}）`,
          jsonPayload: payload,
          includeJson,
        }),
      }
    }

    if (action === 'ping' || action === 'status') {
      const health = await haClient.checkHealth()
      const payload = {
        ok: true,
        req_id: reqId,
        action,
        bridge: 'online',
        ha: health,
        security: {
          blocked_domains: [...blockedDomains],
          allowed_chat_restricted: config.allowedChatIds.size > 0,
          allowed_sender_restricted: config.allowedSenderIds.size > 0,
        },
      }
      let summaryLine = '桥接在线'
      if (health.apiAuthenticated) {
        summaryLine = `桥接与 Home Assistant 连接正常（v${health.version || '?'}，共 ${health.entityCount ?? '?'} 个实体，Xiaomi Home=${health.xiaomiHomeLoaded ? '已加载' : '未添加'}）`
      } else if (health.httpReachable && health.onboardingPending) {
        summaryLine = `桥接在线，Home Assistant 已启动但尚未完成网页初始化（请访问 ${config.haDisplayUrl || health.url} 创建账号并生成令牌）`
      } else if (health.httpReachable && !health.tokenConfigured) {
        summaryLine = '桥接在线，Home Assistant 可达但尚未配置 HA_TOKEN（请在部署主机执行 set-token）'
      } else {
        summaryLine = `桥接在线，但连接 Home Assistant 失败：${health.error || '未知错误'}`
      }
      return {
        ok: true,
        payload,
        text: formatStructuredReply({
          ok: true,
          headline: summaryLine,
          details: [
            `- HA 地址：${health.url}`,
            `- 受保护域（禁远控）：${[...blockedDomains].join(', ') || '无'}`,
          ],
          jsonPayload: payload,
          includeJson,
        }),
      }
    }

    if (action === 'summary') {
      const states = await haClient.getStates({ fresh: true })
      const byDomain = new Map()
      for (const s of states) {
        const d = getEntityDomain(s.entity_id)
        if (!byDomain.has(d)) byDomain.set(d, [])
        byDomain.get(d).push(s)
      }
      const controllableSummary = {}
      const lines = []
      for (const d of [...byDomain.keys()].sort()) {
        const items = byDomain.get(d)
        if (CONTROLLABLE_DOMAINS.has(d) || d === 'sensor' || d === 'binary_sensor') {
          controllableSummary[d] = items.length
          const tag = blockedDomains.has(d) ? ' [已保护]' : ''
          const examples = items
            .slice(0, 3)
            .map((e) => `${getFriendlyName(e)}(${e.state})`)
            .join('、')
          lines.push(`- ${d}${tag} (${items.length}): ${examples}`)
        }
      }
      const payload = {
        ok: true,
        req_id: reqId,
        action: 'summary',
        total_entities: states.length,
        domains: controllableSummary,
      }
      return {
        ok: true,
        payload,
        text: formatStructuredReply({
          ok: true,
          headline: `共发现 ${states.length} 个 Home Assistant 实体`,
          details: lines.length > 0 ? lines : ['（当前还没有接入设备，请在 HA 中添加 Xiaomi Home 集成）'],
          jsonPayload: payload,
          includeJson,
        }),
      }
    }

    if (action === 'list') {
      let domainFilter = ''
      let keyword = ''
      let showAll = false
      if (parsed.kind === 'json') {
        domainFilter = String(spec.domain || '').toLowerCase()
        if (domainFilter === 'all') {
          domainFilter = ''
          showAll = true
        }
        keyword = String(spec.keyword || spec.query || '').toLowerCase()
        if (spec.include_all) showAll = true
      } else {
        const args = spec.args
        if (args.length === 1) {
          const a0 = args[0].toLowerCase()
          if (a0 === 'all') {
            showAll = true
          } else if (CONTROLLABLE_DOMAINS.has(a0) || ['sensor', 'binary_sensor', 'lock', 'camera', 'alarm_control_panel', 'person', 'weather'].includes(a0)) {
            domainFilter = a0
          } else {
            keyword = a0
          }
        } else if (args.length >= 2) {
          const a0 = args[0].toLowerCase()
          if (a0 === 'all') showAll = true
          else domainFilter = a0
          keyword = args.slice(1).join(' ').toLowerCase()
        }
      }

      const states = await haClient.getStates({ fresh: true })
      let filtered = states
      if (domainFilter) {
        filtered = filtered.filter((s) => getEntityDomain(s.entity_id) === domainFilter)
      } else if (!keyword && !showAll) {
        const primary = filtered.filter((s) => isPrimaryControllableEntity(s))
        filtered = primary.length > 0 ? primary : filtered.filter((s) => CONTROLLABLE_DOMAINS.has(getEntityDomain(s.entity_id)))
      }
      if (keyword) {
        filtered = filtered.filter(
          (s) =>
            getFriendlyName(s).toLowerCase().includes(keyword) || s.entity_id.toLowerCase().includes(keyword)
        )
      }

      // Sort: online primary controllable appliances first, unavailable last
      const domainRank = (eid) => {
        const idx = PRIMARY_CONTROL_DOMAINS.indexOf(getEntityDomain(eid))
        return idx >= 0 ? idx : 99
      }
      filtered = [...filtered].sort((a, b) => {
        const pa = isPrimaryControllableEntity(a) ? 0 : 1
        const pb = isPrimaryControllableEntity(b) ? 0 : 1
        if (pa !== pb) return pa - pb
        const ua = a.state === 'unavailable' ? 1 : 0
        const ub = b.state === 'unavailable' ? 1 : 0
        if (ua !== ub) return ua - ub
        const da = domainRank(a.entity_id)
        const db = domainRank(b.entity_id)
        if (da !== db) return da - db
        return getFriendlyName(a).localeCompare(getFriendlyName(b), 'zh-CN')
      })

      const limited = filtered.slice(0, MAX_LIST_ITEMS)
      const items = limited.map((e) => ({
        entity_id: e.entity_id,
        name: getFriendlyName(e),
        state: e.state,
        blocked: blockedDomains.has(getEntityDomain(e.entity_id)),
      }))
      const lines = items.map(
        (it) => `- ${it.name} | \`${it.entity_id}\` | ${it.state}${it.blocked ? ' [已保护]' : ''}`
      )
      if (filtered.length > MAX_LIST_ITEMS) {
        lines.push(`... 共 ${filtered.length} 项，仅显示前 ${MAX_LIST_ITEMS} 项，请加 domain 或关键词筛选`)
      }
      const payload = {
        ok: true,
        req_id: reqId,
        action: 'list',
        total: filtered.length,
        returned: items.length,
        entities: items,
      }
      return {
        ok: true,
        payload,
        text: formatStructuredReply({
          ok: true,
          headline: `匹配到 ${filtered.length} 个实体${domainFilter ? ` (domain=${domainFilter})` : ''}${keyword ? ` (关键词=${keyword})` : ''}`,
          details: lines.length > 0 ? lines : ['（无匹配设备）'],
          jsonPayload: payload,
          includeJson,
        }),
      }
    }

    if (action === 'state') {
      const target = parsed.kind === 'json' ? spec.entity_id || spec.target : spec.restStr
      const resolved = await haClient.resolveEntity(target, { fresh: true })
      if (!resolved.entity) {
        const err = new Error(`设备名称 "${target}" 匹配到多个实体，请改用具体 entity_id`)
        err.code = 'AMBIGUOUS_ENTITY'
        err.candidates = resolved.candidates
        throw err
      }
      const summary = summarizeEntity(resolved.entity)
      const payload = { ok: true, req_id: reqId, action: 'state', entity: summary }
      return {
        ok: true,
        payload,
        text: formatStructuredReply({
          ok: true,
          headline: `${summary.name}（${summary.entity_id}）当前状态：${summary.state}`,
          details: Object.entries(summary.attributes)
            .filter(([k]) => k !== 'friendly_name')
            .slice(0, 12)
            .map(([k, v]) => `- ${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`),
          jsonPayload: payload,
          includeJson,
        }),
      }
    }

    if (action === 'on' || action === 'off' || action === 'toggle') {
      const target = parsed.kind === 'json' ? spec.entity_id || spec.target : spec.restStr
      const resolved = await haClient.resolveEntity(target)
      if (!resolved.entity) {
        const err = new Error(`设备名称 "${target}" 匹配到多个实体，请改用具体 entity_id`)
        err.code = 'AMBIGUOUS_ENTITY'
        err.candidates = resolved.candidates
        throw err
      }
      const entity = resolved.entity
      const domain = getEntityDomain(entity.entity_id)
      assertDomainAllowed(domain, blockedDomains, entity)

      const serviceName = action === 'on' ? 'turn_on' : action === 'off' ? 'turn_off' : 'toggle'
      const extraData = parsed.kind === 'json' && spec.data && typeof spec.data === 'object' ? spec.data : {}
      const serviceDomain = Object.keys(extraData).length > 0 ? domain : 'homeassistant'
      await haClient.callService(serviceDomain, serviceName, { entity_id: entity.entity_id, ...extraData })

      let updated = null
      try {
        updated = summarizeEntity(await haClient.getState(entity.entity_id))
      } catch {}

      const label = action === 'on' ? '打开' : action === 'off' ? '关闭' : '切换'
      const payload = {
        ok: true,
        req_id: reqId,
        action,
        entity_id: entity.entity_id,
        name: getFriendlyName(entity),
        state: updated?.state ?? null,
        entity: updated,
      }
      return {
        ok: true,
        payload,
        text: formatStructuredReply({
          ok: true,
          headline: `已${label} ${getFriendlyName(entity)}（${entity.entity_id}）${updated ? ` -> ${updated.state}` : ''}`,
          jsonPayload: payload,
          includeJson,
        }),
      }
    }

    if (action === 'scene' || action === 'script') {
      const target = parsed.kind === 'json' ? spec.entity_id || spec.target : spec.restStr
      const resolved = await haClient.resolveEntity(target, { preferredDomains: [action] })
      if (!resolved.entity) {
        const err = new Error(`匹配到多个${action === 'scene' ? '场景' : '脚本'}，请改用精确 entity_id`)
        err.code = 'AMBIGUOUS_ENTITY'
        err.candidates = resolved.candidates
        throw err
      }
      const entity = resolved.entity
      const domain = getEntityDomain(entity.entity_id)
      assertDomainAllowed(domain, blockedDomains, entity)
      await haClient.callService(domain, 'turn_on', { entity_id: entity.entity_id })
      const payload = {
        ok: true,
        req_id: reqId,
        action,
        entity_id: entity.entity_id,
        name: getFriendlyName(entity),
      }
      return {
        ok: true,
        payload,
        text: formatStructuredReply({
          ok: true,
          headline: `已触发${action === 'scene' ? '场景' : '脚本'}：${getFriendlyName(entity)}（${entity.entity_id}）`,
          jsonPayload: payload,
          includeJson,
        }),
      }
    }

    if (action === 'set') {
      let target = ''
      let params = {}
      if (parsed.kind === 'json') {
        target = spec.entity_id || spec.target || ''
        params = spec.data && typeof spec.data === 'object' ? spec.data : {}
      } else {
        const inline = extractInlineJson(spec.restStr)
        if (inline) {
          target = inline.before
          params = inline.json
        } else {
          const { params: kv, rest } = parseKeyValueArgs(spec.args)
          target = rest.join(' ')
          params = kv
        }
      }
      const resolved = await haClient.resolveEntity(target)
      if (!resolved.entity) {
        const err = new Error(`设备名称 "${target}" 匹配到多个实体，请改用具体 entity_id`)
        err.code = 'AMBIGUOUS_ENTITY'
        err.candidates = resolved.candidates
        throw err
      }
      const entity = resolved.entity
      assertDomainAllowed(getEntityDomain(entity.entity_id), blockedDomains, entity)
      const res = await haClient.setEntityParams(entity, params)
      const payload = {
        ok: true,
        req_id: reqId,
        action: 'set',
        entity_id: entity.entity_id,
        name: getFriendlyName(entity),
        calls: res.calls,
        entity: res.state,
      }
      return {
        ok: true,
        payload,
        text: formatStructuredReply({
          ok: true,
          headline: `已设置 ${getFriendlyName(entity)}（${entity.entity_id}）参数：${JSON.stringify(params)}`,
          details: res.state ? [`- 当前状态：${res.state.state}`] : [],
          jsonPayload: payload,
          includeJson,
        }),
      }
    }

    if (action === 'call') {
      let domain = ''
      let service = ''
      let serviceData = {}

      if (parsed.kind === 'json') {
        if (spec.service && String(spec.service).includes('.')) {
          ;[domain, service] = String(spec.service).split('.', 2)
        } else {
          domain = String(spec.domain || '')
          service = String(spec.service || '')
        }
        serviceData = spec.data && typeof spec.data === 'object' ? { ...spec.data } : {}
        if (spec.entity_id && !serviceData.entity_id) {
          serviceData.entity_id = spec.entity_id
        } else if (spec.target && !serviceData.entity_id) {
          const resolved = await haClient.resolveEntity(spec.target)
          if (!resolved.entity) {
            const err = new Error(`设备名称 "${spec.target}" 匹配到多个实体`)
            err.code = 'AMBIGUOUS_ENTITY'
            err.candidates = resolved.candidates
            throw err
          }
          serviceData.entity_id = resolved.entity.entity_id
        }
      } else {
        const firstSpace = spec.restStr.search(/\s/)
        const serviceToken = firstSpace < 0 ? spec.restStr : spec.restStr.slice(0, firstSpace)
        const argTail = firstSpace < 0 ? '' : spec.restStr.slice(firstSpace).trim()
        if (!serviceToken.includes('.')) {
          throw new Error('用法：/ha call <domain.service> <entity_id或JSON>，例如 /ha call light.turn_on {"entity_id":"light.living_room","brightness_pct":80}')
        }
        ;[domain, service] = serviceToken.split('.', 2)
        if (argTail.startsWith('{')) {
          serviceData = JSON.parse(argTail)
        } else if (argTail) {
          const toks = tokenizeArgs(argTail)
          const { params: kv, rest } = parseKeyValueArgs(toks)
          serviceData = { ...kv }
          if (rest.length > 0 && !serviceData.entity_id) {
            const targetStr = rest.join(' ')
            const resolved = await haClient.resolveEntity(targetStr)
            if (!resolved.entity) {
              const err = new Error(`设备名称 "${targetStr}" 匹配到多个实体`)
              err.code = 'AMBIGUOUS_ENTITY'
              err.candidates = resolved.candidates
              throw err
            }
            serviceData.entity_id = resolved.entity.entity_id
          }
        }
      }

      assertDomainAllowed(domain, blockedDomains)
      if (serviceData.entity_id) {
        const ids = Array.isArray(serviceData.entity_id) ? serviceData.entity_id : [serviceData.entity_id]
        for (const eid of ids) {
          assertDomainAllowed(getEntityDomain(eid), blockedDomains, eid)
        }
      }

      const changed = await haClient.callService(domain, service, serviceData)
      const payload = {
        ok: true,
        req_id: reqId,
        action: 'call',
        service: `${domain}.${service}`,
        data: serviceData,
        changed_count: changed.length,
        changed: changed.slice(0, 8).map(summarizeEntity),
      }
      return {
        ok: true,
        payload,
        text: formatStructuredReply({
          ok: true,
          headline: `已调用服务 ${domain}.${service}（变更实体数：${changed.length}）`,
          jsonPayload: payload,
          includeJson,
        }),
      }
    }

    if (action === 'batch' && parsed.kind === 'json') {
      const steps = Array.isArray(spec.steps) ? spec.steps : []
      if (steps.length === 0) throw new Error('batch 指令需要非空的 steps 数组')
      if (steps.length > 10) throw new Error('单次 batch 最多允许 10 个步骤')

      const results = []
      for (let i = 0; i < steps.length; i += 1) {
        const step = steps[i]
        const stepRes = await executeCommand(
          { kind: 'json', mode: 'json', reqId: `${reqId || 'batch'}-${i + 1}`, payload: step },
          { config, haClient, msgMeta, reloadConfig }
        )
        results.push(stepRes.payload)
      }
      const okCount = results.filter((r) => r.ok).length
      const payload = {
        ok: okCount === results.length,
        req_id: reqId,
        action: 'batch',
        succeeded: okCount,
        total: results.length,
        results,
      }
      return {
        ok: payload.ok,
        payload,
        text: formatStructuredReply({
          ok: payload.ok,
          headline: `批量指令执行完成：成功 ${okCount}/${results.length}`,
          details: results.map((r, i) => `${i + 1}. ${r.ok ? '✅' : '❌'} ${r.action} ${r.entity_id || r.service || ''} ${r.error || ''}`.trim()),
          jsonPayload: payload,
          includeJson: true,
        }),
      }
    }

    throw new Error(`不支持的指令 action="${action}"，发送 /ha help 查看说明`)
  } catch (err) {
    return wrapErr(action, err)
  }
}

/**
 * Full incoming Feishu message handler (used by both WebSocket consumer and group poller).
 */
export async function handleIncomingMessage(
  msg,
  { config, haClient, larkClient, state, saveStateFn = () => {}, selfBotOpenId = '', selfAppId = '', selfBotName = '', reloadConfig = null, dryRun = false, log = console.error }
) {
  if (!msg || typeof msg !== 'object' || !msg.message_id) {
    return { status: 'ignored', reason: 'invalid_message' }
  }

  // Strictly ignore messages sent by THIS bot itself to guarantee zero loops.
  // Note: messages from OTHER bots (e.g., Xiaodou) ARE allowed if they carry explicit `/ha` commands!
  if ((selfBotOpenId && msg.sender_id === selfBotOpenId) || (selfAppId && msg.sender_app_id === selfAppId)) {
    return { status: 'ignored', reason: 'self_bot_message' }
  }

  // Parse command BEFORE marking processed or checking allowlists?
  // No: check if it looks like an HA command first so normal group chatter isn't rejected noisily.
  const parsed = parseCommand(msg.content, {
    chatType: msg.chat_type || 'p2p',
    senderType: msg.sender_type || 'user',
    mentions: msg.mentions,
    selfBotOpenId,
    selfBotName,
  })

  if (!parsed) {
    return { status: 'ignored', reason: 'not_ha_command' }
  }

  // Deduplicate across WebSocket + group poller
  if (!markProcessed(state, msg.message_id)) {
    return { status: 'ignored', reason: 'duplicate_message_id' }
  }
  saveStateFn(state)

  // Allowlist check (chat_id / sender_id)
  if (config.allowedChatIds.size > 0 && !config.allowedChatIds.has(msg.chat_id)) {
    log(`[auth] blocked chat_id=${msg.chat_id} sender=${msg.sender_id}`)
    return { status: 'blocked', reason: 'chat_not_allowed' }
  }
  if (config.allowedSenderIds.size > 0 && !config.allowedSenderIds.has(msg.sender_id)) {
    log(`[auth] blocked sender_id=${msg.sender_id} chat_id=${msg.chat_id}`)
    return { status: 'blocked', reason: 'sender_not_allowed' }
  }

  // Optional shared secret check
  if (config.commandSecret && parsed.secret !== config.commandSecret) {
    log(`[auth] invalid command secret from sender=${msg.sender_id}`)
    const reply = formatStructuredReply({
      ok: false,
      headline: '指令口令校验失败（已启用 COMMAND_SECRET）',
      jsonPayload: { ok: false, req_id: parsed.reqId || null, code: 'INVALID_SECRET' },
      includeJson: true,
    })
    if (larkClient) {
      const sent = await larkClient.replyMessage({ messageId: msg.message_id, text: reply, dryRun })
      if (sent?.data?.message_id) {
        markSent(state, sent.data.message_id)
        saveStateFn(state)
      }
    }
    return { status: 'blocked', reason: 'invalid_secret', reply }
  }

  log(
    `[exec] source=${msg._source || 'ws'} chat=${msg.chat_id}(${msg.chat_type}) sender=${msg.sender_id}(${msg.sender_type}) cmd=${JSON.stringify(parsed.raw || msg.content)}`
  )

  const result = await executeCommand(parsed, {
    config,
    haClient,
    msgMeta: {
      sender_id: msg.sender_id,
      sender_type: msg.sender_type,
      chat_id: msg.chat_id,
      chat_type: msg.chat_type,
      selfBotOpenId,
    },
    reloadConfig,
  })

  if (larkClient) {
    const sent = await larkClient.replyMessage({
      messageId: msg.message_id,
      text: result.text,
      dryRun,
    })
    if (sent?.data?.message_id) {
      markSent(state, sent.data.message_id)
      saveStateFn(state)
    }
  }

  return { status: 'executed', ok: result.ok, result }
}
