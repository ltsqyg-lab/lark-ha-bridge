#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
NODE_BIN="$(command -v node)"
LARK_DIR="$(dirname "$(command -v lark-cli || echo "$HOME/.local/bin/lark-cli")")"
NODE_DIR="$(dirname "$NODE_BIN")"

mkdir -p "$HOME/.config/systemd/user" "$PROJECT_DIR/logs"

cat > "$HOME/.config/systemd/user/lark-ha-bridge.service" <<UNIT
[Unit]
Description=Feishu (lark-cli) to Home Assistant Control Bridge
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$PROJECT_DIR
Environment=PATH=$LARK_DIR:$NODE_DIR:/usr/local/bin:/usr/bin:/bin
Environment=LARKSUITE_CLI_NO_UPDATE_NOTIFIER=1
Environment=LARKSUITE_CLI_NO_SKILLS_NOTIFIER=1
ExecStart=$NODE_BIN $PROJECT_DIR/src/cli.mjs watch
Restart=always
RestartSec=5
StandardOutput=append:$PROJECT_DIR/logs/bridge.out.log
StandardError=append:$PROJECT_DIR/logs/bridge.err.log

[Install]
WantedBy=default.target
UNIT

systemctl --user daemon-reload
systemctl --user enable lark-ha-bridge.service
echo "Installed systemd user unit: $HOME/.config/systemd/user/lark-ha-bridge.service"
echo "To start after lark-cli init: systemctl --user restart lark-ha-bridge.service"
