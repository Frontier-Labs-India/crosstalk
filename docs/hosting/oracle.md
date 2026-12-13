# Oracle Cloud VM (cloud-init template)

`deploy/oracle/cloud-init.yaml` turns a fresh Ubuntu 24.04 VM into a hub: installs Docker, opens 80/443 in the
image's firewall, clones crosstalk to `/opt/crosstalk` and runs `crosstalk-hub-init --target sslip --yes --no-invite`.
Pricing and the current Always Free allowance: [oracle.com/cloud/free](https://www.oracle.com/cloud/free/) and
[oracle.com/cloud/pricing](https://www.oracle.com/cloud/pricing/).

Status: untested on a real Oracle VM (only the YAML and its shell snippet were checked). If no hub appears, read
`/var/log/cloud-init-output.log`. It clones the public repository's default branch; pin a tag with `--branch` for a
fixed version.

1. Create an instance with an Ubuntu 24.04 image and a public IPv4. Under Advanced options, paste the file as the
   cloud-init script.
2. In the VCN's security list (or NSG) allow TCP 80 and 443 from 0.0.0.0/0.
3. When it is up (`sudo cloud-init status --wait`), over SSH:
   `cd /opt/crosstalk/deploy/compose && sudo docker compose exec hub crossctl-admin invite laptop`.

No tokens go in the user data (it is readable from the instance metadata) and no invite is minted there (cloud-init
output is logged). Add Telegram over SSH: `sudo /opt/crosstalk/scripts/crosstalk-hub-init --target sslip --telegram-token - --owner-id <id>`.
