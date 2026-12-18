#!/usr/bin/env bash
# Installs or upgrades atoms-demo on a Debian/Ubuntu server (x86_64 or arm64) as a systemd service.
# Uses Chinese mirrors (npmmirror) so it works on mainland servers without Docker Hub/npmjs access.
# Run as root from the unpacked project directory:  bash scripts/server-setup.sh
# Safe to re-run after uploading a new version: data and the API key are kept.
set -euo pipefail

NODE_VERSION="${NODE_VERSION:-v24.24.0}"
MIRROR="https://registry.npmmirror.com"
APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE=/etc/atoms.env
DATA_DIR=/var/lib/atoms

[ "$(id -u)" = 0 ] || { echo "请用 root 运行"; exit 1; }

# 1. Node.js (node:sqlite needs >= 22.19)
if ! command -v node >/dev/null || [[ "$(node -v)" != v24* ]]; then
  echo "==> 安装 Node.js $NODE_VERSION"
  command -v xz >/dev/null || apt-get install -y xz-utils
  case "$(uname -m)" in x86_64) ARCH=x64 ;; aarch64) ARCH=arm64 ;; *) echo "不支持的架构 $(uname -m)"; exit 1 ;; esac
  curl -fsSL "$MIRROR/-/binary/node/$NODE_VERSION/node-$NODE_VERSION-linux-$ARCH.tar.xz" \
    | tar -xJ -C /usr/local --strip-components=1
fi
echo "==> Node $(node -v)"

# Chromium: race mode opens each model's app in a headless browser to check it renders.
# Optional: without it races still run, the render check is skipped.
if ! command -v chromium >/dev/null && [ ! -x /usr/bin/chromium ]; then
  echo "==> 安装 Chromium（赛马模式的渲染检查用）"
  apt-get install -y chromium fonts-noto-cjk || echo "!! Chromium 安装失败：赛马模式会跳过浏览器渲染检查（可设置 CHROMIUM_PATH 指向已有的 Chromium）"
fi

# 2. Dependencies and front-end build
cd "$APP_DIR"
echo "==> 安装依赖"
npm ci --registry="$MIRROR" --no-audit --no-fund
echo "==> 构建前端"
npm run build

# 3. Configuration (asked once; the key never lands in shell history)
mkdir -p "$DATA_DIR"
if [ ! -f "$ENV_FILE" ]; then
  read -rsp "请输入硅基流动 API Key（输入不显示）: " KEY; echo
  read -rp "监听端口 [80]: " PORT; PORT="${PORT:-80}"
  umask 077
  cat > "$ENV_FILE" <<EOF
NODE_ENV=production
PORT=$PORT
DATA_DIR=$DATA_DIR
SILICONFLOW_API_KEY=$KEY
# RUNS_PER_USER_PER_DAY=40
# RUNS_PER_DAY_TOTAL=300
EOF
  echo "==> 配置已写入 $ENV_FILE（之后改配置：编辑它，再 systemctl restart atoms）"
fi

# 4. systemd service
cat > /etc/systemd/system/atoms.service <<EOF
[Unit]
Description=atoms-demo
After=network-online.target
Wants=network-online.target

[Service]
WorkingDirectory=$APP_DIR
EnvironmentFile=$ENV_FILE
ExecStart=$APP_DIR/node_modules/.bin/tsx server/index.ts
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable atoms >/dev/null
systemctl restart atoms

PORT="$(grep -E '^PORT=' "$ENV_FILE" | cut -d= -f2)"
for _ in $(seq 1 20); do
  if curl -fsS "http://127.0.0.1:$PORT/api/health" 2>/dev/null; then
    echo; echo "==> 已启动：http://<服务器公网IP>$([ "$PORT" = 80 ] || echo ":$PORT")"
    echo "    日志：journalctl -u atoms -f"
    exit 0
  fi
  sleep 1
done
echo "启动失败，查看日志：journalctl -u atoms -n 50"; exit 1
