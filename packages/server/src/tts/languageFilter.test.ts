import { describe, expect, it } from "@effect/vitest";
import { isMostlySpanish, shouldReadAloud } from "./languageFilter.ts";

describe("isMostlySpanish", () => {
  it("reads plain Spanish", () => {
    expect(isMostlySpanish("hola amigos, gracias por venir")).toBe(true);
    expect(isMostlySpanish("qué pasó con el juego")).toBe(true);
  });

  it("reads Spanish with scattered English words", () => {
    expect(isMostlySpanish("bro qué buen stream estuvo ese clutch")).toBe(true);
    expect(isMostlySpanish("ese gameplay estuvo increíble, gracias")).toBe(true);
  });

  it("skips comments written entirely in English", () => {
    expect(isMostlySpanish("nice gameplay bro, where are you from?")).toBe(false);
    expect(isMostlySpanish("the stream is great tonight")).toBe(false);
    expect(isMostlySpanish("hello")).toBe(false);
  });

  it("keeps neutral messages: mentions, numbers and short names", () => {
    expect(isMostlySpanish("@usuario_123")).toBe(true);
    expect(isMostlySpanish("12345")).toBe(true);
    expect(isMostlySpanish("GG")).toBe(true);
    expect(isMostlySpanish("")).toBe(true);
  });

  it("ignores mentions and URLs when scoring", () => {
    expect(isMostlySpanish("@someone mira https://example.com/rose")).toBe(true);
    expect(isMostlySpanish("@someone https://example.com/the-best-stream")).toBe(true);
  });

  it("exposes the service alias", () => {
    expect(shouldReadAloud).toBe(isMostlySpanish);
  });
});
