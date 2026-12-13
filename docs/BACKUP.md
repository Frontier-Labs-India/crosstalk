# Hub backups (bare-server install)

Every night at 03:30 (server time) the hub database is copied locally and an encrypted copy goes to the owner on Telegram. This applies to the systemd install (`deploy/install-hub.sh`); for Docker, back up the `hub-data` volume yourself.

## What happens each night

`claude-cross-backup.timer` starts `claude-cross-backup-upload.service`, which `Requires=` and runs `After=` `claude-cross-backup.service`:

1. **`claude-cross-backup.service`** (`deploy/backup.sh`) runs as the hub's user `claude-cross`. It runs `sqlite3 .backup` to `/var/backups/claude-cross/hub-YYYY-MM-DD.db` (mode 0600). Then, if `age` is installed and the owner's public key `/etc/claude-cross/backup.pub` exists, it writes `hub-YYYY-MM-DD.db.gz.age` (gzip, then `age -R backup.pub`, mode 0640, group `claude-cross`). In that unit `/etc/claude-cross` is an empty read-only tmpfs with only the public key file mounted in, so `hub.env` is not even visible; on the host the directory stays root-only. This unit has no network and never loads `hub.env`, so it never sees the bot token.
2. **`claude-cross-backup-upload.service`** (`deploy/backup-upload.sh`) runs as a throwaway `DynamicUser` in group `claude-cross`, with `TG_BOT_TOKEN` and `TG_OWNER_ID` loaded from `/etc/claude-cross/hub.env` by systemd. It can read the encrypted copy but not `hub.db` (masked from it) nor the plaintext backups (0600). It sends the newest encrypted file from the last 12 hours, so a run just after midnight still finds it, with the Bot API `sendDocument` to the owner's private chat. The caption gives the date, the size, the sha256 of the encrypted file and a restore one-liner.

Local files (plain and encrypted) are kept 14 days. `backup.sh` also sets its own older plaintext copies (made 0644 by earlier versions) to 0600, so the uploader's group cannot read them; root-owned snapshots it cannot touch are named by `install-hub.sh`. Hand-made snapshots in the same directory (for example `hub-pre-0.3.0.db`) are not pruned.

**Why two units.** Only the user that can read the database can make the backup, and only a unit that loads `hub.env` holds the token. The split keeps each script away from the other's secret: the backup unit never loads the token, and the uploader never gets the plaintext. It is defence in depth, not a hard boundary: the backup user is the hub's own user, and the hub process holds the token in its environment. The backup unit therefore also runs with `PrivatePIDs=yes` (no view of the hub's process) and no network. Encryption needs only the public key, so it runs on the database side.

**Token handling.** The uploader copies the token into an unexported shell variable and unsets it from the environment, so no child process inherits it. It reaches `curl` only inside a config on stdin (`curl -K -`), never in argv, so `ps` cannot show it. Telegram's error text is cut to its description, any token-shaped string is removed, and the result is truncated before it is logged.

**Outcomes** (all logged to the journal: `journalctl -u claude-cross-backup -u claude-cross-backup-upload -u claude-cross-backup-alert`). The units that hold the token ignore the scripts' test settings (`TG_API`, `BACKUP_*`) even if they appear in `hub.env`.

| Situation | Result |
| --- | --- |
| No `TG_BOT_TOKEN`/`TG_OWNER_ID` (or no `hub.env`) | local copies only; one log line; exit 0 |
| No `backup.pub`, or `age` not installed | plain local copy only; one log line from each unit; exit 0 |
| Encrypted file over 50 MB (Telegram's bot limit) | no file sent; a plain alert "backup too large for Telegram (size)"; local copy kept; exit 1 |
| Upload fails | 4 attempts with growing waits (30 s, 60 s, 90 s), then a plain alert if Telegram is reachable at all; local copy kept; exit 1 (visible in `systemctl --failed`) |
| `age` and the key are set up, but no fresh encrypted file (for example the key became unreadable) | a plain alert "no fresh encrypted backup"; exit 1 |
| Local backup fails | the upload does not run (dependency failed); `OnFailure=` starts `claude-cross-backup-alert.service`, which sends a plain alert "local backup failed" (no file, no data) |

## What Telegram can see

An opaque age-encrypted file named `hub-YYYY-MM-DD.db.gz.age`, its size, its sha256 and the caption text. It cannot read the database: that needs the owner's private key, which is never on the server and never sent anywhere. Telegram does learn that a backup exists, when, and roughly how big it is.

## Key custody

- The **private key** (an `age` identity, `AGE-SECRET-KEY-1...`) is held by the owner **offline**, for example in a password manager and on paper or a USB stick in a safe place. It must not be left on the server: anyone holding it and the Telegram chat can read every backup.
- The server holds only the **public key** (`/etc/claude-cross/backup.pub`, an `age1...` recipient line). It can encrypt but not decrypt.
- **Losing the private key makes every encrypted backup unrecoverable.** Nobody can recover it, including the developers. The plain local copies on the server (14 days) are then the only backups.
- **Rotation:** run `age-keygen -o new.key` on the owner's machine (offline), and put the `age1...` line it prints into `/etc/claude-cross/backup.pub` on the server (root, mode 0644). From the next night on, backups use the new key. Keep the old private key as long as you keep any backup made with it: old backups still need the old key. To allow either key during a changeover, `backup.pub` may hold several recipient lines (one per line); each listed key can decrypt.

## Restoring

The one-liner in each caption is enough to get the database out (on the owner's machine, with the identity file):

```sh
age -d -i backup.key hub-YYYY-MM-DD.db.gz.age | gunzip > hub.db
```

`deploy/restore-backup.sh` does the same with checks. It writes to a new file, never the live database, and runs `PRAGMA integrity_check`. It installs only with `--install`, and only while the hub is stopped. It never prints the key.

```sh
deploy/restore-backup.sh <hub-YYYY-MM-DD.db.gz.age> <identity-file> [target-dir]   # writes target-dir/hub-YYYY-MM-DD.db
```

### Putting a backup live (on the server, as root)

1. Copy the `.age` file and the identity file to the server. Keep the identity file in a root-only place (`umask 077`), and delete it afterwards.
2. Check it first: `/opt/claude-cross-hub/deploy/restore-backup.sh hub-YYYY-MM-DD.db.gz.age ~/restore.key ~`, which must print `integrity ok`.
3. Stop the hub: `systemctl stop claude-cross-hub`.
4. Install: `/opt/claude-cross-hub/deploy/restore-backup.sh --install hub-YYYY-MM-DD.db.gz.age ~/restore.key`. It refuses unless the hub is `inactive` or `failed` with no queued job: a hub in its automatic restart loop counts as running. It also refuses if `hub.db`, `hub.db-wal` or `hub.db-shm` is a symlink, because that directory belongs to the hub's user and, as root, the script only renames there. It decrypts into a fresh 0700 directory inside the current directory (or the optional target-dir). That directory must be owned by root and writable by nobody else, or the script refuses before decrypting. Its parent directories should be root's too, which `/root` is. It should also be on the same filesystem as `/var/lib`, so the final step is a rename. The previous database moves aside to `/var/lib/claude-cross/hub.db.before-restore-<timestamp>`, together with its `-wal` and `-shm` files under matching names. After a crash the WAL holds committed data, so this keeps a complete rollback copy, and a second restore never overwrites it. The new file is installed owned by `claude-cross` with mode 0600. The hub stays stopped until you start it.
5. Start and verify: `systemctl start claude-cross-hub`, `systemctl status claude-cross-hub`, `crossctl-admin peers` (the expected machines are listed), and check that the bot answers on Telegram.
6. Remove the identity file from the server: `shred -u ~/restore.key`.

### Restore drill (do this once, then every few months)

On the owner's machine, never on the server:

1. Save the latest `hub-YYYY-MM-DD.db.gz.age` from the Telegram chat.
2. Compare `sha256sum hub-YYYY-MM-DD.db.gz.age` with the caption.
3. Run `deploy/restore-backup.sh hub-YYYY-MM-DD.db.gz.age ~/backup.key /tmp` (from a checkout of this repository). It should print `integrity ok`.
4. Look inside: `sqlite3 /tmp/hub-YYYY-MM-DD.db 'select name from peers'` should list your machines. Then delete the copy.

If step 3 fails with a decryption error, the key does not match `backup.pub` on the server. Fix this now, while the hub is healthy.

## Install (controller, as root on the server)

`deploy/install-hub.sh` installs and enables everything (units copied to `/etc/systemd/system`, `claude-cross-backup.timer` enabled). To add the encrypted backup to an existing install without a full redeploy:

```sh
# from an up-to-date checkout
install -m 0755 deploy/backup.sh deploy/backup-upload.sh deploy/restore-backup.sh /opt/claude-cross-hub/deploy/
install -m 0644 deploy/claude-cross-backup.service deploy/claude-cross-backup-upload.service deploy/claude-cross-backup-alert.service \
  deploy/claude-cross-backup.timer /etc/systemd/system/
chmod 0644 /etc/claude-cross/backup.pub      # public key; /etc/claude-cross stays 0700, hub.env 0600
ls -l /var/backups/claude-cross/hub-pre-*.db 2>/dev/null   # root-owned snapshots: if regular files (not links) and readable, chmod 0600 them
systemctl daemon-reload
systemctl restart claude-cross-backup.timer   # picks up the new Unit=
systemctl start claude-cross-backup-upload.service   # one run now: backup, then upload
journalctl -u claude-cross-backup -u claude-cross-backup-upload -u claude-cross-backup-alert -n 20 --no-pager
```

Prerequisites: `age` and `sqlite3` installed, `TG_BOT_TOKEN` and `TG_OWNER_ID` in `/etc/claude-cross/hub.env`, and the owner has started a chat with the bot (Telegram does not let bots message a user first).
