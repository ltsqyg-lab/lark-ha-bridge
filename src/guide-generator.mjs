/**
 * Dynamic Cloud-Agent Control Guide generator.
 *
 * Inspects the local `lark-cli` bot / joined Feishu groups and live Home Assistant entities,
 * then renders a clean, copy-paste-ready Markdown manual to hand directly to a cloud Feishu
 * agent (e.g. Xiaodou / 小豆) with ZERO manual editing required.
 */
import { getEntityDomain, getFriendlyName, isPrimaryControllableEntity, PRIMARY_CONTROL_DOMAINS } from './ha-client.mjs'

const CAUTION_NAME_RE = /(电脑|主机|pc|server|服务器|热水器|冰箱|冰柜|路由|光猫|nas|ups|鱼缸)/i
const USEFUL_SENSOR_RE = /(温度|湿度|pm2\.?5|甲醛|hcho|co2|tvoc|空气质量|滤芯剩余寿命|电池电量|电量|power|temperature|humidity|battery)/i
const NOISE_SENSOR_RE = /(\*|sn|编码|生产时间|流水号|重启原因|转速|失败次数|原始数据|已使用时间|自检)/i

const DOMAIN_CAPABILITIES = {
  light: '灯光：`on` / `off` / `toggle`、`brightness_pct`、`color_temp_kelvin`、`rgb_color`',
  switch: '开关：`on` / `off` / `toggle`',
  climate: '空调：`hvac_mode`（cool/heat/auto/dry/off）、`temperature`、`fan_mode`',
  fan: '风扇 / 净化器：`on` / `off`、`percentage`、`preset_mode`、`oscillating`',
  cover: '窗帘 / 卷帘：`on` / `off`、`position`（0~100）',
  vacuum: '扫地机：`call vacuum.start` / `vacuum.pause` / `vacuum.return_to_base`',
  humidifier: '加湿器：`on` / `off`、`humidity`、`mode`',
  water_heater: '热水器：`on` / `off`、`temperature`',
  media_player: '影音：`on` / `off`、`volume_level`（0~1）',
  scene: '场景：`scene <名称或entity_id>`',
  script: '脚本：`script <名称或entity_id>`',
}

export const SAMPLE_TEMPLATE_DATA = {
  agentName: '小豆',
  botName: '<你的HA控制机器人名称>',
  appId: '<cli_xxxxxxxxxxxx>',
  chatName: '<你的智能家居控制群名>',
  chatId: '<oc_xxxxxxxxxxxxxxxx>',
  blockedDomains: ['lock', 'alarm_control_panel', 'camera'],
  devices: [
    {
      entity_id: 'light.living_room_main',
      name: '客厅主灯',
      domain: 'light',
      caution: false,
    },
    {
      entity_id: 'climate.bedroom_ac',
      name: '卧室空调',
      domain: 'climate',
      caution: false,
    },
    {
      entity_id: 'fan.living_room_purifier',
      name: '客厅空气净化器',
      domain: 'fan',
      caution: false,
    },
    {
      entity_id: 'cover.living_room_curtain',
      name: '客厅窗帘',
      domain: 'cover',
      caution: false,
    },
    {
      entity_id: 'switch.study_desk_lamp',
      name: '书房插座开关',
      domain: 'switch',
      caution: false,
    },
    {
      entity_id: 'switch.water_heater',
      name: '热水器开关',
      domain: 'switch',
      caution: true,
    },
  ],
  sensors: [
    { entity_id: 'sensor.living_room_temperature', name: '客厅温度' },
    { entity_id: 'sensor.living_room_humidity', name: '客厅湿度' },
    { entity_id: 'sensor.living_room_pm25', name: '客厅 PM2.5' },
  ],
}

export function extractGuideEntities(states = [], { blockedDomains = new Set() } = {}) {
  const domainRank = (d) => {
    const idx = PRIMARY_CONTROL_DOMAINS.indexOf(d)
    return idx >= 0 ? idx : 99
  }

  const primary = states
    .filter((s) => isPrimaryControllableEntity(s) && !blockedDomains.has(getEntityDomain(s.entity_id)))
    .sort((a, b) => {
      const da = domainRank(getEntityDomain(a.entity_id))
      const db = domainRank(getEntityDomain(b.entity_id))
      if (da !== db) return da - db
      return getFriendlyName(a).localeCompare(getFriendlyName(b), 'zh-CN')
    })
    .map((s) => {
      const name = getFriendlyName(s).replace(/\s+/g, ' ').trim()
      return {
        entity_id: s.entity_id,
        name,
        domain: getEntityDomain(s.entity_id),
        caution: CAUTION_NAME_RE.test(name) || CAUTION_NAME_RE.test(s.entity_id),
      }
    })

  const sensors = states
    .filter((s) => {
      if (!s.entity_id.startsWith('sensor.')) return false
      if (s.state === 'unavailable' || s.state === 'unknown') return false
      const name = getFriendlyName(s)
      if (NOISE_SENSOR_RE.test(name)) return false
      return USEFUL_SENSOR_RE.test(name)
    })
    .slice(0, 20)
    .map((s) => ({
      entity_id: s.entity_id,
      name: getFriendlyName(s).replace(/\s+/g, ' ').trim(),
    }))

  return { devices: primary, sensors }
}

export function renderAgentControlGuide({
  agentName = '小豆',
  botName = '<你的HA控制机器人名称>',
  appId = '<cli_xxxxxxxxxxxx>',
  chatName = '<你的智能家居控制群名>',
  chatId = '<oc_xxxxxxxxxxxxxxxx>',
  blockedDomains = ['lock', 'alarm_control_panel', 'camera'],
  devices = [],
  sensors = [],
  commandSecretEnabled = false,
} = {}) {
  const cautionDevices = devices.filter((d) => d.caution)
  const blockedList = blockedDomains.length > 0 ? blockedDomains.map((d) => `\`${d}\``).join('、') : '无'

  const deviceTableRows =
    devices.length > 0
      ? devices.map((d) => {
          const cap = DOMAIN_CAPABILITIES[d.domain] || `\`${d.domain}\``
          const note = d.caution ? '⚠️ 高敏感电源，仅在用户明确要求时操作' : '常规可控'
          return `| **${d.name}** | \`${d.entity_id}\` | ${cap} | ${note} |`
        })
      : ['| （暂未扫描到设备） | 发送 `/ha-json {"action":"list","req_id":"init"}` 实时获取 | — | — |']

  const sensorLines =
    sensors.length > 0
      ? sensors.map((s) => `- ${s.name}：\`${s.entity_id}\``)
      : ['- 可随时发 `/ha list sensor` 查看当前在线环境/电量传感器']

  const secretNotice = commandSecretEnabled
    ? '\n> - **口令校验已开启**：每条指令需携带口令，格式为 `/ha@<口令> ...` 或 `/ha-json {"token":"<口令>",...}`。'
    : ''

  const cautionRule =
    cautionDevices.length > 0
      ? `\n5. **高敏感设备保护**：以下设备（${cautionDevices.map((d) => `\`${d.entity_id}\`（${d.name}）`).join('、')}）**除非用户明确要求，禁止随意关闭或断电**。`
      : ''

  return `# ${agentName}控制 Home Assistant 飞书指令手册

> 本文件可直接作为提示词 / Skill 说明投喂给 **${agentName}**（或任何能往飞书群发消息的云端 Agent）。

---

## 1. 通信通道与触发规则（必读）

- **通道方式**：飞书平台**不支持机器人与机器人直接私聊（P2P）**。请**不要**私聊机器人 \`open_id\`，而是直接往你们共同所在的飞书控制群发消息：
  - **控制群名称**：**「${chatName}」**
  - **目标 \`chat_id\`**：\`${chatId}\`
  - **群内本地桥接机器人**：**「${botName}」**（App ID：\`${appId}\`）
- **触发前缀**：在群内发送以 \`/ha\`、\`#ha\`、\`ha:\`、\`/ha-json\` 或 \`#ha-json\` 开头的消息（无需 \`@${botName}\` 也能在 3 秒内自动捕获，带 \`@\` 也可以）。普通聊天不会误触发控制。${secretNotice}
- **解析回复**：\`${botName}\` 执行完成后会直接回复你的消息，包含一行中文摘要 + 一个 \` \`\`\`json ... \`\`\` \` 结果块。请优先解析 JSON 块中的 \`ok\`、\`req_id\`、\`entity_id\`、\`state\`、\`error\` 字段来向用户汇报执行结果。

---

## 2. 推荐执行工作流

1. **先探测再控制**：若不确定目标设备 ID，先往群 \`${chatId}\` 发送：
   \`\`\`text
   /ha-json {"action":"list","req_id":"discover-1"}
   \`\`\`
2. **优先传精确 \`entity_id\`**（也支持中文名模糊匹配，如 \`"target":"客厅主灯"\`；若返回 \`code:"AMBIGUOUS_ENTITY"\` 及 \`candidates\`，从中挑出准确 \`entity_id\` 重发即可）。
3. **多设备联动优先用 \`batch\`**：一次最多顺序执行 10 步，减少多轮来回消息。
4. **安全拦截不可绕过**：默认禁止远程控制 ${blockedList} 以及格式化/重置滤芯等破坏性按钮；若收到 \`code:"DOMAIN_BLOCKED"\` 或 \`code:"DESTRUCTIVE_BLOCKED"\`，如实告知用户该操作受本地安全策略保护，不要重试。${cautionRule}

---

## 3. 当前已发现的核心设备清单

| 设备名称 | 精确 \`entity_id\` | 支持操作 | 备注 |
|---|---|---|---|
${deviceTableRows.join('\n')}

### 常用环境与状态只读传感器（用 \`/ha state <entity_id>\` 查询）
${sensorLines.join('\n')}

---

## 4. 推荐协议：结构化 JSON 指令（\`/ha-json\`）

最适合 AI Agent 使用，无歧义、支持透传 \`req_id\` 对齐回执：

| 场景 | 发送到群 \`${chatId}\` 的消息 | 说明 |
|---|---|---|
| 健康检查 | \`/ha-json {"action":"ping","req_id":"r1"}\` | 检查本地桥接与 HA 状态 |
| 设备总览 | \`/ha-json {"action":"summary","req_id":"r2"}\` | 按域统计设备数量 |
| 列出主设备 | \`/ha-json {"action":"list","req_id":"r3"}\` | 可选 \`"domain":"light"\`、\`"keyword":"客厅"\`、\`"include_all":true\` |
| 查询状态 | \`/ha-json {"action":"state","target":"客厅主灯","req_id":"r4"}\` | 返回当前开关、亮度、温度等属性 |
| 打开设备 | \`/ha-json {"action":"on","target":"light.living_room_main","req_id":"r5"}\` | 支持 \`entity_id\` 或中文名，可附带 \`data\` |
| 关闭设备 | \`/ha-json {"action":"off","target":"客厅主灯","req_id":"r6"}\` | 关闭设备 |
| 切换开关 | \`/ha-json {"action":"toggle","target":"客厅主灯","req_id":"r7"}\` | 开变关、关变开 |
| 智能调参 | \`/ha-json {"action":"set","target":"卧室空调","data":{"temperature":26,"hvac_mode":"cool"},"req_id":"r8"}\` | 自动匹配灯/空调/风扇/净化器/窗帘/加湿器服务 |
| 激活场景 | \`/ha-json {"action":"scene","target":"观影模式","req_id":"r9"}\` | 激活 HA 场景 |
| 运行脚本 | \`/ha-json {"action":"script","target":"离家模式","req_id":"r10"}\` | 执行 HA 脚本 |
| 万能服务 | \`/ha-json {"action":"call","service":"vacuum.start","target":"扫地机器人","req_id":"r11"}\` | 调用任意 HA \`domain.service\` |
| 批量执行 | \`/ha-json {"action":"batch","req_id":"sleep-1","steps":[{"action":"off","target":"客厅主灯"},{"action":"set","target":"卧室空调","data":{"temperature":26,"hvac_mode":"cool"}}]}\` | 单次最多 10 步，返回逐步执行明细 |

### 回复格式示例

成功回执：
\`\`\`text
✅ [HA] 已打开 客厅主灯（light.living_room_main） -> on

\`\`\`json
{"ok":true,"req_id":"r5","action":"on","entity_id":"light.living_room_main","name":"客厅主灯","state":"on"}
\`\`\`
\`\`\`

---

## 5. 简洁文本指令（\`/ha\`，人类与 Agent 通用）

\`\`\`text
/ha ping                                            # 检查桥接与 HA 连通状态
/ha summary                                         # 按类别汇总实体数
/ha list                                            # 列出在线核心主设备
/ha list all                                        # 列出全部实体（含辅助项）
/ha list light 客厅                                 # 按域/关键词筛选
/ha state <entity_id或中文名>                       # 查询单个设备/传感器状态
/ha on <entity_id或中文名>                          # 打开设备
/ha off <entity_id或中文名>                         # 关闭设备
/ha toggle <entity_id或中文名>                      # 切换开关
/ha set <灯> brightness_pct=60 color_temp_kelvin=4000
/ha set <空调> hvac_mode=cool temperature=26 fan_mode=auto
/ha set <风扇或净化器> percentage=50 preset_mode=Sleep
/ha set <窗帘> position=50
/ha scene <场景名>                                  # 激活场景
/ha script <脚本名>                                 # 运行脚本
/ha call <domain.service> <JSON参数>                # 万能 HA 服务调用
/ha whoami                                          # 查看当前 chat_id / sender_id
\`\`\`
`
}
