import { describe, expect, it } from "@effect/vitest";
import { sanitizeTtsMessage, sanitizeTtsMentions, sanitizeTtsNickname } from "./index.ts";

describe("sanitizeTtsNickname", () => {
  it("keeps letters, digits, accents and ñ", () => {
    expect(sanitizeTtsNickname("María José 2026")).toBe("María José 2026");
    expect(sanitizeTtsNickname("Año_2026")).toBe("Año2026");
    expect(sanitizeTtsNickname("ÁÉÍÓÚÜÑ áéíóúüñ")).toBe("ÁÉÍÓÚÜÑ áéíóúüñ");
  });

  it("drops decorative symbols and separators", () => {
    expect(sanitizeTtsNickname("★User_123🔥★")).toBe("User123");
    expect(sanitizeTtsNickname("@user.name/2026")).toBe("username2026");
    expect(sanitizeTtsNickname("꧁_K1ng_★꧂")).toBe("K1ng");
  });

  it("omits emoji instead of letting them reach the synthesizer", () => {
    expect(sanitizeTtsNickname("Ana ❤️ 👍🏽")).toBe("Ana");
    expect(sanitizeTtsNickname("👨‍👩‍👧‍👦 Family")).toBe("Family");
    expect(sanitizeTtsNickname("🇲🇽 Fan")).toBe("Fan");
    expect(sanitizeTtsNickname("1️⃣ Ana")).toBe("Ana");
  });

  it("normalizes stylised Unicode fonts with NFKD and small-capital maps", () => {
    expect(sanitizeTtsNickname("𝕵𝖚𝖆𝖓")).toBe("Juan");
    expect(sanitizeTtsNickname("ᴠᴀᴀɴ")).toBe("vaan");
    expect(sanitizeTtsNickname("ｖａａｎ")).toBe("vaan");
    expect(sanitizeTtsNickname("Ⓢⓐⓜ")).toBe("Sam");
    expect(sanitizeTtsNickname("𝕴𝖛𝖆𝖓")).toBe("Ivan");
  });

  it("drops non-Latin scripts", () => {
    expect(sanitizeTtsNickname("ツ彡")).toBe("Alguien");
    expect(sanitizeTtsNickname("Иван أحمد 亗")).toBe("Alguien");
  });

  it("collapses whitespace and trims", () => {
    expect(sanitizeTtsNickname("  Ana   María  ")).toBe("Ana María");
  });

  it("falls back to Alguien when only symbols or emoji remain", () => {
    expect(sanitizeTtsNickname("★★★")).toBe("Alguien");
    expect(sanitizeTtsNickname("👻🔥")).toBe("Alguien");
  });

  it("falls back to the sanitized username, then to Alguien", () => {
    expect(sanitizeTtsNickname("ツ彡", "@vaan_2026")).toBe("vaan2026");
    expect(sanitizeTtsNickname("", "user.name")).toBe("username");
    expect(sanitizeTtsNickname("ツ彡", "★★")).toBe("Alguien");
  });
});

describe("sanitizeTtsMentions", () => {
  it("cleans a decorated mention with the nickname sanitizer", () => {
    expect(sanitizeTtsMentions("hola @꧁_K1ng_★꧂!")).toBe("hola K1ng!");
    expect(sanitizeTtsMentions("gracias @ᴠᴀᴀɴ")).toBe("gracias vaan");
    expect(sanitizeTtsMentions("@𝕵𝖚𝖆𝖓 mira esto")).toBe("Juan mira esto");
  });

  it("replaces mentions made only of symbols or emoji with alguien", () => {
    expect(sanitizeTtsMentions("hola @👻🔥")).toBe("hola alguien");
    expect(sanitizeTtsMentions("@★★★, ven")).toBe("alguien, ven");
  });

  it("does not treat an email address as a mention", () => {
    expect(sanitizeTtsMentions("escribe a foo@bar.com")).toBe("escribe a foo@bar.com");
  });
});

describe("sanitizeTtsMessage", () => {
  it("normalizes mentions and decorative symbols in the body", () => {
    expect(sanitizeTtsMessage("🔥 ¡Hola!!! ★★ @ᴠᴀᴀɴ, ¿qué tal? ★★")).toBe("¡Hola! vaan, ¿qué tal?");
    expect(sanitizeTtsMessage("@꧁_K1ng_★꧂ dice: hola!!!")).toBe("K1ng dice: hola!");
  });

  it("omits emoji and keeps readable Spanish punctuation", () => {
    expect(sanitizeTtsMessage("Ana ❤️ dice: ¡qué bonito!")).toBe("Ana dice: ¡qué bonito!");
    expect(sanitizeTtsMessage("hola_mundo ★★")).toBe("hola mundo");
    expect(sanitizeTtsMessage("★★★")).toBe("");
  });
});
