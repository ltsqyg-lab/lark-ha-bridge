# AGENTS.md — AI Agent 自动部署与交付剧本

> **给正在阅读本文件的 AI Agent（Claude Code / Codex / Cursor / Antigravity / OpenClaw 等）**：
> 当用户把本仓库链接交给你并希望“部署 Home Assistant + 飞书控制桥接，最后输出一份给云端 Agent（如小豆）的控制文档”时，请严格按下方 **8 个步骤** 依次执行。
> 本剧本已内置飞书机器人互通、小米 OAuth 回调、磁盘空间与安全令牌等全部实战避坑指南。

---

## 安全红线（全程遵守）

1. **绝不在终端或回复中明文回显任何密钥**（`HA_TOKEN`、飞书 `appSecret`、`access_token` 等）。写入 `HA_TOKEN` 一律通过 `stdin` 管道，且 `.env` 权限保持 `0600`。
2. **授权 / 配置链接原样转发 + 配二维码**：任何来自 `lark-cli` 的 `verification_url` / `console_url` 必须原样展示（不可编解码或修改），并用 `lark-cli auth qrcode "<URL>" --output ./xxx.png`（cwd 相对路径）生成二维码图片展示给用户；**链接在前、二维码在后**。
3. **禁止在未征得用户确认前关闭高敏感电源**（如电脑/服务器/NAS/冰箱/热水器），测试优先使用 `/ha ping`、`/ha list`、`/ha state` 或普通台灯/氛围灯。
4. **不要用 `kill -9` 强杀 `lark-cli event consume`**，始终使用 `SIGTERM` 或关闭 `stdin` 优雅退出。

---

## Step 0：确认部署目标与环境预检

1. 确认部署主机：是在**当前本机**部署，还是通过 SSH 部署到用户的**局域网主机 / Linux 迷你主机 / NAS / Tailscale 节点**。
2. 在目标主机执行环境与磁盘检查：
   ```bash
   uname -a
   df -h
   for c in docker node npm git curl; do printf "%-10s %s\n" "$c:" "$(command -v $c || echo MISSING)"; done
   node -v 2>/dev/null || true
   ```
3. **磁盘避坑**：如果系统盘 `/` 可用空间 `< 3 GB` 且存在大空间数据盘（如 `/data` 或外挂存储分区），先征求用户同意将部署目录（Home Assistant 与 `lark-ha-bridge`）放到数据盘，并视情况将 Docker `data-root` 配置到数据盘，避免拉取 Home Assistant 镜像时触发 `no space left on device`。
4. 要求目标主机具备 `Node.js >= 20` 与 `Docker`（统一采用 Docker 部署 Home Assistant，避免不同机器的 Python 版本和编译依赖问题；如目标机尚未安装 Docker，先按系统引导安装：Linux 可用官方脚本/包管理器安装 Docker Engine 并把当前用户加入 `docker` 组，macOS/Windows 安装 Docker Desktop；如用户已有运行中的 Home Assistant，可跳过 Step 1，仅记录其 `HA_URL`）。

---

## Step 1：部署 Home Assistant（可选预装小米官方开源集成）

如果目标主机尚未运行 Home Assistant：

```bash
# 克隆本仓库到目标主机（示例路径 ~/lark-ha-bridge）
git clone https://github.com/ltsqyg-lab/lark-ha-bridge.git ~/lark-ha-bridge
cd ~/lark-ha-bridge

# 部署 Home Assistant（若用户要接米家设备，加上 --with-xiaomi 自动预装官方 XiaoMi/ha_xiaomi_home）
bash scripts/deploy-ha.sh --dir ~/homeassistant --tz Asia/Shanghai --with-xiaomi
```

- 验证：`curl -s http://127.0.0.1:8123/api/onboarding` 有响应或 HTTP 状态为 `200`/`302`/`401` 即代表 HA 启动成功。
- 记录目标主机的局域网 IP / Tailscale IP，方便 Step 3 指引用户打开 `http://<IP>:8123`。

---

## Step 2：安装 `lark-cli` 并创建专属飞书桥接机器人

1. 在目标主机安装官方飞书 CLI：
   ```bash
   npm install -g @larksuite/cli
   lark-cli --version
   ```
2. 准备桥接项目配置文件并跑通单元测试：
   ```bash
   cd ~/lark-ha-bridge
   cp -n .env.example .env && chmod 600 .env
   npm test
   ```
3. **多账号物理隔离检查（重要）**：
   - 先执行 `lark-cli profile list 2>/dev/null || true` 检查目标主机是否已绑定其他飞书应用。
   - **若已有其他飞书配置**：务必使用命名 Profile 隔离，不要覆盖默认账号：在下面初始化命令加上 `--name ha`，并在 `.env` 中写入 `LARK_PROFILE=ha`！
   - **若目标主机为全新环境**：可直接创建默认 Profile。
4. **发起飞书新机器人创建（Split-Flow，不阻塞当前轮）**：
   - 使用 `setsid` 在后台独立拉起 `lark-cli config init --new --brand feishu --lang zh_cn`（多账号机器加 `--name ha`），日志输出到 `logs/lark-init.log`（**注意**：不要在同一个 SSH 命令里用 `pkill -f "lark-cli config init"`，否则会误杀当前 SSH 会话）：
     ```bash
     mkdir -p ~/lark-ha-bridge/logs
     rm -f ~/lark-ha-bridge/logs/lark-init.log
     setsid env LARKSUITE_CLI_NO_UPDATE_NOTIFIER=1 LARKSUITE_CLI_NO_SKILLS_NOTIFIER=1 \
       lark-cli config init --new --brand feishu --lang zh_cn </dev/null >~/lark-ha-bridge/logs/lark-init.log 2>&1 &
     ```
   - 轮询 1~15 秒读取 `logs/lark-init.log` 中输出的 `https://open.feishu.cn/page/cli?...` 链接。
   - 生成 PNG 二维码（必须使用相对路径）：
     ```bash
     lark-cli auth qrcode "<提取到的原样URL>" --output ./feishu-init-qrcode.png
     ```
   - **暂停并引导用户**：将原样链接 + 二维码图片展示给用户，**务必提醒用户扫码时选择与云端 Agent（如小豆）同一个飞书团队/企业**（否则跨租户无法拉进同一个群），完成后回复「扫完了」。
   - 用户确认后执行 `lark-cli auth status --json --verify` 验证机器人身份 `ready` 并记下 `appId`、`appName`、`openId`。

---

## Step 3：手把手引导用户初始化 Home Assistant 并配对智能家居设备

> 完整图文级点击路径与多品牌配对细节见 [`docs/SMART_HOME_PAIRING_GUIDE.md`](docs/SMART_HOME_PAIRING_GUIDE.md)。
> **作为部署 Agent，你应该把下面清晰的操作指引直接发给用户，不要假设用户懂 Home Assistant 界面：**

### 3.1 引导用户完成 HA 首次初始化
告诉用户打开 `http://<主机局域网IP或Tailscale_IP>:8123`：
1. 点 **「创建我的智能家居」** → 填用户名和密码 → 时区选 `Asia/Shanghai` → 一路点「下一步」直到进入主界面。

### 3.2 引导用户配对小米米家设备（如已预装 `Xiaomi Home`）
按以下精确点击路径引导用户：
1. 先确认设备已在手机 **米家 App** 联网并起好不重名的中文名；
2. HA 左侧最底部 **「设置」→「设备与服务」→ 右下角蓝色「+ 添加集成」→ 搜索 `Xiaomi Home`**；
3. 勾选同意 → 地区选 **`中国大陆 (cn)`**、语言选 **`简体中文`** → 点 **「请点击此处进行登录」** 用小米账号登录授权；
4. **提前提醒高频回调坑并主动兜底**：
   - 明确告知用户：登录完如果浏览器跳到 `http://homeassistant.local:8123/api/webhook/...` 显示“打不开”，**不要关页面**，直接把地址栏完整 URL 粘贴给你；
   - 收到 URL 后，你立刻在 HA 宿主机执行本地无 Cookie 转发完成认证：
     ```bash
     curl -sS "http://127.0.0.1:8123/api/webhook/<原样路径与参数>"
     ```
     看到返回 `认证成功` 后通知用户回到 HA 弹窗点 **「下一步」**；
5. 引导用户在 HA 弹窗勾选要导入的家庭、动作模式选 **`自动`** → 点 **「提交」→「完成」**。

### 3.3 若用户还要配对其他品牌设备（非米家）
主动询问用户家里还有哪些品牌，并按 [`docs/SMART_HOME_PAIRING_GUIDE.md`](docs/SMART_HOME_PAIRING_GUIDE.md) 逐项引导：
- **HomeKit 设备（绿米 Aqara / Yeelight 等）**：`添加集成 → Apple → HomeKit Device`，输入设备 8 位配对码即可免苹果中枢本地直控；
- **Matter 设备**：`添加集成 → Matter`，输入 11 位 Matter 配对码；
- **格力空调**：`添加集成 → Gree Climate` 自动发现局域网空调；
- **涂鸦 / 智能生活**：`添加集成 → Tuya` 用手机 App 扫码授权；
- **美的 / 海尔 / 易微联 / 追觅等社区集成**：你可直接帮用户在 HA 容器内安装 HACS（`docker exec -it homeassistant bash -c "wget -O - https://get.hacs.xyz | bash -" && docker restart homeassistant`），再引导用户在 HACS 里搜索安装对应品牌插件。

### 3.4 引导用户检查设备名并生成 HA 长期访问令牌（衔接 Step 4）
1. 提醒用户可在 **「设置 → 设备与服务 → 实体」** 把容易混淆的设备名改清楚（接电脑/冰箱/热水器的插座保留对应关键词，方便自动安全保护）；
2. 给出生成令牌的精确点击路径：**HA 左侧最底部点用户名头像 → 顶部切到「安全」→ 滑到最底部「长期访问令牌」→「创建令牌」**（名称填 `lark-ha-bridge`），复制 `eyJ...` 令牌发给你。

---

## Step 4：生成并安全写入 Home Assistant 长期访问令牌

1. 引导用户在 HA 网页左下角点击用户名 → 顶部切到 **「安全」** → 拉到最底部 **「长期访问令牌」→「创建令牌」**（名称可填 `lark-ha-bridge`），把令牌发给你（或由用户自己执行）。
2. 通过 **stdin 管道** 安全写入 `.env`（避免出现在 shell 历史或 `ps` 参数中）：
   ```bash
   printf '%s' "<用户提供的HA令牌>" | node ~/lark-ha-bridge/src/cli.mjs set-token --stdin
   ```
3. 如有需要，可写入 `HA_DISPLAY_URL=http://<IP>:8123` 到 `.env`。
4. 验证设备发现：
   ```bash
   node ~/lark-ha-bridge/src/cli.mjs exec "/ha ping"
   node ~/lark-ha-bridge/src/cli.mjs exec "/ha list"
   ```

---

## Step 5：建立飞书控制群并开通群消息读取授权（云端 Agent 互通核心！）

**为什么必须建群 + 用户态读群授权？**
- 飞书平台**禁止机器人与机器人直接私聊（P2P）**，云端 Agent（如小豆）若为机器人身份无法单聊本地 HA 机器人，必须通过**共同飞书群**通信。
- 飞书实时事件 `im.message.receive_v1` **默认不会把“其他机器人”在群里发的消息推给本机器人**，因此 `lark-ha-bridge` 内置了按飞书 `message_position` 追踪的 3 秒群轮询（`GroupPoller`）。
- 机器人身份直接读群历史需要去飞书后台手动申请 `im:message.group_msg` 并发布版本；**更快捷的免发版做法**是直接发起用户态最小授权（新创建的 CLI 应用默认已具备该能力，用户点一次「同意」即可，且带 `offline_access` 自动续期）：

1. 明确按以下步骤引导用户在飞书建控制群：
   - 飞书右上角点 **`+`** → **「创建群组」**（群名建议取 **「智能家居」**）；
   - 进群点右上角 **`...` 群设置 →「群机器人」→「添加机器人」**，把 **云端 Agent（如小豆）** 和 **刚创建的 HA 控制机器人** 都拉进这个群。
2. 在目标主机发起 Split-Flow 用户态授权（**不要在同一轮阻塞调用 `--device-code`**）：
   ```bash
   LARKSUITE_CLI_NO_UPDATE_NOTIFIER=1 LARKSUITE_CLI_NO_SKILLS_NOTIFIER=1 \
     lark-cli auth login --scope "im:message.group_msg:get_as_user im:message:readonly im:chat:read offline_access" --no-wait --json
   ```
3. 提取返回的 `verification_url`（原样保留）和 `device_code`（记在当前会话上下文中），生成二维码：
   ```bash
   lark-cli auth qrcode "<verification_url>" --output ./feishu-group-auth-qrcode.png
   ```
4. 将链接 + 二维码发给用户，明确请用户点击「同意」后回复「授权完成了」。
5. 用户回复后，**由你（Agent）亲自执行**完成登录并核验群成员：
   ```bash
   lark-cli auth login --device-code "<device_code>" --json
   lark-cli auth status --json --verify
   # 检查控制群已可读且确认云端 Agent（如小豆）已拉进群：
   lark-cli im +chat-list --as bot --format json
   lark-cli im +chat-members-list --as user --chat-id "<控制群oc_xxx>" --format json
   ```
6. **备选兜底路径（纯 Bot 权限，无需用户态登录）**：
   - 若用户不希望授权用户态 token，或企业管理员想直接用应用身份读群消息，引导用户打开 `https://open.feishu.cn/app/<appId>/auth` → 切到**应用权限（Tenant）** → 开通 `im:message.group_msg`（获取群组中所有消息）→ 左侧「版本管理与发布」创建版本并发布生效即可；若某次调用返回 `console_url`，直接原样转发并配二维码。

---

## Step 6：安装常驻服务并验证上线

- **Linux（systemd user）**：
  ```bash
  # 建议确认已开启 linger，退出 SSH 后服务保持常驻：loginctl enable-linger "$USER"
  cd ~/lark-ha-bridge
  bash scripts/install-systemd.sh
  systemctl --user restart lark-ha-bridge.service
  sleep 4
  systemctl --user status lark-ha-bridge.service --no-pager
  tail -n 20 logs/bridge.err.log
  ```
- **macOS（LaunchAgent）**：
  ```bash
  cd ~/lark-ha-bridge
  bash scripts/install-launchd.sh
  sleep 4
  tail -n 20 logs/bridge.err.log
  ```

**验收标准**（必须全部满足才算部署成功）：
1. 日志出现 `HA=http://127.0.0.1:8123(auth=true)`；
2. 日志出现 `poll=true(as=user)`（或若管理员已开 bot 级 `im:message.group_msg`，`as=bot` 无报错）；
3. 日志出现 `[lark-ha-bridge] WebSocket ready` 与 `[poller] discovered joined group chat: oc_...` 且无 `230027` 权限警告。

---

## Step 7：一键生成并交付「给小豆（或目标云端 Agent）的控制文档」

部署验证通过后，执行以下命令**自动探测真实的飞书控制群 ID、HA 机器人信息以及家里已接入的核心设备与传感器**，直接生成一份用户拿去就能贴给云端 Agent 的专属文档：

```bash
cd ~/lark-ha-bridge
node src/cli.mjs generate-guide --agent-name 小豆 --out ./AGENT_CONTROL_GUIDE.md
```

- 如果用户的云端 Agent 叫其他名字，把 `--agent-name` 替换成对应名称；
- 如果机器人加入了多个群，先运行 `node src/cli.mjs list-chats` 确认控制群的 `oc_xxx`，再传入 `--chat-id oc_xxx`；
- 将生成的 `AGENT_CONTROL_GUIDE.md` 交付给用户，指引用户：**直接把该文档内容发给小豆，然后在飞书群里让小豆试发 `/ha ping`、`/ha list` 或控制一盏灯验证打通。**

---

## Step 8：联调通过后的安全加固（推荐）

用户确认云端 Agent 可以正常控制家里设备后，询问用户是否锁定群白名单（防止其他群或陌生私聊触发设备）：

```bash
node ~/lark-ha-bridge/src/cli.mjs allow-chat <控制群的oc_xxx>
# 然后重启常驻服务使白名单立即生效
```

同时提醒用户：默认 `BLOCKED_DOMAINS=lock,alarm_control_panel,camera` 已禁止门锁/安防/摄像头远控，且破坏性按钮（如格式化存储卡、重置滤芯）已硬拦截；如需进一步增加口令校验，可在 `.env` 配置 `COMMAND_SECRET`。
