#!/usr/bin/env bun
/**
 * Release Channel Management Script
 *
 * Manages the dual-channel workflow between `canary` (Development) and `main` (Stable).
 * Publishing Windows installers (NSIS .exe / MSI .msi) to GitHub Releases is OPTIONAL and
 * only runs when `--release` is passed explicitly. Code always syncs; binaries never enter Git.
 *
 * Usage:
 *   bun scripts/release-channel.ts sync:canary
 *   bun scripts/release-channel.ts sync:canary --release
 *   bun scripts/release-channel.ts promote:stable [--tag] [--message "release notes"]
 *   bun scripts/release-channel.ts promote:stable --tag --release
 */

import { parseArgs } from "node:util";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..");
const REMOTE_GITHUB = "origin";
const REMOTE_LOCAL = "local-audit";
const BRANCH_CANARY = "canary";
const BRANCH_MAIN = "main";
const BUN_PATH = process.execPath;

/** Directories where `tauri build` may write the bundled Windows installers (workspace root shares `target/`). */
const BUNDLE_DIRS = [
  join(REPO_ROOT, "apps", "tauri-desktop", "src-tauri", "target", "release", "bundle"),
  join(REPO_ROOT, "target", "release", "bundle"),
];
/** GitHub repo (owner/name) used for `gh release create --repo`, derived from the origin remote. */
const GITHUB_REPO = "vxnez/tiklive-multichat";

/** Run a bun script from package.json */
async function runBunScript(script: string): Promise<void> {
  console.log(`  ▸ bun run ${script}`);
  const proc = Bun.spawnSync([BUN_PATH, "run", script], {
    cwd: REPO_ROOT,
    stdout: "inherit",
    stderr: "inherit",
    stdin: "inherit",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`Bun script failed (exit ${proc.exitCode}): bun run ${script}`);
  }
}

/** Run a git command with $ (shell, interactive output for push/merge) */
async function runGit(...args: string[]): Promise<string> {
  const cmd = ["git", ...args];
  const proc = Bun.spawnSync(cmd, {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    const stderr = proc.stderr.toString();
    throw new Error(`git failed (exit ${proc.exitCode}): ${cmd.join(" ")}\n${stderr}`);
  }
  return proc.stdout.toString().trim();
}

/** Run a git command with visible output (for merge, push) */
async function runGitVisible(...args: string[]): Promise<void> {
  const cmd = ["git", ...args];
  const proc = Bun.spawnSync(cmd, {
    cwd: REPO_ROOT,
    stdout: "inherit",
    stderr: "inherit",
    stdin: "inherit",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git failed (exit ${proc.exitCode}): ${cmd.join(" ")}`);
  }
}

async function getCurrentBranch(): Promise<string> {
  return runGit("branch", "--show-current");
}

async function hasUncommittedChanges(): Promise<boolean> {
  const status = await runGit("status", "--porcelain");
  return status.length > 0;
}

async function runValidation(): Promise<void> {
  console.log("🔍 Running validation (typecheck + test + test:node)...");
  await runBunScript("typecheck");
  await runBunScript("test");
  await runBunScript("test:node");
  console.log("✅ All validations passed");
}

async function pushToRemotes(branch: string, tags = false): Promise<void> {
  const remotes = [REMOTE_GITHUB, REMOTE_LOCAL];
  for (const remote of remotes) {
    console.log(`📤 Pushing ${branch} to ${remote}...`);
    const args = ["push", remote, branch];
    if (tags) args.push("--tags");
    try {
      await runGitVisible(...args);
    } catch (e) {
      console.warn(`⚠️  Push to ${remote} failed: ${e instanceof Error ? e.message : e}`);
      console.warn(`   (If the remote doesn't exist yet, run: git push -u ${remote} ${branch})`);
    }
  }
}

function getPackageVersion(): string {
  const pkgPath = join(REPO_ROOT, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
  return pkg.version ?? "0.0.0";
}

/** `YYYYMMDD-HHmm` in local time, used for canary release tags. */
function timestampTag(): string {
  const d = new Date();
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

/**
 * Spawn `gh` defensively. Returns null when the binary is not present (ENOENT)
 * so callers can degrade gracefully instead of crashing the release flow.
 */
function tryGh(args: string[], capture = false): { exitCode: number; stdout: string } | null {
  try {
    const proc = Bun.spawnSync(["gh", ...args], {
      cwd: REPO_ROOT,
      stdout: capture ? "pipe" : "inherit",
      stderr: capture ? "pipe" : "inherit",
    });
    return { exitCode: proc.exitCode, stdout: capture ? proc.stdout.toString() : "" };
  } catch {
    return null;
  }
}

type GhStatus = { readonly ok: boolean; readonly reason: "missing" | "unauthenticated" | null };

/** Verify the GitHub CLI is installed and authenticated. Never throws. */
function ghStatus(): GhStatus {
  const version = tryGh(["--version"], true);
  if (!version || version.exitCode !== 0) return { ok: false, reason: "missing" };
  const auth = tryGh(["auth", "status"], true);
  if (!auth || auth.exitCode !== 0) return { ok: false, reason: "unauthenticated" };
  return { ok: true, reason: null };
}

/** Locate the built NSIS setup exe and MSI installer under the Tauri bundle dirs. */
function findInstallers(): string[] {
  const found: string[] = [];
  for (const bundleDir of BUNDLE_DIRS) {
    const nsisDir = join(bundleDir, "nsis");
    const msiDir = join(bundleDir, "msi");
    if (existsSync(nsisDir)) {
      for (const file of readdirSync(nsisDir)) {
        if (file.endsWith("-setup.exe")) found.push(join(nsisDir, file));
      }
    }
    if (existsSync(msiDir)) {
      for (const file of readdirSync(msiDir)) {
        if (file.endsWith(".msi")) found.push(join(msiDir, file));
      }
    }
  }
  return found;
}

/**
 * Builds the sidecars + Windows installer and publishes them to GitHub Releases.
 * The code sync has already happened when this runs, so a missing/`gh`-unauthenticated
 * environment only warns (it never breaks the local branch). Build failures DO throw
 * because that is a genuine error in the explicit release path.
 */
async function buildAndPublish(opts: {
  readonly prerelease: boolean;
  readonly tag: string;
  readonly target: string;
  readonly title: string;
  readonly notes: string;
}): Promise<void> {
  const gh = ghStatus();
  if (!gh.ok) {
    console.warn("⚠️  GitHub CLI no disponible: no se publicarán instaladores en GitHub Releases.");
    if (gh.reason === "missing") {
      console.warn(
        "   • gh no está instalado. Descárgalo: https://cli.github.com/ (o `winget install GitHub.cli`)",
      );
    } else {
      console.warn("   • gh no está autenticado. Ejecuta: gh auth login");
    }
    console.warn("   La sincronización de ramas NO se vio afectada. Puedes reintentar solo la publicación.");
    return;
  }

  console.log("🛠️  Building Tauri sidecars (bun run tauri:sidecars)...");
  await runBunScript("tauri:sidecars");

  console.log("📦 Building Windows installer (bun run tauri:build)...");
  await runBunScript("tauri:build");

  const installers = findInstallers();
  if (installers.length === 0) {
    throw new Error(
      `No se encontraron instaladores en ${BUNDLE_DIRS.join(" ni ")} (esperaba nsis/*-setup.exe y msi/*.msi). ` +
        "Revisa la salida de 'bun run tauri:build'.",
    );
  }
  console.log("🧾 Instaladores localizados:");
  for (const f of installers) console.log(`   • ${f}`);

  console.log(`🚀 gh release create ${opts.tag} (${opts.prerelease ? "prerelease" : "latest"})...`);
  const args = [
    "release",
    "create",
    opts.tag,
    ...installers,
    "--repo",
    GITHUB_REPO,
    "--target",
    opts.target,
    "--title",
    opts.title,
    "--notes",
    opts.notes,
    opts.prerelease ? "--prerelease" : "--latest",
  ];
  const res = tryGh(args);
  if (!res || res.exitCode !== 0) {
    throw new Error(
      `gh release create falló${res ? ` (exit ${res.exitCode})` : ""}. ` +
        "Revisa 'gh auth status' y que el tag aún no exista en GitHub.",
    );
  }
  console.log(`✅ Publicado en GitHub Releases: ${opts.tag}`);
}

async function syncCanary(release = false): Promise<void> {
  console.log("🔄 sync:canary — Validating and pushing to canary branch");

  await runValidation();

  const current = await getCurrentBranch();
  if (current !== BRANCH_CANARY) {
    console.log(`📥 Switching to ${BRANCH_CANARY}...`);
    await runGitVisible("checkout", BRANCH_CANARY);
  }

  await pushToRemotes(BRANCH_CANARY);

  if (release) {
    const tag = `canary-${timestampTag()}`;
    await buildAndPublish({
      prerelease: true,
      tag,
      target: BRANCH_CANARY,
      title: `Canary ${tag}`,
      notes: `Canary pre-release ${tag} (build automático desde rama \`${BRANCH_CANARY}\`).`,
    });
  }

  console.log("✅ sync:canary complete");
}

async function promoteStable(tag = false, message?: string, release = false): Promise<void> {
  console.log("🚀 promote:stable — Promoting canary to main (Stable)");

  // A GitHub release needs a tag, so --release implies --tag.
  if (release && !tag) {
    console.log("🏷️  --release activa el tagging automático para el Release Estable.");
    tag = true;
  }

  // Verify canary is clean
  console.log("🔍 Verifying canary branch is clean...");
  const current = await getCurrentBranch();
  if (current !== BRANCH_CANARY) {
    console.log(`📥 Switching to ${BRANCH_CANARY}...`);
    await runGitVisible("checkout", BRANCH_CANARY);
  }
  if (await hasUncommittedChanges()) {
    throw new Error("canary has uncommitted changes. Commit or stash them first.");
  }

  await runValidation();

  // Switch to main and merge
  console.log(`📥 Switching to ${BRANCH_MAIN}...`);
  await runGitVisible("checkout", BRANCH_MAIN);

  console.log(`🔀 Merging ${BRANCH_CANARY} into ${BRANCH_MAIN} (--no-ff)...`);
  await runGitVisible(
    "merge",
    "--no-ff",
    BRANCH_CANARY,
    "-m",
    `chore(release): promote ${BRANCH_CANARY} to ${BRANCH_MAIN} (Stable)`,
  );

  // Create tag if requested
  const version = getPackageVersion();
  const date = new Date().toISOString().split("T")[0];
  const tagName = `v${version}-${date}`;
  if (tag) {
    const tagMsg = message ?? `Release ${tagName}`;
    console.log(`🏷️  Creating tag ${tagName}...`);
    await runGit("tag", "-a", tagName, "-m", tagMsg);
    console.log(`✅ Tag ${tagName} created`);
  }

  await pushToRemotes(BRANCH_MAIN, tag);

  // Publish stable installers while still checked out on main.
  if (release) {
    await buildAndPublish({
      prerelease: false,
      tag: tagName,
      target: BRANCH_MAIN,
      title: `Stable ${tagName}`,
      notes: message ?? `Release Estable ${tagName}`,
    });
  }

  // Return to canary
  console.log(`🔄 Returning to ${BRANCH_CANARY} for continued development...`);
  await runGitVisible("checkout", BRANCH_CANARY);

  console.log("✅ promote:stable complete — main (Stable) updated, back on canary");
}

/** Accept both `sync:canary` and `sync-canary` spellings (and promote equivalents). */
function normalizeCommand(command: string): string {
  return command.replace(/^sync[-:]canary$/, "sync:canary").replace(/^promote[-:]stable$/, "promote:stable");
}

async function main() {
  const args = parseArgs({
    args: process.argv.slice(2),
    options: {
      tag: { type: "boolean", default: false },
      message: { type: "string" },
      release: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: true,
  });

  const rawCommand = args.positionals[0];
  const command = rawCommand ? normalizeCommand(rawCommand) : undefined;

  if (args.values.help || !command) {
    console.log(`
Release Channel Manager

Usage:
  bun run sync:canary                              Validate and push to canary + local-audit
  bun run release:canary                           Validate + push canary, then publish NSIS/MSI pre-release
  bun run promote:stable                           Promote canary -> main (Stable)
  bun run promote:stable --tag                     Promote and create version/date tag
  bun run promote:stable --tag --message "notes"   Promote with custom tag message
  bun run release:stable                           Promote + tag, then publish official NSIS/MSI release

Commands:
  sync:canary      - typecheck + test + test:node; pushes canary (GitHub + local-audit).
                     With --release: also builds installers and publishes a GitHub Pre-release (canary-YYYYMMDD-HHmm).
  promote:stable   - Verifies canary clean + green; merges --no-ff to main; tags if --tag; pushes main; returns to canary.
                     With --release: --tag is implied; builds installers and publishes an official GitHub Release (--latest).

Releasing installers requires the GitHub CLI: install it and run 'gh auth login'.
Without gh, the code sync still completes and publishing is skipped with a warning.`);
    process.exit(0);
  }

  try {
    switch (command) {
      case "sync:canary":
        await syncCanary(args.values.release);
        break;
      case "promote:stable":
        await promoteStable(args.values.tag, args.values.message, args.values.release);
        break;
      default:
        console.error(`Unknown command: ${rawCommand}`);
        process.exit(1);
    }
  } catch (error) {
    console.error(`❌ Error: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
}

main();
