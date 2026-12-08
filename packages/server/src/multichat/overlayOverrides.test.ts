/**
 * Unit tests for the overlay source parser/assembler used by the code editor.
 */
import { describe, expect, it } from "@effect/vitest";
import { assembleSource, isOverlayName, overlayNameForPath, parseSource } from "./overlayOverrides.ts";

const factory = [
  "<!doctype html>",
  "<html>",
  "  <head>",
  "    <style>",
  "      body { color: #fff; }",
  "    </style>",
  "  </head>",
  "  <body>",
  '    <div id="chat"></div>',
  '    <script type="module">',
  '      import { TikLive } from "/tiklive.js";',
  "    </script>",
  "  </body>",
  "</html>",
].join("\n");

describe("parseSource / assembleSource", () => {
  it("splits the first style and module script out of a factory document", () => {
    const parsed = parseSource(factory);
    expect(parsed.css).toBe("body { color: #fff; }");
    expect(parsed.js).toBe('import { TikLive } from "/tiklive.js";');
    expect(parsed.html).toContain("<div id=\"chat\"></div>");
    expect(parsed.html).not.toContain("color: #fff");
    expect(parsed.html).toContain("/*__TIKLIVE_CSS__*/");
    expect(parsed.html).toContain("//__TIKLIVE_JS__");
  });

  it("reassembles the original document from the parts", () => {
    const parsed = parseSource(factory);
    const served = assembleSource(parsed);
    expect(served).toContain("body { color: #fff; }");
    expect(served).toContain('import { TikLive } from "/tiklive.js";');
    expect(served).toContain("<style>");
    expect(served).toContain('<script type="module">');
    expect(served).not.toContain("__TIKLIVE_");
    // Structure outside the two blocks survives untouched.
    expect(served).toContain("<div id=\"chat\"></div>");
  });

  it("leaves documents without style/module blocks intact", () => {
    const plain = "<!doctype html><html><body><p>hi</p></body></html>";
    const parsed = parseSource(plain);
    expect(parsed.css).toBe("");
    expect(parsed.js).toBe("");
    expect(assembleSource(parsed)).toBe(plain);
  });

  it("appends blocks before </body> when the user deleted the markers", () => {
    const served = assembleSource({
      html: "<html><body><p>x</p></body></html>",
      css: "a { }",
      js: "b();",
    });
    expect(served).toContain("<style>\na { }\n</style>");
    expect(served).toContain("<script type=\"module\">\nb();\n</script>");
    expect(served.indexOf("<style>")).toBeLessThan(served.indexOf("</body>"));
  });

  it("skips empty css/js when there is no marker to fill", () => {
    const html = "<html><body></body></html>";
    expect(assembleSource({ html, css: "", js: "   " })).toBe(html);
  });

  it("keeps the import line working through a round trip with edited css", () => {
    const parsed = parseSource(factory);
    const edited = { ...parsed, css: parsed.css.replace("#fff", "#0f0") };
    const served = assembleSource(edited);
    expect(served).toContain("color: #0f0");
    expect(served).toContain('import { TikLive } from "/tiklive.js";');
  });
});

describe("name whitelist", () => {
  it("accepts only the six customizable overlays", () => {
    for (const name of ["chat", "alerts", "goal", "leaderboard", "poll", "wheel"]) expect(isOverlayName(name)).toBe(true);
    for (const name of ["timer", "../chat", "chat.html", "CHAT", ""]) expect(isOverlayName(name)).toBe(false);
  });

  it("maps only whitelisted /overlays/*.html paths", () => {
    expect(overlayNameForPath("/overlays/chat.html")).toBe("chat");
    expect(overlayNameForPath("/overlays/goal.html")).toBe("goal");
    expect(overlayNameForPath("/overlays/poll.html")).toBe("poll");
    expect(overlayNameForPath("/overlays/wheel.html")).toBe("wheel");
    expect(overlayNameForPath("/overlays/timer.html")).toBeUndefined();
    expect(overlayNameForPath("/overlays/../../etc/passwd.html")).toBeUndefined();
    expect(overlayNameForPath("/multichat.html")).toBeUndefined();
  });
});
