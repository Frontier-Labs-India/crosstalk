#!/bin/sh
# Compose hub start: publish this image's installer for this hub's URL (Caddy serves /install.sh and /dl/ from the
# shared dist volume), print how to add the first machine, then run the hub.
set -eu
case "${DOMAIN:-}" in ""|*[!A-Za-z0-9.-]*) echo "crosstalk: set DOMAIN in .env to this hub's host name (e.g. hub.example.com)" >&2; exit 1 ;; esac
URL="${PUBLIC_URL:-https://$DOMAIN}"
printf '%s' "$URL" | grep -Eq '^https://[A-Za-z0-9.-]+(:[0-9]+)?$' || { echo "crosstalk: PUBLIC_URL must be https://host[:port]" >&2; exit 1; }
mkdir -p /srv/dist/dl
cp /app/dist/dl/* /srv/dist/dl/
# install.sh downloads its bundle from, pins updates to, and enrols with this hub.
sed -e "s|^BASE=\"\${CROSS_BASE:-https://hub.authcha.cloud}\"|BASE=\"\${CROSS_BASE:-$URL}\"|" \
    -e "s|^HUB=\"\${CROSS_HUB_URL:-https://hub.authcha.cloud}\"|HUB=\"\${CROSS_HUB_URL:-$URL}\"|" /app/dist/install.sh > /srv/dist/install.sh.new
grep -qF "HUB=\"\${CROSS_HUB_URL:-$URL}\"" /srv/dist/install.sh.new || { echo "crosstalk: cannot set the installer's hub" >&2; exit 1; }
mv /srv/dist/install.sh.new /srv/dist/install.sh
export HUB_PUBLIC_URL="$URL"
echo "crosstalk hub for $URL (plugin $(sed -n 's/.*"version":"\([^"]*\)".*/\1/p' /app/dist/dl/version.json))"
echo "add a machine: docker compose exec hub crossctl-admin invite <machine-name>   (prints the installer line to run on it)"
umask 077 # hub.db and its WAL: the hub's user only
exec bun --no-env-file /app/hub/src/main.ts
