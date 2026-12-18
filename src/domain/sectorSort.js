// =============================================================================
// ORDENAÇÃO ALFABÉTICA VISUAL DE SETORES EM PORTUGUÊS BRASILEIRO (pt-BR)
// Estritamente visual: nunca muta arrays do banco, IDs, ordem interna de
// colaboradores, ranks de rotação ou estados de ciclo.
// =============================================================================

const PT_BR_COLLATOR = new Intl.Collator("pt-BR", {
  sensitivity: "base",
  numeric: true,
});

export function comparePtBr(a, b) {
  return PT_BR_COLLATOR.compare(String(a || "").trim(), String(b || "").trim());
}

/**
 * Retorna uma nova lista de setores ordenada alfabeticamente em português brasileiro,
 * preservando estabilidade determinística por `id` em caso de empate.
 */
export function sortSectorsPtBr(sectors = []) {
  if (!Array.isArray(sectors) || sectors.length <= 1) {
    return Array.isArray(sectors) ? [...sectors] : [];
  }
  return [...sectors].sort((a, b) => {
    const cmp = PT_BR_COLLATOR.compare(
      String(a?.name || a?.sectorName || "").trim(),
      String(b?.name || b?.sectorName || "").trim()
    );
    if (cmp !== 0) return cmp;
    return String(a?.id || a?.sectorId || "").localeCompare(
      String(b?.id || b?.sectorId || "")
    );
  });
}
