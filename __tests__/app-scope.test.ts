import { describe, expect, it } from "vitest";
import { outOfScope } from "../app/scope";

describe("window scope guard (answered locally, no Claude turn spent)", () => {
  it.each([
    "¿Qué clima hace hoy en Monterrey?",
    "Cuéntame un chiste",
    "What's the weather tomorrow?",
    "Escribe un poema sobre el mar",
    "¿A cuánto está el bitcoin?",
    "dame una receta de enchiladas",
  ])("stops clearly unrelated requests: %s", (text) => {
    expect(outOfScope(text)).toBe(true);
  });

  it.each([
    "¿Quién puede ver la carpeta Clima del proyecto PRJ001?",
    "Audita el proyecto PRJ001",
    "sí, hazlo",
    "¿Quién es Ana Torres?",
    "Propuestas de Costo y Órdenes de Cambio: ¿quién tiene acceso?",
    "¿Qué formatos de archivo hay en Sample Project?",
  ])("lets ACC requests and follow-ups through: %s", (text) => {
    expect(outOfScope(text)).toBe(false);
  });
});

describe("the window's off-topic reply speaks the request's language", () => {
  it("answers an English request in English only, and a Spanish one in Spanish only", async () => {
    const { scopeReply } = await import("../app/scope");
    expect(scopeReply("What's the weather in Monterrey today?")).toMatch(/^I only help with ACC/);
    expect(scopeReply("What's the weather in Monterrey today?")).not.toContain("Solo");
    expect(scopeReply("¿Qué clima hace hoy en Monterrey?")).toMatch(/^Solo ayudo con ACC/);
    expect(scopeReply("cuéntame un chiste")).toMatch(/^Solo ayudo con ACC/);
  });
});
