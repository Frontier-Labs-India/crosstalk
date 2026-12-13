# Publishing create-crosstalk-plugin to npm (owner steps)

Nothing has been published. These are the steps for the owner. They need an npm account with two-factor
authentication, and (for provenance) admin access to the GitHub repository.

## Before the first publish

1. Check the name is still free: `npm view create-crosstalk-plugin` must answer `404 Not Found`. (Checked free on
   2026-12-13. `create-crosstalk` is taken by an unrelated project.)
2. Make sure the public repository contains `packages/create-crosstalk-plugin/` (export and push as usual). npm
   provenance requires the package's `repository` field to match, case-sensitively, the public repository it is
   built from: `https://github.com/Frontier-Labs-India/crosstalk`, directory `packages/create-crosstalk-plugin`.
3. Run the tests and look at what would be published:

   ```sh
   bun test packages/create-crosstalk-plugin
   cd packages/create-crosstalk-plugin && npm pack --dry-run
   ```

   The tarball must list exactly `LICENSE`, `README.md`, `bin.js`, `index.js`, `package.json`.

## About `--provenance`

`npm publish --provenance` only works from a supported cloud CI runner (GitHub Actions or GitLab CI/CD, hosted
runners) that can mint an OIDC token (npm's "Generating provenance statements" page). Expect it to be refused from
a laptop. So there are two ways to publish:

### A. With provenance, from GitHub Actions (recommended)

1. On npmjs.com: sign in, enable 2FA (Account > Two-Factor Authentication, "Authorization and publishing").
2. If npm only lets you configure a trusted publisher for a package that already exists, publish 0.1.0 once by
   hand (B below) first.
3. On npmjs.com, in the package's settings, add a trusted publisher (check npm's trusted-publishing docs for the
   current screens): GitHub Actions with
   organization `Frontier-Labs-India`, repository `crosstalk`, workflow file `npm-publish.yml`.
4. Add this workflow to the repository as `.github/workflows/npm-publish.yml` (not added here, on purpose: it is the
   owner's decision to run publishing from CI):

   ```yaml
   name: npm-publish
   on:
     push:
       tags: ["create-crosstalk-plugin-v*"]
   permissions: {}
   jobs:
     publish:
       if: github.repository == 'Frontier-Labs-India/crosstalk'
       runs-on: ubuntu-latest
       permissions:
         contents: read
         id-token: write   # OIDC for trusted publishing and provenance
       steps:
         - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2
           with: { persist-credentials: false }
         - uses: actions/setup-node@<full-commit-sha> # v4: pin to a SHA you have checked
           with: { node-version: 22, registry-url: "https://registry.npmjs.org" }
         - uses: oven-sh/setup-bun@735343b667d3e6f658f44d0eca948eb6282f2b76 # v2.0.2
           with: { bun-version: 1.4.5 }
         - run: bun test packages/create-crosstalk-plugin
         - name: Tag matches package version
           run: |
             v="$(node -p 'require("./packages/create-crosstalk-plugin/package.json").version')"
             [ "create-crosstalk-plugin-v$v" = "$GITHUB_REF_NAME" ] || { echo "tag/version mismatch" >&2; exit 1; }
         - run: npm install -g npm@latest   # provenance needs npm 9.5.0+; trusted publishing a recent npm
         - run: npm publish --provenance --access public
           working-directory: packages/create-crosstalk-plugin
   ```

   Check the action SHAs against the releases you trust before committing; the checkout and setup-bun SHAs are the ones
   `.github/workflows/release.yml` already uses; fill in setup-node yourself.
5. Bump `version` in `packages/create-crosstalk-plugin/package.json`, commit, export to the public repository, then tag
   and push the tag there: `git tag create-crosstalk-plugin-v0.1.1 && git push origin create-crosstalk-plugin-v0.1.1`.
6. Check: `npm view create-crosstalk-plugin` shows the version, and the package page on npmjs.com shows the
   provenance badge linking to the workflow run.

### B. By hand from a laptop (no provenance)

```sh
npm login                         # opens the browser; complete the 2FA prompt
npm whoami                        # confirm the account
cd packages/create-crosstalk-plugin
npm pack --dry-run                # the five files above, nothing else
npm publish --access public       # asks for a 2FA one-time code (or pass --otp=123456)
```

Do not add `--provenance` here: npm documents it for supported CI runners only. Publishing by hand once is fine for
0.1.0; use A for later versions so every release carries provenance.

## After publishing

- Try it in a scratch directory: `npx create-crosstalk-plugin --help`.
- Remove the "Not published yet" note from [npx.md](npx.md) and add the `npx` line to the README's quick start and
  the website if wanted.
- To withdraw a broken version: `npm deprecate create-crosstalk-plugin@<version> "<reason>"`, or
  `npm unpublish create-crosstalk-plugin@<version>` within the window npm's unpublish policy allows (check it first).
