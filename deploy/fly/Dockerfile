# Single-container crosstalk hub for platforms whose proxy terminates HTTPS (Fly.io: deploy/fly/fly.toml; Railway:
# docs/hosting/railway.md). Caddy listens on plain HTTP $PORT (default 8080) behind that proxy, serves the installer
# (/install.sh, /dl/) and proxies to the hub on 127.0.0.1:47800. Data lives on the volume mounted at /data.
# Build context: the repository root (stage 1 packs the installer bundle from git HEAD, so it needs .git).
FROM caddy:2.10.2-alpine@sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d AS caddy

FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643 AS dist
RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY . .
RUN scripts/build-dist.sh /dist

FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643
WORKDIR /app
COPY hub/src hub/src
COPY protocol/frames.ts protocol/secrets.ts protocol/
COPY --from=dist /dist dist
COPY --from=caddy /usr/bin/caddy /usr/local/bin/caddy
COPY deploy/compose/Caddyfile.loopback /etc/caddy/Caddyfile
COPY --chmod=0755 deploy/compose/entrypoint.sh /usr/local/bin/crosstalk-hub
COPY --chmod=0755 deploy/fly/start.sh /usr/local/bin/crosstalk-start
COPY --chmod=0755 deploy/fly/crossctl-admin /usr/local/bin/crossctl-admin
RUN mkdir -p /data /srv/dist && chown bun:bun /data /srv/dist
# No client-IP header is trusted by default: the platform's config declares it (fly.toml; start.sh detects Railway).
# Starts as root only to hand the platform's root-owned volume to the bun user; both processes then run as bun.
ENV HUB_DB=/data/hub.db HUB_PORT=47800 HUB_HOST=127.0.0.1 HUB_UPSTREAM=127.0.0.1:47800 PORT=8080 \
    XDG_DATA_HOME=/tmp/caddy XDG_CONFIG_HOME=/tmp/caddy BUN_RUNTIME_TRANSPILER_CACHE_PATH=0
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["bun", "-e", "fetch('http://127.0.0.1:47800/v1/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["crosstalk-start"]
