// =============================================================================
// OPERAÇÕES PURAS DE ESCALA E DISPONIBILIDADE (REV-08, REV-09)
// Compartilhadas diretamente entre os componentes React (ScheduleGridModule,
// EmployeesAndAvailabilityModule) e a suíte de testes automatizados reais.
// =============================================================================

import {
  balanceSectorSundayLunchSlots,
  computeDynamicEmploymentStatus,
  computeEmployeeRotationRanks,
  generateEmployeeScheduleForMonth,
} from "./scheduleEngine.js";

/**
 * Executa geração/recálculo mensal estritamente isolado em `selectedUnitId`,
 * preservando integralmente entradas e `cycleStates` de outras unidades e a
 * continuidade real de colaboradores rateados.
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
}) {
  const prevAll = draft.dailyEntriesByMonth?.[prevYearMonth] || [];
  const existingCur = draft.dailyEntriesByMonth?.[selectedYearMonth] || [];
  const empHomeById = new Map((draft.employees || []).map((e) => [e.id, e.homeUnitId]));
  const resolveEntryUnit = (e) => e.unitId || empHomeById.get(e.employeeId) || selectedUnitId;

  const otherUnitsEntries = existingCur.filter((e) => resolveEntryUnit(e) !== selectedUnitId);
  const curUnitEntries = existingCur.filter((e) => resolveEntryUnit(e) === selectedUnitId);
  const unitGeneratedEntries = [];

  // Preserva integralmente os cycleStates de outras competências e de outras unidades
  const nextCycleStates = (draft.cycleStates || []).filter((cs) => {
    if (cs.yearMonth !== selectedYearMonth) return true;
    const csUnit = cs.unitId || empHomeById.get(cs.employeeId) || selectedUnitId;
    return csUnit !== selectedUnitId;
  });

  const draftRanks = computeEmployeeRotationRanks({
    employees: draft.employees,
    allocations: draft.allocations,
    workPositions: draft.workPositions,
    ruleAssignments: draft.ruleAssignments || [],
    rulesById,
    unitId: selectedUnitId,
    yearMonth: selectedYearMonth,
  });

  const monthStartISO = `${selectedYearMonth}-01`;
  const monthEndISO = monthDates[monthDates.length - 1] || `${selectedYearMonth}-31`;
  const unitTargetEmployees = (draft.employees || []).filter((emp) => {
    if (emp.homeUnitId === selectedUnitId) return true;
    if (
      (draft.allocations || []).some(
        (a) =>
          a.employeeId === emp.id &&
          a.unitId === selectedUnitId &&
          a.startDate <= monthEndISO &&
          (!a.endDate || a.endDate >= monthStartISO)
      )
    ) {
      return true;
    }
    return false;
  });

  unitTargetEmployees.forEach((emp, empIdx) => {
    const empPrev = prevAll.filter((e) => e.employeeId === emp.id);
    const empCurManualMap = {};
    if (shouldPreserve) {
      curUnitEntries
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
      preserveManualOverrides: shouldPreserve,
    });

    const unitEntriesForEmp = res.entries.filter(
      (e) => (e.unitId || emp.homeUnitId) === selectedUnitId
    );
    if (unitEntriesForEmp.length > 0) {
      unitGeneratedEntries.push(...unitEntriesForEmp);
      nextCycleStates.push({
        ...res.endCycleState,
        unitId: selectedUnitId,
        yearMonth: selectedYearMonth,
      });
    }
  });

  const balancedUnitEntries = balanceSectorSundayLunchSlots({
    entries: unitGeneratedEntries,
    allocations: draft.allocations,
    shiftsById,
    preserveManual: shouldPreserve,
  });
  const balancedAll = [...otherUnitsEntries, ...balancedUnitEntries];

  const prevByEmpDate = new Map(
    curUnitEntries.map((e) => [`${e.employeeId}_${e.workDate}`, e])
  );

  let changedCellsCount = 0;
  let restCount = 0;
  let sundayIntervalCount = 0;
  const processedEmployees = new Set();

  for (const entry of balancedUnitEntries) {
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
    effectivePreserve: shouldPreserve,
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

  const targetEmp = (draft.employees || []).find((empItem) => empItem.id === effectiveEmpId);
  if (targetEmp) {
    // REV-08: Se editou de NOTICE_PERIOD para outro tipo, só limpa se a origem do desligamento era NOTICE_PERIOD
    if (
      prevEv?.eventType === "NOTICE_PERIOD" &&
      unavType !== "NOTICE_PERIOD" &&
      canManageContract &&
      targetEmp.terminationSource === "NOTICE_PERIOD"
    ) {
      targetEmp.noticePeriodEndDate = null;
      targetEmp.terminationDate = null;
      targetEmp.terminationSource = null;
    }

    // REV-08: Ao registrar NOTICE_PERIOD, só vincula terminationDate se não houver desligamento administrativo independente
    if (unavType === "NOTICE_PERIOD" && canManageContract) {
      targetEmp.noticePeriodEndDate = unavEnd;
      if (!targetEmp.terminationDate || targetEmp.terminationSource === "NOTICE_PERIOD") {
        targetEmp.terminationDate = unavEnd;
        targetEmp.terminationSource = "NOTICE_PERIOD";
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
  activeReferenceDate,
}) {
  draft.unavailabilityEvents = (draft.unavailabilityEvents || []).filter((x) => x.id !== evId);
  const targetEmp = (draft.employees || []).find((empItem) => empItem.id === targetEv?.employeeId);
  if (targetEmp) {
    if (targetEv?.eventType === "NOTICE_PERIOD" && canManageContract) {
      // REV-08: Limpa noticePeriodEndDate, mas SÓ apaga terminationDate se a origem era NOTICE_PERIOD
      if (targetEmp.noticePeriodEndDate === targetEv.endDate) {
        targetEmp.noticePeriodEndDate = null;
      }
      if (targetEmp.terminationSource === "NOTICE_PERIOD") {
        targetEmp.terminationDate = null;
        targetEmp.terminationSource = null;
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
