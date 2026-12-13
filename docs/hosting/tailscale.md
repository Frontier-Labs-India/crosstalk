# Private fleet: Tailscale

Every machine is yours and on your tailnet: the hub is reachable only from it, nothing on the public internet.

Status: untested with a real tailscale serve/funnel (stubbed in tests), including whether it sends X-Forwarded-For;
without it every client counts as one address, so at most 20 sessions connect at once (the hub's per-address cap).

Needs: Docker with compose, [Tailscale](https://tailscale.com/download) logged in (`tailscale up`), and MagicDNS plus
HTTPS Certificates enabled in the [admin console](https://login.tailscale.com/admin/dns). Pricing:
[tailscale.com/pricing](https://tailscale.com/pricing).

```sh
sudo scripts/crosstalk-hub-init --target tailscale            # add --funnel to also expose it publicly
```

Caddy is published on `127.0.0.1:47880` only; `tailscale serve --bg` gives it HTTPS on this machine's tailnet name
(`https://<machine>.<tailnet>.ts.net`), with a certificate Tailscale issues. That URL is what installers and invites
use; machines must be on the tailnet to enrol and connect. `--funnel` uses `tailscale funnel` instead, which makes the
same URL public. Stop with `tailscale serve reset` (or `tailscale funnel reset`).

Choice made here: the hub is not bound to the tailnet IP directly, because the hub and its installer need HTTPS with
a name; tailscale serve terminates TLS and forwards to loopback, so no port listens on any network interface.
