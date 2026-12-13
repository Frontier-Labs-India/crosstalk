# No public IP: Cloudflare Tunnel

`cloudflared` makes an outbound connection to Cloudflare; Cloudflare serves HTTPS and forwards to the hub. No inbound
ports, works behind CGNAT. Caddy is published on `127.0.0.1:47880` only (`deploy/compose/compose.loopback.yaml`).

Status: untested with a real cloudflared (quick or named tunnel); the wizard's steps are covered by tests with a stub,
and the loopback Caddy layout was tested with real Docker.

Needs: Docker with compose, and `cloudflared`
([downloads](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)).
Pricing: [Cloudflare plans](https://www.cloudflare.com/plans/zero-trust-services/).

**Quick tunnel (to try it):**

```sh
scripts/crosstalk-hub-init --target tunnel
```

You get a random `https://<words>.trycloudflare.com` with no account. It changes whenever cloudflared restarts, and
every installed machine then points at a dead URL, so it is for trying only. cloudflared runs in the background (log
and pid in the state directory); re-run the wizard after a reboot.

**Named tunnel (to keep):** needs a domain on Cloudflare.

1. Cloudflare dashboard, Zero Trust > Networks > Tunnels > Create a tunnel (cloudflared). Copy the token from the
   install command.
2. `sudo scripts/crosstalk-hub-init --target tunnel --domain hub.example.com --tunnel-token -` (paste the token).
3. In the tunnel's Public Hostname tab route `hub.example.com` to service `HTTP` `127.0.0.1:47880`.

The token goes to `/etc/crosstalk/cloudflared.env` (0600), read by the `crosstalk-cloudflared` systemd service as
`TUNNEL_TOKEN` (never on a command line). Caddy passes Cloudflare's `CF-Connecting-IP` to the hub as the client address
(trusted only from the local Docker network), so the hub's per-address limits still count real clients.
