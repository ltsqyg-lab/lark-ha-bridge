#!/usr/bin/env bash
# Turnkey Home Assistant Docker deployment script (Linux & macOS).
# Optionally pre-installs Xiaomi's official open-source integration (`XiaoMi/ha_xiaomi_home`).
#
# Usage:
#   bash scripts/deploy-ha.sh [--dir ~/homeassistant] [--tz Asia/Shanghai] [--with-xiaomi]
set -euo pipefail

HA_DIR="$HOME/homeassistant"
TZ_NAME="Asia/Shanghai"
WITH_XIAOMI=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir)
      HA_DIR="$2"
      shift 2
      ;;
    --tz)
      TZ_NAME="$2"
      shift 2
      ;;
    --with-xiaomi)
      WITH_XIAOMI=1
      shift
      ;;
    -h|--help)
      echo "Usage: bash scripts/deploy-ha.sh [--dir <path>] [--tz <timezone>] [--with-xiaomi]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

if ! command -v docker >/dev/null 2>&1; then
  echo "ERROR: docker is not installed. Install Docker Engine / Docker Desktop first." >&2
  exit 1
fi

if docker compose version >/dev/null 2>&1; then
  COMPOSE_CMD=(docker compose)
elif command -v docker-compose >/dev/null 2>&1; then
  COMPOSE_CMD=(docker-compose)
else
  echo "ERROR: docker compose plugin not found." >&2
  exit 1
fi

mkdir -p "$HA_DIR/config/custom_components"

if [[ "$WITH_XIAOMI" -eq 1 ]]; then
  echo "[deploy-ha] Installing official XiaoMi/ha_xiaomi_home integration..."
  if [[ ! -d "$HA_DIR/ha_xiaomi_home" ]]; then
    git clone --depth 1 https://github.com/XiaoMi/ha_xiaomi_home.git "$HA_DIR/ha_xiaomi_home"
  else
    git -C "$HA_DIR/ha_xiaomi_home" pull --ff-only || true
  fi
  rm -rf "$HA_DIR/config/custom_components/xiaomi_home"
  cp -a "$HA_DIR/ha_xiaomi_home/custom_components/xiaomi_home" "$HA_DIR/config/custom_components/xiaomi_home"
  echo "[deploy-ha] Xiaomi Home installed into $HA_DIR/config/custom_components/xiaomi_home"
fi

OS_NAME="$(uname -s)"
if [[ "$OS_NAME" == "Linux" ]]; then
  DBUS_LINE=""
  if [[ -d /run/dbus ]]; then
    DBUS_LINE="      - /run/dbus:/run/dbus:ro"
  fi
  cat > "$HA_DIR/docker-compose.yml" <<YAML
services:
  homeassistant:
    container_name: homeassistant
    image: ghcr.io/home-assistant/home-assistant:stable
    restart: unless-stopped
    privileged: true
    network_mode: host
    environment:
      - TZ=${TZ_NAME}
    volumes:
      - ${HA_DIR}/config:/config
      - /etc/localtime:/etc/localtime:ro
${DBUS_LINE}
YAML
else
  # macOS / Docker Desktop: map port 8123 explicitly
  cat > "$HA_DIR/docker-compose.yml" <<YAML
services:
  homeassistant:
    container_name: homeassistant
    image: ghcr.io/home-assistant/home-assistant:stable
    restart: unless-stopped
    ports:
      - "8123:8123"
    environment:
      - TZ=${TZ_NAME}
    volumes:
      - ${HA_DIR}/config:/config
YAML
fi

cd "$HA_DIR"
"${COMPOSE_CMD[@]}" pull
"${COMPOSE_CMD[@]}" up -d

echo "[deploy-ha] Waiting for Home Assistant on http://127.0.0.1:8123 ..."
for i in $(seq 1 45); do
  CODE="$(curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:8123/ || true)"
  if [[ "$CODE" == "200" || "$CODE" == "302" || "$CODE" == "401" ]]; then
    echo "[deploy-ha] Home Assistant is ready (HTTP $CODE after $((i * 2))s)."
    exit 0
  fi
  sleep 2
done

echo "[deploy-ha] Container started, still warming up. Check logs: docker logs -f homeassistant"
