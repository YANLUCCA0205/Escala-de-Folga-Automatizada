// =============================================================================
// OPERAÇÕES PURAS DE ESCALA E DISPONIBILIDADE (REV-08, REV-09, FASE P3)
// Compartilhadas diretamente entre os componentes React (ScheduleGridModule,
// EmployeesAndAvailabilityModule) e a suíte de testes automatizados reais.
//
// Garantias de isolamento (P3):
//   - Todas as 7 operações de planejamento aceitam `targetSectorId` (null = unidade
//     inteira; string = somente o setor selecionado).
//   - Pertinência setorial é avaliada por (colaborador, data) via alocação vigente,
//     preservando 100% de lançamentos, intervenções manuais, intervalos e cycleStates
//     fora do escopo selecionado — inclusive em transferências intra-mês e rateio.
//   - Férias (V), Licença-Maternidade (LM), INSS, Atestado (AT), ADM, DEM e FECHADO
//     são preservados obrigatoriamente em todas as operações (inclusive COPY/EMPTY).
// =============================================================================

import { reconcileTerminationAllocations, restoreNoticeAllocations, inheritedCellsForMonth } from "./positionContinuity.js";
import {
  balanceSectorSundayLunchSlots,
  computeDynamicEmploymentStatus,
  computeCycleStateFromEntries,
  getPreviousYearMonth,
  computeEmployeeRotationRanks,
  detectFutureScheduleImpact,
  generateEmployeeScheduleForMonth,
  getActiveAllocationOnDate,
  getEffectiveRuleForDate,
  getUnavailabilityOnDate,
  listDatesInYearMonth,
  normalizeScheduleRule,
} from "./scheduleEngine.js";
import {
  mapUnavailabilityEventToCellStatus,
  projectVacationCells,
} from "./schedulePrintDocument.js";

export { projectVacationCells };

export const PROTECTED_ABSENCE_STATUSES = new Set([
  "V",
  "LM",
  "INSS",
  "AT",
  "ADM",
  "DEM",
  "FECHADO",
]);

function isPositionVisibleInSelectedUnit(pos, selectedUnitId) {
  if (!pos || pos.status === "DEACTIVATED") return false;
  if (pos.unitId === selectedUnitId) return true;
  if (!pos.isSharedRateio) return false;
  return (
    !Array.isArray(pos.authorizedUnitIds) ||
    pos.authorizedUnitIds.length === 0 ||
    pos.authorizedUnitIds.includes(selectedUnitId)
  );
}

/**
 * Resolve a alocação ativa de um colaborador em uma data considerando tanto
 * alocações diretas na unidade quanto postos/colaboradores em RATEIO autorizados.
 */
export function resolveActiveAllocationInUnitOnDate({
  allocations = [],
  workPositions = [],
  employee,
  isoDate,
  selectedUnitId,
}) {
  if (!employee?.id || !isoDate) return null;
  const posById = new Map((workPositions || []).map((p) => [p.id, p]));

  // 1. Alocação direta na unidade selecionada
  const directAlloc = getActiveAllocationOnDate(allocations, employee.id, isoDate, selectedUnitId);
  if (directAlloc) {
    const pos = posById.get(directAlloc.workPositionId) || null;
    return {
      alloc: directAlloc,
      pos,
      sectorId: directAlloc.sectorId || pos?.sectorId || null,
      isRateio: Boolean(pos?.isSharedRateio || employee.isSharedRateio),
    };
  }

  // 2. Posto/colaborador compartilhado (RATEIO) autorizado para a unidade selecionada
  const anyAlloc = getActiveAllocationOnDate(allocations, employee.id, isoDate, null);
  if (!anyAlloc) return null;
  const pos = posById.get(anyAlloc.workPositionId) || null;
  const posRateioOk = pos ? isPositionVisibleInSelectedUnit(pos, selectedUnitId) : false;
  const empRateioOk =
    Boolean(employee.isSharedRateio) &&
    Array.isArray(employee.authorizedUnitIds) &&
    employee.authorizedUnitIds.includes(selectedUnitId);

  if (posRateioOk || empRateioOk) {
    return {
      alloc: anyAlloc,
      pos,
      sectorId: anyAlloc.sectorId || pos?.sectorId || null,
      isRateio: true,
    };
  }

  return null;
}

/**
 * Determina o setor efetivo de um lançamento na data (respeitando transferências intra-mês).
 */
export function resolveEntrySectorOnDate({
  entry,
  allocations = [],
  workPositions = [],
  employeesById = new Map(),
  selectedUnitId,
}) {
  if (!entry) return null;
  const emp = employeesById.get(entry.employeeId) || { id: entry.employeeId };
  const resolved = resolveActiveAllocationInUnitOnDate({
    allocations,
    workPositions,
    employee: emp,
    isoDate: entry.workDate,
    selectedUnitId,
  });
  return resolved?.sectorId || entry.sectorId || null;
}

/**
 * Resolve status obrigatório preservável em uma data (ADM, DEM, V, LM, INSS, AT, FECHADO).
 * Retorna null quando a data é um dia operacional normal (editável/calculável).
 */
export function resolveMandatoryPreservedStatus({
  employee,
  isoDate,
  existingEntry = null,
  unavailabilityEvents = [],
  marketCalendarByDate = {},
}) {
  if (employee?.hireDate && isoDate < employee.hireDate) return "ADM";
  if (
    (employee?.terminationDate && isoDate > employee.terminationDate) ||
    (employee?.noticePeriodEndDate && isoDate > employee.noticePeriodEndDate)
  ) {
    return "DEM";
  }

  const unavOnDate = getUnavailabilityOnDate(unavailabilityEvents || [], employee?.id, isoDate);
  const unavStatus = mapUnavailabilityEventToCellStatus(unavOnDate);
  if (unavStatus) return unavStatus;

  if (existingEntry && ["V", "LM", "INSS", "AT"].includes(existingEntry.status)) {
    return existingEntry.status;
  }

  if (marketCalendarByDate?.[isoDate]?.openingMode === "CLOSED") {
    return "FECHADO";
  }

  return null;
}

function resolveUnitEmployeesForMonth({
  draft,
  selectedUnitId,
  monthDates,
}) {
  const monthStartISO = monthDates[0] || "2026-01-01";
  const monthEndISO = monthDates[monthDates.length - 1] || "2026-01-31";
  const visibleRateioPosIds = new Set(
    (draft.workPositions || [])
      .filter((p) => p.unitId !== selectedUnitId && isPositionVisibleInSelectedUnit(p, selectedUnitId))
      .map((p) => p.id)
  );

  return (draft.employees || []).filter((emp) => {
    if ((emp.terminationDate && emp.terminationDate < monthStartISO) || (emp.noticePeriodEndDate && emp.noticePeriodEndDate < monthStartISO)) return false;
    if (emp.homeUnitId === selectedUnitId) return true;
    if (
      emp.isSharedRateio &&
      Array.isArray(emp.authorizedUnitIds) &&
      emp.authorizedUnitIds.includes(selectedUnitId)
    ) {
      return true;
    }
    return (draft.allocations || []).some(
      (a) =>
        a.employeeId === emp.id &&
        (a.unitId === selectedUnitId || visibleRateioPosIds.has(a.workPositionId)) &&
        a.startDate <= monthEndISO &&
        (!a.endDate || a.endDate >= monthStartISO)
    );
  });
}

function markMonthlyScheduleDraft(draft, selectedUnitId, selectedYearMonth, extra = {}) {
  if (!Array.isArray(draft.monthlySchedules)) {
    draft.monthlySchedules = [];
  }
  let ms = draft.monthlySchedules.find(
    (x) => x.unitId === selectedUnitId && x.yearMonth === selectedYearMonth
  );
  if (ms) {
    ms.status = "DRAFT";
    ms.impactWarning = null;
    delete ms.validatedEntriesHash;
    Object.assign(ms, extra);
  } else {
    ms = {
      id: `MS_${selectedUnitId}_${selectedYearMonth}`,
      unitId: selectedUnitId,
      yearMonth: selectedYearMonth,
      status: "DRAFT",
      versionNumber: 1,
      versionHistory: [],
      impactWarning: null,
      ...extra,
    };
    draft.monthlySchedules.push(ms);
  }
  return ms;
}

function detectBoundaryMaxConsecutiveConflict({
  combinedEntries,
  employee,
  allocations,
  ruleAssignments,
  rulesById,
  targetSectorId,
}) {
  const sorted = [...combinedEntries].sort((a, b) => a.workDate.localeCompare(b.workDate));
  let consecutive = 0;
  for (const en of sorted) {
    if (en.status === "T" || en.status === "MEIO_EXP") {
      consecutive += 1;
      const rule = getEffectiveRuleForDate({
        employeeId: employee.id,
        isoDate: en.workDate,
        allocations,
        ruleAssignments,
        rulesById,
      });
      const norm = normalizeScheduleRule(rule);
      const maxConsec = norm?.maxConsecutiveWorkDays || 6;
      if (consecutive > maxConsec) {
        return {
          employeeId: employee.id,
          employeeName: employee.fullName || employee.id,
          workDate: en.workDate,
          consecutiveWorkDays: consecutive,
          maxConsecutiveWorkDays: maxConsec,
          targetSectorId,
          message: `${employee.fullName || employee.id} atingiria ${consecutive} dias consecutivos em ${en.workDate} devido a lançamentos travados fora do setor selecionado (limite: ${maxConsec}). Revise manualmente ou recalcule a unidade inteira.`,
        };
      }
    } else {
      consecutive = 0;
    }
  }
  return null;
}

/**
 * Executa geração/recálculo mensal estritamente isolado em `selectedUnitId` e,
 * opcionalmente, em `targetSectorId`, preservando integralmente entradas,
 * intervenções manuais, intervalos e `cycleStates` fora do escopo.
 */
export function computeUnitMonthGeneration({
  draft,
  selectedUnitId,
  selectedYearMonth,
  prevYearMonth,
  monthDates = [],
  rulesById = {},
  shiftsById = {},
  marketCalendarByDate = {},
  shouldPreserve = true,
  targetSectorId = null,
}) {
  const effectiveMonthDates =
    monthDates && monthDates.length > 0 ? monthDates : listDatesInYearMonth(selectedYearMonth);
  const lastMonthDate = effectiveMonthDates[effectiveMonthDates.length - 1];
  const prevAll = draft.dailyEntriesByMonth?.[prevYearMonth] || [];
  const existingCur = draft.dailyEntriesByMonth?.[selectedYearMonth] || [];
  const employeesById = new Map((draft.employees || []).map((e) => [e.id, e]));
  const empHomeById = new Map((draft.employees || []).map((e) => [e.id, e.homeUnitId]));
  const resolveEntryUnit = (e) => e.unitId || empHomeById.get(e.employeeId) || selectedUnitId;

  const otherUnitsEntries = existingCur.filter((e) => resolveEntryUnit(e) !== selectedUnitId);
  const curUnitEntries = existingCur.filter((e) => resolveEntryUnit(e) === selectedUnitId);

  const isInTargetScopeEntry = (e) => {
    if (!targetSectorId) return true;
    const secId = resolveEntrySectorOnDate({
      entry: e,
      allocations: draft.allocations,
      workPositions: draft.workPositions,
      employeesById,
      selectedUnitId,
    });
    return secId === targetSectorId;
  };

  const preservedOutOfScopeEntries = targetSectorId
    ? curUnitEntries.filter((e) => !isInTargetScopeEntry(e))
    : [];
  const curInScopeEntries = targetSectorId
    ? curUnitEntries.filter((e) => isInTargetScopeEntry(e))
    : curUnitEntries;

  const unitTargetEmployees = resolveUnitEmployeesForMonth({
    draft,
    selectedUnitId,
    monthDates: effectiveMonthDates,
  });

  // Determina por colaborador quais datas pertencem ao setor alvo
  const empInScopeDatesMap = new Map();
  const empOutOfScopeEntriesMap = new Map();
  const scopedEmployees = [];

  for (const emp of unitTargetEmployees) {
    if (!targetSectorId) {
      scopedEmployees.push(emp);
      continue;
    }
    const inDates = new Set();
    for (const dt of effectiveMonthDates) {
      const resolved = resolveActiveAllocationInUnitOnDate({
        allocations: draft.allocations,
        workPositions: draft.workPositions,
        employee: emp,
        isoDate: dt,
        selectedUnitId,
      });
      if (resolved?.sectorId === targetSectorId) {
        inDates.add(dt);
      }
    }
    if (inDates.size > 0) {
      empInScopeDatesMap.set(emp.id, inDates);
      const outEntries = preservedOutOfScopeEntries.filter((e) => e.employeeId === emp.id);
      empOutOfScopeEntriesMap.set(emp.id, outEntries);
      scopedEmployees.push(emp);
    }
  }

  const draftRanks = computeEmployeeRotationRanks({
    employees: draft.employees,
    allocations: draft.allocations,
    workPositions: draft.workPositions,
    ruleAssignments: draft.ruleAssignments || [],
    rulesById,
    unitId: selectedUnitId,
    yearMonth: selectedYearMonth,
  });

  const unitGeneratedEntries = [];
  const updatedCycleEmpIds = new Set();
  const generatedCycleStates = [];
  const scopeBoundaryConflicts = [];

  scopedEmployees.forEach((emp, empIdx) => {
    const empPrev = prevAll.filter((e) => e.employeeId === emp.id);
    const inDatesSet = empInScopeDatesMap.get(emp.id) || null;
    const outAnchors = empOutOfScopeEntriesMap.get(emp.id) || [];
    const empCurManualMap = {};

    // 1. Quando shouldPreserve=true, preserva edições manuais dentro do escopo
    if (shouldPreserve) {
      curInScopeEntries
        .filter(
          (e) =>
            e.employeeId === emp.id &&
            e.origin === "MANUAL_OVERRIDE" &&
            e.status !== "EMPTY"
        )
        .forEach((e) => {
          empCurManualMap[e.workDate] = e;
        });
    }

    // 2. Transferência intra-mês: lançamentos fora do setor selecionado atuam SEMPRE como
    //    âncoras imutáveis para manter continuidade sem nunca modificar dias fora do escopo!
    for (const anchor of outAnchors) {
      if (anchor.status && anchor.status !== "EMPTY") {
        empCurManualMap[anchor.workDate] = anchor;
      }
    }

    // A simulação reservou a compensação enquanto a competência ainda não existia.
    // Reproduzir a primeira semana prevista evita que o motor conceda uma terceira folga.
    const reservation = empPrev.find(e => e.unitId === selectedUnitId && e.status === "MEIO_EXP" &&
      e.specialSunday?.projected && e.specialSunday.rest.startsWith(selectedYearMonth))?.specialSunday;
    const reservedDays = new Set();
    for (const seed of reservation?.week || []) {
      const d = seed.workDate;
      if (empCurManualMap[d] || (targetSectorId && !inDatesSet?.has(d))) continue;
      const alloc = getActiveAllocationOnDate(draft.allocations,emp.id,d);
      if (!alloc || alloc.workPositionId !== seed.workPositionId ||
          (marketCalendarByDate[d] && marketCalendarByDate[d].openingMode !== "FULL_DAY")) continue;
      const compensating = d === reservation.rest;
      empCurManualMap[d] = {employeeId:emp.id,workDate:d,status:compensating ? "F" : seed.status,
        origin:"MANUAL_OVERRIDE",lunchSlot:null,
        ...(compensating ? {specialSunday:{...reservation,original:{status:"T",origin:"AUTO_GENERATED",lunchSlot:null}}} : {})};
      reservedDays.add(d);
    }
    const effectivePreserveForEmp = shouldPreserve || outAnchors.length > 0 || reservedDays.size > 0;

    const prevCycle =
      (draft.cycleStates || []).find(
        (cs) =>
          cs.employeeId === emp.id &&
          cs.yearMonth === prevYearMonth &&
          (!cs.unitId || cs.unitId === selectedUnitId)
      ) ||
      (draft.cycleStates || []).find(
        (cs) => cs.employeeId === emp.id && cs.yearMonth === prevYearMonth
      );

    const inherited = inheritedCellsForMonth({draft, employee:emp, yearMonth:selectedYearMonth, rulesById});
    const res = generateEmployeeScheduleForMonth({
      employee: emp,
      yearMonth: selectedYearMonth,
      allocations: draft.allocations,
      ruleAssignments: draft.ruleAssignments || [],
      rulesById,
      unavailabilityEvents: draft.unavailabilityEvents,
      marketCalendarByDate,
      previousMonthEntries: empPrev,
      previousCycleState: prevCycle || null,
      employeeRotationRank: draftRanks[emp.id] ?? empIdx,
      existingManualEntriesByDate: empCurManualMap,
      preserveManualOverrides: effectivePreserveForEmp,
    });

    for (const e of res.entries) {
      if (reservedDays.has(e.workDate) && e.origin === "MANUAL_OVERRIDE") e.origin = "AUTO_GENERATED";
    }
    // A sequência prevista para o posto é herdada sem copiar ausências pessoais.
    res.entries = res.entries.map(e => inherited.has(e.workDate) && !reservedDays.has(e.workDate) && !PROTECTED_ABSENCE_STATUSES.has(e.status) && !(shouldPreserve && empCurManualMap[e.workDate]) ? inherited.get(e.workDate) : e);
    if (inherited.size) res.endCycleState = computeCycleStateFromEntries({
      employee:emp, entriesUpToDate:[...empPrev,...(inherited.virtualEntries || []).filter(e=>e.workDate<res.entries.find(x=>inherited.has(x.workDate))?.workDate).map(e=>({...e,employeeId:emp.id})),...res.entries.filter(e=>e.status!=="ADM")], lastFlexRotationIndex:inherited.endCycleState?.flexRotationIndex ?? res.endCycleState.flexRotationIndex,
      unavailabilityEvents:draft.unavailabilityEvents,allocations:draft.allocations,ruleAssignments:draft.ruleAssignments,rulesById,previousCycleState:prevCycle
    });

    // Filtra estritamente as entradas que pertencem à unidade e (se definido) ao setor alvo
    const filteredEntries = res.entries
      .filter((e) => {
        if (targetSectorId) {
          return inDatesSet?.has(e.workDate);
        }
        const resolved = resolveActiveAllocationInUnitOnDate({
          allocations: draft.allocations,
          workPositions: draft.workPositions,
          employee: emp,
          isoDate: e.workDate,
          selectedUnitId,
        });
        if (resolved) return true;
        return (e.unitId || emp.homeUnitId) === selectedUnitId;
      })
      .map((e) => ({
        ...e,
        unitId: selectedUnitId,
        sectorId: targetSectorId || e.sectorId || null,
      }));

    if (filteredEntries.length > 0) {
      unitGeneratedEntries.push(...filteredEntries);

      // Verifica se algum limite de dias consecutivos ficou impossível na fronteira com âncoras fora do escopo
      if (targetSectorId && outAnchors.length > 0) {
        const boundaryConflict = detectBoundaryMaxConsecutiveConflict({
          combinedEntries: [...outAnchors, ...filteredEntries],
          employee: emp,
          allocations: draft.allocations,
          ruleAssignments: draft.ruleAssignments || [],
          rulesById,
          targetSectorId,
        });
        if (boundaryConflict) {
          scopeBoundaryConflicts.push(boundaryConflict);
        }
      }

      // Atualiza cycleState apenas se o colaborador pertence ao escopo no final da competência
      // (ou quando a geração é de unidade inteira)
      const endAlloc = resolveActiveAllocationInUnitOnDate({
        allocations: draft.allocations,
        workPositions: draft.workPositions,
        employee: emp,
        isoDate: lastMonthDate,
        selectedUnitId,
      });
      const shouldUpdateCycle =
        !targetSectorId ||
        !endAlloc ||
        endAlloc.sectorId === targetSectorId ||
        inDatesSet?.has(lastMonthDate);

      if (shouldUpdateCycle) {
        updatedCycleEmpIds.add(emp.id);
        generatedCycleStates.push({
          ...res.endCycleState,
          unitId: selectedUnitId,
          yearMonth: selectedYearMonth,
        });
      }
    }
  });

  // Preserva integralmente cycleStates de outras competências, outras unidades e colaboradores fora do setor
  const nextCycleStates = (draft.cycleStates || []).filter((cs) => {
    if (cs.yearMonth !== selectedYearMonth) return true;
    const csUnit = cs.unitId || empHomeById.get(cs.employeeId) || selectedUnitId;
    if (csUnit !== selectedUnitId) return true;
    if (!targetSectorId) return false;
    return !updatedCycleEmpIds.has(cs.employeeId);
  });
  nextCycleStates.push(...generatedCycleStates);

  // Balanceamento de intervalos de domingo restrito estritamente ao escopo gerado
  const balancedInScopeEntries = balanceSectorSundayLunchSlots({
    entries: unitGeneratedEntries,
    allocations: draft.allocations,
    shiftsById,
    preserveManual: shouldPreserve,
  });

  const balancedAll = [
    ...otherUnitsEntries,
    ...preservedOutOfScopeEntries,
    ...balancedInScopeEntries,
  ];

  const prevByEmpDate = new Map(
    curInScopeEntries.map((e) => [`${e.employeeId}_${e.workDate}`, e])
  );

  let changedCellsCount = 0;
  let restCount = 0;
  let sundayIntervalCount = 0;
  const processedEmployees = new Set();

  for (const entry of balancedInScopeEntries) {
    processedEmployees.add(entry.employeeId);
    if (entry.status === "F" || entry.status === "A") restCount += 1;
    if (entry.lunchSlot) sundayIntervalCount += 1;
    const old = prevByEmpDate.get(`${entry.employeeId}_${entry.workDate}`);
    if (
      !old ||
      old.status !== entry.status ||
      (old.lunchSlot || null) !== (entry.lunchSlot || null)
    ) {
      changedCellsCount += 1;
    }
  }

  return {
    balancedAll,
    nextCycleStates,
    changedCellsCount,
    restCount,
    sundayIntervalCount,
    employeesCount: processedEmployees.size,
    affectedEmployeeIds: Array.from(processedEmployees),
    scopeBoundaryConflicts,
    effectivePreserve: shouldPreserve,
    targetSectorId,
  };
}

/**
 * Limpa lançamentos operacionais estritamente na unidade e (opcionalmente) setor selecionados,
 * preservando V, LM, INSS, AT, ADM, DEM, FECHADO e 100% dos demais setores/unidades.
 */
export function applyUnitClearMonth({
  draft,
  selectedUnitId,
  selectedYearMonth,
  targetSectorId = null,
}) {
  const list = draft.dailyEntriesByMonth?.[selectedYearMonth] || [];
  const employeesById = new Map((draft.employees || []).map((e) => [e.id, e]));
  const homeMap = new Map((draft.employees || []).map((e) => [e.id, e.homeUnitId]));

  let clearedCount = 0;
  let preservedMandatoryCount = 0;
  const affectedEmpIds = new Set();

  draft.dailyEntriesByMonth[selectedYearMonth] = list.map((e) => {
    const entryUnit = e.unitId || homeMap.get(e.employeeId) || selectedUnitId;
    if (entryUnit !== selectedUnitId) return e;

    if (targetSectorId) {
      const entrySec = resolveEntrySectorOnDate({
        entry: e,
        allocations: draft.allocations,
        workPositions: draft.workPositions,
        employeesById,
        selectedUnitId,
      });
      if (entrySec !== targetSectorId) return e;
    }

    if (PROTECTED_ABSENCE_STATUSES.has(e.status)) {
      preservedMandatoryCount += 1;
      return e;
    }

    clearedCount += 1;
    affectedEmpIds.add(e.employeeId);
    return {
      ...e,
      status: "EMPTY",
      lunchSlot: null,
      origin: "MANUAL_EMPTY_DRAFT",
    };
  });

  markMonthlyScheduleDraft(draft, selectedUnitId, selectedYearMonth);

  return {
    clearedCount,
    preservedMandatoryCount,
    employeesCount: affectedEmpIds.size,
    targetSectorId,
  };
}

/**
 * Constrói escala manual (EMPTY, COPY ou CONVERT_DRAFT) estritamente isolada na unidade
 * e (opcionalmente) setor selecionados, preservando integralmente indisponibilidades
 * obrigatórias (V, LM, INSS, AT, ADM, DEM, FECHADO) e todos os demais setores/unidades.
 */
export function applyUnitManualBuild({
  draft,
  mode,
  selectedUnitId,
  selectedYearMonth,
  manualCopySourceMonth = "",
  monthDates = [],
  marketCalendarByDate = {},
  targetSectorId = null,
}) {
  const effectiveMonthDates =
    monthDates && monthDates.length > 0 ? monthDates : listDatesInYearMonth(selectedYearMonth);
  const employeesById = new Map((draft.employees || []).map((e) => [e.id, e]));
  const homeMap = new Map((draft.employees || []).map((e) => [e.id, e.homeUnitId]));
  const existingAll = draft.dailyEntriesByMonth?.[selectedYearMonth] || [];

  const existingOtherUnits = existingAll.filter(
    (e) => (e.unitId || homeMap.get(e.employeeId) || selectedUnitId) !== selectedUnitId
  );
  const curUnitEntries = existingAll.filter(
    (e) => (e.unitId || homeMap.get(e.employeeId) || selectedUnitId) === selectedUnitId
  );

  const isInTargetScopeEntry = (e) => {
    if (!targetSectorId) return true;
    const secId = resolveEntrySectorOnDate({
      entry: e,
      allocations: draft.allocations,
      workPositions: draft.workPositions,
      employeesById,
      selectedUnitId,
    });
    return secId === targetSectorId;
  };

  const preservedOutOfScopeEntries = targetSectorId
    ? curUnitEntries.filter((e) => !isInTargetScopeEntry(e))
    : [];
  const curInScopeEntries = targetSectorId
    ? curUnitEntries.filter((e) => isInTargetScopeEntry(e))
    : curUnitEntries;

  const curInScopeByEmpDate = new Map(
    curInScopeEntries.map((e) => [`${e.employeeId}_${e.workDate}`, e])
  );

  const unitEmployees = resolveUnitEmployeesForMonth({
    draft,
    selectedUnitId,
    monthDates: effectiveMonthDates,
  });

  let affectedEntriesCount = 0;
  let preservedMandatoryCount = 0;
  const affectedEmpIds = new Set();

  if (mode === "EMPTY") {
    const emptyEntries = [];
    for (const emp of unitEmployees) {
      for (const isoDate of effectiveMonthDates) {
        const resolved = resolveActiveAllocationInUnitOnDate({
          allocations: draft.allocations,
          workPositions: draft.workPositions,
          employee: emp,
          isoDate,
          selectedUnitId,
        });
        if (!resolved) continue;
        if (targetSectorId && resolved.sectorId !== targetSectorId) continue;

        const existing = curInScopeByEmpDate.get(`${emp.id}_${isoDate}`) || null;
        const preservedStatus = resolveMandatoryPreservedStatus({
          employee: emp,
          isoDate,
          existingEntry: existing,
          unavailabilityEvents: draft.unavailabilityEvents || [],
          marketCalendarByDate,
        });

        if (preservedStatus) {
          preservedMandatoryCount += 1;
        } else {
          affectedEntriesCount += 1;
        }
        affectedEmpIds.add(emp.id);

        emptyEntries.push({
          employeeId: emp.id,
          workPositionId: resolved.alloc.workPositionId,
          unitId: selectedUnitId,
          sectorId: resolved.sectorId,
          workDate: isoDate,
          status: preservedStatus || "EMPTY",
          origin: preservedStatus ? "AUTO_GENERATED" : "MANUAL_EMPTY_DRAFT",
          lunchSlot: null,
          ruleId: resolved.alloc.scheduleRuleId,
        });
      }
    }
    draft.dailyEntriesByMonth[selectedYearMonth] = [
      ...existingOtherUnits,
      ...preservedOutOfScopeEntries,
      ...emptyEntries,
    ];
  } else if (mode === "COPY") {
    const sourceEntries = (draft.dailyEntriesByMonth?.[manualCopySourceMonth] || []).filter(
      (e) => (e.unitId || homeMap.get(e.employeeId) || selectedUnitId) === selectedUnitId
    );
    const copiedEntries = [];

    for (const emp of unitEmployees) {
      for (const isoDate of effectiveMonthDates) {
        const resolved = resolveActiveAllocationInUnitOnDate({
          allocations: draft.allocations,
          workPositions: draft.workPositions,
          employee: emp,
          isoDate,
          selectedUnitId,
        });
        if (!resolved) continue;
        if (targetSectorId && resolved.sectorId !== targetSectorId) continue;

        const existing = curInScopeByEmpDate.get(`${emp.id}_${isoDate}`) || null;
        // 1. NUNCA sobrescrever indisponibilidade/admissão/desligamento/fechado da competência de destino
        const mandatoryTargetStatus = resolveMandatoryPreservedStatus({
          employee: emp,
          isoDate,
          existingEntry: existing,
          unavailabilityEvents: draft.unavailabilityEvents || [],
          marketCalendarByDate,
        });

        affectedEmpIds.add(emp.id);
        if (mandatoryTargetStatus) {
          preservedMandatoryCount += 1;
          copiedEntries.push({
            employeeId: emp.id,
            workPositionId: resolved.alloc.workPositionId,
            unitId: selectedUnitId,
            sectorId: resolved.sectorId,
            workDate: isoDate,
            status: mandatoryTargetStatus,
            origin: "AUTO_GENERATED",
            lunchSlot: null,
            ruleId: resolved.alloc.scheduleRuleId,
          });
          continue;
        }

        // 2. NUNCA importar afastamentos/férias/fechamentos exclusivos da competência de origem
        const dayStr = isoDate.slice(8, 10);
        const srcMatch = sourceEntries.find(
          (e) => e.employeeId === emp.id && e.workDate.endsWith(`-${dayStr}`)
        );
        const srcStatus = srcMatch?.status || "T";
        const safeCopiedStatus =
          PROTECTED_ABSENCE_STATUSES.has(srcStatus) || srcStatus === "EMPTY"
            ? "T"
            : srcStatus;
        const safeLunchSlot =
          safeCopiedStatus === "T" || safeCopiedStatus === "MEIO_EXP"
            ? srcMatch?.lunchSlot || null
            : null;

        affectedEntriesCount += 1;
        copiedEntries.push({
          employeeId: emp.id,
          workPositionId: resolved.alloc.workPositionId,
          unitId: selectedUnitId,
          sectorId: resolved.sectorId,
          workDate: isoDate,
          status: safeCopiedStatus,
          origin: "MANUAL_OVERRIDE",
          lunchSlot: safeLunchSlot,
          ruleId: resolved.alloc.scheduleRuleId,
        });
      }
    }

    draft.dailyEntriesByMonth[selectedYearMonth] = [
      ...existingOtherUnits,
      ...preservedOutOfScopeEntries,
      ...copiedEntries,
    ];
  } else if (mode === "CONVERT_DRAFT") {
    const converted = curInScopeEntries.map((e) => {
      affectedEmpIds.add(e.employeeId);
      if (PROTECTED_ABSENCE_STATUSES.has(e.status)) {
        preservedMandatoryCount += 1;
        return e;
      }
      affectedEntriesCount += 1;
      return {
        ...e,
        origin: "MANUAL_OVERRIDE",
      };
    });
    draft.dailyEntriesByMonth[selectedYearMonth] = [
      ...existingOtherUnits,
      ...preservedOutOfScopeEntries,
      ...converted,
    ];
  }

  markMonthlyScheduleDraft(draft, selectedUnitId, selectedYearMonth);

  return {
    mode,
    affectedEntriesCount,
    preservedMandatoryCount,
    employeesCount: affectedEmpIds.size,
    targetSectorId,
  };
}

/**
 * Balanceia intervalos de domingo/feriado (faixas 1 a 4) estritamente na unidade e
 * (opcionalmente) setor selecionados, preservando 100% dos demais setores e ajustes manuais.
 */
export function applyUnitSundayLunchRebalance({
  draft,
  selectedUnitId,
  selectedYearMonth,
  shiftsById = {},
  targetSectorId = null,
}) {
  const cur = draft.dailyEntriesByMonth?.[selectedYearMonth] || [];
  const employeesById = new Map((draft.employees || []).map((e) => [e.id, e]));
  const homeMap = new Map((draft.employees || []).map((e) => [e.id, e.homeUnitId]));

  const otherUnits = cur.filter(
    (e) => (e.unitId || homeMap.get(e.employeeId) || selectedUnitId) !== selectedUnitId
  );
  const unitEntries = cur.filter(
    (e) => (e.unitId || homeMap.get(e.employeeId) || selectedUnitId) === selectedUnitId
  );

  const isInScope = (e) => {
    if (!targetSectorId) return true;
    const secId = resolveEntrySectorOnDate({
      entry: e,
      allocations: draft.allocations,
      workPositions: draft.workPositions,
      employeesById,
      selectedUnitId,
    });
    return secId === targetSectorId;
  };

  const preservedOutOfScope = targetSectorId ? unitEntries.filter((e) => !isInScope(e)) : [];
  const inScopeEntries = targetSectorId ? unitEntries.filter((e) => isInScope(e)) : unitEntries;

  const balancedInScope = balanceSectorSundayLunchSlots({
    entries: inScopeEntries,
    allocations: draft.allocations,
    shiftsById,
    preserveManual: true,
  });

  const beforeMap = new Map(inScopeEntries.map((e) => [`${e.employeeId}_${e.workDate}`, e.lunchSlot || null]));
  let changedSlotsCount = 0;
  const affectedEmpIds = new Set();
  for (const en of balancedInScope) {
    if ((en.lunchSlot || null) !== beforeMap.get(`${en.employeeId}_${en.workDate}`)) {
      changedSlotsCount += 1;
      affectedEmpIds.add(en.employeeId);
    }
  }

  draft.dailyEntriesByMonth[selectedYearMonth] = [
    ...otherUnits,
    ...preservedOutOfScope,
    ...balancedInScope,
  ];
  markMonthlyScheduleDraft(draft, selectedUnitId, selectedYearMonth);

  return {
    changedSlotsCount,
    employeesCount: affectedEmpIds.size,
    totalEvaluatedEntries: inScopeEntries.length,
    targetSectorId,
  };
}

/**
 * Calcula resumo prévio de impacto para exibição no modal de confirmação (Seção 6.1).
 */
export function previewPlanningOperationScope({
  db,
  operation,
  selectedUnitId,
  selectedYearMonth,
  monthDates = [],
  targetSectorId = null,
  marketCalendarByDate = {},
}) {
  const effectiveMonthDates =
    monthDates && monthDates.length > 0 ? monthDates : listDatesInYearMonth(selectedYearMonth);
  const employeesById = new Map((db?.employees || []).map((e) => [e.id, e]));
  const homeMap = new Map((db?.employees || []).map((e) => [e.id, e.homeUnitId]));
  const curEntries = (db?.dailyEntriesByMonth?.[selectedYearMonth] || []).filter(
    (e) => (e.unitId || homeMap.get(e.employeeId) || selectedUnitId) === selectedUnitId
  );

  const inScopeEntries = curEntries.filter((e) => {
    if (!targetSectorId) return true;
    const sec = resolveEntrySectorOnDate({
      entry: e,
      allocations: db?.allocations || [],
      workPositions: db?.workPositions || [],
      employeesById,
      selectedUnitId,
    });
    return sec === targetSectorId;
  });

  const unitEmps = resolveUnitEmployeesForMonth({
    draft: db || {},
    selectedUnitId,
    monthDates: effectiveMonthDates,
  });

  const affectedEmpIds = new Set();
  let potentialDaysCount = 0;
  let mandatoryDaysCount = 0;

  for (const emp of unitEmps) {
    for (const dt of effectiveMonthDates) {
      const resolved = resolveActiveAllocationInUnitOnDate({
        allocations: db?.allocations || [],
        workPositions: db?.workPositions || [],
        employee: emp,
        isoDate: dt,
        selectedUnitId,
      });
      if (!resolved) continue;
      if (targetSectorId && resolved.sectorId !== targetSectorId) continue;
      affectedEmpIds.add(emp.id);
      const existing = inScopeEntries.find((e) => e.employeeId === emp.id && e.workDate === dt);
      const mand = resolveMandatoryPreservedStatus({
        employee: emp,
        isoDate: dt,
        existingEntry: existing,
        unavailabilityEvents: db?.unavailabilityEvents || [],
        marketCalendarByDate,
      });
      if (mand) mandatoryDaysCount += 1;
      else potentialDaysCount += 1;
    }
  }

  const manualOverridesInScope = inScopeEntries.filter(
    (e) => e.origin === "MANUAL_OVERRIDE" && !PROTECTED_ABSENCE_STATUSES.has(e.status)
  ).length;

  const ms = (db?.monthlySchedules || []).find(
    (x) => x.unitId === selectedUnitId && x.yearMonth === selectedYearMonth
  );
  const unitObj = (db?.units || []).find((u) => u.id === selectedUnitId);
  const sectorObj = targetSectorId
    ? (db?.sectors || []).find((s) => s.id === targetSectorId)
    : null;

  const replacesManual =
    operation === "CLEAR" ||
    operation === "EMPTY" ||
    operation === "COPY" ||
    operation === "RECALC_ZERO";

  return {
    unitId: selectedUnitId,
    unitName: unitObj?.name || unitObj?.code || selectedUnitId,
    yearMonth: selectedYearMonth,
    targetSectorId,
    sectorName: sectorObj?.name || (targetSectorId ? targetSectorId : "Toda a unidade"),
    affectedEmployeesCount: affectedEmpIds.size,
    affectedEntriesCount:
      operation === "LUNCH_BALANCE"
        ? inScopeEntries.filter((e) => Boolean(e.lunchSlot)).length
        : potentialDaysCount,
    preservedMandatoryCount: mandatoryDaysCount,
    manualOverridesInScope,
    replacesManualOverrides: replacesManual,
    willDowngradeValidated: ms?.status === "VALIDATED",
  };
}

/**
 * Aplica validação ou publicação estritamente na unidade selecionada,
 * preservando `cycleStates` de todas as demais unidades.
 */
export function applyUnitLifecycleUpdate({
  draft,
  selectedUnitId,
  selectedYearMonth,
  newStatus,
  validationChecklist,
}) {
  let ms = (draft.monthlySchedules || []).find(
    (x) => x.unitId === selectedUnitId && x.yearMonth === selectedYearMonth
  );
  if (!ms) {
    ms = {
      id: `MS_${selectedUnitId}_${selectedYearMonth}`,
      unitId: selectedUnitId,
      yearMonth: selectedYearMonth,
      status: newStatus,
      versionNumber: 1,
      versionHistory: [],
    };
    draft.monthlySchedules.push(ms);
  } else {
    ms.status = newStatus;
    ms.impactWarning = null;
  }
  if (newStatus === "VALIDATED") ms.validatedAt = new Date().toISOString();
  if (newStatus === "PUBLISHED") ms.publishedAt = new Date().toISOString();

  const homeMap = new Map((draft.employees || []).map((e) => [e.id, e.homeUnitId]));
  draft.cycleStates = (draft.cycleStates || []).filter((cs) => {
    if (cs.yearMonth !== selectedYearMonth) return true;
    const csUnit = cs.unitId || homeMap.get(cs.employeeId) || selectedUnitId;
    return csUnit !== selectedUnitId;
  });
  draft.cycleStates.push(
    ...(validationChecklist?.computedCycleStates || []).map((cs) => ({
      ...cs,
      unitId: selectedUnitId,
      yearMonth: selectedYearMonth,
    }))
  );

  (draft.dailyEntriesByMonth?.[selectedYearMonth] || []).forEach((e) => {
    if (e.unitId === selectedUnitId && e.origin === "AUTO_GENERATED") {
      e.origin = newStatus;
    }
  });
}

// Atualiza só as células atingidas, na mesma mutação do cadastro. O plano
// anterior fica disponível para desfazer férias sem perder ajustes manuais.
function syncVacationEntries(draft, before, after, { authorizedUnitIds = null } = {}) {
  const ranges = [before, after].filter((ev) => ev?.eventType === "VACATION");
  if (!ranges.length) return;
  const allowedUnits = Array.isArray(authorizedUnitIds)
    ? new Set(authorizedUnitIds.filter(Boolean))
    : authorizedUnitIds instanceof Set
      ? authorizedUnitIds
      : null;
  const activeUnavailabilityEvents = (draft.unavailabilityEvents || []).filter(
    (ev) => ev?.scheduleSyncStatus !== "PENDING_SCHEDULE_REVISION"
  );
  const rulesById = Object.fromEntries((draft.scheduleRules || []).map((r) => [r.id, r]));
  const months = draft.dailyEntriesByMonth || {};
  const sortedMonths = Object.keys(months).sort();
  const changedChains = new Map(); // key: `${employeeId}|${unitId}` -> { employee, unitId, lastChangedMonth }

  for (const yearMonth of sortedMonths) {
    const entries = months[yearMonth] || [];
    const affected = entries.filter((e) =>
      ranges.some(
        (ev) =>
          ev.employeeId === e.employeeId && ev.startDate <= e.workDate && e.workDate <= ev.endDate
      )
    );
    for (const employeeId of new Set(affected.map((e) => e.employeeId))) {
      const employee = (draft.employees || []).find((e) => e.id === employeeId);
      if (!employee) continue;
      const owner = (e) => e.unitId || employee.homeUnitId;
      const cells = affected.filter((e) => e.employeeId === employeeId);
      for (const unitId of new Set(cells.map(owner))) {
        if (allowedUnits && unitId && !allowedUnits.has(unitId)) continue;
        const header = draft.monthlySchedules?.find(
          (m) => m.yearMonth === yearMonth && m.unitId === unitId
        );
        if (header?.status === "PUBLISHED") continue;
        const inScope = (e) => e.employeeId === employeeId && owner(e) === unitId;
        const prevMonth = getPreviousYearMonth(yearMonth);
        const previousMonthEntries = (months[prevMonth] || []).filter(inScope);
        const previousCycleState = draft.cycleStates?.find(
          (s) => inScope(s) && s.yearMonth === prevMonth
        );
        const context = {
          employee,
          yearMonth,
          rulesById,
          previousCycleState,
          previousMonthEntries,
          allocations: draft.allocations || [],
          ruleAssignments: draft.ruleAssignments || [],
          unavailabilityEvents: activeUnavailabilityEvents,
          marketCalendarByDate: Object.fromEntries(
            (draft.marketCalendarDays || [])
              .filter((c) => c.unitId === unitId)
              .map((c) => [c.calendarDate, c])
          ),
        };
        let generated;
        let changed = false;
        for (const cell of cells.filter(inScope)) {
          const mandatory = resolveMandatoryPreservedStatus({
            ...context,
            isoDate: cell.workDate,
          });
          if (mandatory === "V" && cell.status !== "V") {
            cell.beforeVacation = {
              status: cell.status,
              origin: cell.origin,
              lunchSlot: cell.lunchSlot ?? null,
            };
            Object.assign(cell, { status: "V", origin: "AUTO_GENERATED", lunchSlot: null });
          } else if (mandatory !== "V" && cell.status === "V") {
            if (mandatory) {
              Object.assign(cell, {
                status: mandatory,
                origin: "AUTO_GENERATED",
                lunchSlot: null,
              });
            } else if (cell.beforeVacation) {
              Object.assign(cell, cell.beforeVacation);
            } else {
              // Férias antigas ou geradas pelo motor, sem lançamento anterior.
              generated ??= generateEmployeeScheduleForMonth({
                ...context,
                employeeRotationRank:
                  computeEmployeeRotationRanks({
                    ...context,
                    unitId,
                    employees: draft.employees,
                    workPositions: draft.workPositions,
                  })[employeeId] ?? 0,
                existingManualEntriesByDate: Object.fromEntries(
                  entries
                    .filter(inScope)
                    .filter((e) => e.origin === "MANUAL_OVERRIDE" && e.status !== "V")
                    .map((e) => [e.workDate, e])
                ),
                preserveManualOverrides: true,
              }).entries;
              const day = generated.find((e) => e.workDate === cell.workDate);
              if (day) {
                Object.assign(cell, {
                  status: day.status,
                  origin: day.origin,
                  lunchSlot: day.lunchSlot,
                });
              }
            }
            delete cell.beforeVacation;
          } else continue;
          changed = true;
        }
        if (!changed) continue;
        if (header?.status === "VALIDATED") markMonthlyScheduleDraft(draft, unitId, yearMonth);
        const cycle = draft.cycleStates?.find((s) => inScope(s) && s.yearMonth === yearMonth);
        const state = computeCycleStateFromEntries({
          ...context,
          entriesUpToDate: [...previousMonthEntries, ...entries.filter(inScope)],
          lastFlexRotationIndex: cycle?.flexRotationIndex ?? previousCycleState?.flexRotationIndex,
        });
        if (cycle) Object.assign(cycle, state);
        else (draft.cycleStates ??= []).push({ ...state, yearMonth, unitId });
        changedChains.set(`${employeeId}|${unitId}`, {
          employee,
          employeeId,
          unitId,
          lastChangedMonth: yearMonth,
        });
      }
    }
  }

  // Propaga atualização de estado de continuidade e sinaliza impacto em competências futuras já geradas
  for (const { employee, employeeId, unitId, lastChangedMonth } of changedChains.values()) {
    const owner = (e) => e.unitId || employee.homeUnitId;
    const inScope = (e) => e.employeeId === employeeId && owner(e) === unitId;
    const marketCalendarByDate = Object.fromEntries(
      (draft.marketCalendarDays || [])
        .filter((c) => c.unitId === unitId)
        .map((c) => [c.calendarDate, c])
    );

    for (const futureYm of sortedMonths) {
      if (futureYm <= lastChangedMonth) continue;
      const futureEntries = (months[futureYm] || []).filter(inScope);
      if (futureEntries.length === 0) continue;
      const futureHeader = draft.monthlySchedules?.find(
        (m) => m.yearMonth === futureYm && m.unitId === unitId
      );
      if (futureHeader?.status === "PUBLISHED") continue;

      const prevYm = getPreviousYearMonth(futureYm);
      const prevEntries = (months[prevYm] || []).filter(inScope);
      const prevCycle = draft.cycleStates?.find((s) => inScope(s) && s.yearMonth === prevYm) || null;
      const cycle = draft.cycleStates?.find((s) => inScope(s) && s.yearMonth === futureYm);
      const state = computeCycleStateFromEntries({
        employee,
        entriesUpToDate: [...prevEntries, ...futureEntries],
        lastFlexRotationIndex: cycle?.flexRotationIndex ?? prevCycle?.flexRotationIndex,
        unavailabilityEvents: activeUnavailabilityEvents,
        allocations: draft.allocations || [],
        ruleAssignments: draft.ruleAssignments || [],
        rulesById,
        previousCycleState: prevCycle,
      });
      if (cycle) Object.assign(cycle, state);
      else (draft.cycleStates ??= []).push({ ...state, yearMonth: futureYm, unitId });

      if (futureHeader && futureHeader.status !== "PUBLISHED") {
        const impact = detectFutureScheduleImpact({
          employee,
          nextYearMonth: futureYm,
          currentNextMonthEntries: futureEntries,
          updatedCurrentMonthEntries: prevEntries,
          allocations: draft.allocations || [],
          ruleAssignments: draft.ruleAssignments || [],
          rulesById,
          unavailabilityEvents: activeUnavailabilityEvents,
          marketCalendarByDate,
          previousCycleState: prevCycle,
          employeeRotationRank:
            computeEmployeeRotationRanks({
              yearMonth: futureYm,
              unitId,
              employees: draft.employees,
              allocations: draft.allocations || [],
              workPositions: draft.workPositions || [],
              ruleAssignments: draft.ruleAssignments || [],
              rulesById,
            })[employeeId] ?? 0,
        });
        if (impact.isImpacted) {
          futureHeader.status = "IMPACTED_BY_PAST_CHANGE";
          futureHeader.impactWarning = `Alteração de férias de ${employee.fullName || employeeId} impacta ${impact.differences.length} dia(s) em ${futureYm}.`;
        }
      }
    }
  }
}

/**
 * Aplica salvamento de férias/afastamento no draft preservando desligamentos
 * administrativos independentes (REV-08) e isolando status funcional (AUD-07).
 */
export function applyUnavailabilitySaveToDraft({
  draft,
  editingUnavId = null,
  effectiveEmpId,
  unavType,
  unavStart,
  unavEnd,
  unavAccrualPeriod = "",
  unavNotes = "",
  syncStatus = "APPLIED",
  canManageContract = false,
  canEditSchedule = false,
  authorizedUnitIds = null,
  activeReferenceDate,
  eventId = null,
}) {
  const nowIso = new Date().toISOString();
  const prevEv = editingUnavId
    ? (draft.unavailabilityEvents || []).find((x) => x.id === editingUnavId) || null
    : null;

  if (editingUnavId) {
    const idx = draft.unavailabilityEvents.findIndex((x) => x.id === editingUnavId);
    if (idx >= 0) {
      draft.unavailabilityEvents[idx] = {
        ...draft.unavailabilityEvents[idx],
        employeeId: effectiveEmpId,
        eventType: unavType,
        startDate: unavStart,
        endDate: unavEnd,
        accrualPeriod: unavType === "VACATION" ? String(unavAccrualPeriod || "").trim() || null : null,
        scheduleSyncStatus: syncStatus,
        notes: unavNotes || "",
        updatedAt: nowIso,
      };
    }
  } else {
    draft.unavailabilityEvents.push({
      id: eventId || `UNAV_${effectiveEmpId}_${Date.now()}`,
      employeeId: effectiveEmpId,
      eventType: unavType,
      startDate: unavStart,
      endDate: unavEnd,
      accrualPeriod: unavType === "VACATION" ? String(unavAccrualPeriod || "").trim() || null : null,
      scheduleSyncStatus: syncStatus,
      cycleBehavior: "RESET_ON_RETURN",
      notes: unavNotes || "",
      updatedAt: nowIso,
    });
  }

  if (canEditSchedule && syncStatus === "APPLIED") {
    syncVacationEntries(
      draft,
      prevEv,
      {
        employeeId: effectiveEmpId,
        eventType: unavType,
        startDate: unavStart,
        endDate: unavEnd,
      },
      { authorizedUnitIds }
    );
  }
  const targetEmp = (draft.employees || []).find((empItem) => empItem.id === effectiveEmpId);
  if (targetEmp) {
    if (
      prevEv?.eventType === "NOTICE_PERIOD" &&
      unavType !== "NOTICE_PERIOD" &&
      canManageContract &&
      targetEmp.terminationSource === "NOTICE_PERIOD"
    ) {
      targetEmp.noticePeriodEndDate = null;
      targetEmp.terminationDate = null;
      targetEmp.terminationSource = null;
      restoreNoticeAllocations(draft,targetEmp,nowIso.slice(0,10),canEditSchedule);
    }

    if (unavType === "NOTICE_PERIOD" && canManageContract) {
      if (targetEmp.terminationSource === "NOTICE_PERIOD" && targetEmp.terminationDate !== unavEnd) {
        targetEmp.terminationDate = null; targetEmp.noticePeriodEndDate = null;
        restoreNoticeAllocations(draft,targetEmp,nowIso.slice(0,10),canEditSchedule);
      }
      targetEmp.noticePeriodEndDate = unavEnd;
      if (!targetEmp.terminationDate || targetEmp.terminationSource === "NOTICE_PERIOD") {
        targetEmp.terminationDate = unavEnd;
        targetEmp.terminationSource = "NOTICE_PERIOD";
        reconcileTerminationAllocations(draft,targetEmp,{today:nowIso.slice(0,10),source:"NOTICE_PERIOD",canEditSchedule:canEditSchedule && syncStatus === "APPLIED"});
      }
    }

    targetEmp.employmentStatus = computeDynamicEmploymentStatus({
      employee: targetEmp,
      unavailabilityEvents: draft.unavailabilityEvents,
      referenceDate: activeReferenceDate,
    });
    targetEmp.updatedAt = nowIso;
  }
}

/**
 * Aplica exclusão de evento de indisponibilidade preservando desligamentos
 * administrativos independentes (REV-08).
 */
export function applyUnavailabilityRemoveFromDraft({
  draft,
  evId,
  targetEv,
  canManageContract = false,
  canEditSchedule = false,
  authorizedUnitIds = null,
  activeReferenceDate,
}) {
  draft.unavailabilityEvents = (draft.unavailabilityEvents || []).filter((x) => x.id !== evId);
  if (canEditSchedule) syncVacationEntries(draft, targetEv, null, { authorizedUnitIds });
  const targetEmp = (draft.employees || []).find((empItem) => empItem.id === targetEv?.employeeId);
  if (targetEmp) {
    if (targetEv?.eventType === "NOTICE_PERIOD" && canManageContract) {
      if (targetEmp.noticePeriodEndDate === targetEv.endDate) {
        targetEmp.noticePeriodEndDate = null;
      }
      if (targetEmp.terminationSource === "NOTICE_PERIOD") {
        targetEmp.terminationDate = null;
        targetEmp.terminationSource = null;
        restoreNoticeAllocations(draft,targetEmp,new Date().toISOString().slice(0,10),canEditSchedule);
      }
    }
    targetEmp.employmentStatus = computeDynamicEmploymentStatus({
      employee: targetEmp,
      unavailabilityEvents: draft.unavailabilityEvents,
      referenceDate: activeReferenceDate,
    });
    targetEmp.updatedAt = new Date().toISOString();
  }
}

/**
 * Resolve a unidade proprietária única da partição `(unitId, 'schedule', YYYY-MM)`
 * para uma célula da grade — garantindo que colaboradores em postos rateados
 * persistam sempre na partição dona do registro, sem duplicação entre unidades (P4).
 */
export function resolveCellOwningUnitId({
  currentEntry = null,
  workPosition = null,
  employee = null,
  selectedUnitId = "",
}) {
  return (
    currentEntry?.unitId ||
    workPosition?.unitId ||
    employee?.homeUnitId ||
    selectedUnitId ||
    ""
  );
}

/**
 * Aplica um lote (1 ou N células) de edições manuais/pincel ou restaurações automáticas
 * sobre `draft`, garantindo:
 *   • Atualização in-place por `(employeeId, workDate)` respeitando a unidade proprietária
 *     (nunca duplica entradas de colaboradores em rateio).
 *   • Detecção de impacto em competência futura executada uma única vez por colaborador
 *     afetado no lote (evita N recálculos redundantes durante arraste do Modo Pincel).
 */
export function applyCellEditsBatchToDraft({
  draft,
  selectedUnitId,
  selectedYearMonth,
  prevYearMonth,
  nextYearMonth,
  rulesById,
  marketCalendarByDate,
  rotationRankByEmpId = {},
  edits = [],
}) {
  if (!draft.dailyEntriesByMonth[selectedYearMonth]) {
    draft.dailyEntriesByMonth[selectedYearMonth] = [];
  }
  const list = draft.dailyEntriesByMonth[selectedYearMonth];
  const affectedEmpMap = new Map();

  for (const edit of edits) {
    const {
      emp,
      pos,
      isoDate,
      nextStatus,
      nextLunchSlot,
      restoreAuto = false,
      curEntry = null,
      owningUnitId: explicitOwner = null,
      isVacantPlan = false,
      workPositionId = null,
    } = edit;
    if (!emp || !isoDate) continue;

    // Pré-escala de vaga aberta autorizada (sem titular): salva isoladamente em vacantPositionPlansByMonth
    if (isVacantPlan) {
      const targetPosId = workPositionId || pos?.id;
      const targetUnitId = explicitOwner || pos?.unitId || selectedUnitId;
      if (!targetPosId) continue;
      if (!draft.vacantPositionPlansByMonth) draft.vacantPositionPlansByMonth = {};
      if (!draft.vacantPositionPlansByMonth[selectedYearMonth]) {
        draft.vacantPositionPlansByMonth[selectedYearMonth] = [];
      }
      const planList = draft.vacantPositionPlansByMonth[selectedYearMonth];
      const existingIdx = planList.findIndex(
        (vp) =>
          vp.workPositionId === targetPosId &&
          vp.workDate === isoDate &&
          (!vp.unitId || vp.unitId === targetUnitId)
      );
      if (restoreAuto || nextStatus === "EMPTY" || !nextStatus) {
        if (existingIdx >= 0) planList.splice(existingIdx, 1);
      } else {
        const nextPlan = {
          unitId: targetUnitId,
          workPositionId: targetPosId,
          workDate: isoDate,
          status: nextStatus,
          lunchSlot: null,
          origin: "MANUAL_OVERRIDE",
        };
        if (existingIdx >= 0) planList[existingIdx] = nextPlan;
        else planList.push(nextPlan);
      }
      if (!draft.monthlySchedules) draft.monthlySchedules = [];
      const header = draft.monthlySchedules.find(
        (ms) => ms.unitId === targetUnitId && ms.yearMonth === selectedYearMonth
      );
      if (!header) {
        draft.monthlySchedules.push({
          id: `MS_${targetUnitId}_${selectedYearMonth}`,
          unitId: targetUnitId,
          yearMonth: selectedYearMonth,
          status: "DRAFT",
          versionNumber: 1,
          versionHistory: [],
        });
      } else if (header.status === "VALIDATED") {
        header.status = "DRAFT";
        delete header.validatedEntriesHash;
      }
      continue;
    }

    const owningUnitId =
      explicitOwner ||
      resolveCellOwningUnitId({
        currentEntry: curEntry,
        workPosition: pos,
        employee: emp,
        selectedUnitId,
      });

    const idx = list.findIndex(
      (e) =>
        e.employeeId === emp.id &&
        e.workDate === isoDate &&
        (!e.unitId || e.unitId === owningUnitId || e.unitId === selectedUnitId)
    );

    if (restoreAuto) {
      const target = idx >= 0 ? list[idx] : null;
      if (target) {
        target.origin = "AUTO_GENERATED";
      }
      const empIdx = (draft.employees || []).findIndex((x) => x.id === emp.id);
      const empPrev = (draft.dailyEntriesByMonth[prevYearMonth] || []).filter(
        (e) => e.employeeId === emp.id
      );
      const prevCycle = (draft.cycleStates || []).find(
        (cs) => cs.employeeId === emp.id && cs.yearMonth === prevYearMonth
      );
      const empCurManualMap = {};
      list
        .filter(
          (e) =>
            e.employeeId === emp.id &&
            e.workDate !== isoDate &&
            e.origin === "MANUAL_OVERRIDE"
        )
        .forEach((e) => {
          empCurManualMap[e.workDate] = e;
        });

      const res = generateEmployeeScheduleForMonth({
        employee: emp,
        yearMonth: selectedYearMonth,
        allocations: draft.allocations,
        ruleAssignments: draft.ruleAssignments || [],
        rulesById,
        unavailabilityEvents: draft.unavailabilityEvents,
        marketCalendarByDate,
        previousMonthEntries: empPrev,
        previousCycleState: prevCycle || null,
        employeeRotationRank: rotationRankByEmpId[emp.id] ?? Math.max(0, empIdx),
        existingManualEntriesByDate: empCurManualMap,
        preserveManualOverrides: true,
      });
      const autoForDay = res.entries.find((e) => e.workDate === isoDate);
      if (autoForDay) {
        const normalizedAuto = { ...autoForDay, unitId: owningUnitId };
        if (target) {
          Object.assign(target, normalizedAuto);
        } else {
          list.push(normalizedAuto);
        }
      }
      affectedEmpMap.set(emp.id, { emp, owningUnitId, lastIsoDate: isoDate });
      continue;
    }

    const updatedEntry = {
      employeeId: emp.id,
      workPositionId: pos?.id || curEntry?.workPositionId || null,
      unitId: owningUnitId,
      sectorId: pos?.sectorId || curEntry?.sectorId || null,
      workDate: isoDate,
      status: nextStatus,
      origin: "MANUAL_OVERRIDE",
      lunchSlot: nextLunchSlot,
      ruleId: curEntry?.ruleId || pos?.defaultRuleId || null,
    };

    if (idx >= 0) {
      list[idx] = updatedEntry;
    } else {
      list.push(updatedEntry);
    }

    affectedEmpMap.set(emp.id, { emp, owningUnitId, lastIsoDate: isoDate });
  }

  // Detecção de impacto futuro consolidada (1 vez por colaborador afetado no lote)
  const impactReports = [];
  const nextList = draft.dailyEntriesByMonth[nextYearMonth] || [];
  if (nextList.length > 0) {
    for (const { emp, owningUnitId, lastIsoDate } of affectedEmpMap.values()) {
      const empNextEntries = nextList.filter((e) => e.employeeId === emp.id);
      if (empNextEntries.length === 0) continue;

      const empUpdatedCur = list.filter((e) => e.employeeId === emp.id);
      const curCycle = (draft.cycleStates || []).find(
        (cs) => cs.employeeId === emp.id && cs.yearMonth === selectedYearMonth
      );
      const impact = detectFutureScheduleImpact({
        employee: emp,
        nextYearMonth,
        currentNextMonthEntries: empNextEntries,
        updatedCurrentMonthEntries: empUpdatedCur,
        allocations: draft.allocations,
        ruleAssignments: draft.ruleAssignments || [],
        rulesById,
        unavailabilityEvents: draft.unavailabilityEvents,
        marketCalendarByDate,
        previousCycleState: curCycle || null,
        employeeRotationRank: rotationRankByEmpId[emp.id] ?? 0,
      });

      if (impact.isImpacted) {
        impactReports.push(impact);
        const headerUnitId = owningUnitId || selectedUnitId;
        const nextHeader = (draft.monthlySchedules || []).find(
          (ms) => ms.unitId === headerUnitId && ms.yearMonth === nextYearMonth
        );
        if (nextHeader && nextHeader.status !== "PUBLISHED") {
          nextHeader.status = "IMPACTED_BY_PAST_CHANGE";
          nextHeader.impactWarning = `Edição manual de ${emp.fullName} em ${lastIsoDate} impacta ${impact.differences.length} dia(s) em ${nextYearMonth}.`;
        }
      }
    }
  }

  return {
    appliedCount: edits.length,
    impactReports,
  };
}

/**
 * Compara alterações locais pendentes do Modo Edição com o estado mais recente
 * carregado do servidor após um REVISION_CONFLICT.
 * - Células intocadas no servidor entram em `autoMerge`.
 * - Células já alteradas para o mesmo valor entram em `alreadySynced`.
 * - Células alteradas por outro operador para valor diferente entram em `conflicts`.
 */
export function reconcileEditSessionConflicts({
  pendingDescriptors = [],
  latestDailyEntriesByMonth = {},
  latestVacantPositionPlansByMonth = {},
}) {
  const autoMerge = [];
  const conflicts = [];
  const alreadySynced = [];

  for (const desc of pendingDescriptors) {
    const ym = String(desc.isoDate || "").slice(0, 7);
    const serverEntry = desc.isVacantPlan
      ? (latestVacantPositionPlansByMonth?.[ym] || []).find(
          (vp) =>
            vp.workPositionId === (desc.workPositionId || desc.pos?.id) &&
            vp.workDate === desc.isoDate &&
            (!desc.owningUnitId || !vp.unitId || vp.unitId === desc.owningUnitId)
        ) || null
      : (latestDailyEntriesByMonth?.[ym] || []).find(
          (e) =>
            e.employeeId === desc.emp.id &&
            e.workDate === desc.isoDate &&
            (!desc.owningUnitId || !e.unitId || e.unitId === desc.owningUnitId)
        ) || null;

    const fallbackStatus = desc.isVacantPlan ? "EMPTY" : "T";
    const baseStatus = desc.baseEntry?.status ?? desc.curStatus ?? fallbackStatus;
    const baseLunchSlot = desc.baseEntry?.lunchSlot ?? null;
    const serverStatus = serverEntry?.status ?? fallbackStatus;
    const serverLunchSlot = serverEntry?.lunchSlot ?? null;
    const mineStatus = desc.nextStatus;
    const mineLunchSlot = desc.nextLunchSlot ?? null;

    const serverChanged =
      serverStatus !== baseStatus ||
      (serverLunchSlot || null) !== (baseLunchSlot || null);

    if (!serverChanged) {
      autoMerge.push({ ...desc, curEntry: serverEntry, curStatus: serverStatus });
    } else if (
      !desc.restoreAuto &&
      serverStatus === mineStatus &&
      (serverLunchSlot || null) === (mineLunchSlot || null)
    ) {
      alreadySynced.push(desc);
    } else {
      conflicts.push({
        cellKey: `${desc.emp.id}|${desc.isoDate}`,
        descriptor: { ...desc, curEntry: serverEntry, curStatus: serverStatus },
        employeeName: desc.emp.fullName,
        isoDate: desc.isoDate,
        serverStatus,
        serverLunchSlot,
        mineStatus: desc.restoreAuto ? "AUTO_RESTORE" : mineStatus,
        mineLunchSlot,
      });
    }
  }

  return { autoMerge, conflicts, alreadySynced };
}
