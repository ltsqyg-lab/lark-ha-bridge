/**
 * Zero-dependency Home Assistant REST API client.
 * Supports:
 * - Health & onboarding inspection (works even before token is configured)
 * - Entity listing, domain/keyword filtering, and Chinese friendly_name fuzzy lookup
 * - Service invocation, on/off/toggle, smart multi-domain `set`, scene & script execution
 */

export const PRIMARY_CONTROL_DOMAINS = [
  'light',
  'switch',
  'climate',
  'fan',
  'cover',
  'vacuum',
  'humidifier',
  'water_heater',
  'media_player',
  'scene',
  'script',
]

export const CONTROLLABLE_DOMAINS = new Set([
  ...PRIMARY_CONTROL_DOMAINS,
  'button',
  'number',
  'select',
  'input_boolean',
  'input_number',
  'input_select',
  'automation',
])

const AUXILIARY_NAME_RE =
  /(\*|指示灯|物理控制锁|循环任务|过度用电提醒|最大功率限制|开关状态切换|提示音|报警|移动侦测|可视门铃|存储卡|视频流|自检|唤醒|童锁|蜂鸣|背光|断电记忆|视疲劳提醒|负离子|UV灯|显示屏|格式化|重置|延时|AI检测|勿扰|静音|自动回复|检测开关)/i

export function isPrimaryControllableEntity(entity) {
  if (!entity) return false
  const domain = getEntityDomain(entity.entity_id)
  if (!PRIMARY_CONTROL_DOMAINS.includes(domain)) return false
  if (entity.state === 'unavailable') return false
  const fname = getFriendlyName(entity)
  if (AUXILIARY_NAME_RE.test(fname)) return false
  if (/_indicator_light|_physical_controls_locked|_ambient_light|_notify_switch/i.test(entity.entity_id)) {
    return false
  }
  return true
}

export function getEntityDomain(entityId = '') {
  const idx = String(entityId).indexOf('.')
  return idx > 0 ? String(entityId).slice(0, idx).toLowerCase() : ''
}

export function getFriendlyName(entity) {
  return String(entity?.attributes?.friendly_name || entity?.entity_id || '')
}

export function summarizeEntity(entity) {
  if (!entity) return null
  const attrs = entity.attributes || {}
  const briefAttrs = {}
  const interestingKeys = [
    'friendly_name',
    'brightness',
    'color_temp_kelvin',
    'current_temperature',
    'temperature',
    'hvac_mode',
    'hvac_modes',
    'hvac_action',
    'fan_mode',
    'percentage',
    'preset_mode',
    'current_position',
    'humidity',
    'current_humidity',
    'unit_of_measurement',
    'device_class',
    'battery_level',
    'volume_level',
    'status',
  ]
  for (const key of interestingKeys) {
    if (attrs[key] !== undefined && attrs[key] !== null) {
      briefAttrs[key] = attrs[key]
    }
  }
  if (typeof attrs.brightness === 'number') {
    briefAttrs.brightness_pct = Math.round((attrs.brightness / 255) * 100)
  }
  return {
    entity_id: entity.entity_id,
    name: getFriendlyName(entity),
    domain: getEntityDomain(entity.entity_id),
    state: entity.state,
    attributes: briefAttrs,
    last_changed: entity.last_changed,
  }
}

export class HaClient {
  constructor({ baseUrl = 'http://127.0.0.1:8123', token = '', fetchFn = fetch, timeoutMs = 15_000 } = {}) {
    this.baseUrl = String(baseUrl || 'http://127.0.0.1:8123').replace(/\/+$/, '')
    this.token = String(token || '')
    this.fetchFn = fetchFn
    this.timeoutMs = timeoutMs
    this._statesCache = null
    this._statesCacheAt = 0
  }

  hasToken() {
    return Boolean(this.token && this.token.trim())
  }

  invalidateCache() {
    this._statesCache = null
    this._statesCacheAt = 0
  }

  async _request(method, apiPath, { body, auth = true } = {}) {
    if (auth && !this.hasToken()) {
      const err = new Error(
        'Home Assistant 尚未配置长期访问令牌（HA_TOKEN）。请先打开 HA 网页完成初始化并创建令牌，再在部署主机执行：node ~/lark-ha-bridge/src/cli.mjs set-token --stdin'
      )
      err.code = 'HA_TOKEN_MISSING'
      throw err
    }

    const headers = { 'Content-Type': 'application/json' }
    if (auth) {
      headers.Authorization = `Bearer ${this.token}`
    }

    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), this.timeoutMs)
    timer.unref?.()

    try {
      const res = await this.fetchFn(`${this.baseUrl}${apiPath}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ac.signal,
      })
      const raw = await res.text()
      let data = null
      try {
        data = raw ? JSON.parse(raw) : null
      } catch {
        data = raw
      }
      if (!res.ok) {
        const detail = typeof data === 'object' && data?.message ? data.message : raw.slice(0, 200)
        const err = new Error(`Home Assistant API ${method} ${apiPath} 返回 HTTP ${res.status}: ${detail}`)
        err.status = res.status
        err.code = res.status === 401 ? 'HA_UNAUTHORIZED' : 'HA_HTTP_ERROR'
        throw err
      }
      return data
    } catch (err) {
      if (err.name === 'AbortError') {
        const timeoutErr = new Error(`连接 Home Assistant (${this.baseUrl}) 超时（>${this.timeoutMs}ms）`)
        timeoutErr.code = 'HA_TIMEOUT'
        throw timeoutErr
      }
      throw err
    } finally {
      clearTimeout(timer)
    }
  }

  async checkHealth() {
    const result = {
      url: this.baseUrl,
      httpReachable: false,
      onboardingPending: false,
      tokenConfigured: this.hasToken(),
      apiAuthenticated: false,
      version: null,
      locationName: null,
      entityCount: null,
      xiaomiHomeLoaded: false,
      error: null,
    }

    try {
      const onboarding = await this._request('GET', '/api/onboarding', { auth: false })
      result.httpReachable = true
      if (Array.isArray(onboarding)) {
        result.onboardingPending = onboarding.some((step) => step && step.done === false)
      }
    } catch (err) {
      // Once onboarding is completed, HA may return 404 or 401 on /api/onboarding while still reachable.
      if (err.status) {
        result.httpReachable = true
      } else {
        result.error = err.message
        return result
      }
    }

    if (!this.hasToken()) {
      return result
    }

    try {
      const [apiStatus, cfg, states] = await Promise.all([
        this._request('GET', '/api/'),
        this._request('GET', '/api/config'),
        this.getStates({ fresh: true }),
      ])
      result.httpReachable = true
      result.apiAuthenticated = Boolean(apiStatus?.message)
      result.version = cfg?.version || null
      result.locationName = cfg?.location_name || null
      result.entityCount = Array.isArray(states) ? states.length : 0
      result.xiaomiHomeLoaded = Array.isArray(cfg?.components)
        ? cfg.components.some((c) => String(c).startsWith('xiaomi_home'))
        : false
    } catch (err) {
      result.error = err.message
    }

    return result
  }

  async getStates({ fresh = false, maxAgeMs = 15_000 } = {}) {
    if (!fresh && this._statesCache && Date.now() - this._statesCacheAt < maxAgeMs) {
      return this._statesCache
    }
    const states = await this._request('GET', '/api/states')
    if (Array.isArray(states)) {
      this._statesCache = states
      this._statesCacheAt = Date.now()
    }
    return Array.isArray(states) ? states : []
  }

  async getState(entityId) {
    return this._request('GET', `/api/states/${encodeURIComponent(entityId)}`)
  }

  /**
   * Resolve either an exact `domain.object_id` or a Chinese/English friendly name.
   * Returns `{ entity, ambiguousCandidates }` or throws a helpful error.
   */
  async resolveEntity(target, { preferredDomains = null, fresh = false } = {}) {
    const query = String(target || '').trim()
    if (!query) {
      const err = new Error('未指定目标设备（需要 entity_id 或中文设备名称）')
      err.code = 'INVALID_TARGET'
      throw err
    }

    const states = await this.getStates({ fresh })
    const lowQuery = query.toLowerCase()

    // 1. Exact entity_id match
    const exactId = states.find((s) => s.entity_id.toLowerCase() === lowQuery)
    if (exactId) return { entity: exactId, candidates: [exactId] }

    // Filter pool if preferredDomains given
    const domainFilter = (list) => {
      if (!preferredDomains || preferredDomains.length === 0) return list
      const set = new Set(preferredDomains)
      const narrowed = list.filter((s) => set.has(getEntityDomain(s.entity_id)))
      return narrowed.length > 0 ? narrowed : list
    }

    // 2. Exact friendly_name match
    const exactNames = domainFilter(
      states.filter((s) => getFriendlyName(s).trim().toLowerCase() === lowQuery)
    )
    if (exactNames.length === 1) return { entity: exactNames[0], candidates: exactNames }
    if (exactNames.length > 1) return { entity: null, candidates: exactNames }

    // 3. Substring match on friendly_name or entity_id (prioritize online primary Xiaomi/HA appliances)
    let partials = states.filter((s) => {
      const fname = getFriendlyName(s).toLowerCase()
      const eid = s.entity_id.toLowerCase()
      return fname.includes(lowQuery) || eid.includes(lowQuery)
    })
    partials = domainFilter(partials)
    if (partials.length > 1) {
      const primaryMatches = partials.filter((s) => isPrimaryControllableEntity(s))
      if (primaryMatches.length === 1) return { entity: primaryMatches[0], candidates: primaryMatches }
      if (primaryMatches.length > 1) {
        // Prefer exact device-prefix match (e.g. "台灯" matches "台灯  灯" over "米家台灯  灯")
        const prefixMatches = primaryMatches.filter((s) =>
          getFriendlyName(s).trim().toLowerCase().startsWith(lowQuery)
        )
        if (prefixMatches.length === 1) return { entity: prefixMatches[0], candidates: prefixMatches }
        partials = prefixMatches.length > 0 ? prefixMatches : primaryMatches
      } else {
        const online = partials.filter((s) => s.state !== 'unavailable')
        if (online.length > 0) partials = online
        const controllable = partials.filter((s) => CONTROLLABLE_DOMAINS.has(getEntityDomain(s.entity_id)))
        if (controllable.length > 0) partials = controllable
      }
    }

    if (partials.length === 1) return { entity: partials[0], candidates: partials }
    if (partials.length > 1) return { entity: null, candidates: partials }

    const err = new Error(`找不到匹配 "${query}" 的设备实体，请先发送 /ha list 查看可用设备列表。`)
    err.code = 'ENTITY_NOT_FOUND'
    throw err
  }

  async callService(domain, service, serviceData = {}) {
    const d = String(domain || '').trim().toLowerCase()
    const s = String(service || '').trim().toLowerCase()
    if (!d || !s) {
      throw new Error('service 格式必须为 domain.service，例如 light.turn_on')
    }
    const changed = await this._request('POST', `/api/services/${encodeURIComponent(d)}/${encodeURIComponent(s)}`, {
      body: serviceData,
    })
    this.invalidateCache()
    return Array.isArray(changed) ? changed : []
  }

  /**
   * Smart parameter setter for common smart-home domains (light, climate, fan, cover, humidifier, media_player, number, select).
   */
  async setEntityParams(entity, params = {}) {
    const entityId = entity.entity_id
    const domain = getEntityDomain(entityId)
    const keys = Object.keys(params)
    if (keys.length === 0) {
      throw new Error('请至少提供一个要设置的参数，例如 brightness_pct=60 或 temperature=25')
    }

    const calls = []

    if (domain === 'light') {
      const payload = { entity_id: entityId }
      for (const [k, v] of Object.entries(params)) {
        if (k === 'brightness_pct' || k === 'brightness' || k === 'color_temp_kelvin' || k === 'kelvin' || k === 'transition') {
          payload[k] = Number(v)
        } else if (k === 'rgb_color' || k === 'rgb') {
          payload.rgb_color = Array.isArray(v)
            ? v.map(Number)
            : String(v)
                .split(',')
                .map((n) => Number(n.trim()))
        } else {
          payload[k] = v
        }
      }
      calls.push(['light', 'turn_on', payload])
    } else if (domain === 'climate') {
      if (params.temperature !== undefined || params.target_temp_high !== undefined || params.target_temp_low !== undefined) {
        const payload = { entity_id: entityId }
        if (params.temperature !== undefined) payload.temperature = Number(params.temperature)
        if (params.target_temp_high !== undefined) payload.target_temp_high = Number(params.target_temp_high)
        if (params.target_temp_low !== undefined) payload.target_temp_low = Number(params.target_temp_low)
        if (params.hvac_mode !== undefined) payload.hvac_mode = String(params.hvac_mode)
        calls.push(['climate', 'set_temperature', payload])
      } else if (params.hvac_mode !== undefined) {
        calls.push(['climate', 'set_hvac_mode', { entity_id: entityId, hvac_mode: String(params.hvac_mode) }])
      }
      if (params.fan_mode !== undefined) {
        calls.push(['climate', 'set_fan_mode', { entity_id: entityId, fan_mode: String(params.fan_mode) }])
      }
      if (params.swing_mode !== undefined) {
        calls.push(['climate', 'set_swing_mode', { entity_id: entityId, swing_mode: String(params.swing_mode) }])
      }
      if (params.preset_mode !== undefined) {
        calls.push(['climate', 'set_preset_mode', { entity_id: entityId, preset_mode: String(params.preset_mode) }])
      }
      if (calls.length === 0) {
        calls.push(['climate', 'set_temperature', { entity_id: entityId, ...params }])
      }
    } else if (domain === 'fan') {
      if (params.percentage !== undefined) {
        calls.push(['fan', 'set_percentage', { entity_id: entityId, percentage: Number(params.percentage) }])
      }
      if (params.preset_mode !== undefined) {
        calls.push(['fan', 'set_preset_mode', { entity_id: entityId, preset_mode: String(params.preset_mode) }])
      }
      if (params.oscillating !== undefined) {
        calls.push([
          'fan',
          'oscillate',
          { entity_id: entityId, oscillating: String(params.oscillating) === 'true' || params.oscillating === true },
        ])
      }
      if (calls.length === 0) {
        calls.push(['fan', 'turn_on', { entity_id: entityId, ...params }])
      }
    } else if (domain === 'cover') {
      if (params.position !== undefined) {
        calls.push(['cover', 'set_cover_position', { entity_id: entityId, position: Number(params.position) }])
      } else if (params.tilt_position !== undefined) {
        calls.push([
          'cover',
          'set_cover_tilt_position',
          { entity_id: entityId, tilt_position: Number(params.tilt_position) },
        ])
      } else {
        calls.push(['cover', 'set_cover_position', { entity_id: entityId, ...params }])
      }
    } else if (domain === 'humidifier') {
      if (params.humidity !== undefined) {
        calls.push(['humidifier', 'set_humidity', { entity_id: entityId, humidity: Number(params.humidity) }])
      }
      if (params.mode !== undefined) {
        calls.push(['humidifier', 'set_mode', { entity_id: entityId, mode: String(params.mode) }])
      }
    } else if (domain === 'media_player') {
      if (params.volume_level !== undefined) {
        calls.push(['media_player', 'volume_set', { entity_id: entityId, volume_level: Number(params.volume_level) }])
      } else {
        calls.push(['media_player', 'turn_on', { entity_id: entityId, ...params }])
      }
    } else if (domain === 'number' || domain === 'input_number') {
      calls.push([domain, 'set_value', { entity_id: entityId, value: Number(params.value) }])
    } else if (domain === 'select' || domain === 'input_select') {
      calls.push([domain, 'select_option', { entity_id: entityId, option: String(params.option) }])
    } else {
      calls.push(['homeassistant', 'turn_on', { entity_id: entityId, ...params }])
    }

    const results = []
    for (const [d, s, payload] of calls) {
      const changed = await this.callService(d, s, payload)
      results.push({ service: `${d}.${s}`, payload, changedCount: changed.length })
    }
    let updated = null
    try {
      updated = summarizeEntity(await this.getState(entityId))
    } catch {}
    return { calls: results, state: updated }
  }
}
