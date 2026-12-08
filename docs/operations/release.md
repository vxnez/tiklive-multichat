# Release runbook

> For maintainers. Using tiklive? See [docs/user](../user/).

tiklive ships as one npm package, `tiklive`, and a Tauri v2 desktop installer (Windows NSIS/MSI).
Releases use a **dual-channel architecture** with automated CI/CD on GitHub Actions.

## Channel Architecture

### `canary` — Development Channel (Continuous)
- **Default working branch** for all ongoing development
- Every commit/push triggers full CI validation (typecheck, tests, cargo tests)
- Manual workflow dispatch builds and publishes **pre-releases** to GitHub Releases
- Installers are tagged `canary-<run_number>` and marked as prereleases
- No version bumps — always represents the latest development state

### `main` — Stable Channel (Protected)
- **Protected branch** — only receives promotions from `canary` via `promote:stable`
- Pushes to `main` (or version tags `v*`) trigger full CI + **automatic installer build & release**
- Creates **official GitHub Releases** (non-prerelease) with NSIS/MSI installers
- Version tags follow `v<version>-<date>` format (e.g., `v1.2.3-2026-01-15`)

## Daily Workflow

### 1. Development (on `canary`)
```bash
# Make changes, commit locally
git add -A && git commit -m "feat: new feature"

# Validate + push to canary (GitHub + local-audit backup)
bun run sync:canary
```
This runs: `typecheck` → `test` (Bun) → `test:node` → `push canary` to `origin` + `local-audit`

### 2. Promote to Stable (when ready)
```bash
# Verify canary is clean, merge to main with tag, push main, return to canary
bun run promote:stable --tag --message "Release notes here"
```
This:
1. Verifies `canary` has no uncommitted changes
2. Runs full validation suite on `canary`
3. Switches to `main`, merges `canary` → `main` with `--no-ff`
4. Creates annotated tag `v<version>-<date>` with optional message
5. Pushes `main` + tags to `origin` + `local-audit`
6. Returns to `canary` for continued development

## GitHub Actions Workflow (`.github/workflows/channels.yml`)

### On every push to `canary` or `main`:
- `bun install --frozen-lockfile`
- `bun run typecheck`
- `bun run test` (Bun runtime)
- `bun run test:node` (Node runtime)
- `cargo test --workspace` (Rust)

### On push to `main` or tag `v*`:
- Build Tauri sidecars (`bun run tauri:sidecars`)
- Build Windows NSIS/MSI installer (`bun run tauri:build`)
- Publish to **GitHub Releases** (official release, not prerelease)

### Manual: Canary pre-release
- Workflow dispatch → channel: `canary`
- Builds installer → publishes as **prerelease** tagged `canary-<run_number>`

## Commands Reference

| Command | Description |
|---------|-------------|
| `bun run sync:canary` | Validate (typecheck + test + test:node) and push current branch to `canary` on GitHub + `local-audit` |
| `bun run promote:stable` | Promote `canary` → `main` with verification, merge `--no-ff`, push `main`, return to `canary` |
| `bun run promote:stable --tag` | Same as above + create version/date tag |
| `bun run promote:stable --tag --message "..."` | Same + custom tag message |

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

| Remote | URL | Purpose |
|--------|-----|---------|
| `origin` | `https://github.com/vxnez/tiklive-multichat.git` | Primary GitHub remote |
| `local-audit` | `C:\Users\vaan.afk\Documents\LIVE\_audit\tiklive` | Local disk backup |

Both remotes receive all pushes from `sync:canary` and `promote:stable`.

## Testing a desktop build without releasing

From a checkout on Windows:
```sh
bun run tauri:sidecars   # compiles the server and native sidecars into src-tauri/binaries/
bun run tauri:build      # NSIS + MSI under src-tauri/target/release/bundle/
```

## Secrets required in GitHub repository settings

| Secret | Purpose |
|--------|---------|
| `TAURI_SIGNING_PRIVATE_KEY` | Code signing key for Tauri (optional, for signed installers) |
| `TAURI_SIGNING_KEY_PASSWORD` | Password for signing key |

## Troubleshooting

| Issue | Resolution |
|-------|------------|
| `sync:canary` fails validation | Fix failing tests/type errors, commit, retry |
| `promote:stable` fails — canary not clean | Commit or stash changes on `canary`, retry |
| `promote:stable` fails — validation fails on canary | Fix issues on `canary`, run `sync:canary`, retry |
| GitHub Actions build fails | Check Actions logs; usually missing sidecars or Rust compilation errors |
| Installer not appearing in Releases | Verify `build-installer` job ran; check artifact upload/download steps |