#!/usr/bin/env bun
/**
 * Release Channel Management Script
 *
 * Manages the dual-channel workflow between `canary` (Development) and `main` (Stable).
 *
 * Usage:
 *   bun scripts/release-channel.ts sync:canary
 *   bun scripts/release-channel.ts promote:stable [--tag] [--message "release notes"]
 */

import { parseArgs } from "node:util";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..");
const REMOTE_GITHUB = "origin";
const REMOTE_LOCAL = "local-audit";
const BRANCH_CANARY = "canary";
const BRANCH_MAIN = "main";
const BUN_PATH = process.execPath;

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

async function syncCanary(): Promise<void> {
  console.log("🔄 sync:canary — Validating and pushing to canary branch");

  await runValidation();

  const current = await getCurrentBranch();
  if (current !== BRANCH_CANARY) {
    console.log(`📥 Switching to ${BRANCH_CANARY}...`);
    await runGitVisible("checkout", BRANCH_CANARY);
  }

  await pushToRemotes(BRANCH_CANARY);

  console.log("✅ sync:canary complete");
}

async function promoteStable(tag = false, message?: string): Promise<void> {
  console.log("🚀 promote:stable — Promoting canary to main (Stable)");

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
  if (tag) {
    const version = getPackageVersion();
    const date = new Date().toISOString().split("T")[0];
    const tagName = `v${version}-${date}`;
    const tagMsg = message ?? `Release ${tagName}`;
    console.log(`🏷️  Creating tag ${tagName}...`);
    await runGit("tag", "-a", tagName, "-m", tagMsg);
    console.log(`✅ Tag ${tagName} created`);
  }

  await pushToRemotes(BRANCH_MAIN, tag);

  // Return to canary
  console.log(`🔄 Returning to ${BRANCH_CANARY} for continued development...`);
  await runGitVisible("checkout", BRANCH_CANARY);

  console.log("✅ promote:stable complete — main (Stable) updated, back on canary");
}

async function main() {
  const args = parseArgs({
    args: process.argv.slice(2),
    options: {
      tag: { type: "boolean", default: false },
      message: { type: "string" },
      help: { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: true,
  });

  const command = args.positionals[0];

  if (args.values.help || !command) {
    console.log(`
Release Channel Manager

Usage:
  bun run sync:canary                              Validate and push to canary + local-audit
  bun run promote:stable                           Promote canary -> main (Stable)
  bun run promote:stable --tag                     Promote and create version/date tag
  bun run promote:stable --tag --message "notes"   Promote with custom tag message

Commands:
  sync:canary    - Runs typecheck, test, test:node; pushes to canary (GitHub + local-audit)
  promote:stable - Verifies canary clean + green; merges --no-ff to main; tags if --tag; pushes main; returns to canary
`);
    process.exit(0);
  }

  try {
    switch (command) {
      case "sync:canary":
        await syncCanary();
        break;
      case "promote:stable":
        await promoteStable(args.values.tag, args.values.message);
        break;
      default:
        console.error(`Unknown command: ${command}`);
        process.exit(1);
    }
  } catch (error) {
    console.error(`❌ Error: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
}

main();