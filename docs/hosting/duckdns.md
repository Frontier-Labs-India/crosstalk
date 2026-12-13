# Free stable subdomain (DuckDNS)

[DuckDNS](https://www.duckdns.org/) gives `<name>.duckdns.org` and an API to point it at your IP. The service is run
on donations; see its site for terms.

Status: untested against the real DuckDNS API, real DNS propagation and Let's Encrypt (the wizard's DuckDNS steps are
covered by tests with stubbed commands only).

1. Sign in at duckdns.org, add a subdomain, copy the token shown at the top.
2. On the server:

```sh
sudo scripts/crosstalk-hub-init --target duckdns --domain <name> --duckdns-token -    # paste the token, Enter
```

The token can also come from `DUCKDNS_TOKEN` or a hidden prompt; it is never printed and never put on a command line
(curl reads it from stdin). It is stored with the subdomain in `/etc/crosstalk/duckdns.env` (0600, directory 0700) for
the updater `/etc/crosstalk/duckdns-update.sh`, which a systemd timer (`crosstalk-duckdns.timer`, every 5 minutes) runs as
root; without systemd it goes into your crontab. The wizard sets the A record, waits until the name resolves to this
server (`CROSSTALK_DNS_TIMEOUT`, default 300 s), then starts Caddy, which gets the certificate.

Same requirements as [sslip](sslip.md): a public IPv4 and ports 80/443 open.
