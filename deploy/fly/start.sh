#!/bin/bash
# Single-container start (deploy/fly/Dockerfile): give the volume to bun, then run Caddy and the hub as bun; when either
# exits the container exits, so the platform restarts it. DOMAIN defaults to Railway's public domain when unset.
set -euo pipefail
export DOMAIN="${DOMAIN:-${RAILWAY_PUBLIC_DOMAIN:-}}"
# A client-IP header counts only behind a declared proxy (TRUSTED_PROXIES): a half declaration is refused rather than
# guessed. Railway, detected by its public domain, gets X-Forwarded-For, read right to left so the entry its proxy
# appends wins over anything a client sent; if its proxy is not in private_ranges the header is simply not used.
if [ -n "${CLIENT_IP_HEADER:-}" ] && [ -z "${TRUSTED_PROXIES:-}" ]; then
  echo "crosstalk: CLIENT_IP_HEADER is set but TRUSTED_PROXIES is not: declare the proxy ranges allowed to set it (e.g. private_ranges)" >&2
  exit 1
fi
if [ -z "${CLIENT_IP_HEADER:-}" ] && [ -z "${TRUSTED_PROXIES:-}" ] && [ -n "${RAILWAY_PUBLIC_DOMAIN:-}" ]; then
  export CLIENT_IP_HEADER=X-Forwarded-For TRUSTED_PROXIES=private_ranges
fi
if [ "$(id -u)" = 0 ]; then
  chown bun:bun /data /srv/dist
  chmod 0700 /data
  exec setpriv --reuid=bun --regid=bun --init-groups "$0" "$@"
fi
caddy run --config /etc/caddy/Caddyfile --adapter caddyfile &
crosstalk-hub &
wait -n
exit 1
