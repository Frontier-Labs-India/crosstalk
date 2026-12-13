# crosstalk hub image for deploy/compose (build context: the repository root, see compose.yaml).
# Stage 1 builds the installer bundle (install.sh + dl/) from git HEAD with scripts/build-dist.sh, so it needs .git.
FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643 AS dist
RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY . .
RUN scripts/build-dist.sh /dist

# Stage 2: the hub alone (Bun built-ins only, no dependencies), run as the image's non-root user bun.
FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643
WORKDIR /app
COPY hub/src hub/src
COPY protocol/frames.ts protocol/secrets.ts protocol/
COPY --from=dist /dist dist
COPY --chmod=0755 deploy/compose/entrypoint.sh /usr/local/bin/crosstalk-hub
COPY --chmod=0755 deploy/compose/crossctl-admin /usr/local/bin/crossctl-admin
RUN mkdir -p /data /srv/dist && chown bun:bun /data /srv/dist
USER bun
# compose.yaml sets HUB_HOST=0.0.0.0 on a private network with no published port: Caddy is the only way in.
ENV HUB_DB=/data/hub.db HUB_PORT=47800 BUN_RUNTIME_TRANSPILER_CACHE_PATH=0
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["bun", "-e", "fetch('http://127.0.0.1:47800/v1/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["crosstalk-hub"]
