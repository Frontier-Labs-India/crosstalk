# Fly.io (template, not run by the wizard)

`deploy/fly/fly.toml` + `deploy/fly/Dockerfile`: one machine, one volume at `/data`, Fly's proxy terminating HTTPS, a
`/v1/health` check. The image runs Caddy (installer files, proxy) and the hub in one container as a non-root user.
Pricing (volumes and machines are billed; check what is included today): [fly.io/docs/about/pricing](https://fly.io/docs/about/pricing/).

Status: untested on Fly (`fly deploy` was never run). The image was built and run with plain Docker (health, installer,
invite, volume ownership, restart on exit).

From a clean clone (the build packs the installer from git HEAD, so `.git` must be there and no local `.env`):

```sh
cp deploy/fly/fly.toml .            # edit: replace crosstalk-hub-change-me (app and DOMAIN), pick primary_region
fly apps create <app>
fly volumes create crosstalk_data --size 1 --region <region>
read -rsp 'bot token: ' T; echo; printf 'TG_BOT_TOKEN=%s\nTG_OWNER_ID=%s\n' "$T" <your-id> | fly secrets import; unset T   # optional Telegram; the token never enters history
fly deploy --ha=false               # exactly one machine: one SQLite file, one volume
fly ssh console -C "crossctl-admin invite laptop"
```

Back up: Fly takes daily volume snapshots (`fly volumes snapshots list <volume-id>`); `fly volumes snapshots create` takes one now.
Fly's proxy sets `Fly-Client-IP`; fly.toml declares it with `TRUSTED_PROXIES=private_ranges`, so the hub counts real
clients. The image trusts no client-IP header unless the platform config declares one.
