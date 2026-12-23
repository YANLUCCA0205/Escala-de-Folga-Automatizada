export const states = {
  PUBLISHED: ["Publicada", "●"],
  VALIDATED: ["Validada", "✓"],
  DRAFT: ["Em elaboração", "◐"],
  NONE: ["Não construída", "○"],
  IMPACTED_BY_PAST_CHANGE: ["Revisão necessária", "!"],
  UNKNOWN: ["Sem informação", "–"],
};

export function competenceStatus(db, unitId, month, own = false) {
  if (!unitId || !db.monthlySchedules || !db.dailyEntriesByMonth) return "UNKNOWN";
  const headers = db.monthlySchedules.filter(h => h.unitId === unitId && h.yearMonth === month);
  if (headers.length > 1) return "UNKNOWN";
  const status = headers[0]?.status;
  if (own && status !== "PUBLISHED") return "UNKNOWN";
  if (status && Object.hasOwn(states, status)) return status;
  const hasRows = db.dailyEntriesByMonth[month]?.some(e => e.unitId === unitId);
  return headers.length || hasRows ? "UNKNOWN" : "NONE";
}

export function stepMonth(value, step) {
  const [year, month] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1 + step, 1));
  return date.getUTCFullYear() < 1000 || date.getUTCFullYear() > 9999
    ? value : date.toISOString().slice(0, 7);
}
