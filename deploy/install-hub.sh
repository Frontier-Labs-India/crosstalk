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
# This server-built dist is never signed (the owner never signs server-made bytes). A signature from the previous deploy
# no longer matches it, so it goes. Then, from your own machine, build and sign the dist from the same commit with
# scripts/release-sign.sh and copy it over $WEB (docs/RELEASING.md, "The hub's own origin"); until then clients
# that pin a key refuse to update from here and keep their version.
rm -f "$WEB/dl/version.json.sig"
install -m 0644 "$D"/dl/* "$WEB/dl/"
echo "note: $WEB serves an unsigned dist until you copy your signed one over it (docs/RELEASING.md)"
grep -q '"id"' plugin/release-keys.json || echo "warning: plugin/release-keys.json pins no release key: installs from this hub verify nothing (docs/RELEASING.md)"

echo "[4/6] backup directory"
install -d -o claude-cross -g claude-cross -m 0750 /var/backups/claude-cross
# Plaintext copies must not be readable by the Telegram uploader (it is in group claude-cross). backup.sh tightens its
# own; root does not chmod in this claude-cross-writable directory (a planted symlink would be followed), so it only
# names root-owned snapshots left readable.
if [ -n "$(find /var/backups/claude-cross -maxdepth 1 -name 'hub-*.db' -type f ! -user claude-cross -perm /077 -print -quit)" ]; then
  echo "note: root-owned hub-*.db snapshots in /var/backups/claude-cross are group/other-readable; chmod 0600 them by hand (docs/BACKUP.md)"
fi

echo "[5/6] units and crossctl-admin"
install -m 0644 deploy/claude-cross-hub.service deploy/claude-cross-backup.service deploy/claude-cross-backup-upload.service \
  deploy/claude-cross-backup-alert.service deploy/claude-cross-backup.timer deploy/claude-cross-health.service \
  deploy/claude-cross-health.timer /etc/systemd/system/
install -m 0755 deploy/crossctl-admin /usr/local/bin/crossctl-admin
for u in claude-cross-hub claude-cross-health; do install -d "/etc/systemd/system/$u.service.d"; done
printf '[Service]\nEnvironment=HUB_PUBLIC_URL=https://%s\n' "$DOMAIN" > /etc/systemd/system/claude-cross-hub.service.d/domain.conf
printf '[Service]\nEnvironment=HEALTH_URL=https://%s/v1/health CERT_HOST=%s\n' "$DOMAIN" "$DOMAIN" > /etc/systemd/system/claude-cross-health.service.d/domain.conf

[ -f /etc/claude-cross/hub.env ] || echo "note: /etc/claude-cross/hub.env is missing: the hub runs without Telegram (no phone approvals, no down alerts)"
command -v age >/dev/null && [ -s /etc/claude-cross/backup.pub ] || echo "note: age or /etc/claude-cross/backup.pub is missing: nightly backups stay local, none go to Telegram (docs/BACKUP.md)"
echo "[6/6] systemd"
systemctl daemon-reload
systemctl enable --now claude-cross-hub claude-cross-backup.timer claude-cross-health.timer
systemctl restart claude-cross-hub claude-cross-backup.timer  # the timer picks up a changed Unit=
echo done
