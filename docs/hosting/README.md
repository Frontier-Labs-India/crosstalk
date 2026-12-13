# Hosting a crosstalk hub

The hub is one Bun process with one SQLite file and long-lived WebSockets: it needs a disk that persists and a process
that stays up. `scripts/crosstalk-hub-init` sets up the first four targets on a host you control; the last three are
templates for managed platforms. Free tiers change: each page links the provider's pricing instead of promising one.

| Target | When | Page |
|---|---|---|
| `sslip` | a server with a public IPv4, no domain | [sslip.md](sslip.md) |
| `duckdns` | public IPv4, want a stable free name | [duckdns.md](duckdns.md) |
| `tunnel` | no public IP (home, laptop, CGNAT) | [tunnel.md](tunnel.md) |
| `tailscale` | only your own machines | [tailscale.md](tailscale.md) |
| Fly.io | managed, one machine + volume | [fly.md](fly.md) |
| Oracle Cloud | a VM you create from a cloud-init script | [oracle.md](oracle.md) |
| Railway, Render | managed, notes only | [railway.md](railway.md) |

Verified so far: sslip with real Docker (Caddy's internal CA, loopback ports) and the Fly image with plain Docker.
DuckDNS, Cloudflare Tunnel, Tailscale, real Let's Encrypt, `fly deploy`, Oracle, Railway and Render are untested; each
page says so.

Every wizard run ends with the first invite and the installer line, and prints how to back up the data and how to move
machines to another hub later (`crossctl connect https://<new-hub> <code> --name <peer>`). Run
`scripts/crosstalk-hub-init --help` for every flag and `--dry-run` to see each action before it happens.
