# Railway and Render (notes, untested)

**Railway** can run the single-container image from `deploy/fly/Dockerfile`:

- New project from the GitHub repo; variable `RAILWAY_DOCKERFILE_PATH=deploy/fly/Dockerfile`.
- Add a volume mounted at `/data` (the hub's database). Keep one replica.
- Networking: generate a public domain for port 8080. The start script uses `RAILWAY_PUBLIC_DOMAIN` as the hub's name
  and, only when it detects Railway, trusts `X-Forwarded-For` (read right to left, from private ranges; if Railway's
  proxy is not in a private range the header is ignored and all clients count as the proxy's address).
- Optional variables `TG_BOT_TOKEN`, `TG_OWNER_ID`. Invite from the service's shell: `crossctl-admin invite laptop`.
- The build packs the installer from git HEAD; if Railway's build context has no `.git`, the build fails at
  `scripts/build-dist.sh`. Deploying with `railway up` from a clone may avoid that; not verified.

Pricing: [railway.com/pricing](https://railway.com/pricing).

**Render**: the hub needs a persistent disk, and Render attaches disks only to paid instances
([render.com/docs/disks](https://render.com/docs/disks), [render.com/pricing](https://render.com/pricing)). The same
Dockerfile applies, with the disk mounted at `/data`, `DOMAIN` set to the service's host name and, if you rely on
Render's `X-Forwarded-For`, `CLIENT_IP_HEADER=X-Forwarded-For` with `TRUSTED_PROXIES=private_ranges`.
