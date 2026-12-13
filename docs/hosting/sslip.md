# Any server with a public IPv4, no domain (sslip.io)

[sslip.io](https://sslip.io/) answers `1-2-3-4.sslip.io` with `1.2.3.4`, so Caddy can get a Let's Encrypt certificate
without a domain of yours.

Status: tested with real Docker using Caddy's internal CA on loopback ports; a real Let's Encrypt certificate for an
sslip.io name has not been tested yet.

Needs: Linux, Docker Engine with the compose plugin, git, ports 80 and 443 reachable from the internet.

```sh
git clone https://github.com/Frontier-Labs-India/crosstalk && cd crosstalk
sudo scripts/crosstalk-hub-init --target sslip
```

- The public IPv4 is detected from `https://api.ipify.org` (`--ip-source URL` or `CROSSTALK_IP_SOURCE` to use another;
  `--ip A.B.C.D` to give it). Private, CGNAT (100.64.0.0/10), loopback, link-local and reserved addresses are refused:
  nothing on the internet could reach them. Use [tunnel](tunnel.md) or [tailscale](tailscale.md) there.
- On clouds with 1:1 NAT (Oracle, AWS, GCP) the machine's own address differs from the public one; that is fine as long
  as the provider's firewall allows 80/443. Behind a home router you would need port forwarding: use a tunnel instead.
- If the IP changes, the name changes with it and every installed machine loses the hub: use [duckdns](duckdns.md) for
  a name that follows the address.
- Settings land in `deploy/compose/.env` (mode 0600). Re-running is safe; a hub already on the host is never
  reconfigured without asking (`--yes` to agree non-interactively).
