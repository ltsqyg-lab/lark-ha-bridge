# lark-ha-bridge

**零公网端口暴露、免 VPN、免中转服务器**——通过飞书（`lark-cli`）让任意云端 AI Agent（如 **小豆**、豆包、Coze、Dify、OpenClaw 等）安全控制你家里本地部署的 **Home Assistant** 智能家居（支持小米米家 `ha_xiaomi_home`、Apple HomeKit、Matter、美的、格力、涂鸦、Zigbee 等 3,000+ 品牌）。

> **专为 AI Agent 协同设计**：本仓库内置完整的 [`AGENTS.md`](AGENTS.md) 执行剧本与 `generate-guide` 命令——把仓库链接交给任意本地 AI Agent，它就能**自动部署、分步指引你扫码配置，并自动扫描你家设备吐出一份可直接递给云端 Agent（如小豆）的控制手册**。

---

## 工作原理（为什么不用暴露公网？）

```mermaid
flowchart LR
    U["你（自然语言）"] --> Cloud["云端 Agent（如小豆）<br/>运行在远端服务器/沙盒"]
    Cloud -- "往飞书控制群发 /ha 或 /ha-json 指令" --> Feishu["飞书群（中转通道）"]
    Bridge["家里本地电脑 / 迷你主机<br/>lark-ha-bridge + lark-cli<br/>（仅主动出站，不开任何公网端口）"] -- "WebSocket 长连接 + 3s 群轮询" --> Feishu
    Bridge -- "127.0.0.1:8123 REST API" --> HA["Home Assistant<br/>（局域网本地控制）"]
    HA --> Devices["小米米家 / HomeKit / Matter<br/>格力 / 美的 / 涂鸦 / Zigbee ..."]
```

- **家里零公网暴露**：Home Assistant 只监听局域网/本机，`lark-ha-bridge` 通过 `lark-cli` 主动向外建立飞书连接，无需公网 IP、无需路由器端口映射、无需在云端 Agent 上折腾 Tailscale/VPN。
- **彻底解决飞书“机器人不能私聊机器人”的坑**：飞书底层禁止 Bot A 私聊 Bot B，且 WebSocket 事件不推送其他机器人发在群里的消息。本项目自动采用 **共同飞书群 + `message_position` 单调递增轮询 + 实时 WebSocket 双通道去重**，无论云端 Agent 是人类授权身份、飞书机器人还是自定义 Webhook，3 秒内可靠触发且 100% 防死循环。
- **针对米家等多子实体生态深度优化**：默认 `/ha list` 智能过滤插座指示灯、电量提醒、门铃 AI 开关等上百条辅助子实体，直接呈现干净的核心家电列表；中文模糊匹配自动命中主开关。
- **内置多层安全护栏**：默认禁止远程控制 `lock`（门锁）、`alarm_control_panel`（安防报警）、`camera`（摄像头）；硬拦截格式化存储卡、重置滤芯等破坏性按钮；支持控制群白名单 `ALLOWED_CHAT_IDS`、发送者白名单 `ALLOWED_SENDER_IDS` 与共享口令 `COMMAND_SECRET`。
- **零外部 npm 运行依赖**：纯 Node.js（>= 20）内置模块 + 原生 `fetch`，轻量稳定。

---

## 最快用法：直接交给你的本地 AI Agent 自动部署

把下面这段话连同本仓库地址直接发给你的本地 AI Agent（如 Claude Code、Codex、Cursor、Antigravity、OpenClaw 等）：

```text
请阅读仓库 https://github.com/ltsqyg-lab/lark-ha-bridge 中的 AGENTS.md 和 docs/SMART_HOME_PAIRING_GUIDE.md，帮我在我的电脑（或 SSH 局域网主机 <主机名>）上部署 Home Assistant（附带小米官方开源 Xiaomi Home 集成）和 lark-ha-bridge，一步步指引我完成飞书扫码、HA 初始化、米家/其他品牌设备配对与令牌配置，最后运行 generate-guide 生成一份给「小豆」用的控制手册交给我。
```

你的本地 Agent 会自动完成：
1. 检查主机环境与磁盘空间 → 一键 Docker 部署 Home Assistant（可选预装官方 `XiaoMi/ha_xiaomi_home`）；
2. 安装 `lark-cli` 并生成二维码，引导你扫码创建专属飞书桥接机器人；
3. 引导你在 HA 网页接入米家/其他品牌设备（若遇到小米 OAuth 跳转 `homeassistant.local` 失败，Agent 会自动代为完成本地回调）；
4. 通过 `stdin` 安全写入 HA 长期访问令牌并启动 `systemd` / `LaunchAgent` 常驻服务；
5. 发起一键用户态读群授权（免去飞书开发者后台发版本），打通云端机器人所在飞书群；
6. 自动扫描你家真实设备，运行 `node src/cli.mjs generate-guide` 生成专属控制文档——**你直接把这份文档递给小豆就能开控！**

---

## 手动部署速查（统一 Docker 部署，支持 Linux & macOS）

> **前置环境**：`Node.js >= 20` 与 `Docker`（Linux 安装 Docker Engine；macOS / Windows 安装 Docker Desktop）。统一采用 Docker 部署 Home Assistant，彻底避开不同系统的 Python 版本与底层编译依赖问题。

### 1. 部署 Home Assistant（如尚未部署）

```bash
git clone https://github.com/ltsqyg-lab/lark-ha-bridge.git ~/lark-ha-bridge
cd ~/lark-ha-bridge

# 加 --with-xiaomi 自动预装官方 XiaoMi/ha_xiaomi_home 集成；不需要米家可去掉该参数
bash scripts/deploy-ha.sh --dir ~/homeassistant --tz Asia/Shanghai --with-xiaomi
```

访问 `http://<你的机器IP>:8123` 创建账号并配对设备——详细的一步步点击配对指南（含**小米米家 OAuth 回调踩坑解法**、HomeKit、Matter、格力、涂鸦、美的/海尔 HACS 安装、生成长期访问令牌、飞书建群步骤）请直接看：[`docs/SMART_HOME_PAIRING_GUIDE.md`](docs/SMART_HOME_PAIRING_GUIDE.md)。

### 2. 安装飞书 CLI 与初始化机器人

```bash
npm install -g @larksuite/cli
lark-cli config init --new --brand feishu --lang zh_cn
```

扫码完成创建后，在飞书建一个群（例如「智能家居」），把 **你自己 + 云端 Agent（如小豆）+ 刚创建的机器人** 都拉进群里，然后执行一次最小读群授权（用于读取其他机器人发在群里的指令）：

```bash
lark-cli auth login --scope "im:message.group_msg:get_as_user im:message:readonly im:chat:read offline_access"
```

### 3. 配置令牌、启动常驻服务并生成小豆手册

```bash
cd ~/lark-ha-bridge
cp .env.example .env && chmod 600 .env

# 通过 stdin 安全写入 HA 令牌（不留命令历史）
printf '%s' "你的HA长期访问令牌" | node src/cli.mjs set-token --stdin

# 本地自检
npm test
node src/cli.mjs exec "/ha ping"
node src/cli.mjs exec "/ha list"

# 安装常驻服务（Linux / macOS 二选一）
bash scripts/install-systemd.sh && systemctl --user restart lark-ha-bridge.service
# macOS: bash scripts/install-launchd.sh

# 一键生成专属控制手册（自动填入你的飞书群 chat_id 与真实 HA 设备清单）
node src/cli.mjs generate-guide --agent-name 小豆 --out ./AGENT_CONTROL_GUIDE.md
```

把生成的 `AGENT_CONTROL_GUIDE.md` 递给小豆即可开始测试！（可先预览公开模板：[`docs/AGENT_GUIDE_TEMPLATE.md`](docs/AGENT_GUIDE_TEMPLATE.md)）

### 4. 测试通过后一键锁定白名单（强烈推荐）

```bash
# 查看机器人加入的群 chat_id（或在群里发 /ha whoami）
node src/cli.mjs list-chats

# 仅允许指定控制群触发
node src/cli.mjs allow-chat oc_xxxxxxxxxxxxxxxx
systemctl --user restart lark-ha-bridge.service
```

---

## 支持的指令协议速览

### 1. AI Agent 推荐：结构化 JSON 协议（`/ha-json`）

支持透传 `req_id`、批量执行 `batch`，机器回复自带结构化 JSON 块，便于云端 Agent 精准解析：

```text
/ha-json {"action":"list","req_id":"r1"}
/ha-json {"action":"on","target":"客厅主灯","req_id":"r2"}
/ha-json {"action":"set","target":"卧室空调","data":{"temperature":26,"hvac_mode":"cool"},"req_id":"r3"}
/ha-json {"action":"batch","req_id":"sleep","steps":[{"action":"off","target":"客厅主灯"},{"action":"set","target":"客厅窗帘","data":{"position":0}}]}
```

### 2. 人类 / Agent 通用文本协议（`/ha`、`#ha`、`ha:`）

| 指令 | 说明 |
|---|---|
| `/ha ping` / `/ha status` | 检查桥接服务、HA 连通状态与安全配置 |
| `/ha list [domain\|all] [关键词]` | 列出在线主设备（支持按域或中文名筛选） |
| `/ha summary` | 按域统计所有 HA 实体数量 |
| `/ha state <entity_id或中文名>` | 查询设备或环境传感器状态 |
| `/ha on\|off\|toggle <设备>` | 开关或切换设备 |
| `/ha set <设备> k=v [k2=v2]` | 智能调参（灯亮度/色温、空调温度/模式、风扇/净化器、窗帘位置、加湿器等） |
| `/ha scene\|script <名称>` | 激活场景或运行脚本 |
| `/ha call <domain.service> <JSON>` | 万能调用任意 Home Assistant 原生服务 |
| `/ha whoami` | 查看当前群 `chat_id` 与发送者 `sender_id` |

---

## 项目结构

```text
lark-ha-bridge/
├── AGENTS.md                     # 给任意 AI Agent 看的自动部署与交付剧本
├── README.md                     # 项目总览与使用文档
├── LICENSE                       # MIT 协议
├── .env.example                  # 环境变量配置模板（真实 .env 被 .gitignore 忽略）
├── docs/
│   ├── SMART_HOME_PAIRING_GUIDE.md  # HA 初始化、小米米家及多品牌设备一步步配对与排坑指南
│   └── AGENT_GUIDE_TEMPLATE.md      # generate-guide 生成的云端 Agent 控制手册通用示例
├── scripts/
│   ├── deploy-ha.sh              # Home Assistant (+ 可选小米开源集成) Docker 一键部署
│   ├── install-systemd.sh        # Linux systemd --user 常驻服务安装脚本
│   └── install-launchd.sh        # macOS LaunchAgent 常驻服务安装脚本
├── src/
│   ├── cli.mjs                   # CLI 主入口（watch/status/exec/set-token/allow-chat/list-chats/generate-guide）
│   ├── config.mjs                # .env 热重载与 0600 权限安全写入
│   ├── guide-generator.mjs       # 实时探测飞书群与 HA 设备，自动生成云端 Agent 手册
│   ├── ha-client.mjs             # Home Assistant REST API 客户端与主设备智能匹配
│   ├── lark-client.mjs           # lark-cli 子进程封装（长连接、回复、群消息拉取）
│   ├── parser.mjs                # /ha 与 /ha-json 解析器及 @mention 清理
│   ├── poller.mjs                # 基于 message_position 的群消息轮询兜底
│   ├── router.mjs                # 命令路由、安全域/破坏性操作拦截、结构化回复
│   └── state.mjs                 # message_id 去重与群水位线持久化
└── test/
    └── bridge.test.mjs           # Node 原生单元测试
```

---

## 支持的品牌生态

只要能接入 Home Assistant 的设备，本项目**零改动全部支持**：
- **小米米家**（`XiaoMi/ha_xiaomi_home` 官方开源集成，`deploy-ha.sh --with-xiaomi` 一键预装）
- **Apple HomeKit 设备**（HA 内置 `HomeKit Device`，无需苹果中枢纯局域网控制）
- **Matter / Thread**（跨品牌新一代本地统一标准）
- **格力、涂鸦、飞利浦 Hue、石头、追觅、索尼/LG 电视** 等官方文档集成
- **美的、海尔、易微联、绿米** 等社区集成（可搭配 HACS 一键安装）
- **Zigbee（ZHA / Zigbee2MQTT）** 与 **ESPHome / MQTT** 本地设备

---

## 开源与安全提示

- 仓库 `.gitignore` 已默认排除 `.env`、`state/`、`logs/`、`*.png`（授权二维码）以及自动生成的 `AGENT_CONTROL_GUIDE.md`；提交代码前请勿强制添加这些含个人信息的本地文件。
- 强烈建议在验证打通后执行 `node src/cli.mjs allow-chat <oc_xxx>` 锁定控制群白名单。
