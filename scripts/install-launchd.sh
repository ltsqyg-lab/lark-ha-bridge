#!/usr/bin/env bash
# Install persistent macOS LaunchAgent for `lark-ha-bridge`.
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
NODE_BIN="$(command -v node)"
LARK_DIR="$(dirname "$(command -v lark-cli || echo "$HOME/.local/bin/lark-cli")")"
NODE_DIR="$(dirname "$NODE_BIN")"
LABEL="com.lark-ha-bridge.daemon"
PLIST_PATH="$HOME/Library/LaunchAgents/${LABEL}.plist"

mkdir -p "$HOME/Library/LaunchAgents" "$PROJECT_DIR/logs"

cat > "$PLIST_PATH" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>WorkingDirectory</key>
  <string>${PROJECT_DIR}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string>
    <string>${PROJECT_DIR}/src/cli.mjs</string>
    <string>watch</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${LARK_DIR}:${NODE_DIR}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    <key>LARKSUITE_CLI_NO_UPDATE_NOTIFIER</key>
    <string>1</string>
    <key>LARKSUITE_CLI_NO_SKILLS_NOTIFIER</key>
    <string>1</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${PROJECT_DIR}/logs/bridge.out.log</string>
  <key>StandardErrorPath</key>
  <string>${PROJECT_DIR}/logs/bridge.err.log</string>
</dict>
</plist>
PLIST

launchctl bootout "gui/$(id -u)/${LABEL}" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST_PATH"
echo "Installed and started LaunchAgent: $PLIST_PATH"
echo "Logs: $PROJECT_DIR/logs/bridge.err.log"
