#!/usr/bin/env bash
# Idempotent root deploy of the hub from git HEAD: deploy/install-hub.sh [domain] (default hub.authcha.cloud). The domain
# sets the installer's defaults (install.sh downloads from and enrols with https://<domain>), the hub's invite lines
# (HUB_PUBLIC_URL) and the health check's URL, through systemd drop-ins. For a Docker host use deploy/compose/ instead.
# Does NOT touch nginx, certbot or DNS. For another domain copy deploy/hub.authcha.cloud.nginx and replace the name in
# server_name and the certificate paths. nginx is installed by hand,
# zones first (the vhost refers to them), keeping the previous files for a rollback:
#   cp -a /etc/nginx/sites-available/hub.authcha.cloud /var/backups/hub.authcha.cloud.nginx.bak
#   install -m 0644 deploy/crosstalk-limits.conf /etc/nginx/conf.d/crosstalk-limits.conf   # http-level limit_conn zones
#   install -m 0644 deploy/hub.authcha.cloud.nginx /etc/nginx/sites-available/hub.authcha.cloud
#   nginx -t && systemctl reload nginx
# Rollback: restore the .bak vhost, nginx -t, reload (the extra zones file is harmless on its own).
set -euo pipefail
DOMAIN="${1:-hub.authcha.cloud}"
[[ $# -le 1 && "$DOMAIN" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]] || { echo "usage: deploy/install-hub.sh [domain]   (default hub.authcha.cloud)" >&2; exit 2; }
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
ROOT="$(builtin cd -- "$(dirname -- "$0")/.." >/dev/null && pwd)"
cd "$ROOT"
APP=/opt/claude-cross-hub WEB=/var/www/claude-cross

echo "[1/6] system user claude-cross"
id claude-cross >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin claude-cross

echo "[2/6] deploying git HEAD to $APP (fresh copy, swapped in only once complete)"
rm -rf "$APP.new"; mkdir -p "$APP.new"
git archive HEAD hub protocol package.json bun.lock deploy | tar -x -C "$APP.new"
rm -rf "$APP.old"; if [ -d "$APP" ]; then mv "$APP" "$APP.old"; fi; mv "$APP.new" "$APP"

echo "[3/6] building installer dist into $WEB"
D="$(mktemp -d)"; trap 'rm -rf "$D"' EXIT
scripts/build-dist.sh --base "https://$DOMAIN" --hub "https://$DOMAIN" "$D"
mkdir -p "$WEB/dl"
install -m 0644 "$D/install.sh" "$WEB/install.sh"
install -m 0644 "$D"/dl/* "$WEB/dl/"

echo "[4/6] backup directory"
install -d -o claude-cross -g claude-cross -m 0750 /var/backups/claude-cross

echo "[5/6] units and crossctl-admin"
install -m 0644 deploy/claude-cross-hub.service deploy/claude-cross-backup.service deploy/claude-cross-backup.timer \
  deploy/claude-cross-health.service deploy/claude-cross-health.timer /etc/systemd/system/
install -m 0755 deploy/crossctl-admin /usr/local/bin/crossctl-admin
for u in claude-cross-hub claude-cross-health; do install -d "/etc/systemd/system/$u.service.d"; done
printf '[Service]\nEnvironment=HUB_PUBLIC_URL=https://%s\n' "$DOMAIN" > /etc/systemd/system/claude-cross-hub.service.d/domain.conf
printf '[Service]\nEnvironment=HEALTH_URL=https://%s/v1/health CERT_HOST=%s\n' "$DOMAIN" "$DOMAIN" > /etc/systemd/system/claude-cross-health.service.d/domain.conf

[ -f /etc/claude-cross/hub.env ] || echo "note: /etc/claude-cross/hub.env is missing: the hub runs without Telegram (no phone approvals, no down alerts)"
echo "[6/6] systemd"
systemctl daemon-reload
systemctl enable --now claude-cross-hub claude-cross-backup.timer claude-cross-health.timer
systemctl restart claude-cross-hub
echo done
