/**
 * Requests the window answers itself, without starting a Claude turn: clearly about something else (weather, jokes,
 * recipes, sports, money markets…) AND naming nothing of ACC. Narrow on purpose — a short follow-up ("sí, hazlo") or a
 * person's name passes; anything that is not plainly off topic goes to Claude, whose prompt keeps it on ACC.
 */
const OFF_TOPIC = [
  /\b(clima|weather|temperatura|temperature|lluvia|rain|pron[oó]stico|forecast)\b/,
  /\b(chistes?|jokes?|poemas?|poems?|canci[oó]n|songs?|cuentos?|receta|recipes?)\b/,
  /\b(f[uú]tbol|soccer|nba|nfl|bitcoin|crypto|criptomoneda|tipo de cambio|exchange rate|stock price)\b/,
  /\b(hor[oó]scopo|horoscope|noticias|news|homework|ensayo|essay)\b/,
];
const ACC_WORDS =
  /\b(acc|autodesk|aps|bim|forma|revit|rvt|dwg|ifc|nwc|carpetas?|folders?|roles?|permisos?|permissions?|proyectos?|projects?|miembros?|members?|accesos?|access|empresas?|compan(y|ies)|audit\w*|banderas?|flags?|issues?|incidencias?|archivos?|files?|modelos?|models?|planos?|hub|admins?|usuarios?|users?|slips?|scripts?|docs)\b/;

const plain = (s: string) => s.toLowerCase();

export function outOfScope(text: string): boolean {
  const t = plain(text);
  return OFF_TOPIC.some((re) => re.test(t)) && !ACC_WORDS.test(t);
}

/** Spanish when the request reads Spanish (its marks, accents or common words); otherwise English. */
const SPANISH = /[¿¡ñáéíóú]|\b(qué|que|cómo|como|cuál|cuanto|dónde|hoy|clima|chiste|cuéntame|cuentame|receta|escribe|dame|hace)\b/;

/** The window's own answer to an out-of-scope request, in the request's language. */
export function scopeReply(text: string): string {
  return SPANISH.test(plain(text))
    ? "Solo ayudo con ACC: proyectos, carpetas, roles, permisos, miembros, empresas e incidencias de Autodesk."
    : "I only help with ACC: Autodesk projects, folders, roles, permissions, members, companies and issues.";
}
