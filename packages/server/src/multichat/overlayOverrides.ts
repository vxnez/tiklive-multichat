/**
 * User customizations of the factory overlays (chat, alerts, goal, leaderboard, poll, wheel).
 *
 * Edited sources live under `<dataDir>/custom-overlays/<name>/` as three files
 * (`template.html`, `style.css`, `script.js`) and never touch the bundled assets in
 * `examples/overlays/`. The factory document is monolithic: one `<style>` block and one
 * `<script type="module">` block. `parseSource` extracts them and leaves token markers in
 * the template; `assembleSource` puts the user's CSS/JS back into those markers (or, if a
 * marker was deleted, appends the block before `</body>`), so the saved overlay keeps the
 * `/tiklive.js` connection script working.
 */
import * as Effect from "effect/Effect";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** The only overlays the editor may touch. Whitelist, so paths can never traverse. */
export const OVERLAY_NAMES = ["chat", "alerts", "goal", "leaderboard", "poll", "wheel"] as const;
export type OverlayName = (typeof OVERLAY_NAMES)[number];

export const isOverlayName = (value: string): value is OverlayName =>
  (OVERLAY_NAMES as readonly string[]).includes(value);

/** The customizable overlay for a URL path, or undefined. Only `/overlays/<name>.html`. */
export const overlayNameForPath = (pathname: string): OverlayName | undefined => {
  const match = /^\/overlays\/([a-z]+)\.html$/.exec(pathname);
  return match?.[1] !== undefined && isOverlayName(match[1]) ? match[1] : undefined;
};

export interface OverlaySource {
  readonly html: string;
  readonly css: string;
  readonly js: string;
}

const CSS_TOKEN = "/*__TIKLIVE_CSS__*/";
const JS_TOKEN = "//__TIKLIVE_JS__";
const STYLE_RE = /(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/i;
const MODULE_SCRIPT_RE = /(<script\b[^>]*\stype\s*=\s*["']module["'][^>]*>)([\s\S]*?)(<\/script\s*>)/i;

const readText = (path: string) =>
  readFile(path, "utf8").catch(() => undefined);

/** Replaces a block's inner content with its injection marker. */
const replaceInner = (source: string, match: RegExpExecArray, token: string) =>
  source.slice(0, match.index) +
  (match[1] ?? "") +
  `\n      ${token}\n    ` +
  (match[3] ?? "") +
  source.slice(match.index + match[0].length);

/**
 * Splits a factory document into editable parts. The first inline `<style>` becomes `css`,
 * the first inline `type="module"` script becomes `js`; `html` keeps the whole structure
 * with the two markers where those blocks were.
 */
export const parseSource = (source: string): OverlaySource => {
  let html = source;
  let css = "";
  let js = "";
  const style = STYLE_RE.exec(html);
  if (style) {
    css = (style[2] ?? "").trim();
    html = replaceInner(html, style, CSS_TOKEN);
  }
  const script = MODULE_SCRIPT_RE.exec(html);
  if (script) {
    js = (script[2] ?? "").trim();
    html = replaceInner(html, script, JS_TOKEN);
  }
  return { html, css, js };
};

/** Inserts a block just before `</body>` (or `</html>`), keeping the document valid. */
const injectBeforeBodyEnd = (html: string, block: string) => {
  const body = /<\/body\s*>/i.exec(html);
  if (body) return `${html.slice(0, body.index)}${block}\n    ${html.slice(body.index)}`;
  const doc = /<\/html\s*>/i.exec(html);
  if (doc) return `${html.slice(0, doc.index)}${block}\n  ${html.slice(doc.index)}`;
  return `${html}\n${block}\n`;
};

const putBlock = (html: string, token: string, content: string, block: (body: string) => string) => {
  if (html.includes(token)) return html.split(token).join(content);
  return content.trim() === "" ? html : injectBeforeBodyEnd(html, block(content));
};

/** Rebuilds a servable document from the editable parts. Always includes the JS block
 * (with the marker's own script element) when the user provided one, so events keep flowing. */
export const assembleSource = (source: OverlaySource): string => {
  const withCss = putBlock(source.html, CSS_TOKEN, source.css, (css) => `<style>\n${css}\n</style>`);
  return putBlock(withCss, JS_TOKEN, source.js, (js) => `<script type="module">\n${js}\n</script>`);
};

const overlayDir = (dataDir: string, name: OverlayName) => join(dataDir, "custom-overlays", name);

/** The user's saved source, or undefined when the overlay is uncustomized or unreadable. */
export const readOverride = (dataDir: string, name: OverlayName): Effect.Effect<OverlaySource | undefined> =>
  Effect.promise(async () => {
    const dir = overlayDir(dataDir, name);
    const template = await readText(join(dir, "template.html"));
    if (template === undefined) return undefined;
    const css = (await readText(join(dir, "style.css"))) ?? "";
    const js = (await readText(join(dir, "script.js"))) ?? "";
    return { html: template, css, js };
  });

/** Persists the three parts atomically (temp + rename), like the settings store. */
export const writeOverride = (
  dataDir: string,
  name: OverlayName,
  source: OverlaySource,
): Effect.Effect<void, Error> =>
  Effect.tryPromise({
    try: async () => {
      const dir = overlayDir(dataDir, name);
      await mkdir(dir, { recursive: true });
      const writeAtomic = async (file: string, content: string) => {
        const target = join(dir, file);
        const temp = `${target}.${process.pid}.tmp`;
        await writeFile(temp, content, "utf8");
        await rename(temp, target);
      };
      await writeAtomic("template.html", source.html);
      await writeAtomic("style.css", source.css);
      await writeAtomic("script.js", source.js);
    },
    catch: (cause) => new Error(`Could not save the overlay: ${String(cause)}`),
  });

/** Removes the customization so the factory overlay is served again. Idempotent. */
export const clearOverride = (dataDir: string, name: OverlayName): Effect.Effect<void, Error> =>
  Effect.tryPromise({
    try: () => rm(overlayDir(dataDir, name), { recursive: true, force: true }),
    catch: (cause) => new Error(`Could not restore the overlay: ${String(cause)}`),
  });

/**
 * The factory source: the file under `staticRoot` first (dev and desktop), then the
 * in-memory `assets` map (packaged fallback), or undefined when neither has it.
 */
export const readFactorySource = (
  staticRoot: string | undefined,
  assets: ReadonlyMap<string, Uint8Array> | undefined,
  name: OverlayName,
): Effect.Effect<string | undefined> =>
  Effect.promise(async () => {
    if (staticRoot) {
      const file = await readText(join(staticRoot, "overlays", `${name}.html`));
      if (file !== undefined) return file;
    }
    const bundled = assets?.get(`/overlays/${name}.html`);
    return bundled === undefined ? undefined : new TextDecoder().decode(bundled);
  });
