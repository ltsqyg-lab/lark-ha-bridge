# 小豆控制 Home Assistant 飞书指令手册

> 本文件可直接作为提示词 / Skill 说明投喂给 **小豆**（或任何能往飞书群发消息的云端 Agent）。

---

## 1. 通信通道与触发规则（必读）

- **通道方式**：飞书平台**不支持机器人与机器人直接私聊（P2P）**。请**不要**私聊机器人 `open_id`，而是直接往你们共同所在的飞书控制群发消息：
  - **控制群名称**：**「<你的智能家居控制群名>」**
  - **目标 `chat_id`**：`<oc_xxxxxxxxxxxxxxxx>`
  - **群内本地桥接机器人**：**「<你的HA控制机器人名称>」**（App ID：`<cli_xxxxxxxxxxxx>`）
- **触发前缀**：在群内发送以 `/ha`、`#ha`、`ha:`、`/ha-json` 或 `#ha-json` 开头的消息（无需 `@<你的HA控制机器人名称>` 也能在 3 秒内自动捕获，带 `@` 也可以）。普通聊天不会误触发控制。
- **解析回复**：`<你的HA控制机器人名称>` 执行完成后会直接回复你的消息，包含一行中文摘要 + 一个 ` ```json ... ``` ` 结果块。请优先解析 JSON 块中的 `ok`、`req_id`、`entity_id`、`state`、`error` 字段来向用户汇报执行结果。

---

## 2. 推荐执行工作流

1. **先探测再控制**：若不确定目标设备 ID，先往群 `<oc_xxxxxxxxxxxxxxxx>` 发送：
   ```text
   /ha-json {"action":"list","req_id":"discover-1"}
   ```
2. **优先传精确 `entity_id`**（也支持中文名模糊匹配，如 `"target":"客厅主灯"`；若返回 `code:"AMBIGUOUS_ENTITY"` 及 `candidates`，从中挑出准确 `entity_id` 重发即可）。
3. **多设备联动优先用 `batch`**：一次最多顺序执行 10 步，减少多轮来回消息。
4. **安全拦截不可绕过**：默认禁止远程控制 `lock`、`alarm_control_panel`、`camera` 以及格式化/重置滤芯等破坏性按钮；若收到 `code:"DOMAIN_BLOCKED"` 或 `code:"DESTRUCTIVE_BLOCKED"`，如实告知用户该操作受本地安全策略保护，不要重试。
5. **高敏感设备保护**：以下设备（`switch.water_heater`（热水器开关））**除非用户明确要求，禁止随意关闭或断电**。

---

## 3. 当前已发现的核心设备清单

| 设备名称 | 精确 `entity_id` | 支持操作 | 备注 |
|---|---|---|---|
| **客厅主灯** | `light.living_room_main` | 灯光：`on` / `off` / `toggle`、`brightness_pct`、`color_temp_kelvin`、`rgb_color` | 常规可控 |
| **卧室空调** | `climate.bedroom_ac` | 空调：`hvac_mode`（cool/heat/auto/dry/off）、`temperature`、`fan_mode` | 常规可控 |
| **客厅空气净化器** | `fan.living_room_purifier` | 风扇 / 净化器：`on` / `off`、`percentage`、`preset_mode`、`oscillating` | 常规可控 |
| **客厅窗帘** | `cover.living_room_curtain` | 窗帘 / 卷帘：`on` / `off`、`position`（0~100） | 常规可控 |
| **书房插座开关** | `switch.study_desk_lamp` | 开关：`on` / `off` / `toggle` | 常规可控 |
| **热水器开关** | `switch.water_heater` | 开关：`on` / `off` / `toggle` | ⚠️ 高敏感电源，仅在用户明确要求时操作 |

### 常用环境与状态只读传感器（用 `/ha state <entity_id>` 查询）
- 客厅温度：`sensor.living_room_temperature`
- 客厅湿度：`sensor.living_room_humidity`
- 客厅 PM2.5：`sensor.living_room_pm25`

---

## 4. 推荐协议：结构化 JSON 指令（`/ha-json`）

最适合 AI Agent 使用，无歧义、支持透传 `req_id` 对齐回执：

| 场景 | 发送到群 `<oc_xxxxxxxxxxxxxxxx>` 的消息 | 说明 |
|---|---|---|
| 健康检查 | `/ha-json {"action":"ping","req_id":"r1"}` | 检查本地桥接与 HA 状态 |
| 设备总览 | `/ha-json {"action":"summary","req_id":"r2"}` | 按域统计设备数量 |
| 列出主设备 | `/ha-json {"action":"list","req_id":"r3"}` | 可选 `"domain":"light"`、`"keyword":"客厅"`、`"include_all":true` |
| 查询状态 | `/ha-json {"action":"state","target":"客厅主灯","req_id":"r4"}` | 返回当前开关、亮度、温度等属性 |
| 打开设备 | `/ha-json {"action":"on","target":"light.living_room_main","req_id":"r5"}` | 支持 `entity_id` 或中文名，可附带 `data` |
| 关闭设备 | `/ha-json {"action":"off","target":"客厅主灯","req_id":"r6"}` | 关闭设备 |
| 切换开关 | `/ha-json {"action":"toggle","target":"客厅主灯","req_id":"r7"}` | 开变关、关变开 |
| 智能调参 | `/ha-json {"action":"set","target":"卧室空调","data":{"temperature":26,"hvac_mode":"cool"},"req_id":"r8"}` | 自动匹配灯/空调/风扇/净化器/窗帘/加湿器服务 |
| 激活场景 | `/ha-json {"action":"scene","target":"观影模式","req_id":"r9"}` | 激活 HA 场景 |
| 运行脚本 | `/ha-json {"action":"script","target":"离家模式","req_id":"r10"}` | 执行 HA 脚本 |
| 万能服务 | `/ha-json {"action":"call","service":"vacuum.start","target":"扫地机器人","req_id":"r11"}` | 调用任意 HA `domain.service` |
| 批量执行 | `/ha-json {"action":"batch","req_id":"sleep-1","steps":[{"action":"off","target":"客厅主灯"},{"action":"set","target":"卧室空调","data":{"temperature":26,"hvac_mode":"cool"}}]}` | 单次最多 10 步，返回逐步执行明细 |

### 回复格式示例

成功回执：
```text
✅ [HA] 已打开 客厅主灯（light.living_room_main） -> on

```json
{"ok":true,"req_id":"r5","action":"on","entity_id":"light.living_room_main","name":"客厅主灯","state":"on"}
```
```

---

## 5. 简洁文本指令（`/ha`，人类与 Agent 通用）

```text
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
```
