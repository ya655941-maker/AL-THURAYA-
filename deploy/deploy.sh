#!/usr/bin/env bash
# ============================================================
# AL THURAYA — VPS deployment script (CyberPanel + OpenLiteSpeed)
# Run as root on the server:  bash deploy.sh
# ============================================================
set -euo pipefail

APP_DIR="/var/www/thuraya"
REPO_URL="https://github.com/ya655941-maker/AL-THURAYA-.git"
BRANCH="appjet"
PORT="3000"

echo "==> [1/7] Installing Node.js 22 + PM2 (if needed)..."
if ! command -v node >/dev/null 2>&1 || [ "$(node -v | cut -d. -f1 | tr -d v)" -lt 22 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
node -v
if ! command -v pm2 >/dev/null 2>&1; then
  npm install -g pm2
fi
pm2 -v

echo "==> [2/7] Fetching application code..."
mkdir -p "$APP_DIR"
if [ -d "$APP_DIR/.git" ]; then
  cd "$APP_DIR"
  git fetch origin
  git checkout "$BRANCH"
  git reset --hard "origin/$BRANCH"
else
  git clone --branch "$BRANCH" "$REPO_URL" "$APP_DIR"
  cd "$APP_DIR"
fi

echo "==> [3/7] Installing dependencies and building frontend..."
npm ci --no-audit --no-fund
npm run build

echo "==> [4/7] Preparing environment file..."
if [ ! -f "$APP_DIR/.env" ]; then
  cp "$APP_DIR/.env.production" "$APP_DIR/.env"
  echo "    Created .env from .env.production"
fi
mkdir -p "$APP_DIR/data/uploads" "$APP_DIR/logs"

echo "==> [5/7] Starting the app with PM2..."
cd "$APP_DIR"
pm2 delete al-thuraya >/dev/null 2>&1 || true
pm2 start deploy/ecosystem.config.cjs
pm2 save
pm2 startup systemd -u root --hp /root >/dev/null 2>&1 || true

echo "==> [6/7] Waiting for the app to come up..."
for i in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
    echo "    App is healthy."
    break
  fi
  sleep 2
  if [ "$i" = "30" ]; then
    echo "ERROR: app did not become healthy. Check: pm2 logs al-thuraya"
    exit 1
  fi
done
curl -s "http://127.0.0.1:${PORT}/api/health"
echo

echo "==> [7/7] OpenLiteSpeed reverse proxy..."
VHOST_DIR="/usr/local/lsws/conf/vhost/thuraya.vornixhost.com"
if [ -d "$VHOST_DIR" ]; then
  cp "$APP_DIR/deploy/ols-reverse-proxy.conf" "$VHOST_DIR/vhconf.conf"
  echo "    Reverse-proxy vhost installed."
  systemctl restart lsws || service lsws restart || /usr/local/lsws/bin/openlitespeed -k stop; sleep 2; /usr/local/lsws/bin/openlitespeed -k start
else
  echo "    WARNING: vhost directory $VHOST_DIR not found."
  echo "    Create the website thuraya.vornixhost.com in CyberPanel first,"
  echo "    then re-run this script (or copy deploy/ols-reverse-proxy.conf manually)."
fi

echo
echo "============================================================"
echo " Deployment finished. Verify:"
echo "   curl https://thuraya.vornixhost.com/api/health"
echo " Then issue the SSL certificate from CyberPanel:"
echo "   Websites -> thuraya.vornixhost.com -> SSL -> Issue SSL"
echo "============================================================"
