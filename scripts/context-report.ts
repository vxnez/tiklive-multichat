/**
 * Consolidates repository context into a single Markdown file meant to be
 * loaded into an LLM chat.
 *
 *   bun run context:report                    # writes dist/context/PROJECT_CONTEXT.md
 *   bun run context:report --out file.md      # custom output path
 *   bun run context:report --out -           # print to stdout
 *
 * Read-only: the only file it writes is the Markdown output. It never reads
 * values from .env files (only variable names), excludes dependencies,
 * artifacts, binaries and secrets, and redacts secret-looking assignments
 * from embedded content.
 */
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log("Uso: bun run context:report [--out <ruta|->]");
  console.log("  --out <ruta>  Archivo Markdown de salida (default: dist/context/PROJECT_CONTEXT.md)");
  console.log("  --out -       Imprime el reporte en stdout sin escribir archivo");
  process.exit(0);
}
const outIndex = args.indexOf("--out");
const outArg = outIndex >= 0 ? args[outIndex + 1] : undefined;
const toStdout = outArg === "-";
const outPath = resolve(root, outArg && !toStdout ? outArg : "dist/context/PROJECT_CONTEXT.md");

// ---------------------------------------------------------------------------
// Exclusion rules
// ---------------------------------------------------------------------------

/** Heavy, generated, vendored or sensitive directories. Never walked. */
const EXCLUDED_DIRS = new Set([
  "node_modules",
  ".git",
  "target",
  "dist",
  "build",
  ".repos",
  "coverage",
  ".vitest",
  ".swarm",
  ".swarm-worktrees",
  ".opencode",
  ".agents",
  ".release",
  "binaries",
  "browser-profile",
  "profile",
  "user-data-dir",
  "captures",
  "playwright-report",
  "test-results",
  "generated",
  ".turbo",
  ".next",
]);

/** Files whose contents must never enter the report. */
const isSensitiveFile = (relPath: string): boolean => {
  const name = relPath.split("/").pop() ?? "";
  if (name === ".env.example" || name === ".env.sample") return false; // names only
  if (/^\.env(\.|$)/i.test(name)) return true;
  if (/\.(pem|key|crt|p12|p8|pfx)$/i.test(name)) return true;
  if (/^(credentials?|secrets?).*\.(json|ya?ml|txt)$/i.test(name)) return true;
  if (/cookies?.*\.(json|txt)$/i.test(name)) return true;
  if (/\.(har|log)$/i.test(name)) return true;
  if (/\.(exe|dll|so|dylib|onnx|bin|mp3|wav|ogg|mp4|webm|mov|png|jpe?g|gif|ico|pdf|zip|gz|7z|woff2?|ttf|otf)$/i.test(name)) {
    return true;
  }
  return false;
};

// ---------------------------------------------------------------------------
// Filesystem walk (read-only)
// ---------------------------------------------------------------------------

type FileEntry = { path: string; size: number };

const files: Array<FileEntry> = [];
const sensitiveFiles: Array<string> = [];

const walk = (absDir: string, relDir: string): void => {
  let dirents;
  try {
    dirents = readdirSync(absDir, { withFileTypes: true });
  } catch {
    return;
  }
  dirents.sort((a, b) => a.name.localeCompare(b.name, "en"));
  for (const dirent of dirents) {
    if (dirent.isSymbolicLink()) continue;
    const rel = relDir ? `${relDir}/${dirent.name}` : dirent.name;
    if (dirent.isDirectory()) {
      if (EXCLUDED_DIRS.has(dirent.name)) continue;
      walk(join(absDir, dirent.name), rel);
    } else if (dirent.isFile()) {
      if (isSensitiveFile(rel)) {
        sensitiveFiles.push(rel);
        continue;
      }
      let size = 0;
      try {
        size = statSync(join(absDir, dirent.name)).size;
      } catch {
        continue;
      }
      files.push({ path: rel, size });
    }
  }
};

walk(root, "");

const fileSet = new Set(files.map((f) => f.path));

const MAX_READ_BYTES = 1_500_000;
const readText = (relPath: string): string | null => {
  const entry = files.find((f) => f.path === relPath);
  if (!entry || entry.size > MAX_READ_BYTES) return null;
  try {
    return readFileSync(join(root, relPath), "utf8");
  } catch {
    return null;
  }
};

const readJson = (relPath: string): Record<string, unknown> | null => {
  const text = readText(relPath);
  if (!text) return null;
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
};

// ---------------------------------------------------------------------------
// Secret redaction
// ---------------------------------------------------------------------------

const TYPE_LIKE = /^(string|number|boolean|unknown|any|void|null|undefined|never|object|z\.|Schema\.|process\.env)/i;

const REDACTION_RULES: ReadonlyArray<{ re: RegExp; replace: (...args: Array<string>) => string }> = [
  {
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: () => "[REDACTED PRIVATE KEY]",
  },
  {
    re: /\b((?:[A-Za-z0-9_]*(?:API[_-]?KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|COOKIE|SESSION[_-]?ID|TTWID|CLIENT[_-]?SECRET|PRIVATE[_-]?KEY))[A-Za-z0-9_]*\s*[:=]\s*)(["']?)([^\s"'`,;]{6,})\2/gi,
    replace: (match, key: string, quote: string, value: string) =>
      TYPE_LIKE.test(value) ? match : `${key}${quote}[REDACTED]${quote}`,
  },
  {
    re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replace: () => "[REDACTED JWT]",
  },
  {
    re: /\b(?:sk|pk|ghp|gho|ghs|github_pat|xox[baprs]|AKIA)[-_A-Za-z0-9]{16,}\b/g,
    replace: () => "[REDACTED TOKEN]",
  },
  {
    re: /(https?:\/\/)[^/\s:@]+:[^/\s@]+@/g,
    replace: (_match, scheme: string) => `${scheme}[REDACTED]@`,
  },
];

const redactSecrets = (text: string): { text: string; count: number } => {
  let count = 0;
  let result = text;
  for (const rule of REDACTION_RULES) {
    result = result.replace(rule.re, (...matchArgs: Array<unknown>) => {
      const groups = matchArgs.slice(0, -2) as Array<string>;
      const replacement = rule.replace(...groups);
      if (replacement !== groups[0]) count++;
      return replacement;
    });
  }
  return { text: result, count };
};

// ---------------------------------------------------------------------------
// Tree rendering
// ---------------------------------------------------------------------------

type TreeNode = { dirs: Map<string, TreeNode>; files: Set<string> };
const emptyNode = (): TreeNode => ({ dirs: new Map(), files: new Set() });

const insertPath = (node: TreeNode, path: string): void => {
  const parts = path.split("/");
  let cursor = node;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i]!;
    let next = cursor.dirs.get(part);
    if (!next) {
      next = emptyNode();
      cursor.dirs.set(part, next);
    }
    cursor = next;
  }
  cursor.files.add(parts[parts.length - 1]!);
};

const MAX_TREE_LINES = 2600;
const renderTree = (
  node: TreeNode,
  prefix: string,
  state: { lines: Array<string>; truncated: boolean },
): void => {
  if (state.truncated) return;
  const dirs = [...node.dirs.keys()].sort((a, b) => a.localeCompare(b, "en"));
  const fileNames = [...node.files].sort((a, b) => a.localeCompare(b, "en"));
  const items = [
    ...dirs.map((name) => ({ name, dir: true })),
    ...fileNames.map((name) => ({ name, dir: false })),
  ];
  for (let i = 0; i < items.length; i++) {
    if (state.lines.length >= MAX_TREE_LINES) {
      state.truncated = true;
      return;
    }
    const item = items[i]!;
    const last = i === items.length - 1;
    state.lines.push(`${prefix}${last ? "└─ " : "├─ "}${item.name}${item.dir ? "/" : ""}`);
    if (item.dir) renderTree(node.dirs.get(item.name)!, `${prefix}${last ? "   " : "│  "}`, state);
  }
};

const treeRoot = emptyNode();
for (const file of files) insertPath(treeRoot, file.path);
const treeState = { lines: [] as Array<string>, truncated: false };
renderTree(treeRoot, "", treeState);

// ---------------------------------------------------------------------------
// Manifests, workspaces and stack
// ---------------------------------------------------------------------------

const rootPkg = readJson("package.json");
const rootName = typeof rootPkg?.["name"] === "string" ? (rootPkg["name"] as string) : "repo";
const rootWorkspaces = rootPkg?.["workspaces"] as Record<string, unknown> | undefined;
const catalog = (rootWorkspaces?.["catalog"] ?? {}) as Record<string, unknown>;

type WorkspaceInfo = {
  dir: string;
  name: string;
  version: string;
  description: string;
  isPrivate: boolean;
  entryPoints: Array<string>;
  dependencies: Array<string>;
};

const parseWorkspace = (manifestPath: string): WorkspaceInfo | null => {
  const pkg = readJson(manifestPath);
  if (!pkg || typeof pkg["name"] !== "string") return null;
  const dir = manifestPath === "package.json" ? "." : manifestPath.slice(0, -"/package.json".length);
  const entryPoints: Array<string> = [];
  const collect = (value: unknown): void => {
    if (typeof value === "string") {
      if (/\.(ts|tsx)$/.test(value)) entryPoints.push(value);
    } else if (value && typeof value === "object") {
      for (const nested of Object.values(value as Record<string, unknown>)) collect(nested);
    }
  };
  collect(pkg["exports"]);
  const bin = pkg["bin"];
  if (typeof bin === "string") entryPoints.push(bin);
  else if (bin && typeof bin === "object") {
    for (const value of Object.values(bin as Record<string, unknown>)) {
      if (typeof value === "string") entryPoints.push(value);
    }
  }
  const deps = new Set<string>();
  for (const key of ["dependencies", "peerDependencies"]) {
    const value = pkg[key];
    if (value && typeof value === "object") for (const name of Object.keys(value)) deps.add(name);
  }
  return {
    dir,
    name: pkg["name"],
    version: typeof pkg["version"] === "string" ? pkg["version"] : "0.0.0",
    description: typeof pkg["description"] === "string" ? pkg["description"] : "",
    isPrivate: pkg["private"] === true,
    entryPoints: [...new Set(entryPoints)].map((p) => join(dir, p).replace(/\\/g, "/")).sort(),
    dependencies: [...deps].sort(),
  };
};

const workspaces = files
  .filter((f) => f.path.endsWith("package.json"))
  .map((f) => parseWorkspace(f.path))
  .filter((w): w is WorkspaceInfo => w !== null && w.dir !== ".")
  .sort((a, b) => a.dir.localeCompare(b.dir, "en"));

const cargoText = readText("Cargo.toml") ?? "";
const membersMatch = /members\s*=\s*\[([^\]]*)\]/s.exec(cargoText);
const rustMembers = membersMatch
  ? [...membersMatch[1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]!)
  : [];
const rustVersion = /\[workspace\.package\][\s\S]*?version\s*=\s*"([^"]+)"/.exec(cargoText)?.[1] ?? "n/d";
const rustEdition = /\[workspace\.package\][\s\S]*?edition\s*=\s*"([^"]+)"/.exec(cargoText)?.[1] ?? "n/d";

const readmeText = readText("README.md") ?? "";
const summarizeReadme = (text: string): string => {
  const paragraphs: Array<string> = [];
  let buffer: Array<string> = [];
  const flush = (): void => {
    const paragraph = buffer.join(" ").trim();
    if (paragraph) paragraphs.push(paragraph);
    buffer = [];
  };
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      flush();
      continue;
    }
    if (/^(#{1,6}\s|>\s?|[-*+]\s|\||<)/.test(trimmed)) {
      flush();
      continue;
    }
    buffer.push(trimmed);
  }
  flush();
  const first = paragraphs.find((p) => p.length > 40) ?? paragraphs[0] ?? "";
  if (first.length <= 700) return first;
  const cut = first.slice(0, 700);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > 420 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
};

// ---------------------------------------------------------------------------
// Embedded files
// ---------------------------------------------------------------------------

const MANIFEST_BASENAMES = new Set([
  "package.json",
  "Cargo.toml",
  "tsconfig.json",
  "tsconfig.base.json",
  "vite.config.ts",
  "bunfig.toml",
  "tauri.conf.json",
]);
const KEY_DOCS = [
  "README.md",
  "AGENTS.md",
  "CONTRIBUTING.md",
  "docs/README.md",
  "docs/ARCHITECTURE.md",
  "docs/MULTICHAT_ARCHITECTURE.md",
  "docs/PROTOCOL.md",
  ".gitignore",
];

const embedCandidates = [
  ...files
    .filter((f) => MANIFEST_BASENAMES.has(basename(f.path)))
    .map((f) => f.path),
  ...KEY_DOCS.filter((p) => fileSet.has(p)),
];
const embedPaths = [...new Set(embedCandidates)].sort((a, b) => {
  const order = (p: string): number => {
    if (p === "package.json") return 0;
    if (!p.includes("/")) return 1;
    return 2;
  };
  return order(a) - order(b) || a.localeCompare(b, "en");
});

const MAX_EMBED_FILE = 12_000;
const MAX_EMBED_TOTAL = 180_000;
let embedBudget = MAX_EMBED_TOTAL;
let redactionCount = 0;
const truncatedFiles: Array<string> = [];
const embeddedBlocks: Array<string> = [];

const fenceFor = (path: string): string => {
  const ext = extname(path);
  if (ext === ".json") return "json";
  if (ext === ".toml") return "toml";
  if (ext === ".ts") return "ts";
  if (ext === ".md") return "md";
  if (ext === ".yml" || ext === ".yaml") return "yaml";
  return "text";
};

for (const path of embedPaths) {
  const raw = readText(path);
  if (raw === null) continue;
  const allowed = Math.min(MAX_EMBED_FILE, embedBudget);
  if (allowed <= 0) break;
  let content = raw;
  if (content.length > allowed) {
    content = `${content.slice(0, allowed)}\n\n… (contenido truncado)`;
    truncatedFiles.push(path);
  }
  embedBudget -= Math.min(raw.length, allowed);
  const redacted = redactSecrets(content);
  redactionCount += redacted.count;
  embeddedBlocks.push(`#### \`${path}\`\n\n\`\`\`${fenceFor(path)}\n${redacted.text.replace(/\s+$/, "")}\n\`\`\``);
}

// ---------------------------------------------------------------------------
// Environment variable names (never values)
// ---------------------------------------------------------------------------

const ENV_NAME_RE = /\b(?:process\.env|Bun\.env|import\.meta\.env)\.([A-Z][A-Z0-9_]*)/g;
const envNames = new Map<string, Set<string>>();
const addEnvName = (name: string, origin: string): void => {
  let origins = envNames.get(name);
  if (!origins) {
    origins = new Set();
    envNames.set(name, origins);
  }
  origins.add(origin);
};

const originOf = (path: string): string => {
  const parts = path.split("/");
  return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0]!;
};

for (const file of files) {
  if (!/\.(ts|tsx|js|mjs|cjs)$/.test(file.path)) continue;
  if (!/^(packages|apps|examples|scripts)\//.test(file.path)) continue;
  if (file.size > 600_000) continue;
  const text = readText(file.path);
  if (!text) continue;
  for (const match of text.matchAll(ENV_NAME_RE)) addEnvName(match[1]!, originOf(file.path));
}

const envExample = files.find((f) => /(^|\/)\.env\.(example|sample)$/.test(f.path));
if (envExample) {
  const text = readText(envExample.path) ?? "";
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (match) addEnvName(match[1]!, envExample.path);
  }
}

const sortedEnvNames = [...envNames.entries()].sort((a, b) => a[0].localeCompare(b[0], "en"));

// ---------------------------------------------------------------------------
// Source inventory
// ---------------------------------------------------------------------------

const sourceFilesFor = (dir: string): Array<string> => {
  const prefixes = [`${dir}/src/`, `${dir}/src-tauri/src/`];
  return files
    .filter((f) => prefixes.some((p) => f.path.startsWith(p)) && /\.(ts|tsx|rs)$/.test(f.path))
    .map((f) => f.path)
    .sort((a, b) => a.localeCompare(b, "en"));
};

const MAX_SOURCE_FILES = 220;

// ---------------------------------------------------------------------------
// Markdown assembly
// ---------------------------------------------------------------------------

const out: Array<string> = [];
const push = (...lines: Array<string>): void => {
  out.push(...lines);
};

push(
  `# Contexto consolidado del proyecto`,
  ``,
  `> Generado automáticamente por \`bun run context:report\` el ${new Date().toISOString()}.`,
  `> Solo lectura: no modifica el repositorio. No contiene valores de variables de entorno, tokens ni credenciales.`,
  ``,
);

// 1. Project summary
push(`## 1. Resumen del proyecto`, ``);
push(
  `**${rootName}** es un monorepo ${workspaces.some((w) => !w.isPrivate) ? "con paquetes publicados" : "privado"} con ${workspaces.length} workspaces JavaScript/TypeScript y ${rustMembers.length} miembros Rust.`,
  ``,
);
const readmeSummary = summarizeReadme(readmeText);
if (readmeSummary) push(readmeSummary, ``);
push(
  `- Paquete principal del servidor: \`tiklive\` (\`packages/server\`).`,
  `- Shell de escritorio: \`apps/tauri-desktop\` (Tauri v2, Rust).`,
  `- Acelerador nativo opcional: \`crates/tiklive-native\` (Piper TTS + ZIP).`,
  `- Overlays sin build: \`examples/overlays\`.`,
  ``,
);

// 2. Stack and versions
push(`## 2. Stack y versiones`, ``);
push(
  `| Elemento | Versión / valor | Origen |`,
  `| --- | --- | --- |`,
  `| Runtime principal | Bun \`${(rootPkg?.["engines"] as Record<string, unknown> | undefined)?.["bun"] ?? "n/d"}\` | \`package.json\` |`,
  `| Gestor de paquetes | \`${rootPkg?.["packageManager"] ?? "n/d"}\` | \`package.json\` |`,
  `| Language JS/TS | TypeScript \`${catalog["typescript"] ?? "n/d"}\` | catálogo del workspace |`,
  `| Motor de efectos | Effect \`${catalog["effect"] ?? "n/d"}\` | catálogo del workspace |`,
  `| Plataforma Bun | \`@effect/platform-bun\` \`${catalog["@effect/platform-bun"] ?? "n/d"}\` | catálogo del workspace |`,
  `| Plataforma Node | \`@effect/platform-node\` \`${catalog["@effect/platform-node"] ?? "n/d"}\` | catálogo del workspace |`,
  `| Test runner | \`@effect/vitest\` \`${catalog["@effect/vitest"] ?? "n/d"}\` + \`vite-plus\` \`${catalog["vite-plus"] ?? "n/d"}\` | catálogo del workspace |`,
  `| Tipos Node/Bun | \`@types/node\` \`${catalog["@types/node"] ?? "n/d"}\`, \`@types/bun\` \`${catalog["@types/bun"] ?? "n/d"}\` | catálogo del workspace |`,
  `| Workspace Rust | versión \`${rustVersion}\`, edición \`${rustEdition}\` | \`Cargo.toml\` |`,
  `| Escritorio | Tauri v2 (Rust) | \`apps/tauri-desktop\` |`,
  ``,
);
if (Object.keys(catalog).length) {
  push(`### Catálogo de dependencias`, ``, `| Paquete | Versión |`, `| --- | --- |`);
  for (const [name, version] of Object.entries(catalog).sort((a, b) => a[0].localeCompare(b[0], "en"))) {
    push(`| \`${name}\` | \`${typeof version === "string" ? version : "n/d"}\` |`);
  }
  push(``);
}
if (rustMembers.length) {
  push(`### Workspace Rust`, ``, ...rustMembers.map((m) => `- \`${m}\``), ``);
}

// 3. File tree
push(`## 3. Árbol de archivos relevantes`, ``);
push(
  `Excluye \`node_modules\`, \`.git\`, \`target\`, \`dist\`, \`build\`, \`.repos\`, artefactos, binarios y archivos sensibles.`,
  ``,
  "```text",
  `${basename(root)}/`,
  ...treeState.lines,
  ...(treeState.truncated ? ["… (árbol truncado)"] : []),
  "```",
  ``,
);

// 4. Key modules and files
push(`## 4. Módulos/archivos clave`, ``);
push(`### Workspaces`, ``, `| Ruta | Paquete | Versión | Privado | Descripción |`, `| --- | --- | --- | --- | --- |`);
for (const ws of workspaces) {
  push(
    `| \`${ws.dir}\` | \`${ws.name}\` | \`${ws.version}\` | ${ws.isPrivate ? "sí" : "no"} | ${ws.description.replace(/\|/g, "\\|") || "—"} |`,
  );
}
push(``);

const entryPoints = [...new Set(workspaces.flatMap((w) => w.entryPoints))].filter((p) => fileSet.has(p));
const knownEntryPoints = [
  "packages/server/src/bin.ts",
  "packages/server/src/standalone.ts",
  "packages/client/src/index.ts",
  "apps/tauri-desktop/src-tauri/src/main.rs",
  "apps/tauri-desktop/src-tauri/src/lib.rs",
  "examples/overlays/index.html",
].filter((p) => fileSet.has(p));
const allEntryPoints = [...new Set([...entryPoints, ...knownEntryPoints])].sort((a, b) =>
  a.localeCompare(b, "en"),
);
if (allEntryPoints.length) {
  push(`### Puntos de entrada`, ``);
  for (const entry of allEntryPoints) push(`- \`${entry}\``);
  push(``);
}

push(`### Inventario de fuentes`, ``);
for (const ws of workspaces) {
  const sourceFiles = sourceFilesFor(ws.dir);
  if (!sourceFiles.length) continue;
  const shown = sourceFiles.slice(0, MAX_SOURCE_FILES);
  push(
    `#### \`${ws.dir}\` (${sourceFiles.length} archivos .ts/.tsx/.rs)`,
    ``,
    "```text",
    ...shown,
    ...(sourceFiles.length > shown.length ? [`… (+${sourceFiles.length - shown.length} archivos)`] : []),
    "```",
    ``,
  );
}

push(`### Manifiestos y documentos clave (contenido)`, ``);
push(...(embeddedBlocks.length ? embeddedBlocks : ["_No se encontraron manifiestos legibles._"]), ``);

// 5. Configuration and env var names
push(`## 5. Configuración y variables de entorno (solo nombres)`, ``);
push(
  `- Archivos \`.env*\` detectados (valores **nunca** leídos para el reporte): ${
    sensitiveFiles.filter((p) => /(^|\/)\.env/.test(p)).length
      ? sensitiveFiles
          .filter((p) => /(^|\/)\.env/.test(p))
          .map((p) => `\`${p}\``)
          .join(", ")
      : "ninguno"
  }.`,
  `- Configuración embebida arriba: \`tsconfig.base.json\`, \`vite.config.ts\`, \`bunfig.toml\`, \`Cargo.toml\` y los \`package.json\` de cada workspace.`,
  ``,
);
if (sortedEnvNames.length) {
  push(`| Variable | Origen(es) |`, `| --- | --- |`);
  for (const [name, origins] of sortedEnvNames) {
    const shownOrigins = [...origins].slice(0, 3).map((o) => `\`${o}\``);
    if (origins.size > 3) shownOrigins.push(`+${origins.size - 3}`);
    push(`| \`${name}\` | ${shownOrigins.join(", ")} |`);
  }
  push(``);
} else {
  push(`_No se encontraron variables de entorno referenciadas en el código._`, ``);
}

// 6. Status and technical risks
push(`## 6. Estado/riesgos técnicos`, ``);
push(
  `- Workspaces JS/TS detectados: ${workspaces.length}; miembros del workspace Rust: ${rustMembers.length}.`,
  `- Archivos excluidos (binarios/secretos): ${sensitiveFiles.length}${
    sensitiveFiles.length
      ? ` (${sensitiveFiles.slice(0, 20).map((p) => `\`${p}\``).join(", ")}${sensitiveFiles.length > 20 ? ", …" : ""})`
      : ""
  }.`,
  `- Redacciones de secretos aplicadas al contenido embebido: ${redactionCount}.`,
  `- Archivos truncados por tamaño: ${truncatedFiles.length}${
    truncatedFiles.length ? ` (${truncatedFiles.map((p) => `\`${p}\``).join(", ")})` : ""
  }.`,
  `- Directorios excluidos por diseño: ${[...EXCLUDED_DIRS].map((d) => `\`${d}\``).join(", ")}.`,
  `- Código de referencia en \`.repos/\` no se incluye (repositorios de terceros, algunos AGPL): no copiar de ahí.`,
  `- Este reporte no sustituye pruebas: no ejecuta builds ni tests, solo lee archivos.`,
  `- Si falta una variable de entorno, consúltala en el entorno real; este archivo solo lista nombres.`,
  ``,
);

// 7. Repository rules
push(`## 7. Reglas/restricciones del repo`, ``);
push(
  `- **Gestor único:** Bun (\`bun\`), no npm, pnpm ni yarn.`,
  `- **Sin servicios externos de firma, sin login de TikTok y sin navegador headless.** El conector usa solo HTTPS a tiktok.com con cookie anónima \`ttwid\`.`,
  `- **Solo lectura sobre TikTok:** el proyecto observa streams; no envía acciones a TikTok.`,
  `- **Dirección de dependencias estricta:** \`contracts\` ← \`core\` ← \`server\` ← \`tauri-desktop\`. \`core\` nunca importa de \`server\`; \`client\` nunca importa Effect.`,
  `- **Cambios de protocolo en un mismo commit:** \`packages/contracts\`, \`docs/PROTOCOL.md\`, \`packages/client\` si aplica y \`PROTOCOL_VERSION\` si es breaking.`,
  `- **Secretos:** \`.env*\`, claves, cookies y credenciales nunca se commitean ni se incluyen en este reporte.`,
  `- **Pruebas en ambos runtimes** al tocar core/server/contracts: \`bun run test\` y \`bun run test:node\`.`,
  `- **Generador aislado:** este script solo escribe el Markdown de salida (por defecto bajo \`dist/\`, ignorado por Git) y no altera lógica de negocio, rutas ni dependencias.`,
  ``,
);

const markdown = `${out.join("\n")}\n`;

if (toStdout) {
  process.stdout.write(markdown);
} else {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, markdown, "utf8");
  console.log(`Reporte generado: ${relative(root, outPath)} (${markdown.length} caracteres)`);
}
