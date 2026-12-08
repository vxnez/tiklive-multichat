import { describe, expect, it } from "@effect/vitest";
import { GIFT_NAMES_ES_MX, localizeGiftName, normalizeGiftName } from "./giftLocalization.ts";

describe("localizeGiftName", () => {
  it("translates the frequent TikTok gifts to es-MX", () => {
    expect(localizeGiftName("Rose", "es-MX")).toBe("Rosa");
    expect(localizeGiftName("Finger Heart", "es-MX")).toBe("Corazón con dedos");
    expect(localizeGiftName("Doughnut", "es-MX")).toBe("Dona");
    expect(localizeGiftName("Perfume", "es-MX")).toBe("Perfume");
    expect(localizeGiftName("Swan", "es-MX")).toBe("Cisne");
    expect(localizeGiftName("Galaxy", "es-MX")).toBe("Galaxia");
    expect(localizeGiftName("Lion", "es-MX")).toBe("León");
    expect(localizeGiftName("Universe", "es-MX")).toBe("Universo");
    expect(localizeGiftName("GG", "es-MX")).toBe("GG");
    expect(localizeGiftName("Ice Cream Cone", "es-MX")).toBe("Cono de helado");
    expect(localizeGiftName("Heart Me", "es-MX")).toBe("Quiéreme");
    expect(localizeGiftName("Weights", "es-MX")).toBe("Pesas");
    expect(localizeGiftName("Corgi", "es-MX")).toBe("Corgi");
    expect(localizeGiftName("Hand Heart", "es-MX")).toBe("Corazón con manos");
    expect(localizeGiftName("Sunglasses", "es-MX")).toBe("Lentes de sol");
    expect(localizeGiftName("Cap", "es-MX")).toBe("Gorra");
    expect(localizeGiftName("Crown", "es-MX")).toBe("Corona");
  });

  it("normalizes case, spacing and a leading article", () => {
    expect(localizeGiftName("  finger   heart ", "es-MX")).toBe("Corazón con dedos");
    expect(localizeGiftName("a Rose", "es-MX")).toBe("Rosa");
    expect(localizeGiftName("THE LION", "es-MX")).toBe("León");
  });

  it("keeps names that are already Spanish or unknown", () => {
    expect(localizeGiftName("Rosa", "es-MX")).toBe("Rosa");
    expect(localizeGiftName("León", "es-MX")).toBe("León");
    expect(localizeGiftName("Regalo personalizado", "es-MX")).toBe("Regalo personalizado");
  });

  it("keeps the original name in English", () => {
    expect(localizeGiftName("Rose", "en")).toBe("Rose");
    expect(localizeGiftName("Finger Heart", "en")).toBe("Finger Heart");
  });

  it("exposes the dictionary for tooling", () => {
    expect(GIFT_NAMES_ES_MX.rose).toBe("Rosa");
    expect(normalizeGiftName("  A   Rose ")).toBe("rose");
  });
});
