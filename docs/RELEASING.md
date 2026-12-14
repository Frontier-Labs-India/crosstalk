# Releasing crosstalk

This is the owner's runbook for signed releases. Each release carries a signature made offline with the release key,
and neither CI nor a download server ever holds that key.

> [!IMPORTANT]
> **Status (2026-12-14): not enforced yet.** The verifier ships with the plugin, but no release key has been generated:
> `plugin/release-keys.json` pins no key, so every build checks the SHA-256 alone (see "A build that pins no key"
> below). Everything in this runbook describes how signing works once the first key is pinned.

<!-- CLAIM-PENDING: signing: remove the status note above once plugin/release-keys.json pins the first key and a signed release is published. -->

## What the signatures protect, and what they do not

- **Updates of an install that pins a key are protected.** `crossctl update`, claudex's auto-update and
  `install.sh --refresh` check every download against the keys the installed version pins. They use the verifier
  that is already installed, not anything from the download. A compromised GitHub Release, Pages site or hub can
  then serve a bundle, but these updates refuse it unless the release key signed it. The origin can still serve
  nothing, or keep serving the current signed release (a freeze): there is no freshness check.
- **The first install is not protected against a compromised origin.** `curl … | bash` runs the `install.sh` that
  origin serves, over HTTPS. That installer carries the verifier and the keys and enforces the check itself, so it
  catches a bad tarball next to a good installer, but a bad installer can skip the check entirely.
  - Setting `CROSS_RELEASE_KEY_FPR` in front of `curl … | bash` does not change this: the served script is what
    reads the variable.
  - Re-running the one-line installer on an existing install is the same case: the served installer's code runs.
  - For a protected first install, download `install.sh`, check it against the signature by hand (see "Checking a
    release by hand"), then run the checked file.
- **Installs made before signed releases (0.4.3 and older) have no verifier.** Their next update, the one that brings
  the verifier, installs on the SHA-256 alone, trusting the origin. Updates after that one are checked.
- **A build that pins no key** (built from a checkout before the first key was added) checks the SHA-256 alone, as
  before. Any build that pins at least one key refuses a missing or bad signature. There is no warn window: a
  signature that the origin can simply leave out protects nothing.

## How it works

- **Release keys** are ed25519 keys made with `ssh-keygen` (OpenSSH 8.1 or later). It ships with macOS and every
  Linux distribution, so there is nothing to install. `openssl` was not chosen because the system `openssl` on macOS
  (LibreSSL) lacks the ed25519 signing support this needs.
- **Clients need a bun that can check ed25519** through `node:crypto`. This is tested with bun 1.4.5. A bun that
  cannot is reported as such, and the current version is kept.
- **`plugin/release-keys.json`** pins the public keys:
  ```json
  {
    "keys": [{ "id": "SHA256:...", "publicKey": "ssh-ed25519 AAAA... crosstalk-release-2026-12-13", "validFrom": "2026-12-13T10:00:00Z", "maxVersion": "0.9.3" }],
    "next": { "id": "SHA256:...", "publicKey": "ssh-ed25519 AAAA...", "validFrom": "2026-12-13T10:00:00Z" },
    "revoked": []
  }
  ```
  - `id` is the key's OpenSSH fingerprint (`ssh-keygen -lf key.pub`). Clients check that it matches `publicKey`.
  - `maxVersion` is optional. It retires a key: the key cannot sign any version above it, whatever date it writes.
    A time limit would not work, because `signed-at` is the signer's own claim and a leaked key can backdate it.
  - `validFrom` is informational for the same reason: a signer who backdates cannot get below it.
  - `next` is a successor key you commit to in advance and keep offline, separately from the active key (see
    Rotation).
  - The README lists every fingerprint, and a test checks that it does.
- **`dl/version.json.sig`** sits beside `version.json`. It holds a canonical statement, followed by the SSHSIG that
  `ssh-keygen -Y sign -n crosstalk-release` makes over exactly the statement's bytes:
  ```
  crosstalk-release-v1
  version=0.4.4
  tarball-sha256=<sha256 of dl/claude-cross.tar.gz>
  installer-sha256=<sha256 of install.sh served beside it>
  signed-at=2026-12-13T10:00:00Z
  key-id=SHA256:<fingerprint of the signing key>
  revoked=<key ids, comma separated, or empty>
  promote=<key id, or empty>
  -----BEGIN SSH SIGNATURE-----
  ...
  -----END SSH SIGNATURE-----
  ```
  The lines must appear in this order, with LF line endings, versions without leading zeros, and nothing else.
  `version.json` itself is unchanged (`{"version","sha256"}`), so 0.3 and 0.4 clients still parse it and ignore the
  `.sig`.
- **Clients verify before unpacking** (`plugin/src/release.ts`). They refuse, keep the current version and print the
  reason when:
  - the signature is missing, bad or truncated;
  - the key is unknown or revoked, or signs above its `maxVersion`;
  - the tarball, or what `version.json` says, does not match the statement;
  - `signed-at` lies more than 24 hours in the future;
  - the version is older than the installed one (rollback). For a fresh install the floor is the installer's own
    version. `crossctl update --force-downgrade` installs an older release on purpose, after a yes on the terminal.
- **After unpacking,** the new bundle must:
  - pin the key the statement hands trust to (its signer, or the `promote` key);
  - list as revoked every key the statement revokes and every key revoked before, with none of them in `keys` or
    `next`.

## One-time: make the keys

On your own machine, never on the server or in CI, and outside any git checkout:

```sh
scripts/release-keygen.sh ~/crosstalk-release/release-2026      # asks for a passphrase: use a strong one
scripts/release-keygen.sh ~/crosstalk-release/next-2026         # the pre-committed successor
```

Each command prints the key's entry for `release-keys.json`.

1. Put the first entry into `keys` and the second into `next`.
2. Add both fingerprints to the README list under "Release signing key".
3. Commit, then release.

**Where the private keys live:**

- Keep the passphrase-protected private keys offline: an encrypted USB stick or a password manager's file vault.
- Keep two copies in two places.
- Keep the `next` key separate from the active one, so that one loss or leak does not take both.
- The public `.pub` files are not secret.
- Never put a private key in a repository, in CI secrets, or on the hub server.

## The rule for every origin: sign only what you built

Never sign files downloaded from a server, a CI run or a release page. A compromised origin would hand you its own
bundle and get it signed. `scripts/release-sign.sh` therefore takes no files at all:

```sh
scripts/release-sign.sh <key> <commit-sha> <out-dir> [--base URL] [--hub URL|none]
```

- **The commit.** You type the full commit id from your own checkout, after reviewing what you release
  (`git rev-parse HEAD`). It must already be in that checkout; nothing is fetched.
- **The build.** The script builds that commit's dist in a clean throwaway worktree, with the given origin options,
  into `<out-dir>`.
- **The checks.** It signs, then checks the result two ways: with `ssh-keygen -Y verify`, and with the clients' own
  verifier against the keys the previous `v*` tag pins.
- **Deploying.** You then deploy `<out-dir>`'s bytes exactly as they are.

### GitHub Release (the public one-line installer)

1. Bump the version in `plugin/.claude-plugin/plugin.json`, the README badge and the version test. Commit, review,
   tag `vX.Y.Z` and push the tag.
2. `.github/workflows/release.yml` tests, builds and uploads the dist as a **draft** release.
   - A draft is not served at `releases/latest/download`.
   - The workflow refuses to run if `release-keys.json` pins no key.
3. On your machine, run:
   ```sh
   scripts/release-publish.sh vX.Y.Z "$(git rev-parse HEAD)" ~/crosstalk-release/release-2026
   ```
   Pass the commit id you reviewed. The script:
   1. refuses unless the tag on origin points to exactly that commit;
   2. builds and signs that commit from your checkout;
   3. refuses unless CI's `install.sh` and bundle contents match the local build;
   4. after a yes, replaces the draft's assets with your locally built, signed files;
   5. after another yes, publishes the draft.

   CI's own bytes are never signed. They only serve as a cross-check that CI and the repository were not tampered
   with.

### The hub's own origin

Clients installed from your hub update from it (`https://<hub>/dl`).

1. `deploy/install-hub.sh` builds an unsigned dist on the server and removes the previous signature. Clients that pin
   a key refuse to update from it until the next steps are done.
2. On your machine, build and sign the same commit with the hub's origin options, then copy the result over the
   server's web root (`$WEB` in `install-hub.sh`):
   ```sh
   scripts/release-sign.sh ~/crosstalk-release/release-2026 <commit-sha> hubdist --base https://<hub> --hub https://<hub>
   scp hubdist/install.sh <hub>:/var/www/claude-cross/install.sh
   scp hubdist/dl/* <hub>:/var/www/claude-cross/dl/
   ```
   The files only ever travel to the server, never back.
3. Do this right after each deploy.

### The Pages site

Build and sign the site's dist from a commit, then put it where `site/build.mjs` would:

```sh
scripts/release-sign.sh ~/crosstalk-release/release-2026 <commit-sha> sitedist --base https://<site> --hub none
```

Copy `sitedist/install.sh` and `sitedist/dl/` into `site/public/` after `site/build.mjs` has run, replacing what it
built. Then deploy.

### Other people's hubs

A self-hosted hub run by someone else cannot get your signature for its own build. It can serve the official signed
files instead: copy `claude-cross.tar.gz`, `version.json` and `version.json.sig` of the same version from the GitHub
Release into its `dl/`. Clients check only the tarball against the signature; the installer hash is for people
verifying by hand. A fork with its own keys signs its own releases.

## Checking a release by hand

This is the way to make a first install that does not rest on trusting the origin. Take the public key from the
README on GitHub, which is a different origin from your hub:

```sh
curl -fsSLO https://<origin>/install.sh
curl -fsSLO https://<origin>/dl/version.json.sig
sed '/^-----BEGIN SSH SIGNATURE-----$/,$d' version.json.sig > statement
sed -n '/^-----BEGIN SSH SIGNATURE-----$/,$p' version.json.sig > statement.sig
echo "crosstalk-release ssh-ed25519 AAAA..." > allowed_signers      # the publicKey from release-keys.json
ssh-keygen -Y verify -f allowed_signers -I crosstalk-release -n crosstalk-release -s statement.sig < statement
grep installer-sha256 statement; sha256sum install.sh               # must match
CROSS_RELEASE_KEY_FPR=SHA256:... bash install.sh                     # run the file you checked
```

Here `CROSS_RELEASE_KEY_FPR` is honoured, because the installer reading it is the one you checked.

## Rotation

**Planned.** For example, the key is getting old.

1. Make a new key.
2. Sign the next release with the current key and `CROSS_PROMOTE=<new id>`. That release's `release-keys.json` must
   pin the new key in `keys`. Retire the old key in the same release:
   - drop it from `keys`, or
   - give it `maxVersion` set to the release before, so that it can never sign a newer version.
3. Clients that install this release trust the new key from then on. The promotion is signed by the key they already
   trust.
4. Publish the new fingerprint in the README.
5. Make a fresh `next` key whenever the old `next` is promoted.

**Lost key.** You can no longer sign with the active key, but it has not leaked.

1. Sign with the `next` key and `CROSS_PROMOTE=<next id>`. Clients accept a signature by the pinned `next` key only
   when the key promotes itself in the statement.
2. The bundle pins it in `keys`, plus a new `next`.

## Revocation, and what to do if a key leaks

1. Do not sign anything more with the leaked key. Sign the next release with another trusted key: the `next` key with
   `CROSS_PROMOTE=<next id>`, or a second active key. Pass `CROSS_REVOKE=<leaked id>`.
2. That release's `release-keys.json` must move the leaked id from `keys` to `revoked`. Clients refuse a bundle that
   drops this revocation or any earlier one.
3. Ship it as soon as possible. Every client that installs it refuses the leaked key from then on.
4. Remove the fingerprint from the README, and say in the release notes which key was revoked and why.
5. Check the origins, the GitHub Releases, the Pages site and the hub, for assets you did not sign. Replace them with
   the signed release.

**Limits.**

- A client that has not updated yet still trusts the leaked key, and an attacker who controls its origin can serve it
  a release signed with that key. Shipping the revocation quickly is the only fix.
- A leaked active key can also sign a release that revokes the `next` key, which removes the emergency path for the
  clients that install it.
- This is why the `next` key is kept apart from the active one, and why a leak needs a release right away.
