const dayLabels = {
  HOLIDAY: "Feriado", OPTIONAL_HOLIDAY: "Ponto facultativo", SUNDAY: "Domingo especial",
  CRITICAL_OFFER: "Oferta", PAYDAY: "Dia de pagamento", HIGH_TRAFFIC: "Alto movimento",
  SPECIAL: "Data especial",
};

export function calendarDayLabel(type) {
  const key = String(type || "").trim().toUpperCase();
  return dayLabels[key] || "Data especial";
}

export function calendarDescription(day) {
  const raw = String(day?.description || "").trim();
  if (!raw) return calendarDayLabel(day?.dayType);
  const autoMatch = raw.match(/^Configura[çc][ãa]o operacional\s*\(([^)]+)\)$/i);
  if (autoMatch) return calendarDayLabel(autoMatch[1]);
  const upper = raw.toUpperCase();
  if (dayLabels[upper]) return dayLabels[upper];
  return raw;
}

// =============================================================================
// CLASSIFICAÇÃO VISUAL UNIFICADA E CADASTRO MULTIUNIDADE DO CALENDÁRIO OPERACIONAL
// Fonte única compartilhada entre:
//   • Grade Mensal (ScheduleGridModule)
//   • Cadastro de Calendário (RulesShiftsAndCalendarModule)
//   • Motor Documental / Impressão / PDF (schedulePrintDocument, schedulePdfExporter)
//
// Garantia arquitetural:
//   - A cor escolhida (`headerColor`) é ESTRITAMENTE visual e nunca altera jornada,
//     folgas, peso operacional, regime de abertura, regras de almoço ou o motor.
//   - Ofertas (`CRITICAL_OFFER`) e Pagamentos (`PAYDAY`) só exigem escala de almoço
//     quando `requiresLunchScale === true` (ou se caírem em domingo).
// =============================================================================

import { validateCalendarMutation, isValidISODate } from "./businessRulesValidator.js";
import { hasPermission, assertUnitAccess } from "../services/erpRepository.js";

const DOW_CURTO = ["DOM", "SEG", "TER", "QUA", "QUI", "SEX", "SÁB"];

export const CALENDAR_COLOR_OPTIONS = [
  {
    key: "AUTO",
    label: "Automática (padrão)",
    shortLabel: "Automática",
    swatchHex: "#64748B",
    gridBg: null,
    gridText: null,
    printBg: null,
    printText: null,
    borderHex: "#475569",
  },
  {
    key: "BLUE",
    label: "Azul",
    shortLabel: "Azul",
    swatchHex: "#2B5690",
    gridBg: "#DBEAFE",
    gridText: "#1E3A8A",
    printBg: "#2B5690",
    printText: "#FFFFFF",
    borderHex: "#1E3A8A",
  },
  {
    key: "RED",
    label: "Vermelho",
    shortLabel: "Vermelho",
    swatchHex: "#E9403C",
    gridBg: "#FEE2E2",
    gridText: "#991B1B",
    printBg: "#E9403C",
    printText: "#FFFFFF",
    borderHex: "#991B1B",
  },
  {
    key: "GREEN",
    label: "Verde",
    shortLabel: "Verde",
    swatchHex: "#15803D",
    gridBg: "#DCFCE7",
    gridText: "#166534",
    printBg: "#15803D",
    printText: "#FFFFFF",
    borderHex: "#166534",
  },
  {
    key: "YELLOW",
    label: "Amarelo",
    shortLabel: "Amarelo",
    swatchHex: "#F59E0B",
    gridBg: "#FEF3C7",
    gridText: "#78350F",
    printBg: "#FDE68A",
    printText: "#78350F",
    borderHex: "#B45309",
  },
  {
    key: "PURPLE",
    label: "Roxo",
    shortLabel: "Roxo",
    swatchHex: "#6D28D9",
    gridBg: "#EDE9FE",
    gridText: "#4C1D95",
    printBg: "#6D28D9",
    printText: "#FFFFFF",
    borderHex: "#4C1D95",
  },
];

export const CALENDAR_COLOR_BY_KEY = Object.fromEntries(
  CALENDAR_COLOR_OPTIONS.map((opt) => [opt.key, opt])
);

export function normalizeCalendarColorKey(raw) {
  const k = String(raw || "AUTO").trim().toUpperCase();
  return CALENDAR_COLOR_BY_KEY[k] ? k : "AUTO";
}

/**
 * Determina operacionalmente se a data exige regime de domingo/feriado (faixas de almoço 1..4).
 * Alinhado integralmente ao motor (`scheduleEngine.js`):
 *   - Domingo (`dow === 0`), OU
 *   - Feriado / Ponto Facultativo / Domingo Especial (`HOLIDAY`, `OPTIONAL_HOLIDAY`, `SUNDAY`), OU
 *   - Evento configurado explicitamente com `requiresLunchScale === true`.
 * Uma oferta (`CRITICAL_OFFER`) ou dia de pagamento (`PAYDAY`) com `requiresLunchScale = false`
 * NÃO gera intervalos especiais automaticamente.
 */
export function isOperationalSundayOrHolidayDay({ dow, marketDay }) {
  if (dow === 0) return true;
  if (!marketDay) return false;
  const dayType = String(marketDay.dayType || "").toUpperCase();
  if (["HOLIDAY", "OPTIONAL_HOLIDAY", "SUNDAY"].includes(dayType)) return true;
  return Boolean(marketDay.requiresLunchScale);
}

/**
 * Classificação visual única e consistente para cabeçalhos de dias na Grade Mensal,
 * Pré-Visualização, Impressão Física e PDF Vetorial.
 *
 * Mantém identificadores claros (`FECH` e `1/2`) independentemente da cor escolhida.
 */
export function resolveCalendarDayVisual({ isoDate, dow, marketDay }) {
  const isSunday = dow === 0;
  const isSaturday = dow === 6;
  const dayType = String(marketDay?.dayType || "").toUpperCase();
  const openingMode = String(marketDay?.openingMode || "").toUpperCase();
  const isHalfDayMarket = openingMode === "HALF_DAY";
  const isClosedMarket = openingMode === "CLOSED";
  const isPeakOrSpecial =
    dayType === "CRITICAL_OFFER" ||
    dayType === "PAYDAY" ||
    dayType === "SPECIAL" ||
    dayType === "HIGH_TRAFFIC";
  const isHoliday =
    dayType === "HOLIDAY" ||
    dayType === "OPTIONAL_HOLIDAY" ||
    (Boolean(marketDay) && !isPeakOrSpecial && dayType !== "SUNDAY");
  const isSunOrHoliday = isOperationalSundayOrHolidayDay({ dow, marketDay });

  // 1. Classificação automática padrão (semântica unificada entre grade e impressão)
  let base;
  if (isClosedMarket) {
    base = {
      headerTone: "closed",
      headerBgHex: "#7F1D1D",
      headerTextHex: "#FFFFFF",
      gridBgHex: "#FEE2E2",
      gridTextHex: "#991B1B",
      borderHex: "#7F1D1D",
      headerSubTag: "FECH",
      tooltip: marketDay?.description
        ? `${calendarDescription(marketDay)} (Unidade Fechada)`
        : `Unidade Fechada (${isoDate})`,
    };
  } else if (isPeakOrSpecial) {
    base = {
      headerTone: "special_peak",
      headerBgHex: "#E9403C",
      headerTextHex: "#FFFFFF",
      gridBgHex: "#FEE2E2",
      gridTextHex: "#991B1B",
      borderHex: "#991B1B",
      headerSubTag: isHalfDayMarket ? "1/2" : "",
      tooltip: marketDay?.description
        ? `${calendarDescription(marketDay)}${isHalfDayMarket ? " · Meio Expediente" : ""}`
        : `Data Especial / Oferta (${isoDate})`,
    };
  } else if (isHoliday) {
    base = {
      headerTone: "holiday",
      headerBgHex: "#2B5690",
      headerTextHex: "#FFFFFF",
      gridBgHex: "#DBEAFE",
      gridTextHex: "#1E3A8A",
      borderHex: "#1E3A8A",
      headerSubTag: isHalfDayMarket ? "1/2" : "",
      tooltip: marketDay?.description
        ? `${calendarDescription(marketDay)}${isHalfDayMarket ? " · Meio Expediente" : ""}`
        : `Feriado (${isoDate})`,
    };
  } else if (isHalfDayMarket) {
    base = {
      headerTone: "half_day",
      headerBgHex: "#FDE68A",
      headerTextHex: "#78350F",
      gridBgHex: "#FEF3C7",
      gridTextHex: "#92400E",
      borderHex: "#B45309",
      headerSubTag: "1/2",
      tooltip: marketDay?.description
        ? `${calendarDescription(marketDay)} (Meio Expediente)`
        : `Meio Expediente (${isoDate})`,
    };
  } else if (isSunday || dayType === "SUNDAY") {
    base = {
      headerTone: "sunday",
      headerBgHex: "#CBD5E1",
      headerTextHex: "#0F172A",
      gridBgHex: "#E2E8F0",
      gridTextHex: "#1E293B",
      borderHex: "#64748B",
      headerSubTag: "",
      tooltip: marketDay?.description ? calendarDescription(marketDay) : `Domingo (${isoDate})`,
    };
  } else {
    base = {
      headerTone: "normal",
      headerBgHex: "#F8FAFC",
      headerTextHex: "#0F172A",
      gridBgHex: isSaturday ? "#EEF2F6" : "#F8FAFC",
      gridTextHex: "#1E293B",
      borderHex: "#CBD5E1",
      headerSubTag: "",
      tooltip: `${DOW_CURTO[dow] || ""} (${isoDate})`,
    };
  }

  // 2. Override estritamente visual quando o usuário escolheu cor padronizada no evento
  const colorKey = normalizeCalendarColorKey(marketDay?.headerColor);
  const customOpt = colorKey !== "AUTO" ? CALENDAR_COLOR_BY_KEY[colorKey] : null;
  if (marketDay && customOpt) {
    return {
      ...base,
      headerBgHex: customOpt.printBg,
      headerTextHex: customOpt.printText,
      gridBgHex: customOpt.gridBg,
      gridTextHex: customOpt.gridText,
      borderHex: customOpt.borderHex,
      colorKey,
      isCustomColor: true,
      isSunOrHoliday,
      isSaturday,
      isHalfDayMarket,
      isClosedMarket,
    };
  }

  return {
    ...base,
    colorKey: "AUTO",
    isCustomColor: false,
    isSunOrHoliday,
    isSaturday,
    isHalfDayMarket,
    isClosedMarket,
  };
}

/**
 * Constrói os itens de legenda de cabeçalho refletindo cores padrão e eventuais cores
 * personalizadas efetivamente utilizadas na competência impressa.
 */
export function buildHeaderLegendItems(days = []) {
  const items = [
    { key: "sunday", bgHex: "#CBD5E1", borderHex: "#475569", label: "Domingo" },
    { key: "holiday", bgHex: "#2B5690", borderHex: "#1E3A8A", label: "Feriado" },
    { key: "special_peak", bgHex: "#E9403C", borderHex: "#991B1B", label: "Oferta / Especial" },
    { key: "half_day", bgHex: "#FDE68A", borderHex: "#B45309", label: "Meio Exp. (1/2)" },
  ];

  const usedCustomKeys = new Set();
  let hasClosed = false;
  for (const d of days || []) {
    if (d.isClosedMarket) hasClosed = true;
    if (d.isCustomColor && d.colorKey) usedCustomKeys.add(d.colorKey);
  }
  if (hasClosed) {
    items.push({ key: "closed", bgHex: "#7F1D1D", borderHex: "#7F1D1D", label: "Fechado (FECH)" });
  }
  for (const key of ["GREEN", "PURPLE"]) {
    if (usedCustomKeys.has(key)) {
      const opt = CALENDAR_COLOR_BY_KEY[key];
      items.push({
        key: `custom_${key}`,
        bgHex: opt.printBg,
        borderHex: opt.borderHex,
        label: `Evento (${opt.shortLabel})`,
      });
    }
  }
  return items;
}

/**
 * Planeja e valida o cadastro/edição simultâneo de evento no calendário operacional
 * em uma ou múltiplas unidades, com checagem individual de permissões, conflitos e
 * bloqueio estrito de competências PUBLICADAS (inclusive para alteração de cor).
 *
 * @param {object} params
 * @param {'PROMPT'|'OVERWRITE'|'SKIP_EXISTING'} [params.conflictMode='PROMPT']
 */
export function planMultiUnitCalendarSave({
  db,
  profile = null,
  permissions = null,
  targetUnitIds = [],
  calendarDate,
  editingCalId = null,
  conflictMode = "PROMPT",
}) {
  const errors = [];
  const effectivePerms = Array.isArray(permissions) ? permissions : profile?.permissions || null;
  if (effectivePerms !== null && !hasPermission(effectivePerms, "MANAGE_MARKET_CALENDAR")) {
    return {
      ok: false,
      needsConflictDecision: false,
      unitsToWrite: [],
      skippedUnits: [],
      conflictUnits: [],
      publishedBlockedUnits: [],
      validatedDowngradeUnits: [],
      unauthorizedUnits: [],
      errors: [{ code: "FORBIDDEN", message: "Seu perfil não possui permissão para configurar o calendário operacional." }],
    };
  }

  if (!isValidISODate(calendarDate)) {
    return {
      ok: false,
      needsConflictDecision: false,
      unitsToWrite: [],
      skippedUnits: [],
      conflictUnits: [],
      publishedBlockedUnits: [],
      validatedDowngradeUnits: [],
      unauthorizedUnits: [],
      errors: [{ code: "INVALID_DATE", message: "Informe uma data válida no formato AAAA-MM-DD." }],
    };
  }

  const uniqueUnits = Array.from(new Set((targetUnitIds || []).filter(Boolean))).sort();
  if (uniqueUnits.length === 0) {
    return {
      ok: false,
      needsConflictDecision: false,
      unitsToWrite: [],
      skippedUnits: [],
      conflictUnits: [],
      publishedBlockedUnits: [],
      validatedDowngradeUnits: [],
      unauthorizedUnits: [],
      errors: [{ code: "NO_UNITS_SELECTED", message: "Selecione ao menos uma unidade para salvar o evento." }],
    };
  }

  const unitsById = Object.fromEntries((db?.units || []).map((u) => [u.id, u]));
  const unitName = (id) => unitsById[id]?.name || unitsById[id]?.code || id;

  const unauthorizedUnits = [];
  const conflictUnits = [];

  for (const unitId of uniqueUnits) {
    if (profile) {
      try {
        assertUnitAccess(profile, unitId);
      } catch {
        unauthorizedUnits.push({ unitId, unitName: unitName(unitId) });
        continue;
      }
    }

    const existing = (db?.marketCalendarDays || []).find(
      (c) =>
        c.unitId === unitId &&
        c.calendarDate === calendarDate &&
        (!editingCalId || c.id !== editingCalId)
    );
    if (existing) {
      conflictUnits.push({
        unitId,
        unitName: unitName(unitId),
        existingEvent: existing,
      });
    }
  }

  if (unauthorizedUnits.length > 0) {
    errors.push({
      code: "FORBIDDEN_UNIT",
      message: `Sem permissão de acesso para a(s) unidade(s): ${unauthorizedUnits.map((u) => u.unitName).join(", ")}.`,
    });
    return {
      ok: false,
      needsConflictDecision: false,
      unitsToWrite: [],
      skippedUnits: [],
      conflictUnits,
      publishedBlockedUnits: [],
      validatedDowngradeUnits: [],
      unauthorizedUnits,
      errors,
    };
  }

  // Se houver conflitos e o usuário ainda não escolheu entre Sobrescrever ou Preservar existentes:
  if (conflictUnits.length > 0 && conflictMode === "PROMPT") {
    return {
      ok: false,
      needsConflictDecision: true,
      unitsToWrite: [],
      skippedUnits: [],
      conflictUnits,
      publishedBlockedUnits: [],
      validatedDowngradeUnits: [],
      unauthorizedUnits: [],
      errors: [],
    };
  }

  const conflictSet = new Set(conflictUnits.map((c) => c.unitId));
  const unitsToWrite =
    conflictMode === "SKIP_EXISTING"
      ? uniqueUnits.filter((uId) => !conflictSet.has(uId))
      : uniqueUnits;
  const skippedUnits =
    conflictMode === "SKIP_EXISTING"
      ? conflictUnits
      : [];

  if (unitsToWrite.length === 0) {
    return {
      ok: false,
      needsConflictDecision: false,
      unitsToWrite: [],
      skippedUnits,
      conflictUnits,
      publishedBlockedUnits: [],
      validatedDowngradeUnits: [],
      unauthorizedUnits: [],
      errors: [
        {
          code: "NO_UNITS_TO_WRITE",
          message: "Todas as unidades selecionadas já possuem evento nesta data e foram preservadas. Nenhuma gravação necessária.",
        },
      ],
    };
  }

  const publishedBlockedUnits = [];
  const validatedDowngradeUnits = [];

  for (const unitId of unitsToWrite) {
    const val = validateCalendarMutation({
      unitId,
      calendarDate,
      monthlySchedules: db?.monthlySchedules || [],
    });
    if (!val.ok) {
      publishedBlockedUnits.push({
        unitId,
        unitName: unitName(unitId),
        message: val.errors[0]?.message || `Competência publicada em ${unitName(unitId)}.`,
      });
    }
    if (val.validatedImpacts?.length > 0) {
      validatedDowngradeUnits.push({
        unitId,
        unitName: unitName(unitId),
        yearMonth: calendarDate.slice(0, 7),
      });
    }
  }

  if (publishedBlockedUnits.length > 0) {
    errors.push({
      code: "SCHEDULE_PUBLISHED_BLOCKED",
      message: `Operação bloqueada: a competência ${calendarDate.slice(0, 7)} está PUBLICADA na(s) unidade(s) ${publishedBlockedUnits.map((u) => u.unitName).join(", ")}. Reabra a escala formalmente ou desmarque essa(s) unidade(s) para continuar.`,
    });
    return {
      ok: false,
      needsConflictDecision: false,
      unitsToWrite,
      skippedUnits,
      conflictUnits,
      publishedBlockedUnits,
      validatedDowngradeUnits,
      unauthorizedUnits: [],
      errors,
    };
  }

  return {
    ok: true,
    needsConflictDecision: false,
    unitsToWrite,
    skippedUnits,
    conflictUnits,
    publishedBlockedUnits: [],
    validatedDowngradeUnits,
    unauthorizedUnits: [],
    errors: [],
  };
}

/**
 * Aplica atomicamente no draft o evento do calendário para todas as unidades de `plan.unitsToWrite`.
 */
export function applyMultiUnitCalendarSaveToDraft({
  draft,
  plan,
  calendarDate,
  dayType,
  openingMode,
  description,
  halfDayClosingTime = "13:00",
  requiresLunchScale = false,
  headerColor = "AUTO",
  editingCalId = null,
}) {
  const normalizedColor = normalizeCalendarColorKey(headerColor);
  const effectiveLunch = Boolean(requiresLunchScale && openingMode !== "CLOSED");
  const cleanDesc = String(description || "").trim() || calendarDayLabel(dayType);
  const weight = dayType === "HOLIDAY" ? 2.5 : 1.8;
  const nowIso = new Date().toISOString();

  if (!Array.isArray(draft.marketCalendarDays)) {
    draft.marketCalendarDays = [];
  }

  const createdOrUpdated = [];
  for (const unitId of plan.unitsToWrite) {
    const existingForUnit = draft.marketCalendarDays.find(
      (c) =>
        (editingCalId && c.id === editingCalId && c.unitId === unitId) ||
        (c.unitId === unitId && c.calendarDate === calendarDate)
    );
    const entryId =
      editingCalId && existingForUnit?.id === editingCalId
        ? editingCalId
        : existingForUnit?.id || `MC_${unitId}_${calendarDate}`;

    const nextEntry = {
      id: entryId,
      unitId,
      calendarDate,
      dayType,
      openingMode,
      description: cleanDesc,
      halfDayClosingTime: openingMode === "HALF_DAY" ? halfDayClosingTime : null,
      requiresLunchScale: effectiveLunch,
      weight,
      ...(normalizedColor !== "AUTO" ? { headerColor: normalizedColor } : {}),
      updatedAt: nowIso,
    };

    draft.marketCalendarDays = draft.marketCalendarDays.filter(
      (c) =>
        !(editingCalId && c.id === editingCalId && c.unitId === unitId) &&
        !(c.unitId === unitId && c.calendarDate === calendarDate)
    );
    draft.marketCalendarDays.push(nextEntry);
    createdOrUpdated.push(nextEntry);
  }

  draft.marketCalendarDays.sort((a, b) =>
    `${a.calendarDate}|${a.unitId || ""}`.localeCompare(`${b.calendarDate}|${b.unitId || ""}`)
  );

  return createdOrUpdated;
}
