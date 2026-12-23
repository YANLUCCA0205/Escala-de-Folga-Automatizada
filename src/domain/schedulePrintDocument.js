import { positionAllocations, positionOccupant } from "./positionContinuity.js";
// =============================================================================
// MOTOR DOCUMENTAL DE IMPRESSÃO E PAGINAÇÃO A4 PAISAGEM — WORKFORCE ERP UNIÃO
//
// Responsável por construir um modelo documental puro, determinístico e imutável
// da Escala Mensal, compartilhado integralmente entre:
//   1. Visualização prévia em tela (SchedulePrintPreviewModal);
//   2. Impressão física nativa (@media print A4 landscape via portal dedicado);
//   3. Exportação direta em PDF vetorial pesquisável (schedulePdfExporter).
//
// Padrão visual operacional União Supermercados (Pós-Homologação):
//   • Dia normal de trabalho: célula branca vazia (sem letra "T").
//   • Dia de folga (normal ou adicional, inclusive em domingos/feriados):
//     célula completamente preenchida em preto (#000000), sem letras.
//   • Domingo, feriado ou meio expediente trabalhado com intervalo:
//     célula branca exibindo somente o número do intervalo ("1" a "4") em negrito.
//   • Classificação das datas concentrada nos cabeçalhos das colunas (Dias normais:
//     neutro; Domingos: cinza; Feriados: azul; Datas especiais/pico: vermelho;
//     Meio expediente: âmbar).
//   • Férias, licenças e afastamentos consecutivos agrupados visualmente em faixas
//     horizontais ("FÉRIAS — 05/11 A 24/11"), sem expor diagnósticos sensíveis.
// =============================================================================

import {
  listDatesInYearMonth,
  getDayOfWeekISO,
  getPreviousYearMonth,
  getActiveAllocationOnDate,
  getUnavailabilityOnDate,
  computeEmployeeRotationRanks,
  generateEmployeeScheduleForMonth,
  calculateEmployeeMonthlyWorkload,
  formatShiftScheduleDisplay,
  FAIXAS_ALMOCO_DOMINGO,
} from "./scheduleEngine.js";
import { sortSectorsPtBr } from "./sectorSort.js";
import {
  resolveCalendarDayVisual,
  buildHeaderLegendItems,
} from "./calendarVisuals.js";

export const PRINT_GEOMETRY_MM = {
  pageWidthMm: 297.0,
  pageHeightMm: 210.0,
  marginXmm: 8.0,
  marginYmm: 7.0,
  usableWidthMm: 281.0,
  usableHeightMm: 196.0,
  docHeaderHeightMm: 15.2,
  docHeaderGapMm: 1.8,
  tableHeaderHeightMm: 8.4,
  footerGapMm: 1.6,
  footerHeightMm: 8.0,
  // Área vertical máxima segura para linhas de setores + colaboradores (com folga anti-corte)
  bodyMaxHeightMm: 156.8,
  sectorHeaderHeightMm: 5.8,
};

const MESES_PT = [
  "Janeiro",
  "Fevereiro",
  "Março",
  "Abril",
  "Maio",
  "Junho",
  "Julho",
  "Agosto",
  "Setembro",
  "Outubro",
  "Novembro",
  "Dezembro",
];

const DOW_CURTO_DOC = ["DOM", "SEG", "TER", "QUA", "QUI", "SEX", "SÁB"];

/**
 * Estilos visuais para situações especiais e afastamentos (distintos do branco de
 * trabalho e do preto sólido de folga, inclusive em impressão P&B).
 */
export const SPECIAL_STATUS_STYLES = {
  V: {
    shortCode: "FÉR",
    longTitle: "FÉRIAS",
    bgHex: "#FEF3C7",
    textHex: "#78350F",
    borderHex: "#B45309",
  },
  INSS: {
    shortCode: "INSS",
    longTitle: "AFASTAMENTO INSS",
    bgHex: "#EDE9FE",
    textHex: "#3B0764",
    borderHex: "#5B21B6",
  },
  LM: {
    shortCode: "LM",
    longTitle: "LICENÇA-MATERNIDADE",
    bgHex: "#FCE7F3",
    textHex: "#831843",
    borderHex: "#9D174D",
  },
  AT: {
    shortCode: "AT",
    longTitle: "ATESTADO",
    bgHex: "#FFEDD5",
    textHex: "#9A3412",
    borderHex: "#C2410C",
  },
  ADM: {
    shortCode: "ADM",
    longTitle: "PRÉ-ADMISSÃO",
    bgHex: "#F1F5F9",
    textHex: "#334155",
    borderHex: "#64748B",
  },
  DEM: {
    shortCode: "DEM",
    longTitle: "DESLIGAMENTO",
    bgHex: "#F1F5F9",
    textHex: "#475569",
    borderHex: "#64748B",
  },
  FECHADO: {
    shortCode: "FECH",
    longTitle: "LOJA FECHADA",
    bgHex: "#FEE2E2",
    textHex: "#991B1B",
    borderHex: "#B91C1B",
  },
};

export function formatCompetenceLabel(yearMonth) {
  const [y, m] = String(yearMonth || "").split("-").map(Number);
  if (!y || !m || m < 1 || m > 12) return String(yearMonth || "");
  return `${MESES_PT[m - 1]} / ${y}`;
}

export function formatScheduleStatusLabel(status) {
  const map = {
    PUBLISHED: "Publicada Oficial",
    VALIDATED: "Validada",
    IMPACTED_BY_PAST_CHANGE: "Rascunho (Recálculo Pendente)",
    DRAFT: "Em Rascunho",
  };
  return map[status] || "Em Rascunho";
}

/**
 * Extrai dinamicamente do sistema os horários de intervalo configurados (1..4).
 */
export function resolveConfiguredLunchIntervals(db) {
  const source =
    db?.lunchIntervals && typeof db.lunchIntervals === "object"
      ? db.lunchIntervals
      : FAIXAS_ALMOCO_DOMINGO || {};

  return Object.entries(source).map(([slotKey, meta]) => {
    const cleanNum = String(slotKey).replace(/^I-?/i, "").trim();
    const rawHorario = String(meta?.horario || "")
      .replace(/\s+às\s+/i, " às ")
      .trim();
    return {
      slot: cleanNum,
      code: meta?.codigo || `N 0${cleanNum}`,
      horario: rawHorario || `${cleanNum}º horário`,
      label: `${cleanNum} — ${rawHorario || `${cleanNum}º horário`}`,
    };
  });
}

/**
 * Classifica a natureza da data exclusivamente para o cabeçalho da coluna (Seção 1.3),
 * delegando ao resolvedor visual unificado (`calendarVisuals.js`) para garantir
 * consistência integral entre Grade Mensal, Pré-Visualização, Impressão e PDF.
 */
export function resolveDayHeaderClassification({ isoDate, dow, marketDay }) {
  return resolveCalendarDayVisual({ isoDate, dow, marketDay });
}

/**
 * Determina a representação gráfica individual da célula na impressão/PDF (Seção 1.2).
 */
export function resolvePrintCellPresentation({ status, rawLunchSlot, day }) {
  const cleanSlot =
    rawLunchSlot !== null && rawLunchSlot !== undefined && String(rawLunchSlot).trim() !== ""
      ? String(rawLunchSlot).replace(/^I-?/i, "").trim()
      : null;

  // 1. Folga normal (F) ou adicional (A) — prevalece em qualquer dia (inclusive domingos e feriados):
  //    célula 100% preta, sem letras e sem números de intervalo.
  if (status === "F" || status === "A") {
    return {
      isoDate: day.isoDate,
      status,
      variant: "REST_BLACK",
      isBlackRest: true,
      isGroupableAbsence: false,
      lunchSlot: null,
      displayText: "",
      subText: "",
      bgHex: "#000000",
      textHex: "#FFFFFF",
      borderHex: "#000000",
    };
  }

  // 2. Férias, Licenças, Atestados, Afastamentos, Pré-Admissão e Desligamento (agrupáveis em faixa horizontal)
  if (["V", "INSS", "LM", "AT", "ADM", "DEM"].includes(status)) {
    const meta = SPECIAL_STATUS_STYLES[status];
    return {
      isoDate: day.isoDate,
      status,
      variant: "SPECIAL_ABSENCE",
      isBlackRest: false,
      isGroupableAbsence: true,
      lunchSlot: null,
      displayText: meta.shortCode,
      subText: "",
      bgHex: meta.bgHex,
      textHex: meta.textHex,
      borderHex: meta.borderHex,
    };
  }

  // 3. Unidade fechada (quando o colaborador não está de folga/férias/afastamento)
  if (status === "FECHADO") {
    const meta = SPECIAL_STATUS_STYLES.FECHADO;
    return {
      isoDate: day.isoDate,
      status,
      variant: "CLOSED_MARKET",
      isBlackRest: false,
      isGroupableAbsence: false,
      lunchSlot: null,
      displayText: "",
      subText: "",
      bgHex: meta.bgHex,
      textHex: meta.textHex,
      borderHex: "#CBD5E1",
    };
  }

  // 4. Meio expediente trabajhado (MEIO_EXP)
  if (status === "MEIO_EXP") {
    const isIndividualHalfDay = !day.isHalfDayMarket;
    const hasInterval = Boolean(cleanSlot);
    return {
      isoDate: day.isoDate,
      status,
      variant: hasInterval ? "WORK_INTERVAL" : "WORK_HALF_DAY",
      isBlackRest: false,
      isGroupableAbsence: false,
      lunchSlot: cleanSlot,
      // Se há intervalo atribuído, exibe somente o número; se for meio expediente individual sem intervalo, exibe "1/2" discreto
      displayText: hasInterval ? cleanSlot : isIndividualHalfDay ? "1/2" : "",
      subText: hasInterval && isIndividualHalfDay ? "1/2" : "",
      bgHex: "#FFFFFF",
      textHex: hasInterval ? "#000000" : "#78350F",
      borderHex: "#64748B",
    };
  }

  // 5. Célula vazia explícita (quando em construção manual)
  if (status === "EMPTY") {
    return {
      isoDate: day.isoDate,
      status,
      variant: "WORK_EMPTY",
      isBlackRest: false,
      isGroupableAbsence: false,
      lunchSlot: null,
      displayText: "",
      subText: "",
      bgHex: "#FFFFFF",
      textHex: "#94A3B8",
      borderHex: "#64748B",
    };
  }

  // 6. Dia trabalhado (T):
  //    - Em domingo, feriado ou dia especial com intervalo atribuído -> célula branca exibindo SOMENTE o número (1..4) em negrito
  //    - Em dia normal de trabalho (ou domingo sem intervalo) -> célula branca completamente limpa (sem letra "T")
  const showIntervalNumber = Boolean(cleanSlot) && (day.isSunOrHoliday || day.isHalfDayMarket);
  return {
    isoDate: day.isoDate,
    status: "T",
    variant: showIntervalNumber ? "WORK_INTERVAL" : "WORK_WHITE",
    isBlackRest: false,
    isGroupableAbsence: false,
    lunchSlot: showIntervalNumber ? cleanSlot : null,
    displayText: showIntervalNumber ? cleanSlot : "",
    subText: "",
    bgHex: "#FFFFFF",
    textHex: "#000000",
    borderHex: "#64748B",
  };
}

function formatIsoDDMM(iso) {
  if (!iso || iso.length < 10) return "";
  return `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
}

function formatIsoDDMMYYYY(iso) {
  if (!iso || iso.length < 10) return "";
  return `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
}

function estimateBoldLabelWidthMm(text, fontSizePt) {
  const s = String(text || "");
  let units = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if ("ijlI1.,:;!|' ".includes(ch)) units += 0.29;
    else if ("ftrt()-/–—".includes(ch)) units += 0.38;
    else if ("MW@#%&".includes(ch)) units += 0.88;
    else if (ch >= "A" && ch <= "Z") units += 0.69;
    else if (ch >= "0" && ch <= "9") units += 0.58;
    else if (ch.charCodeAt(0) > 127) units += 0.62;
    else units += 0.54;
  }
  const widthPt = units * fontSizePt * 1.05;
  return (widthPt * 25.4) / 72;
}

/**
 * Mapeia um evento de indisponibilidade (`eventType`, com fallback legado para `type`/`reasonType`)
 * para o código operacional de célula na escala impressa.
 */
export function mapUnavailabilityEventToCellStatus(ev) {
  if (!ev) return null;
  const t = String(ev.eventType || ev.type || ev.reasonType || "").toUpperCase();
  if (!t || t === "NOTICE_PERIOD") return null;
  if (t === "VACATION" || t.includes("FERIAS") || t === "V") return "V";
  if (t === "MATERNITY_LEAVE" || t.includes("MATERN") || t === "LM") return "LM";
  if (t === "MEDICAL_CERTIFICATE" || t.includes("ATESTADO") || t === "AT") return "AT";
  if (
    t === "SOCIAL_SECURITY_LEAVE" ||
    t === "MEDICAL_LEAVE" ||
    t === "UNPAID_LEAVE" ||
    t.includes("INSS")
  ) {
    return "INSS";
  }
  return "INSS";
}

// Exibe também férias cadastradas pelo DP (sem permissão de editar a escala),
// registros antigos e competências ainda sem lançamentos. Quando férias antigas
// sem `beforeVacation` são excluídas/encurtadas pelo DP, realiza reconstrução
// determinística pelo motor (se `reconstructContext` for fornecido), distinguindo
// recuperação exata vs reconstrução e sinalizando ambiguidades. Nunca altera o banco.
export function projectVacationCells({
  entries = [],
  dates = [],
  events = [],
  schedules = [],
  unitId = "",
  reconstructContext = null,
}) {
  const map = {};
  const published = new Set(
    (schedules || [])
      .filter((s) => s.status === "PUBLISHED")
      .map((s) => `${s.unitId}|${s.yearMonth}`)
  );
  const locked = (owner, date) => {
    const ym = date.slice(0, 7);
    return published.has(`${unitId}|${ym}`) || (Boolean(owner) && published.has(`${owner}|${ym}`));
  };
  for (const e of entries) {
    if (!e?.employeeId || !e?.workDate) continue;
    const row = (map[e.employeeId] ??= {});
    const existing = row[e.workDate];
    // Se houver duas entradas para o mesmo dia (rateio), prioriza a da unidade selecionada
    if (existing && existing.unitId === unitId && e.unitId !== unitId) continue;
    row[e.workDate] = e;
    if (e.status === "V" && e.beforeVacation && !locked(e.unitId, e.workDate)) {
      row[e.workDate] = {
        ...e,
        ...e.beforeVacation,
        vacationRestoreKind: "EXACT_PREVIOUS",
      };
    }
  }
  const active = (events || []).filter(
    (ev) => ev?.scheduleSyncStatus !== "PENDING_SCHEDULE_REVISION"
  );
  for (const ev of active) {
    if (ev?.eventType !== "VACATION" || !ev.employeeId) continue;
    const row = (map[ev.employeeId] ??= {});
    for (const date of dates) {
      if (date < ev.startDate || date > ev.endDate) continue;
      const e = row[date];
      if (locked(e?.unitId, date) || ["ADM", "DEM"].includes(e?.status)) continue;
      const effective = getUnavailabilityOnDate(active, ev.employeeId, date);
      const mappedStatus = mapUnavailabilityEventToCellStatus(effective);
      if (!mappedStatus) continue;
      row[date] = {
        ...e,
        employeeId: ev.employeeId,
        workDate: date,
        unitId: e?.unitId || unitId || null,
        status: mappedStatus,
        origin: "AUTO_GENERATED",
        lunchSlot: null,
      };
    }
  }

  // Reconstrução determinística de férias órfãs (sem `beforeVacation` e sem evento VACATION ativo)
  if (reconstructContext) {
    const employeesById = new Map(
      (reconstructContext.employees || []).map((emp) => [emp.id, emp])
    );
    const rulesById = reconstructContext.rulesById || {};
    const allocations = reconstructContext.allocations || [];
    const ruleAssignments = reconstructContext.ruleAssignments || [];
    const marketCalendarByDate = reconstructContext.marketCalendarByDate || {};
    const dailyEntriesByMonth = reconstructContext.dailyEntriesByMonth || {};
    const cycleStates = reconstructContext.cycleStates || [];
    const workPositions = reconstructContext.workPositions || [];
    const datesSet = dates.length > 0 ? new Set(dates) : null;
    const engineCache = new Map();
    const rankCache = new Map();

    const getRank = (ym, ownerUnit, empId) => {
      const rkKey = `${ownerUnit}|${ym}`;
      if (!rankCache.has(rkKey)) {
        rankCache.set(
          rkKey,
          computeEmployeeRotationRanks({
            employees: reconstructContext.employees || [],
            allocations,
            workPositions,
            ruleAssignments,
            rulesById,
            unitId: ownerUnit,
            yearMonth: ym,
          })
        );
      }
      return rankCache.get(rkKey)[empId] ?? 0;
    };

    for (const [employeeId, row] of Object.entries(map)) {
      for (const [date, cell] of Object.entries(row)) {
        if (datesSet && !datesSet.has(date)) continue;
        if (!cell || cell.status !== "V") continue;
        if (cell.origin === "MANUAL_OVERRIDE") continue;
        if (cell.beforeVacation) continue;
        if (locked(cell.unitId, date)) continue;

        const effective = getUnavailabilityOnDate(active, employeeId, date);
        if (effective?.eventType === "VACATION") continue;
        if (effective) {
          const mappedStatus = mapUnavailabilityEventToCellStatus(effective);
          if (mappedStatus) {
            row[date] = {
              ...cell,
              status: mappedStatus,
              origin: "AUTO_GENERATED",
              lunchSlot: null,
              projectedFromOrphanVacation: true,
              vacationRestoreKind: "ACTIVE_UNAVAILABILITY",
              reconstructionSource: "ACTIVE_UNAVAILABILITY",
              reconstructionAmbiguity: null,
            };
            continue;
          }
        }

        const employee = employeesById.get(employeeId);
        if (!employee) {
          row[date] = {
            ...cell,
            projectedFromOrphanVacation: true,
            reconstructionAmbiguity: "EMPLOYEE_NOT_FOUND",
          };
          continue;
        }
        if (employee.hireDate && date < employee.hireDate) {
          row[date] = {
            ...cell,
            status: "ADM",
            origin: "AUTO_GENERATED",
            lunchSlot: null,
            projectedFromOrphanVacation: true,
            vacationRestoreKind: "ENGINE_RECONSTRUCTED",
            reconstructionSource: "CONTRACT_BOUNDARY",
            reconstructionAmbiguity: null,
          };
          continue;
        }
        if (
          (employee.terminationDate && date > employee.terminationDate) ||
          (employee.noticePeriodEndDate && date > employee.noticePeriodEndDate)
        ) {
          row[date] = {
            ...cell,
            status: "DEM",
            origin: "AUTO_GENERATED",
            lunchSlot: null,
            projectedFromOrphanVacation: true,
            vacationRestoreKind: "ENGINE_RECONSTRUCTED",
            reconstructionSource: "CONTRACT_BOUNDARY",
            reconstructionAmbiguity: null,
          };
          continue;
        }
        const marketDay = marketCalendarByDate[date];
        if (marketDay?.openingMode === "CLOSED") {
          row[date] = {
            ...cell,
            status: "FECHADO",
            origin: "AUTO_GENERATED",
            lunchSlot: null,
            projectedFromOrphanVacation: true,
            vacationRestoreKind: "ENGINE_RECONSTRUCTED",
            reconstructionSource: "MARKET_CALENDAR",
            reconstructionAmbiguity: null,
          };
          continue;
        }

        const ownerUnitId = cell.unitId || employee.homeUnitId || unitId;
        const ym = date.slice(0, 7);
        const allocOnDate = getActiveAllocationOnDate(allocations, employeeId, date);
        if (!allocOnDate) {
          row[date] = {
            ...cell,
            projectedFromOrphanVacation: true,
            reconstructionAmbiguity: "MISSING_ALLOCATION",
          };
          continue;
        }

        const cacheKey = `${employeeId}|${ownerUnitId}|${ym}`;
        if (!engineCache.has(cacheKey)) {
          const inScope = (en) =>
            en.employeeId === employeeId &&
            (en.unitId || employee.homeUnitId || unitId) === ownerUnitId;
          const prevYm = getPreviousYearMonth(ym);
          const prevEntries = (dailyEntriesByMonth[prevYm] || []).filter(inScope);
          const prevCycleState =
            cycleStates.find(
              (cs) =>
                cs.employeeId === employeeId &&
                cs.yearMonth === prevYm &&
                (!cs.unitId || cs.unitId === ownerUnitId)
            ) || null;
          const monthList = (dailyEntriesByMonth[ym] || []).filter(inScope);
          const existingManualEntriesByDate = Object.fromEntries(
            monthList
              .filter((en) => en.origin === "MANUAL_OVERRIDE" && en.status !== "V")
              .map((en) => [en.workDate, en])
          );
          const generated = generateEmployeeScheduleForMonth({
            employee,
            yearMonth: ym,
            allocations,
            ruleAssignments,
            rulesById,
            unavailabilityEvents: active,
            marketCalendarByDate,
            previousMonthEntries: prevEntries,
            previousCycleState: prevCycleState,
            employeeRotationRank: getRank(ym, ownerUnitId, employeeId),
            existingManualEntriesByDate,
            preserveManualOverrides: true,
            requireExplicitAnchor: false,
          });
          const hasMissingAnchor = generated.warnings.some(
            (w) => w.type === "MISSING_HISTORICAL_ANCHOR"
          );
          const hasNoValidRest = generated.warnings.some(
            (w) => w.type === "NO_VALID_REST_DISTRIBUTION"
          );
          const ambiguity = hasMissingAnchor
            ? "MISSING_HISTORICAL_ANCHOR"
            : hasNoValidRest
              ? "NO_VALID_REST_DISTRIBUTION"
              : null;
          engineCache.set(cacheKey, {
            byDate: Object.fromEntries(generated.entries.map((en) => [en.workDate, en])),
            ambiguity,
            hasNearbyManual: Object.keys(existingManualEntriesByDate).length > 0,
          });
        }

        const cached = engineCache.get(cacheKey);
        const day = cached?.byDate[date];
        if (!day) continue;
        row[date] = {
          ...cell,
          status: day.status,
          origin: "AUTO_GENERATED", // Nunca inventa MANUAL_OVERRIDE
          lunchSlot: day.lunchSlot ?? null,
          projectedFromOrphanVacation: true,
          vacationRestoreKind: "ENGINE_RECONSTRUCTED",
          reconstructionSource: "ENGINE_DETERMINISTIC",
          reconstructionAmbiguity: cached.ambiguity,
          reconstructionHasNearbyManual: cached.hasNearbyManual,
        };
      }
    }
  }
  return map;
}

/**
 * Agrupa visualmente células consecutivas de férias, atestados, afastamentos, licenças ou
 * pré-admissão/desligamento em uma faixa horizontal clara (Seção 1.4), sem alterar
 * `row.cells` nem os registros individuais de cada data.
 *
 * Quando a célula carrega `sourceStartDate` / `sourceEndDate` do evento original (ex.: férias
 * que atravessam competências ou virada de ano), a faixa gráfica permanece restrita aos dias
 * visíveis do mês, enquanto o rótulo (e eventual nota impressa em faixas curtas) exibe o
 * período integral cadastrado. Eventos fracionados adjacentes com `sourceEventId` distintos
 * nunca são fundidos na mesma faixa.
 */
export function buildRowCellSpans(cells, { dayColWidthMm = 7.2, employeeName = "" } = {}) {
  const spans = [];
  let i = 0;

  while (i < cells.length) {
    const first = cells[i];
    if (!first.isGroupableAbsence) {
      spans.push({
        ...first,
        isSpan: false,
        spanLength: 1,
        startDayIndex: i,
        endDayIndex: i,
        startIsoDate: first.isoDate,
        endIsoDate: first.isoDate,
      });
      i += 1;
      continue;
    }

    const firstEventId = first.sourceEventId || null;
    let j = i + 1;
    while (
      j < cells.length &&
      cells[j].isGroupableAbsence &&
      cells[j].status === first.status &&
      (cells[j].sourceEventId || null) === firstEventId
    ) {
      j += 1;
    }

    const spanLength = j - i;
    const last = cells[j - 1];
    const meta = SPECIAL_STATUS_STYLES[first.status] || SPECIAL_STATUS_STYLES.V;

    const realStartIso = first.sourceStartDate || first.isoDate;
    const realEndIso = last.sourceEndDate || last.isoDate;
    const isCrossPeriod =
      realStartIso.slice(0, 7) !== realEndIso.slice(0, 7) ||
      realStartIso !== first.isoDate ||
      realEndIso !== last.isoDate;

    const startDD = realStartIso.slice(8, 10);
    const startMM = realStartIso.slice(5, 7);
    const endDD = realEndIso.slice(8, 10);
    const endMM = realEndIso.slice(5, 7);
    const fullStart = formatIsoDDMMYYYY(realStartIso);
    const fullEnd = formatIsoDDMMYYYY(realEndIso);
    const shortStart = formatIsoDDMM(realStartIso);
    const shortEnd = formatIsoDDMM(realEndIso);
    const fullRangeLabel = `${fullStart} a ${fullEnd}`;
    const fullDescription = `${meta.longTitle}: ${fullRangeLabel}`;

    const spanWidthMm = spanLength * (dayColWidthMm || 7.2);
    const safeWidthMm = Math.max(4, spanWidthMm - 1.4);

    let bannerText;
    let fontSizePt;
    let needsFootnote = false;

    if (isCrossPeriod) {
      const fullBanner = `${meta.longTitle} — ${fullStart} A ${fullEnd}`;
      const mediumBanner = `${meta.longTitle} — ${shortStart} A ${shortEnd}`;
      const compactBanner = `${meta.shortCode} ${shortStart}–${shortEnd}`;

      if (estimateBoldLabelWidthMm(fullBanner, 5.8) <= safeWidthMm) {
        bannerText = fullBanner;
        fontSizePt = 5.8;
        needsFootnote = false;
      } else if (estimateBoldLabelWidthMm(fullBanner, 5.2) <= safeWidthMm) {
        bannerText = fullBanner;
        fontSizePt = 5.2;
        needsFootnote = false;
      } else if (estimateBoldLabelWidthMm(mediumBanner, 5.2) <= safeWidthMm) {
        bannerText = mediumBanner;
        fontSizePt = 5.2;
        needsFootnote = true;
      } else if (estimateBoldLabelWidthMm(compactBanner, 5.0) <= safeWidthMm) {
        bannerText = compactBanner;
        fontSizePt = 5.0;
        needsFootnote = true;
      } else {
        bannerText = meta.shortCode;
        fontSizePt = 5.0;
        needsFootnote = true;
      }
    } else if (spanLength >= 6) {
      bannerText = `${meta.longTitle} — ${startDD}/${startMM} A ${endDD}/${endMM}`;
      fontSizePt = 6.0;
    } else if (spanLength >= 3) {
      bannerText = `${meta.longTitle} (${startDD} A ${endDD}/${endMM})`;
      fontSizePt = 5.4;
      if (estimateBoldLabelWidthMm(bannerText, fontSizePt) > safeWidthMm) {
        bannerText = `${meta.shortCode} ${startDD}–${endDD}/${endMM}`;
        fontSizePt = 5.0;
        if (estimateBoldLabelWidthMm(bannerText, fontSizePt) > safeWidthMm) {
          bannerText = meta.shortCode;
          needsFootnote = true;
        }
      }
    } else if (spanLength === 2) {
      bannerText = `${meta.shortCode} ${startDD}–${endDD}`;
      fontSizePt = 5.1;
      if (estimateBoldLabelWidthMm(bannerText, fontSizePt) > safeWidthMm) {
        bannerText = meta.shortCode;
        needsFootnote = true;
      }
    } else {
      bannerText = meta.shortCode;
      fontSizePt = 5.0;
      if (first.status === "V" || first.status === "LM" || first.status === "INSS") {
        needsFootnote = isCrossPeriod;
      }
    }

    spans.push({
      ...first,
      isSpan: spanLength > 1,
      spanLength,
      startDayIndex: i,
      endDayIndex: j - 1,
      startIsoDate: first.isoDate,
      endIsoDate: last.isoDate,
      realStartIso,
      realEndIso,
      fullRangeLabel,
      fullDescription,
      isCrossPeriod,
      needsFootnote,
      footnoteText: needsFootnote
        ? `${employeeName ? `${employeeName}: ` : ""}${fullDescription}`
        : null,
      recommendedFontPt: fontSizePt,
      displayText: bannerText,
    });

    i = j;
  }

  return spans;
}

/**
 * Quebra texto completo em linhas legíveis sem truncar nomes com reticências.
 */
export function wrapTextLines(rawText, maxCharsPerLine = 30, maxLines = 4) {
  const clean = String(rawText || "").trim().replace(/\s+/g, " ");
  if (!clean) return [""];
  if (clean.length <= maxCharsPerLine) return [clean];

  const words = clean.split(" ");
  const lines = [];
  let current = "";

  for (const word of words) {
    if (!current) {
      if (word.length <= maxCharsPerLine) {
        current = word;
      } else {
        let rest = word;
        while (rest.length > maxCharsPerLine) {
          lines.push(rest.slice(0, maxCharsPerLine));
          rest = rest.slice(maxCharsPerLine);
        }
        current = rest;
      }
      continue;
    }

    if (current.length + 1 + word.length <= maxCharsPerLine) {
      current += ` ${word}`;
    } else {
      lines.push(current);
      if (word.length <= maxCharsPerLine) {
        current = word;
      } else {
        let rest = word;
        while (rest.length > maxCharsPerLine) {
          lines.push(rest.slice(0, maxCharsPerLine));
          rest = rest.slice(maxCharsPerLine);
        }
        current = rest;
      }
    }
  }
  if (current) lines.push(current);

  if (lines.length <= maxLines) return lines;
  const head = lines.slice(0, maxLines - 1);
  head.push(lines.slice(maxLines - 1).join(" "));
  return head;
}

/**
 * Gera o nome padronizado do PDF exportado (ex: `Escala_Mensal_Loja_02_2026-11.pdf`).
 */
export function buildSchedulePdfFilename({
  unit,
  unitId,
  yearMonth,
  sectorScope = "ALL",
  selectedSectorCount = 0,
  totalSectorCount = 0,
}) {
  const sourceLabel = String(unit?.name || unitId || "Unidade").trim();
  const lojaMatch =
    sourceLabel.match(/\bloja[\s_-]*0*(\d+)\b/i) ||
    String(unitId || "").match(/\bloja[\s_-]*0*(\d+)\b/i);

  let unitSlug;
  if (lojaMatch) {
    unitSlug = `Loja_${String(Number(lojaMatch[1])).padStart(2, "0")}`;
  } else {
    const ascii = sourceLabel
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-zA-Z0-9]+/g, " ")
      .trim();
    unitSlug = ascii
      ? ascii
          .split(/\s+/)
          .slice(0, 3)
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
          .join("_")
      : "Unidade";
  }

  const isPartialSectors =
    sectorScope === "SELECTED" &&
    selectedSectorCount > 0 &&
    totalSectorCount > 0 &&
    selectedSectorCount < totalSectorCount;

  const suffix = isPartialSectors ? "_Setores_Selecionados" : "";
  return `Escala_Mensal_${unitSlug}_${yearMonth}${suffix}.pdf`;
}

/**
 * Lista setores da unidade que possuem ao menos um posto efetivamente preenchido na competência.
 */
export function listPrintableUnitSectors({ db, unitId, yearMonth }) {
  if (!db || !unitId || !yearMonth) return [];
  const monthDates = listDatesInYearMonth(yearMonth);
  const firstDay = monthDates[0];
  const lastDay = monthDates[monthDates.length - 1];
  const employeesById = Object.fromEntries((db.employees || []).map((e) => [e.id, e]));

  return sortSectorsPtBr(db.sectors || [])
    .map((sec) => {
      const filledPositions = (db.workPositions || []).filter((pos) => {
        if (pos.sectorId !== sec.id || pos.status === "DEACTIVATED") {
          return false;
        }
        const alloc = positionAllocations(db,pos.id,firstDay,lastDay)[0];
        if (!alloc) return false;
        const emp = employeesById[alloc.employeeId];
        if (!emp || !String(emp.fullName || "").trim()) return false;
        if (pos.unitId === unitId) return true;
        if (pos.isSharedRateio) {
          if (Array.isArray(pos.authorizedUnitIds) && pos.authorizedUnitIds.length > 0) {
            return pos.authorizedUnitIds.includes(unitId);
          }
          return true;
        }
        return Boolean(emp.isSharedRateio && (emp.authorizedUnitIds || []).includes(unitId));
      });

      return {
        id: sec.id,
        name: sec.name,
        filledCount: filledPositions.length,
      };
    })
    .filter((s) => s.filledCount > 0);
}

export function resolveFallbackDayStatus({
  emp,
  isoDate,
  marketDay,
  unavailabilityEvents,
  isPublished = false,
}) {
  if (emp.hireDate && isoDate < emp.hireDate) return "ADM";
  if (emp.terminationDate && isoDate > emp.terminationDate) return "DEM";

  const eligibleEvents = isPublished
    ? (unavailabilityEvents || []).filter(
        (ev) => ev?.scheduleSyncStatus !== "PENDING_SCHEDULE_REVISION"
      )
    : unavailabilityEvents || [];

  const unavail = getUnavailabilityOnDate(eligibleEvents, emp.id, isoDate);
  if (unavail) {
    const mapped = mapUnavailabilityEventToCellStatus(unavail);
    if (mapped) return mapped;
  }

  if (marketDay?.openingMode === "CLOSED") return "FECHADO";
  if (marketDay?.openingMode === "HALF_DAY") return "MEIO_EXP";
  return "T";
}

/**
 * Resolve com segurança o evento de indisponibilidade original associado a uma célula,
 * preservando a fidelidade documental de versões já PUBLICADAS (nunca sobrescrevendo
 * datas de um snapshot publicado se o evento atual no cadastro divergir das células congeladas).
 */
function resolveMatchingUnavailabilityForCell({
  empId,
  isoDate,
  resolvedStatus,
  entry,
  unavailabilityEvents,
  empEntriesByDate,
  monthDates,
  isPublished,
}) {
  if (!["V", "LM", "INSS", "AT"].includes(resolvedStatus)) return null;

  // 1. Se a própria célula congelada carrega metadados do evento de origem, preserva fielmente
  if (entry?.unavailabilityStartDate && entry?.unavailabilityEndDate) {
    return {
      sourceEventId: entry.unavailabilityEventId || null,
      sourceStartDate: entry.unavailabilityStartDate,
      sourceEndDate: entry.unavailabilityEndDate,
    };
  }

  const eligibleEvents = isPublished
    ? (unavailabilityEvents || []).filter(
        (ev) => ev?.scheduleSyncStatus !== "PENDING_SCHEDULE_REVISION"
      )
    : unavailabilityEvents || [];

  const matched = getUnavailabilityOnDate(eligibleEvents, empId, isoDate);
  if (!matched) return null;
  if (mapUnavailabilityEventToCellStatus(matched) !== resolvedStatus) return null;

  // 2. Guarda de fidelidade documental em escalas PUBLICADAS:
  //    Só associa o evento atual se todos os dias dele dentro da competência impressa
  //    forem integralmente coerentes com as células congeladas da versão publicada,
  //    incluindo fronteiras (evitando que um evento encurtado/editado posteriormente
  //    quebre ou distorça a faixa congelada publicada).
  if (isPublished && empEntriesByDate && Object.keys(empEntriesByDate).length > 0) {
    const inMonthDates = monthDates.filter(
      (dt) => dt >= matched.startDate && dt <= matched.endDate
    );
    const allMatchFrozen =
      inMonthDates.length > 0 &&
      inMonthDates.every((dt) => empEntriesByDate[dt]?.status === resolvedStatus);
    if (!allMatchFrozen) {
      return null;
    }
    const firstIdx = monthDates.indexOf(inMonthDates[0]);
    const lastIdx = monthDates.indexOf(inMonthDates[inMonthDates.length - 1]);
    if (firstIdx > 0) {
      const prevDt = monthDates[firstIdx - 1];
      if (empEntriesByDate[prevDt]?.status === resolvedStatus) {
        const prevEv = getUnavailabilityOnDate(eligibleEvents, empId, prevDt);
        if (!prevEv || mapUnavailabilityEventToCellStatus(prevEv) !== resolvedStatus) {
          return null;
        }
      }
    }
    if (lastIdx >= 0 && lastIdx < monthDates.length - 1) {
      const nextDt = monthDates[lastIdx + 1];
      if (empEntriesByDate[nextDt]?.status === resolvedStatus) {
        const nextEv = getUnavailabilityOnDate(eligibleEvents, empId, nextDt);
        if (!nextEv || mapUnavailabilityEventToCellStatus(nextEv) !== resolvedStatus) {
          return null;
        }
      }
    }
  }

  return {
    sourceEventId: matched.id || `${matched.eventType || "EV"}_${matched.startDate}_${matched.endDate}`,
    sourceStartDate: matched.startDate,
    sourceEndDate: matched.endDate,
  };
}

/**
 * Constrói o documento A4 Paisagem paginado da Escala Mensal.
 */
export function buildSchedulePrintDocument({
  db,
  unitId,
  yearMonth,
  sectorScope = "ALL",
  selectedSectorIds = [],
  includeJourneyDetails = false,
  emittedAtISO = null,
}) {
  const monthDates = listDatesInYearMonth(yearMonth);
  const firstDay = monthDates[0];
  const lastDay = monthDates[monthDates.length - 1];

  const company = (db?.companies || [])[0] || {
    legalName: "União Supermercados",
    tradeName: "União Supermercados",
  };
  const unit = (db?.units || []).find((u) => u.id === unitId) || {
    id: unitId,
    code: unitId,
    name: unitId,
    city: "",
  };

  const monthlySchedule = (db?.monthlySchedules || []).find(
    (ms) => ms.unitId === unitId && ms.yearMonth === yearMonth
  ) || {
    unitId,
    yearMonth,
    status: "DRAFT",
    versionNumber: 1,
  };

  const configuredLunchIntervals = resolveConfiguredLunchIntervals(db);

  const shiftsById = Object.fromEntries((db?.workShifts || []).map((s) => [s.id, s]));
  const rulesById = Object.fromEntries((db?.scheduleRules || []).map((r) => [r.id, r]));
  const employeesById = Object.fromEntries((db?.employees || []).map((e) => [e.id, e]));
  const marketCalendarByDate = Object.fromEntries(
    (db?.marketCalendarDays || [])
      .filter((c) => c.unitId === unitId)
      .map((c) => [c.calendarDate, c])
  );

  const sharedRateioEmpIds = new Set();
  for (const pos of db?.workPositions || []) {
    if (!pos?.isSharedRateio || pos.status === "DEACTIVATED") continue;
    const visibleInUnit =
      !Array.isArray(pos.authorizedUnitIds) ||
      pos.authorizedUnitIds.length === 0 ||
      pos.authorizedUnitIds.includes(unitId);
    if (!visibleInUnit) continue;
    for (const a of db?.allocations || []) {
      if (
        a.workPositionId === pos.id &&
        a.startDate <= lastDay &&
        (!a.endDate || a.endDate >= firstDay)
      ) {
        sharedRateioEmpIds.add(a.employeeId);
      }
    }
  }

  const rawMonthEntries = (db?.dailyEntriesByMonth?.[yearMonth] || []).filter((e) => {
    if (!e.unitId || e.unitId === unitId) return true;
    if (sharedRateioEmpIds.has(e.employeeId)) return true;
    const emp = employeesById[e.employeeId];
    return Boolean(emp?.isSharedRateio && (emp.authorizedUnitIds || []).includes(unitId));
  });
  const entriesByEmpDate = projectVacationCells({
    entries: rawMonthEntries,
    dates: monthDates,
    events: db?.unavailabilityEvents,
    schedules: db?.monthlySchedules,
    unitId,
    reconstructContext: {
      employees: db?.employees || [],
      allocations: db?.allocations || [],
      ruleAssignments: db?.ruleAssignments || [],
      rulesById,
      marketCalendarByDate,
      dailyEntriesByMonth: db?.dailyEntriesByMonth || {},
      cycleStates: db?.cycleStates || [],
      workPositions: db?.workPositions || [],
    },
  });

  // Geometria horizontal exata (soma rigorosamente igual a 281.0mm em 28, 29, 30 ou 31 dias)
  const collabColWidthMm = includeJourneyDetails ? 50.0 : 58.0;
  const journeyColWidthMm = includeJourneyDetails ? 29.0 : 0.0;
  const daysAreaWidthMm =
    PRINT_GEOMETRY_MM.usableWidthMm - collabColWidthMm - journeyColWidthMm;
  const dayColWidthMm = daysAreaWidthMm / monthDates.length;
  const maxNameCharsPerLine = includeJourneyDetails ? 27 : 32;

  const days = monthDates.map((isoDate) => {
    const dow = getDayOfWeekISO(isoDate);
    const mDay = marketCalendarByDate[isoDate] || null;
    const cls = resolveDayHeaderClassification({ isoDate, dow, marketDay: mDay });

    return {
      isoDate,
      dayNumber: isoDate.slice(8, 10),
      dow,
      dowLabel: DOW_CURTO_DOC[dow],
      isSunday: dow === 0,
      isSaturday: dow === 6,
      marketDay: mDay,
      ...cls,
    };
  });

  const allAvailableUnitSectors = listPrintableUnitSectors({ db, unitId, yearMonth });
  const selectedSet =
    sectorScope === "SELECTED" ? new Set(selectedSectorIds || []) : null;

  const isPublishedSchedule = monthlySchedule.status === "PUBLISHED";
  const sortedSectors = sortSectorsPtBr(db?.sectors || []);

  // Coleta APENAS postos efetivamente ocupados por colaboradores reais (Seção 1.3),
  // incluindo colaboradores em RATEIO autorizados para a loja selecionada.
  const populatedSectors = [];
  for (const sec of sortedSectors) {
    if (selectedSet && !selectedSet.has(sec.id)) continue;

    const sectorRows = [];
    const seenEmpIdsInSector = new Set();
    const directPositions = (db?.workPositions || []).filter(
      (p) => p.unitId === unitId && p.sectorId === sec.id && p.status !== "DEACTIVATED"
    );
    const sharedRateioPositions = (db?.workPositions || []).filter(
      (p) => p.unitId !== unitId && p.sectorId === sec.id && p.status !== "DEACTIVATED"
    );
    const positionsInSector = [...directPositions, ...sharedRateioPositions];

    for (const pos of positionsInSector) {
      const alloc = positionAllocations(db,pos.id,firstDay,lastDay)[0];
      if (!alloc) continue;

      const emp = employeesById[alloc.employeeId];
      if (!emp || !String(emp.fullName || "").trim()) continue;
      const isRateioPosVisible =
        Boolean(pos.isSharedRateio) &&
        (!Array.isArray(pos.authorizedUnitIds) ||
          pos.authorizedUnitIds.length === 0 ||
          pos.authorizedUnitIds.includes(unitId));
      if (
        pos.unitId !== unitId &&
        !isRateioPosVisible &&
        !(emp.isSharedRateio && (emp.authorizedUnitIds || []).includes(unitId))
      ) {
        continue;
      }
      if (seenEmpIdsInSector.has(emp.id)) continue;
      seenEmpIdsInSector.add(emp.id);

      const shift = shiftsById[alloc.workShiftId || pos.defaultShiftId] || null;
      const rule = rulesById[alloc.scheduleRuleId || pos.defaultRuleId] || null;
      const empEntries = Object.values(entriesByEmpDate[emp.id] || {});
      const workload = calculateEmployeeMonthlyWorkload({
        employeeEntries: empEntries,
        allocations: db?.allocations || [],
        shiftsById,
        marketCalendarByDate,
      });

      const fullName = String(emp.fullName).trim();
      const nameLines = wrapTextLines(fullName, maxNameCharsPerLine, 4);
      const lineCount = nameLines.length;
      const rowHeightMm =
        lineCount <= 1 ? 6.6 : lineCount === 2 ? 8.8 : lineCount === 3 ? 11.0 : 13.2;

      const cells = days.map((day) => {
        const holder = positionOccupant(db,pos.id,day.isoDate);
        const cellEmp = holder ? employeesById[holder.employeeId] : null;
        const entry = cellEmp ? entriesByEmpDate[cellEmp.id]?.[day.isoDate] || null : null;
        const resolvedStatus = !cellEmp ? "DEM" : entry?.status
          ? entry.status
          : resolveFallbackDayStatus({
              emp: cellEmp,
              isoDate: day.isoDate,
              marketDay: day.marketDay,
              unavailabilityEvents: db?.unavailabilityEvents,
              isPublished: isPublishedSchedule,
            });

        const cellPresentation = resolvePrintCellPresentation({
          status: resolvedStatus,
          rawLunchSlot: entry?.lunchSlot,
          day,
        });

        const sourceMeta = resolveMatchingUnavailabilityForCell({
          empId: cellEmp?.id,
          isoDate: day.isoDate,
          resolvedStatus,
          entry,
          unavailabilityEvents: db?.unavailabilityEvents,
          empEntriesByDate: entriesByEmpDate[cellEmp?.id] || null,
          monthDates,
          isPublished: isPublishedSchedule,
        });

        if (entry?.specialSunday && !sourceMeta) {
          if (resolvedStatus === "MEIO_EXP") return {...cellPresentation,displayText:"DE"};
          if (resolvedStatus === "F") return {...cellPresentation,displayText:"FC",isBlackRest:false,bgHex:"#142B4D",textHex:"#FFFFFF"};
        }
        return sourceMeta ? { ...cellPresentation, ...sourceMeta } : cellPresentation;
      });

      const cellSpans = buildRowCellSpans(cells, {
        dayColWidthMm,
        employeeName: fullName,
      });

      const shiftDisplay = formatShiftScheduleDisplay(shift);
      const shiftLabel = shiftDisplay.fullText;
      const ruleLabel = rule?.code || "—";
      const workloadLabel = workload
        ? `${workload.workedDaysCount}d · ${workload.totalEffectiveFormatted}h`
        : "";

      sectorRows.push({
        rowId: `${pos.id}_${emp.id}`,
        positionId: pos.id,
        positionCode: pos.isSharedRateio ? "RAT" : pos.code,
        positionTitle: pos.title || "",
        isSharedRateio: Boolean(pos.isSharedRateio),
        employeeId: emp.id,
        fullName,
        nameLines,
        rowHeightMm,
        shiftLabel,
        shiftBaseRange: shiftDisplay.baseRangeText,
        shiftOvertimeText: shiftDisplay.overtimeText,
        shiftHasOvertime: shiftDisplay.hasOvertime,
        ruleLabel,
        workloadLabel,
        cells,
        cellSpans,
      });
    }

    if (sectorRows.length > 0) {
      populatedSectors.push({
        sectorId: sec.id,
        sectorName: sec.name,
        totalEmployeesInSector: sectorRows.length,
        rows: sectorRows,
      });
    }
  }

  // Paginação vertical determinística:
  //   - Nunca deixa cabeçalho de setor isolado no fim da página
  //   - Nunca divide linha de colaborador entre duas páginas
  //   - Identifica "(continuação)" quando o setor prossegue na página seguinte
  const rawPages = [];
  let currentPage = { blocks: [], usedHeightMm: 0 };

  const pushCurrentPageAndReset = () => {
    if (currentPage.blocks.length > 0) {
      rawPages.push(currentPage);
      currentPage = { blocks: [], usedHeightMm: 0 };
    }
  };

  const hasAnyAbsenceNote = populatedSectors.some((sg) =>
    sg.rows.some((r) => (r.cellSpans || []).some((sp) => sp.needsFootnote))
  );
  const maxBodyMm = hasAnyAbsenceNote
    ? PRINT_GEOMETRY_MM.bodyMaxHeightMm - 6.0
    : PRINT_GEOMETRY_MM.bodyMaxHeightMm;
  const secHdrMm = PRINT_GEOMETRY_MM.sectorHeaderHeightMm;

  for (const sectorGroup of populatedSectors) {
    const minInitialRows = sectorGroup.rows.slice(
      0,
      Math.min(2, sectorGroup.rows.length)
    );
    const minInitialRowsMm =
      minInitialRows.reduce((acc, r) => acc + r.rowHeightMm, 0) || 6.6;

    if (
      currentPage.blocks.length > 0 &&
      currentPage.usedHeightMm + secHdrMm + minInitialRowsMm > maxBodyMm
    ) {
      pushCurrentPageAndReset();
    }

    let activeBlock = {
      sectorId: sectorGroup.sectorId,
      sectorName: sectorGroup.sectorName,
      displayTitle: sectorGroup.sectorName,
      isContinuation: false,
      totalEmployeesInSector: sectorGroup.totalEmployeesInSector,
      rows: [],
    };
    currentPage.blocks.push(activeBlock);
    currentPage.usedHeightMm += secHdrMm;

    for (const row of sectorGroup.rows) {
      if (
        activeBlock.rows.length > 0 &&
        currentPage.usedHeightMm + row.rowHeightMm > maxBodyMm
      ) {
        pushCurrentPageAndReset();
        activeBlock = {
          sectorId: sectorGroup.sectorId,
          sectorName: sectorGroup.sectorName,
          displayTitle: `${sectorGroup.sectorName} (continuação)`,
          isContinuation: true,
          totalEmployeesInSector: sectorGroup.totalEmployeesInSector,
          rows: [],
        };
        currentPage.blocks.push(activeBlock);
        currentPage.usedHeightMm += secHdrMm;
      }

      activeBlock.rows.push(row);
      currentPage.usedHeightMm += row.rowHeightMm;
    }
  }

  pushCurrentPageAndReset();

  if (rawPages.length === 0) {
    rawPages.push({ blocks: [], usedHeightMm: 0 });
  }

  const totalPages = rawPages.length;
  const totalEmployees = populatedSectors.reduce(
    (acc, s) => acc + s.totalEmployeesInSector,
    0
  );
  const totalSectors = populatedSectors.length;

  const pages = rawPages.map((p, idx) => {
    const notesSet = new Set();
    const absenceNotes = [];
    for (const blk of p.blocks) {
      for (const r of blk.rows) {
        for (const sp of r.cellSpans || []) {
          if (sp.needsFootnote && sp.footnoteText && !notesSet.has(sp.footnoteText)) {
            notesSet.add(sp.footnoteText);
            absenceNotes.push({
              employeeId: r.employeeId,
              employeeName: r.fullName,
              status: sp.status,
              fullRangeLabel: sp.fullRangeLabel,
              fullDescription: sp.fullDescription,
              text: sp.footnoteText,
            });
          }
        }
      }
    }
    return {
      pageNumber: idx + 1,
      totalPages,
      blocks: p.blocks,
      usedHeightMm: Number(p.usedHeightMm.toFixed(2)),
      pageEmployeeCount: p.blocks.reduce((acc, b) => acc + b.rows.length, 0),
      absenceNotes,
    };
  });

  const emittedDate = emittedAtISO ? new Date(emittedAtISO) : new Date();
  const pad2 = (n) => String(n).padStart(2, "0");
  const emittedAtFormatted = `${pad2(emittedDate.getDate())}/${pad2(
    emittedDate.getMonth() + 1
  )}/${emittedDate.getFullYear()} ${pad2(emittedDate.getHours())}:${pad2(
    emittedDate.getMinutes()
  )}`;

  const fileName = buildSchedulePdfFilename({
    unit,
    unitId,
    yearMonth,
    sectorScope,
    selectedSectorCount: totalSectors,
    totalSectorCount: allAvailableUnitSectors.length,
  });

  const scopeDescription =
    sectorScope === "SELECTED" && totalSectors < allAvailableUnitSectors.length
      ? `Setores selecionados (${totalSectors} de ${allAvailableUnitSectors.length})`
      : `Escala completa (${totalSectors} setor${totalSectors === 1 ? "" : "es"})`;

  const unitAddressParts = [
    unit.street ? [unit.street, unit.number].filter(Boolean).join(", ") : "",
    unit.complement || "",
    unit.neighborhood || "",
    [unit.city, unit.state].filter(Boolean).join("/"),
    unit.zipCode ? `CEP ${unit.zipCode}` : "",
  ].filter(Boolean);
  const unitAddressLine = unitAddressParts.join(" · ");
  const unitFiscalBase = unit.legalName || company.tradeName || unit.name || unitId;
  const unitFiscalLabel = unit.cnpj
    ? `${unitFiscalBase} · CNPJ ${unit.cnpj}`
    : `${unitFiscalBase} · CNPJ não informado (completar cadastro)`;

  return {
    geometry: {
      ...PRINT_GEOMETRY_MM,
      collabColWidthMm,
      journeyColWidthMm,
      dayColWidthMm: Number(dayColWidthMm.toFixed(4)),
    },
    companyName: company.tradeName || company.legalName || "União Supermercados",
    companyLegalName: unit.legalName || company.legalName || "Grupo União Supermercados",
    unitId,
    unitCode: unit.code || unitId,
    unitName: unit.name || unitId,
    unitLegalName: unit.legalName || "",
    unitCnpj: unit.cnpj || "",
    unitEstablishmentType: unit.establishmentType || "",
    unitCity: unit.city || "",
    unitState: unit.state || "",
    unitAddressLine,
    unitFiscalLabel,
    yearMonth,
    competenceLabel: formatCompetenceLabel(yearMonth),
    scheduleStatus: monthlySchedule.status || "DRAFT",
    scheduleStatusLabel: formatScheduleStatusLabel(monthlySchedule.status),
    versionNumber: monthlySchedule.versionNumber || 1,
    includeJourneyDetails: Boolean(includeJourneyDetails),
    sectorScope,
    scopeDescription,
    emittedAtFormatted,
    fileName,
    configuredLunchIntervals,
    headerLegendItems: [
      ...(rawMonthEntries.some(e => e.specialSunday && e.unitId === unitId) ?
        [{key:"sunday_event",label:"DE 07h-12h / FC Folga compensatória",bgHex:"#FDE68A",borderHex:"#B45309"}] : []),
      ...buildHeaderLegendItems(days),
    ],
    days,
    totalSectors,
    totalEmployees,
    totalPages,
    availableUnitSectors: allAvailableUnitSectors,
    pages,
  };
}
