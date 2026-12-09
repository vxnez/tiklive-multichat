# Release runbook

> For maintainers. Using tiklive? See [docs/user](../user/).

tiklive ships as one npm package, `tiklive`, and a Tauri v2 desktop installer (Windows NSIS/MSI).
Releases use a **dual-channel architecture** with automated CI/CD on GitHub Actions.

**Code vs binaries — hard separation:**

- **Git (`canary` / `main`):** only source, tests and config (< 5 MB total). Installers are **never** committed
  (`.gitignore` blocks `target/`, `src-tauri/binaries/*.exe`, `*.msi`, and bundle NSIS/MSI output). This also
  keeps us clear of GitHub's 100 MB per-file Git limit.
- **GitHub Releases:** host the ~117 MiB NSIS `.exe` and ~135 MiB MSI `.msi` installers, uploaded **only** when
  a release is explicitly requested (`--release` locally, a `v*`/`canary-*` tag, or a manual dispatch).

## Channel Architecture

### `canary` — Development Channel (Continuous)

- **Default working branch** for all ongoing development.
- Every push triggers lightweight CI only (typecheck, tests, cargo tests) — **no installer build**.
- Publishing a canary **pre-release** is opt-in via `--release` (local) or a `canary-*` tag / manual dispatch.
- Pre-release installers are tagged `canary-YYYYMMDD-HHmm` and marked `prerelease`.
- No version bumps — always represents the latest development state.

### `main` — Stable Channel (Protected)

- **Protected branch** — only receives promotions from `canary` via `promote:stable`.
- An **official** GitHub Release is built/published only on an explicit version tag (`v*`) or a manual
  dispatch with `publish_release` (locally, via `--release`).
- Version tags follow `v<version>-<date>` format (e.g., `v1.2.3-2026-01-15`).

## Daily Workflow

### 1. Development (on `canary`)

```bash
# Make changes, commit locally
git add -A && git commit -m "feat: new feature"

# Validate + push code to canary (GitHub + local-audit backup) — fast, NO binaries uploaded
bun run sync:canary
```

This runs: `typecheck` → `test` (Bun) → `test:node` → `push canary` to `origin` + `local-audit`.

### 2. Promote to Stable (when ready)

```bash
# Verify canary is clean, merge to main with tag, push main, return to canary — fast, NO binaries
bun run promote:stable --tag --message "Release notes here"
```

This:

1. Verifies `canary` has no uncommitted changes
2. Runs full validation suite on `canary`
3. Switches to `main`, merges `canary` → `main` with `--no-ff`
4. Creates annotated tag `v<version>-<date>` with optional message
5. Pushes `main` + tags to `origin` + `local-audit`
6. Returns to `canary` for continued development

## Publishing installers to GitHub Releases (`--release`)

By default the sync/promote commands only move **code**. Add `--release` to also build the Windows installers
locally and publish them to GitHub Releases with `gh`.

### Canary pre-release

```bash
bun run release:canary
# == bun run scripts/release-channel.ts sync-canary --release
```

After syncing `canary`, runs `bun run tauri:sidecars` + `bun run tauri:build`, locates
`.../target/release/bundle/nsis/*-setup.exe` and `.../bundle/msi/*.msi`, and publishes them as a GitHub
**Pre-release** tagged `canary-YYYYMMDD-HHmm`.

### Stable official release

```bash
bun run release:stable
# == bun run scripts/release-channel.ts promote-stable --tag --release
```

After merging `canary` → `main` and pushing `main`, builds the installers (with the local `vendor/` payload)
and publishes them as the **official** GitHub Release (`--latest`) tagged `v<version>-<date>`. `--release`
implies `--tag`.

### Requirements (Windows local publishing)

Publishing from Windows needs the GitHub CLI:

```powershell
# Install once: winget install GitHub.cli   (or https://cli.github.com/)
gh auth login        # sign in with your GitHub account
```

If `gh` is **missing or not authenticated**, the script prints a clear instruction and **skips publishing
without breaking the branch sync** (the code is already on `origin` + `local-audit`). Re-run only the release
step once `gh` is ready.

## GitHub Actions Workflow (`.github/workflows/channels.yml`)

### On every push to `canary` or `main`:

- `bun install --frozen-lockfile`
- `bun run typecheck`
- `bun run test` (Bun runtime)
- `bun run test:node` (Node runtime)
- `cargo test --workspace` (Rust)
- **No installer build** (keeps everyday pushes cheap).

### On push of a `v*` tag (Stable):

- Build Tauri sidecars + NSIS/MSI installer → publish as **official** GitHub Release (`--latest`).

### On push of a `canary-*` tag (Canary):

- Build sidecars + installer → publish as GitHub **Pre-release**.

### Manual dispatch (`workflow_dispatch`):

- Inputs: `channel` (`canary` | `main`) and `publish_release` (boolean, default **false**).
- With `publish_release` checked, the matching release job builds and publishes. Without it, only validation
  runs.

## Commands Reference

| Command                              | Description                                                                                          |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `bun run sync:canary`                | Validate (typecheck + test + test:node) and push `canary` to GitHub + `local-audit` (no binaries).   |
| `bun run release:canary`             | `sync:canary` **plus** build installers and publish a GitHub **Pre-release** `canary-YYYYMMDD-HHmm`.  |
| `bun run promote:stable`             | Promote `canary` → `main` with verification, merge `--no-ff`, push, return to `canary` (no binaries). |
| `bun run promote:stable --tag`       | Same + create version/date tag.                                                                      |
| `bun run release:stable`             | Promote + tag **plus** build installers and publish the **official** GitHub Release (`--latest`).     |

Low-level equivalents:

| Command                                                        | What it runs                        |
| -------------------------------------------------------------- | ----------------------------------- |
| `bun run scripts/release-channel.ts sync:canary --release`     | `release:canary`                    |
| `bun run scripts/release-channel.ts promote:stable --release`  | `release:stable` (tag auto-enabled) |

## Branch Protection Rules (configure on GitHub)

For `main` (Stable):

- Require pull request reviews before merging: **OFF** (only `promote:stable` merges)
- Require status checks to pass before merging: **ON** (validate job)
- Require branches to be up to date before merging: **ON**
- Include administrators: **ON**
- Restrict pushes to matching branches: **ON** (only `main`)
- Allow force pushes: **OFF**
- Allow deletions: **OFF**

For `canary` (Development):

- No branch protection required (open for direct pushes from `sync:canary`)

## Remotes

| Remote         | URL                                                   | Purpose             |
| -------------- | ----------------------------------------------------- | ------------------- |
| `origin`       | `https://github.com/vxnez/tiklive-multichat.git`      | Primary GitHub      |
| `local-audit`  | `C:\Users\vaan.afk\Documents\LIVE\_audit\tiklive`     | Local disk backup   |

Both remotes receive all pushes from `sync:canary` and `promote:stable`.

## Testing a desktop build without releasing

From a checkout on Windows:

```sh
bun run tauri:sidecars   # compiles the server and native sidecars into src-tauri/binaries/
bun run tauri:build      # NSIS + MSI under src-tauri/target/release/bundle/
```

## Secrets required in GitHub repository settings

| Secret                         | Purpose                                       |
| ------------------------------ | --------------------------------------------- |
| `TAURI_SIGNING_PRIVATE_KEY`    | Code signing key for Tauri (optional)         |
| `TAURI_SIGNING_KEY_PASSWORD`   | Password for signing key                      |

## Troubleshooting

| Issue                                       | Resolution                                                                 |
| ------------------------------------------- | -------------------------------------------------------------------------- |
| `sync:canary` fails validation              | Fix failing tests/type errors, commit, retry                               |
| `promote:stable` fails — canary not clean   | Commit or stash changes on `canary`, retry                                 |
| `--release` says gh missing / not logged in | Install `gh` and run `gh auth login`; branch sync already completed        |
| `--release` finds no installers             | Ensure `tauri:sidecars` + `tauri:build` succeeded; check bundle dir output |
| Release already exists                      | `gh release delete <tag> --cleanup-tag -y` then re-run, or use a new tag   |
| GitHub Actions build fails                  | Check Actions logs; usually missing sidecars or Rust compilation errors    |
