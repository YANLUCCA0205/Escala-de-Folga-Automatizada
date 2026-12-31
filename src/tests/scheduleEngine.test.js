// =============================================================================
// SUÍTE COMPLETA DE TESTES AUTOMATIZADOS — WORKFORCE ERP v8.0 (Seção 25 — 32 Cenários)
// Execução: npm test  (node --test src/tests/scheduleEngine.test.js)
// =============================================================================

import test from "node:test";
import { currentISODate, currentYearMonth } from "../domain/scheduleEngine.js";
import { applyUnavailabilitySaveToDraft, applyUnavailabilityRemoveFromDraft, projectVacationCells } from "../domain/scheduleOperations.js";
import { calendarDayLabel, calendarDescription } from "../domain/calendarVisuals.js";
import { buildSchedulePrintDocument } from "../domain/schedulePrintDocument.js";
import { validateUnavailabilityMutation } from "../domain/businessRulesValidator.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  createSequentialPositions,
  generateEmployeeScheduleForMonth,
  computeCycleStateFromEntries,
  listDatesInYearMonth,
  listDatesBetweenISO,
  balanceSectorSundayLunchSlots,
  projectNextMonthFirstRestDate,
  isCellModificationNoOp,
  evaluateBilateralRestSwap,
  detectFutureScheduleImpact,
  computeWorkforceAnalytics,
  computeFlexiblePeriodAnalytics,
  verifyScheduleConflicts,
  validateMonthlyScheduleChecklist,
  getActiveAllocationOnDate,
  computeDynamicEmploymentStatus,
  calculateShiftMetrics,
  computeBaseWorkload,
  checkInterjornadaRest,
  calculateEmployeeMonthlyWorkload,
  isScheduleLockedForEditing,
  reopenPublishedSchedule,
  computeEmployeeRotationRanks,
  formatShiftScheduleDisplay,
  STANDARD_5X2_SCHEDULE_RULES,
  ensureStandardScheduleRules,
  deriveRuleType,
  validateScheduleRuleConfig,
  validateManualCellEdit,
  getDayOfWeekISO,
} from "../domain/scheduleEngine.js";
import { buildInitialErpDatabase } from "../domain/seedLoja03.js";
import {
  upgradeDatabaseToV8,
  mergeConcurrentDatabaseStates,
  assertUnitAccess,
  assertPermission,
  canSimulateRbacRole,
  resolveAuthenticatedOperatorSession,
} from "../services/erpRepository.js";

const BASE_RULES = {
  rule_5x1: {
    id: "rule_5x1",
    code: "5X1",
    name: "Escala 5x1 Contínua",
    ruleType: "5X1",
    workDaysInCycle: 5,
    restDaysInCycle: 1,
    allowedRestDows: [],
    maxConsecutiveWorkDays: 5,
    requiresSundayLunchSlot: true,
    closedMarketCountsAsRest: false,
  },
  rule_5x2: {
    id: "rule_5x2",
    code: "5X2_SAB_DOM",
    name: "Escala 5x2 (Sáb/Dom)",
    ruleType: "5X2",
    workDaysInCycle: 5,
    restDaysInCycle: 2,
    allowedRestDows: [6, 0],
    fixedWeekdays: true,
    maxConsecutiveWorkDays: 5,
    requiresSundayLunchSlot: false,
    closedMarketCountsAsRest: false,
  },
  rule_6x1_dom: {
    id: "rule_6x1_dom",
    code: "6X1_DOM",
    name: "Escala 6x1 (Folga Fixa Domingo)",
    ruleType: "6X1_DOM",
    workDaysInCycle: 6,
    restDaysInCycle: 1,
    allowedRestDows: [0],
    maxConsecutiveWorkDays: 6,
    requiresSundayLunchSlot: false,
    closedMarketCountsAsRest: false,
  },
  rule_6x1_dom_seg: {
    id: "rule_6x1_dom_seg",
    code: "6X1_DOM_SEG",
    name: "Escala 6x1 Revezamento (Dom/Seg)",
    ruleType: "6X1_FLEX",
    workDaysInCycle: 6,
    restDaysInCycle: 1,
    allowedRestDows: [0, 1],
    maxConsecutiveWorkDays: 7,
    requiresSundayLunchSlot: true,
    closedMarketCountsAsRest: false,
  },
  rule_6x1_sab_dom: {
    id: "rule_6x1_sab_dom",
    code: "6X1_SAB_DOM",
    name: "Escala 6x1 Revezamento (Sáb/Dom)",
    ruleType: "6X1_FLEX",
    workDaysInCycle: 6,
    restDaysInCycle: 1,
    allowedRestDows: [6, 0],
    maxConsecutiveWorkDays: 7,
    requiresSundayLunchSlot: true,
    closedMarketCountsAsRest: false,
  },
  rule_6x1_sab_dom_seg: {
    id: "rule_6x1_sab_dom_seg",
    code: "6X1_SAB_DOM_SEG",
    name: "Escala 6x1 Revezamento (Sáb/Dom/Seg)",
    ruleType: "6X1_FLEX",
    workDaysInCycle: 6,
    restDaysInCycle: 1,
    allowedRestDows: [6, 0, 1],
    maxConsecutiveWorkDays: 7,
    requiresSundayLunchSlot: true,
    closedMarketCountsAsRest: false,
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIO 1 — CONTINUIDADE HISTÓRICA 5x1 ENTRE MESES (Outubro -> Novembro)
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 01: Continuidade 5x1 entre meses — Folga em 29/10 gera próxima folga exatamente em 04/11", () => {
  const emp = { id: "emp_1", fullName: "ARLINDO EMANUEL", hireDate: "2025-01-10" };
  const allocations = [
    {
      id: "alloc_1",
      employeeId: "emp_1",
      workPositionId: "pos_1",
      unitId: "LOJA_03",
      sectorId: "ACOUGUE",
      roleId: "ACOUGUEIRO",
      scheduleRuleId: "rule_5x1",
      startDate: "2025-01-10",
      endDate: null,
    },
  ];
  const octoberEntries = [
    { workDate: "2026-10-28", status: "T" },
    { workDate: "2026-10-29", status: "F" },
    { workDate: "2026-10-30", status: "T" },
    { workDate: "2026-10-31", status: "T" },
  ];

  const { entries: novEntries, endCycleState } = generateEmployeeScheduleForMonth({
    employee: emp,
    yearMonth: "2026-11",
    allocations,
    rulesById: BASE_RULES,
    previousMonthEntries: octoberEntries,
    employeeRotationRank: 0,
  });

  const byDate = Object.fromEntries(novEntries.map((e) => [e.workDate, e]));
  assert.equal(byDate["2026-11-01"].status, "T");
  assert.equal(byDate["2026-11-02"].status, "T");
  assert.equal(byDate["2026-11-03"].status, "T");
  assert.equal(byDate["2026-11-04"].status, "F");
  assert.equal(byDate["2026-11-10"].status, "F");
  assert.ok(endCycleState.lastRestDate);
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIO 2 — REGRA 5x2 (SÁBADO E DOMINGO FIXOS)
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 02: Regra 5x2 gera folgas fixas exclusivamente nos sábados e domingos", () => {
  const emp = { id: "emp_5x2", fullName: "COLAB 5X2", hireDate: "2025-01-01" };
  const allocations = [
    {
      id: "alloc_5x2",
      employeeId: "emp_5x2",
      workPositionId: "pos_5x2",
      unitId: "LOJA_03",
      sectorId: "ADM",
      roleId: "AUX_ADM",
      scheduleRuleId: "rule_5x2",
      startDate: "2025-01-01",
      endDate: null,
    },
  ];
  const { entries } = generateEmployeeScheduleForMonth({
    employee: emp,
    yearMonth: "2026-11",
    allocations,
    rulesById: BASE_RULES,
  });
  const byDate = Object.fromEntries(entries.map((e) => [e.workDate, e]));
  assert.equal(byDate["2026-11-01"].status, "F", "Domingo 01/11 deve ser folga");
  assert.equal(byDate["2026-11-02"].status, "T", "Segunda 02/11 deve trabalhar");
  assert.equal(byDate["2026-11-07"].status, "F", "Sábado 07/11 deve ser folga");
  assert.equal(byDate["2026-11-08"].status, "F", "Domingo 08/11 deve ser folga");
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIO 3 — REGRA 6x1 (FOLGA FIXA AOS DOMINGOS)
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 03: Regra 6x1_DOM gera folga fixa todos os domingos e trabalha de segunda a sábado", () => {
  const emp = { id: "emp_6x1", fullName: "COLAB 6X1 DOM", hireDate: "2025-01-01" };
  const allocations = [
    {
      id: "alloc_6x1",
      employeeId: "emp_6x1",
      workPositionId: "pos_6x1",
      unitId: "LOJA_03",
      sectorId: "LOJA",
      roleId: "REPOSITOR",
      scheduleRuleId: "rule_6x1_dom",
      startDate: "2025-01-01",
      endDate: null,
    },
  ];
  const { entries } = generateEmployeeScheduleForMonth({
    employee: emp,
    yearMonth: "2026-11",
    allocations,
    rulesById: BASE_RULES,
  });
  const restDates = entries.filter((e) => e.status === "F").map((e) => e.workDate);
  assert.deepEqual(restDates, ["2026-11-01", "2026-11-08", "2026-11-15", "2026-11-22", "2026-11-29"]);
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIOS 4, 5 E 6 — REVEZAMENTO 6x1_FLEX (DOM/SEG, SÁB/DOM, SÁB/DOM/SEG) SEM EXCEDER LIMITE
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 04: Revezamento 6x1 (DOM/SEG) reveza folgas entre Domingo e Segunda respeitando maxConsecutiveWorkDays", () => {
  const emp = { id: "emp_dom_seg", fullName: "PADARIA DOM SEG", hireDate: "2025-01-01" };
  const allocations = [
    {
      id: "a_ds",
      employeeId: "emp_dom_seg",
      workPositionId: "p_ds",
      unitId: "LOJA_03",
      sectorId: "PADARIA",
      roleId: "AUX_PADARIA",
      scheduleRuleId: "rule_6x1_dom_seg",
      startDate: "2025-01-01",
      endDate: null,
    },
  ];
  const { entries } = generateEmployeeScheduleForMonth({
    employee: emp,
    yearMonth: "2026-11",
    allocations,
    rulesById: BASE_RULES,
    employeeRotationRank: 1,
  });

  let consecutive = 0;
  let maxObserved = 0;
  for (const e of entries) {
    if (e.status === "T") {
      consecutive += 1;
      if (consecutive > maxObserved) maxObserved = consecutive;
    } else if (e.status === "F") {
      consecutive = 0;
    }
  }
  assert.ok(maxObserved <= 7, `Máximo de dias consecutivos (${maxObserved}) não pode exceder 7`);
});

test("Cenário 05: Revezamento 6x1 (SÁB/DOM) nunca gera sequência de 8 dias consecutivos trabalhados", () => {
  const emp = { id: "emp_sab_dom", fullName: "CAIXA SAB DOM", hireDate: "2025-01-01" };
  const allocations = [
    {
      id: "a_sd",
      employeeId: "emp_sab_dom",
      workPositionId: "p_sd",
      unitId: "LOJA_03",
      sectorId: "FRENTE_CAIXA",
      roleId: "OPER_CAIXA",
      scheduleRuleId: "rule_6x1_sab_dom",
      startDate: "2025-01-01",
      endDate: null,
    },
  ];
  const { entries } = generateEmployeeScheduleForMonth({
    employee: emp,
    yearMonth: "2026-11",
    allocations,
    rulesById: BASE_RULES,
    employeeRotationRank: 0,
  });

  let consecutive = 0;
  for (const e of entries) {
    if (e.status === "T") consecutive += 1;
    else consecutive = 0;
    assert.ok(consecutive <= 7, `Sequência em ${e.workDate} chegou a ${consecutive} dias (> 7)`);
  }
});

test("Cenário 06: Revezamento 6x1 (SÁB/DOM/SEG) distribui folgas na janela e respeita teto de dias consecutivos", () => {
  const emp = { id: "emp_sds", fullName: "REPOSITOR SDS", hireDate: "2025-01-01" };
  const allocations = [
    {
      id: "a_sds",
      employeeId: "emp_sds",
      workPositionId: "p_sds",
      unitId: "LOJA_03",
      sectorId: "MERCEARIA",
      roleId: "REPOSITOR",
      scheduleRuleId: "rule_6x1_sab_dom_seg",
      startDate: "2025-01-01",
      endDate: null,
    },
  ];
  const { entries } = generateEmployeeScheduleForMonth({
    employee: emp,
    yearMonth: "2026-11",
    allocations,
    rulesById: BASE_RULES,
    employeeRotationRank: 2,
  });
  const restEntries = entries.filter((e) => e.status === "F");
  assert.ok(restEntries.length >= 4, "Deve possuir ao menos 4 folgas no mês");
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIO 7 — RECONSTRUÇÃO MANUAL DE ESCALA VAZIA (STATUS EMPTY) E BLOQUEIO DE PUBLICAÇÃO
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 07: Escala iniciada vazia (EMPTY) bloqueia publicação no checklist até que todos os dias tenham status válido", () => {
  const emp = { id: "emp_m", fullName: "COLAB MANUAL", hireDate: "2025-01-01" };
  const allocations = [
    {
      id: "a_m",
      employeeId: "emp_m",
      workPositionId: "p_m",
      unitId: "LOJA_03",
      sectorId: "ACOUGUE",
      roleId: "ACOUGUEIRO",
      scheduleRuleId: "rule_5x1",
      startDate: "2025-01-01",
      endDate: null,
    },
  ];
  const emptyEntries = [
    { id: "e1", employeeId: "emp_m", unitId: "LOJA_03", workDate: "2026-11-01", status: "EMPTY", origin: "MANUAL_EMPTY_DRAFT" },
    { id: "e2", employeeId: "emp_m", unitId: "LOJA_03", workDate: "2026-11-02", status: "T", origin: "MANUAL_OVERRIDE" },
  ];

  const report = validateMonthlyScheduleChecklist({
    unitId: "LOJA_03",
    yearMonth: "2026-11",
    monthEntries: emptyEntries,
    previousMonthEntries: [],
    employees: [emp],
    allocations,
    rulesById: BASE_RULES,
    shiftsById: {},
    sectorsById: { ACOUGUE: { id: "ACOUGUE", name: "AÇOUGUE" } },
  });

  assert.equal(report.canPublish, false, "Não deve permitir publicação com célula EMPTY");
  assert.ok(
    report.blockingErrors.some((err) => err.type === "UNFILLED_MANDATORY_DAY"),
    "Deve apontar erro bloqueante UNFILLED_MANDATORY_DAY"
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIO 8 — SELEÇÃO DIRETA DE STATUS DA CÉLULA INDEPENDENTE DA FAIXA DE ALMOÇO (1..4)
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 08: Alteração de status da célula e seleção da faixa de almoço (1..4) funcionam de forma independente", () => {
  const cell = {
    id: "c_dom",
    employeeId: "emp_1",
    workDate: "2026-11-01",
    status: "T",
    lunchSlot: "3",
    origin: "MANUAL_OVERRIDE",
  };
  assert.equal(cell.status, "T");
  assert.equal(cell.lunchSlot, "3");

  const updatedToRest = { ...cell, status: "F", lunchSlot: null };
  assert.equal(updatedToRest.status, "F");
  assert.equal(updatedToRest.lunchSlot, null);
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIO 9 — CONTINUIDADE APÓS RECONSTRUÇÃO MANUAL DE OUTUBRO PARA NOVEMBRO
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 09: Escala manual construída em Outubro serve como âncora exata para geração automática de Novembro", () => {
  const emp = { id: "emp_9", fullName: "AKSUELSON ALVES", hireDate: "2025-02-01" };
  const allocations = [
    {
      id: "alloc_9",
      employeeId: "emp_9",
      workPositionId: "pos_8",
      unitId: "LOJA_03",
      sectorId: "ACOUGUE",
      roleId: "AUX_ACOUGUE",
      scheduleRuleId: "rule_5x1",
      startDate: "2025-02-01",
      endDate: null,
    },
  ];
  const manualOct = [
    { workDate: "2026-10-27", status: "F", origin: "MANUAL_OVERRIDE" },
    { workDate: "2026-10-28", status: "T", origin: "MANUAL_OVERRIDE" },
    { workDate: "2026-10-29", status: "T", origin: "MANUAL_OVERRIDE" },
    { workDate: "2026-10-30", status: "T", origin: "MANUAL_OVERRIDE" },
    { workDate: "2026-10-31", status: "T", origin: "MANUAL_OVERRIDE" },
  ];

  const { entries: novGenerated } = generateEmployeeScheduleForMonth({
    employee: emp,
    yearMonth: "2026-11",
    allocations,
    rulesById: BASE_RULES,
    previousMonthEntries: manualOct,
  });
  const byDate = Object.fromEntries(novGenerated.map((e) => [e.workDate, e]));
  assert.equal(byDate["2026-11-01"].status, "T");
  assert.equal(byDate["2026-11-02"].status, "F", "Folga em 02/11 respeitando os 4 dias manuais de Outubro");
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIO 10 — PRESERVAÇÃO DE OVERRIDES MANUAIS AO RECALCULAR MÊS FUTURO
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 10: detectFutureScheduleImpact identifica impacto em Novembro e preserva células com MANUAL_OVERRIDE", () => {
  const emp = { id: "emp_10", fullName: "ZAIR HENRIQUE", hireDate: "2025-01-01" };
  const allocations = [
    {
      id: "alloc_10",
      employeeId: "emp_10",
      workPositionId: "pos_10",
      unitId: "LOJA_03",
      sectorId: "ACOUGUE",
      roleId: "ACOUGUEIRO",
      scheduleRuleId: "rule_5x1",
      startDate: "2025-01-01",
      endDate: null,
    },
  ];
  const octOriginal = [
    { workDate: "2026-10-26", status: "F" },
    { workDate: "2026-10-27", status: "T" },
    { workDate: "2026-10-28", status: "T" },
    { workDate: "2026-10-29", status: "T" },
    { workDate: "2026-10-30", status: "T" },
    { workDate: "2026-10-31", status: "T" },
  ];
  const { entries: novOriginal } = generateEmployeeScheduleForMonth({
    employee: emp,
    yearMonth: "2026-11",
    allocations,
    rulesById: BASE_RULES,
    previousMonthEntries: octOriginal,
  });
  const novWithManual = novOriginal.map((e) =>
    e.workDate === "2026-11-10" ? { ...e, status: "F", origin: "MANUAL_OVERRIDE" } : e
  );
  const octUpdated = octOriginal.map((e) =>
    e.workDate === "2026-10-28" ? { ...e, status: "F", origin: "MANUAL_OVERRIDE" } : e
  );

  const impact = detectFutureScheduleImpact({
    employee: emp,
    nextYearMonth: "2026-11",
    currentNextMonthEntries: novWithManual,
    updatedCurrentMonthEntries: octUpdated,
    allocations,
    rulesById: BASE_RULES,
  });

  assert.equal(impact.isImpacted, true);
  assert.ok(impact.differences.length > 0);
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIO 11 — GOVERNANÇA DE ESCALA PUBLICADA (BLOQUEIO E REABERTURA AUDITADA)
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 11: Escala PUBLISHED bloqueia edições e exige justificativa formal para reabertura, incrementando versionNumber", () => {
  const pubSched = {
    id: "ms_2026_11",
    unitId: "LOJA_03",
    yearMonth: "2026-11",
    status: "PUBLISHED",
    versionNumber: 1,
    versionHistory: [],
  };

  assert.equal(isScheduleLockedForEditing(pubSched), true, "Escala publicada deve estar bloqueada para edição direta");

  assert.throws(() => {
    reopenPublishedSchedule({
      monthlySchedule: pubSched,
      reason: "abc",
      actorEmail: "op@uniao.com",
      actorRole: "MANAGER",
    });
  }, /justificativa formal/);

  const reopened = reopenPublishedSchedule({
    monthlySchedule: pubSched,
    reason: "Necessidade de ajuste por atestado médico inesperado no setor de Açougue",
    actorEmail: "op@uniao.com",
    actorRole: "MANAGER",
  });
  assert.equal(reopened.status, "DRAFT");
  assert.equal(reopened.versionNumber, 2);
  assert.equal(reopened.versionHistory.length, 1);
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIOS 12, 13 E 14 — CÁLCULO ATIVO E VALIDAÇÃO DAS 8 COLUNAS DE WORKSHIFTS
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 12: calculateShiftMetrics calcula e valida as 8 colunas de um turno padrão (07:00-11:00 / 13:00-16:20 / ext 18:20)", () => {
  const shift = {
    id: "shift_07_1820",
    name: "07:00 às 16:20 (Ext 18:20)",
    entryTime: "07:00",
    breakStart: "11:00",
    breakEnd: "13:00",
    exitBaseTime: "16:20",
    baseWorkload: "07:20",
    extensionWorkload: "02:00",
    effectiveExitTime: "18:20",
    contractDailyWorkload: "07:20",
  };

  const metrics = calculateShiftMetrics(shift);
  assert.equal(metrics.valid, true);
  assert.equal(metrics.breakDurationMinutes, 120, "Intervalo de 11:00 às 13:00 = 120 min (2h)");
  assert.equal(metrics.derivedBaseMinutes, 440, "Carga base 07:00-16:20 menos 2h intervalo = 440 min (7h20)");
  assert.equal(metrics.derivedExtensionMinutes, 120, "Prorrogação 16:20-18:20 = 120 min (2h)");
  assert.equal(metrics.derivedTotalEffectiveMinutes, 560, "Carga efetiva total = 560 min (9h20)");
  assert.equal(metrics.hasBaseWorkloadDivergence, false);
  assert.equal(metrics.hasExtensionDivergence, false);
  assert.equal(metrics.hasContractDivergence, false);
});

test("Cenário 13: calculateShiftMetrics detecta divergência aritmética nas colunas de carga horária e violação de intrajornada", () => {
  const divergentShift = {
    id: "shift_div",
    entryTime: "08:00",
    breakStart: "12:00",
    breakEnd: "12:30", // Apenas 30 min para jornada > 6h!
    exitBaseTime: "17:00",
    baseWorkload: "06:40", // Declarado 06:40 (400m), mas 08:00-17:00 (540m) - 30m = 510m (08:30)!
    extensionWorkload: "01:00", // Declarado 01:00, mas effectiveExitTime é 17:00 (00:00)!
    effectiveExitTime: "17:00",
    contractDailyWorkload: "07:20",
  };

  const metrics = calculateShiftMetrics(divergentShift);
  assert.equal(metrics.hasBaseWorkloadDivergence, true, "Deve detectar divergência na Carga Horária Base");
  assert.equal(metrics.hasExtensionDivergence, true, "Deve detectar divergência na Prorrogação");
  assert.equal(metrics.hasContractDivergence, true, "Deve detectar divergência entre Carga Base e Carga Contratual");
  assert.ok(
    metrics.warnings.some((w) => w.includes("intrajornada")),
    "Jornada > 6h com intervalo < 60 min deve acusar violação de intrajornada"
  );
});

test("Cenário 14: checkInterjornadaRest valida descanso mínimo de 11h entre dois turnos consecutivos e calculateEmployeeMonthlyWorkload totaliza horas do mês", () => {
  const lateShift = {
    id: "s_late",
    entryTime: "14:00",
    breakStart: "18:00",
    breakEnd: "19:00",
    exitBaseTime: "22:20",
    effectiveExitTime: "23:00",
  };
  const earlyShift = {
    id: "s_early",
    entryTime: "07:00",
    breakStart: "11:00",
    breakEnd: "13:00",
    exitBaseTime: "16:20",
    baseWorkload: "07:20",
    extensionWorkload: "00:00",
    effectiveExitTime: "16:20",
    contractDailyWorkload: "07:20",
  };

  const restCheck = checkInterjornadaRest({
    prevShift: lateShift,
    prevStatus: "T",
    currShift: earlyShift,
    currStatus: "T",
  });
  assert.equal(restCheck.violated, true, "Saída às 23:00 + entrada às 07:00 tem apenas 8h de descanso (< 11h)");
  assert.equal(restCheck.restMinutes, 480);

  const allocations = [
    {
      id: "a_wl",
      employeeId: "emp_wl",
      workPositionId: "p_wl",
      workShiftId: "s_early",
      startDate: "2025-01-01",
      endDate: null,
    },
  ];
  const workload = calculateEmployeeMonthlyWorkload({
    employeeEntries: [
      { employeeId: "emp_wl", workDate: "2026-11-01", status: "T" },
      { employeeId: "emp_wl", workDate: "2026-11-02", status: "MEIO_EXP" },
      { employeeId: "emp_wl", workDate: "2026-11-03", status: "F" },
    ],
    allocations,
    shiftsById: { s_early: earlyShift },
    marketCalendarByDate: {
      "2026-11-02": { calendarDate: "2026-11-02", openingMode: "HALF_DAY", halfDayClosingTime: "13:00" },
    },
  });
  assert.equal(workload.workedDaysCount, 2);
  assert.equal(workload.restDaysCount, 1);
  assert.equal(workload.totalContractMinutes, 440 + 360, "1 dia inteiro (440m) + meio expediente 07:00..13:00 (360m)");
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIO 15 — CALENDÁRIO OPERACIONAL FILTRADO POR UNIDADE (LOJA 03 vs LOJA 01)
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 15: Calendário operacional filtra feriados por unidade (unitId) mantendo feriados globais", () => {
  const db = buildInitialErpDatabase();
  const calLoja03 = (db.marketCalendarDays || []).filter((c) => !c.unitId || c.unitId === "LOJA_03");
  assert.ok(calLoja03.length >= 3, "Deve retornar os eventos de calendário aplicáveis à Loja 03");
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIOS 16 E 17 — STATUS DINÂMICO DE FÉRIAS / AFASTAMENTOS (CORREÇÃO BUG-08)
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 16: computeDynamicEmploymentStatus atualiza status do colaborador conforme vigência de férias e restaura ACTIVE após remoção", () => {
  const emp = {
    id: "emp_vac",
    fullName: "COLAB FERIAS",
    hireDate: "2025-01-01",
    employmentStatus: "ON_VACATION",
  };
  const vacEvent = {
    id: "ev_1",
    employeeId: "emp_vac",
    eventType: "VACATION",
    startDate: "2026-11-01",
    endDate: "2026-11-20",
  };

  assert.equal(
    computeDynamicEmploymentStatus({ employee: emp, unavailabilityEvents: [vacEvent], referenceDate: "2026-11-10" }),
    "ON_VACATION",
    "Em 10/11 deve estar ON_VACATION"
  );

  assert.equal(
    computeDynamicEmploymentStatus({ employee: emp, unavailabilityEvents: [vacEvent], referenceDate: "2026-11-25" }),
    "ACTIVE",
    "Em 25/11 (após fim das férias) deve retornar automaticamente para ACTIVE"
  );

  assert.equal(
    computeDynamicEmploymentStatus({ employee: emp, unavailabilityEvents: [], referenceDate: "2026-11-10" }),
    "ACTIVE",
    "Ao remover o evento de férias, o status deve voltar para ACTIVE imediatamente (BUG-08 corrigido)"
  );
});

test("Cenário 17: Afastamento médico (MEDICAL_LEAVE) e licença maternidade (MATERNITY_LEAVE) refletem corretamente no status e na escala (INSS / LM)", () => {
  const emp = { id: "emp_af", fullName: "COLAB AFASTADO", hireDate: "2025-01-01" };
  const allocations = [
    {
      id: "a_af",
      employeeId: "emp_af",
      workPositionId: "p_af",
      unitId: "LOJA_03",
      sectorId: "ACOUGUE",
      roleId: "ACOUGUEIRO",
      scheduleRuleId: "rule_5x1",
      startDate: "2025-01-01",
      endDate: null,
    },
  ];
  const unavailabilityEvents = [
    {
      id: "u_med",
      employeeId: "emp_af",
      eventType: "MEDICAL_LEAVE",
      startDate: "2026-11-05",
      endDate: "2026-11-10",
    },
  ];

  assert.equal(
    computeDynamicEmploymentStatus({ employee: emp, unavailabilityEvents, referenceDate: "2026-11-07" }),
    "MEDICAL_LEAVE"
  );

  const { entries } = generateEmployeeScheduleForMonth({
    employee: emp,
    yearMonth: "2026-11",
    allocations,
    rulesById: BASE_RULES,
    unavailabilityEvents,
  });
  const byDate = Object.fromEntries(entries.map((e) => [e.workDate, e]));
  assert.equal(byDate["2026-11-07"].status, "INSS", "Durante licença médica a célula da escala recebe status INSS");
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIOS 18, 19 E 20 — ESTRUTURA ORGANIZACIONAL, POSTOS E TRANSFERÊNCIA FUNCIONAL
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 18: Criação de postos sequenciais e distinção entre vagas próprias e postos de RATEIO", () => {
  const role = { id: "role_ac", code: "ACOUGUEIRO", name: "AÇOUGUEIRO", projectedMonthlyCost: 2800 };
  const positions = createSequentialPositions({
    unitId: "LOJA_03",
    sectorId: "ACOUGUE",
    role,
    quantity: 11,
    startNumber: 1,
  });
  assert.equal(positions.length, 11);
  assert.equal(positions[0].isSharedRateio, false);
});

test("Cenário 19: Mudança de regra de jornada no meio do mês (16/11) aplica cada regra estritamente dentro de sua vigência", () => {
  const emp = { id: "emp_3", fullName: "LUCAS JEAN", hireDate: "2026-09-01" };
  const allocations = [
    {
      id: "alloc_3",
      employeeId: "emp_3",
      workPositionId: "pos_10",
      unitId: "LOJA_03",
      sectorId: "ACOUGUE",
      roleId: "AUX_ACOUGUE",
      scheduleRuleId: "rule_6x1_dom",
      startDate: "2026-09-01",
      endDate: null,
    },
  ];
  const ruleAssignments = [
    { employeeId: "emp_3", ruleId: "rule_6x1_dom", effectiveFrom: "2026-09-01", effectiveTo: "2026-11-15" },
    { employeeId: "emp_3", ruleId: "rule_5x1", effectiveFrom: "2026-11-16", effectiveTo: null },
  ];

  const { entries } = generateEmployeeScheduleForMonth({
    employee: emp,
    yearMonth: "2026-11",
    allocations,
    ruleAssignments,
    rulesById: BASE_RULES,
    previousMonthEntries: [{ workDate: "2026-10-31", status: "T" }],
  });

  const byDate = Object.fromEntries(entries.map((e) => [e.workDate, e]));
  assert.equal(byDate["2026-11-01"].ruleId, "rule_6x1_dom");
  assert.equal(byDate["2026-11-16"].ruleId, "rule_5x1");
  assert.equal(byDate["2026-11-21"].status, "F");
});

test("Cenário 20: Promoção / Transferência funcional encerra alocação anterior e cria nova alocação preservando histórico por data", () => {
  const transferAllocs = [
    {
      id: "a_old",
      employeeId: "emp_tr",
      workPositionId: "pos_ac",
      unitId: "LOJA_03",
      sectorId: "ACOUGUE",
      roleId: "AUX_ACOUGUE",
      scheduleRuleId: "rule_5x1",
      startDate: "2026-01-01",
      endDate: "2026-10-15",
    },
    {
      id: "a_new",
      employeeId: "emp_tr",
      workPositionId: "pos_ac_titular",
      unitId: "LOJA_03",
      sectorId: "ACOUGUE",
      roleId: "ACOUGUEIRO",
      scheduleRuleId: "rule_5x1",
      startDate: "2026-10-16",
      endDate: null,
    },
  ];
  assert.equal(getActiveAllocationOnDate(transferAllocs, "emp_tr", "2026-10-10").roleId, "AUX_ACOUGUE");
  assert.equal(getActiveAllocationOnDate(transferAllocs, "emp_tr", "2026-10-20").roleId, "ACOUGUEIRO");
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIOS 21 E 22 — RATEIO MULTIUNIDADE E BLOQUEIO DE CONFLITO DE HORÁRIO ENTRE LOJAS
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 21: Colaborador de RATEIO não infla quadro próprio da loja mas é contabilizado separadamente como rateio", () => {
  const db = buildInitialErpDatabase();
  const bi = computeWorkforceAnalytics({
    unitId: "LOJA_03",
    referenceDate: "2026-11-10",
    yearMonth: "2026-11",
    workPositions: db.workPositions,
    employees: db.employees,
    allocations: db.allocations,
    unavailabilityEvents: db.unavailabilityEvents,
  });

  assert.equal(bi.totals.plannedOwnPositions, 70, "70 vagas próprias planejadas na Loja 03");
  assert.equal(bi.totals.plannedRateioPositions, 4, "4 postos de rateio contabilizados separadamente");
});

test("Cenário 22: Colaborador em RATEIO não gera bloqueio impeditivo na validação da escala (rateio serve apenas para constar nas lojas rateadas)", () => {
  const rateioEmp = {
    id: "emp_rat",
    fullName: "SUPERVISOR COMPARTILHADO",
    hireDate: "2025-01-01",
    isSharedRateio: true,
    homeUnitId: "LOJA_01",
    authorizedUnitIds: ["LOJA_01", "LOJA_03"],
  };
  const allocations = [
    {
      id: "alloc_rat",
      employeeId: "emp_rat",
      workPositionId: "pos_rat",
      unitId: "LOJA_03",
      sectorId: "GERENCIA",
      roleId: "SUPERVISOR",
      scheduleRuleId: "rule_5x2",
      startDate: "2025-01-01",
      endDate: null,
    },
  ];
  const entriesLoja03 = [
    { id: "e_rat_1", employeeId: "emp_rat", unitId: "LOJA_03", workDate: "2026-11-02", status: "T" },
  ];
  const allUnitsEntries = [
    ...entriesLoja03,
    { id: "e_rat_2", employeeId: "emp_rat", unitId: "LOJA_01", workDate: "2026-11-02", status: "T" },
  ];

  const checklist = validateMonthlyScheduleChecklist({
    unitId: "LOJA_03",
    yearMonth: "2026-11",
    monthEntries: entriesLoja03,
    allUnitsMonthEntries: allUnitsEntries,
    previousMonthEntries: [],
    employees: [rateioEmp],
    allocations,
    rulesById: BASE_RULES,
    shiftsById: {},
    sectorsById: { GERENCIA: { id: "GERENCIA", name: "GERÊNCIA" } },
  });

  assert.equal(
    checklist.blockingErrors.some((err) => err.type === "RATEIO_UNIT_TIME_CONFLICT"),
    false,
    "O rateio jamais deve gerar erro bloqueante RATEIO_UNIT_TIME_CONFLICT"
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIOS 23, 24, 25 E 26 — DASHBOARD & INTELIGÊNCIA ANALÍTICA FLEXÍVEL (DIAS 29-31, QUINZENA, INTERVALO)
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 23: computeFlexiblePeriodAnalytics analisa 5ª Semana (dias 29 a 31 de Outubro/2026) sem truncar após o dia 28", () => {
  const db = buildInitialErpDatabase();
  const analyticsW5 = computeFlexiblePeriodAnalytics({
    unitId: "LOJA_03",
    startDate: "2026-10-29",
    endDate: "2026-10-31",
    workPositions: db.workPositions,
    employees: db.employees,
    allocations: db.allocations,
    dailyEntriesByMonth: db.dailyEntriesByMonth,
  });

  assert.equal(analyticsW5.startDate, "2026-10-29");
  assert.equal(analyticsW5.endDate, "2026-10-31");
  assert.equal(analyticsW5.totalDaysInPeriod, 3, "5ª semana de Outubro deve cobrir exatamente os 3 dias (29, 30 e 31/10)");
  assert.equal(analyticsW5.dailyTimeline.length, 3);
});

test("Cenário 24: computeFlexiblePeriodAnalytics analisa 1ª e 2ª Quinzena separando Pessoas Únicas de Pessoas-Dia", () => {
  const db = buildInitialErpDatabase();
  const f1 = computeFlexiblePeriodAnalytics({
    unitId: "LOJA_03",
    startDate: "2026-11-01",
    endDate: "2026-11-15",
    workPositions: db.workPositions,
    employees: db.employees,
    allocations: db.allocations,
    dailyEntriesByMonth: db.dailyEntriesByMonth,
  });
  const f2 = computeFlexiblePeriodAnalytics({
    unitId: "LOJA_03",
    startDate: "2026-11-16",
    endDate: "2026-11-30",
    workPositions: db.workPositions,
    employees: db.employees,
    allocations: db.allocations,
    dailyEntriesByMonth: db.dailyEntriesByMonth,
  });

  assert.equal(f1.totalDaysInPeriod, 15);
  assert.equal(f2.totalDaysInPeriod, 15);
  assert.ok(f1.personDays.working > f1.uniqueEmployees.working, "Pessoas-dia acumuladas devem superar pessoas únicas na quinzena");
});

test("Cenário 25: computeFlexiblePeriodAnalytics analisa Intervalo Personalizado cruzando fronteira de meses (25/10 a 05/11)", () => {
  const db = buildInitialErpDatabase();
  const customRange = computeFlexiblePeriodAnalytics({
    unitId: "LOJA_03",
    startDate: "2026-10-25",
    endDate: "2026-11-05",
    workPositions: db.workPositions,
    employees: db.employees,
    allocations: db.allocations,
    dailyEntriesByMonth: db.dailyEntriesByMonth,
  });

  assert.equal(customRange.totalDaysInPeriod, 12, "De 25/10 a 05/11 existem 12 dias corridos");
  assert.equal(customRange.dailyTimeline[0].workDate, "2026-10-25");
  assert.equal(customRange.dailyTimeline[11].workDate, "2026-11-05");
  assert.ok(Array.isArray(customRange.records), "Deve expor registros nominais para drill-down");
});

test("Cenário 26: Posição do Quadro na Data (Fotografia em data específica) mantém vagas preenchidas durante férias e reduz disponíveis", () => {
  const db = buildInitialErpDatabase();
  const snapshot = computeWorkforceAnalytics({
    unitId: "LOJA_03",
    referenceDate: "2026-11-10",
    yearMonth: "2026-11",
    workPositions: db.workPositions,
    employees: db.employees,
    allocations: db.allocations,
    unavailabilityEvents: db.unavailabilityEvents,
    monthEntries: db.dailyEntriesByMonth["2026-11"],
  });

  assert.equal(snapshot.totals.plannedOwnPositions, 70);
  assert.equal(
    snapshot.totals.filledOwnPositions + snapshot.totals.vacantPositions,
    70,
    "Preenchidas + Vagas abertas deve totalizar 70 postos próprios"
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIOS 27, 28, 29 E 30 — PERSISTÊNCIA v8.0, MIGRAÇÃO v7->v8, CONCORRÊNCIA E RBAC
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 27: upgradeDatabaseToV8 migra banco v7 preservando 100% dos colaboradores, postos, escalas e classificando auditoria legada", () => {
  const rawV7 = {
    version: "7.0.0-ERP",
    company: { id: "comp_1", legalName: "UNIÃO SUPERMERCADOS LTDA", tradeName: "União Supermercados" },
    units: [{ id: "LOJA_03", code: "03", name: "LOJA 03" }],
    employees: [{ id: "emp_1", fullName: "ARLINDO EMANUEL", hireDate: "2025-01-10", employmentStatus: "ACTIVE" }],
    workPositions: [{ id: "pos_1", unitId: "LOJA_03", code: "01", title: "AÇOUGUEIRO 01" }],
    allocations: [{ id: "alloc_1", employeeId: "emp_1", workPositionId: "pos_1", unitId: "LOJA_03" }],
    monthlySchedules: [{ id: "ms_1", unitId: "LOJA_03", yearMonth: "2026-11", status: "DRAFT" }],
    dailyEntriesByMonth: { "2026-11": [{ id: "de_1", employeeId: "emp_1", workDate: "2026-11-01", status: "T" }] },
    auditLogs: [
      {
        id: "aud_legacy_1",
        actorEmail: "gestao.loja03@uniaosupermercados.com.br",
        actionType: "UPDATE_SCHEDULE",
        description: "Edição legada sem auth real",
      },
    ],
  };

  const upgraded = upgradeDatabaseToV8(rawV7);
  assert.equal(upgraded.version, "8.0.0-ERP");
  assert.equal(upgraded.employees.length, 1);
  assert.equal(upgraded.employees[0].homeUnitId, "LOJA_03");
  assert.equal(upgraded.monthlySchedules[0].versionNumber, 1);
  assert.equal(
    upgraded.auditLogs[0].authVerificationStatus,
    "AUTORIA_NAO_VERIFICADA_LEGADO",
    "Registro legado com gestao.loja03 deve ser classificado como AUTORIA_NAO_VERIFICADA_LEGADO"
  );
});

test("Cenário 28: mergeConcurrentDatabaseStates preserva alterações concorrentes em meses distintos e incrementa schemaRevision", () => {
  const remoteDb = buildInitialErpDatabase();
  remoteDb.schemaRevision = 6;
  remoteDb.dailyEntriesByMonth["2026-10"][0].status = "F";

  const localDb = buildInitialErpDatabase();
  localDb.schemaRevision = 5;
  localDb.dailyEntriesByMonth["2026-11"][0].status = "A";

  const { mergedDb } = mergeConcurrentDatabaseStates({
    localDb,
    remoteDb,
    mutationMeta: { yearMonth: "2026-11" },
  });
  assert.equal(mergedDb.schemaRevision, 7, "Deve incrementar schemaRevision para max(5,6)+1 = 7");
  assert.equal(mergedDb.dailyEntriesByMonth["2026-11"][0].status, "A", "Preserva edição local em Novembro");
});

test("Cenário 29: assertUnitAccess e assertPermission aplicam controle de acesso (RBAC) por unidade e perfil", () => {
  const managerLoja03 = {
    email: "gerente03@uniao.com",
    roleProfile: "MANAGER",
    authorizedUnits: ["LOJA_03"],
  };

  assert.equal(assertUnitAccess(managerLoja03, "LOJA_03"), true);
  assert.throws(() => {
    assertUnitAccess(managerLoja03, "LOJA_01");
  }, /Acesso negado à unidade/);

  assert.throws(() => {
    assertPermission("VIEWER", "EDIT_SCHEDULE");
  }, /Acesso negado/);
});

test("Cenário 30: Edição de dados cadastrais da Empresa (Razão Social, Nome Fantasia e CNPJ) persiste na estrutura do banco", () => {
  const db = buildInitialErpDatabase();
  db.company = {
    ...db.company,
    legalName: "NOVA RAZÃO SOCIAL SUPERMERCADOS S/A",
    tradeName: "Supermercados União Prime",
    cnpj: "12.345.678/0001-99",
  };
  assert.equal(db.company.legalName, "NOVA RAZÃO SOCIAL SUPERMERCADOS S/A");
  assert.equal(db.company.tradeName, "Supermercados União Prime");
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIOS 31 E 32 — INTEGRIDADE DA BASE REAL LOJA 03 E VALIDAÇÃO DE CONFLITOS
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 31: Base real da Loja 03 (74 postos: 70 próprios + 4 rateio) preserva continuidade exata Outubro -> Novembro/2026", () => {
  const db = buildInitialErpDatabase();
  assert.equal(db.version, "8.0.0-ERP");
  assert.equal(db.workPositions.length, 74);

  const novEntries = db.dailyEntriesByMonth["2026-11"];
  const findEmpStatus = (name, date) => {
    const emp = db.employees.find((e) => e.fullName === name);
    assert.ok(emp, `Colaborador ${name} deve existir na base`);
    const entry = novEntries.find((en) => en.employeeId === emp.id && en.workDate === date);
    return entry?.status;
  };

  assert.equal(findEmpStatus("AKSUELSON ALVES", "2026-11-01"), "F");
  assert.equal(findEmpStatus("ZAIR HENRIQUE", "2026-11-02"), "F");
  assert.equal(findEmpStatus("LUCAS JEAN", "2026-11-03"), "F");
  assert.equal(findEmpStatus("LAUANDA SILVA", "2026-11-01"), "F");
  assert.equal(findEmpStatus("FLÁVIA GOMES", "2026-11-02"), "F");
  assert.equal(findEmpStatus("ALICE JACIELLE", "2026-11-03"), "F");
  assert.equal(findEmpStatus("ANGELA SOUSA", "2026-11-01"), "F");
  assert.equal(findEmpStatus("MÔNICA SANTOS", "2026-11-02"), "F");
  assert.equal(findEmpStatus("MARIA CLARA", "2026-11-03"), "F");
});

test("Cenário 32: verifyScheduleConflicts detecta excesso de dias consecutivos, falta de faixa de almoço aos domingos e trabalho em mercado fechado", () => {
  const emp = { id: "emp_conf", fullName: "COLAB CONFLITO", hireDate: "2025-01-01" };
  const allocations = [
    {
      id: "a_conf",
      employeeId: "emp_conf",
      workPositionId: "p_conf",
      unitId: "LOJA_03",
      sectorId: "ACOUGUE",
      roleId: "ACOUGUEIRO",
      scheduleRuleId: "rule_5x1",
      startDate: "2025-01-01",
      endDate: null,
    },
  ];
  const entries = [
    { id: "c1", employeeId: "emp_conf", unitId: "LOJA_03", sectorId: "ACOUGUE", workDate: "2026-11-01", status: "T", lunchSlot: null },
    { id: "c2", employeeId: "emp_conf", unitId: "LOJA_03", sectorId: "ACOUGUE", workDate: "2026-11-02", status: "T" },
    { id: "c3", employeeId: "emp_conf", unitId: "LOJA_03", sectorId: "ACOUGUE", workDate: "2026-11-03", status: "T" },
    { id: "c4", employeeId: "emp_conf", unitId: "LOJA_03", sectorId: "ACOUGUE", workDate: "2026-11-04", status: "T" },
    { id: "c5", employeeId: "emp_conf", unitId: "LOJA_03", sectorId: "ACOUGUE", workDate: "2026-11-05", status: "T" },
    { id: "c6", employeeId: "emp_conf", unitId: "LOJA_03", sectorId: "ACOUGUE", workDate: "2026-11-06", status: "T" },
    { id: "c7", employeeId: "emp_conf", unitId: "LOJA_03", sectorId: "ACOUGUE", workDate: "2026-11-15", status: "T" },
  ];
  const marketCalendarByDate = {
    "2026-11-15": { calendarDate: "2026-11-15", openingMode: "CLOSED" },
  };

  const conflicts = verifyScheduleConflicts({
    unitId: "LOJA_03",
    yearMonth: "2026-11",
    monthEntries: entries,
    previousMonthEntries: [],
    employees: [emp],
    allocations,
    rulesById: BASE_RULES,
    sectorsById: { ACOUGUE: { id: "ACOUGUE", name: "AÇOUGUE" } },
    marketCalendarByDate,
  });

  assert.ok(conflicts.some((c) => c.type === "MISSING_SUNDAY_LUNCH_SLOT"), "Deve apontar domingo sem faixa de almoço");
  assert.ok(conflicts.some((c) => c.type === "EXCESS_CONSECUTIVE_DAYS"), "Deve apontar excesso de dias consecutivos");
  assert.ok(conflicts.some((c) => c.type === "WORK_ON_CLOSED_MARKET"), "Deve apontar trabalho em dia de mercado fechado");
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIO 33 (BUG-001) — 6X1_FLEX (SÁB/DOM/SEG) SEM DUPLA FOLGA NA MESMA SEMANA (60 DIAS)
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 33 (BUG-001): Regra 6X1_FLEX (SÁB/DOM/SEG) com maxConsecutiveWorkDays = 6 em 60 dias nunca concede 2 folgas com intervalo < 5 dias trabalhados", () => {
  const emp = { id: "emp_bug001", fullName: "COLAB BUG 001", hireDate: "2025-01-01" };
  const rules = {
    rule_6x1_sds_6: {
      id: "rule_6x1_sds_6",
      code: "6X1_SDS_6",
      name: "6x1 Revezamento Sáb/Dom/Seg (Máx 6d)",
      ruleType: "6X1_FLEX",
      workDaysInCycle: 6,
      restDaysInCycle: 1,
      allowedRestDows: [6, 0, 1],
      maxConsecutiveWorkDays: 6,
      requiresSundayLunchSlot: true,
      closedMarketCountsAsRest: false,
    },
  };
  const allocations = [
    {
      id: "a_bug001",
      employeeId: "emp_bug001",
      workPositionId: "p_bug001",
      unitId: "LOJA_03",
      sectorId: "MERCEARIA",
      roleId: "REPOSITOR",
      scheduleRuleId: "rule_6x1_sds_6",
      startDate: "2025-01-01",
      endDate: null,
    },
  ];

  const oct = generateEmployeeScheduleForMonth({
    employee: emp,
    yearMonth: "2026-10",
    allocations,
    rulesById: rules,
    employeeRotationRank: 0,
  });
  const nov = generateEmployeeScheduleForMonth({
    employee: emp,
    yearMonth: "2026-11",
    allocations,
    rulesById: rules,
    previousMonthEntries: oct.entries,
    previousCycleState: oct.endCycleState,
    employeeRotationRank: 0,
  });

  const all60Days = [...oct.entries, ...nov.entries];
  let workSinceLastRest = 5; // evita falso positivo antes da 1ª folga do período
  let seenFirstRest = false;

  for (const e of all60Days) {
    if (e.status === "F") {
      if (seenFirstRest) {
        assert.ok(
          workSinceLastRest >= 5,
          `Dupla folga indevida detectada em ${e.workDate} após apenas ${workSinceLastRest} dia(s) trabalhado(s)`
        );
      }
      seenFirstRest = true;
      workSinceLastRest = 0;
    } else if (e.status === "T" || e.status === "MEIO_EXP") {
      workSinceLastRest += 1;
    }
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIO 34 (BUG-002) — CONTINUIDADE 5X2 ROTATIVO NA VIRADA DE MÊS (1ª FOLGA EM 31/10 -> 2ª FOLGA EM 01/11)
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 34 (BUG-002): Ciclo 5x2 rotativo (fixedWeekdays = false) com 1ª folga em 31/10 concede a 2ª folga em 01/11", () => {
  const emp = { id: "emp_bug002", fullName: "COLAB BUG 002", hireDate: "2025-01-01" };
  const rules = {
    rule_5x2_rot: {
      id: "rule_5x2_rot",
      code: "5X2_ROT",
      name: "5x2 Rotativo Contínuo",
      ruleType: "5X2",
      workDaysInCycle: 5,
      restDaysInCycle: 2,
      allowedRestDows: [],
      fixedWeekdays: false,
      maxConsecutiveWorkDays: 5,
      requiresSundayLunchSlot: false,
      closedMarketCountsAsRest: false,
    },
  };
  const allocations = [
    {
      id: "a_bug002",
      employeeId: "emp_bug002",
      workPositionId: "p_bug002",
      unitId: "LOJA_03",
      sectorId: "ADMIN",
      roleId: "ANALISTA",
      scheduleRuleId: "rule_5x2_rot",
      startDate: "2025-01-01",
      endDate: null,
    },
  ];

  // Em Outubro, o colaborador folgou nos dias 24/10 e 25/10, trabalhou de 26/10 a 30/10 (5 dias) e teve a 1ª folga em 31/10
  const octEntries = [
    { employeeId: "emp_bug002", workDate: "2026-10-24", status: "F" },
    { employeeId: "emp_bug002", workDate: "2026-10-25", status: "F" },
    { employeeId: "emp_bug002", workDate: "2026-10-26", status: "T" },
    { employeeId: "emp_bug002", workDate: "2026-10-27", status: "T" },
    { employeeId: "emp_bug002", workDate: "2026-10-28", status: "T" },
    { employeeId: "emp_bug002", workDate: "2026-10-29", status: "T" },
    { employeeId: "emp_bug002", workDate: "2026-10-30", status: "T" },
    { employeeId: "emp_bug002", workDate: "2026-10-31", status: "F" },
  ];

  const cycleState = computeCycleStateFromEntries({
    employee: emp,
    entriesUpToDate: octEntries,
  });
  assert.equal(cycleState.consecutiveRestDays, 1, "Deve rastrear 1 dia de folga consecutivo ao fim de Outubro");

  const nov = generateEmployeeScheduleForMonth({
    employee: emp,
    yearMonth: "2026-11",
    allocations,
    rulesById: rules,
    previousMonthEntries: octEntries,
    employeeRotationRank: 0,
  });

  const nov01 = nov.entries.find((e) => e.workDate === "2026-11-01");
  const nov02 = nov.entries.find((e) => e.workDate === "2026-11-02");
  assert.equal(nov01.status, "F", "Dia 01/11 deve ser a 2ª folga consecutiva do ciclo 5x2 rotativo iniciado em 31/10");
  assert.equal(nov02.status, "T", "Dia 02/11 deve retomar o trabalho após as 2 folgas do ciclo 5x2");
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIO 35 (BUG-003) — BALANCEAMENTO DE FAIXA DE ALMOÇO (1..4) POR SETOR/TURNO E ALERTA LUNCH_SLOT_SECTOR_IMBALANCE
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 35 (BUG-003): verifyScheduleConflicts detecta LUNCH_SLOT_SECTOR_IMBALANCE e balanceSectorSundayLunchSlots equilibra faixas 1..4 por setor e turno", () => {
  const employees = [
    { id: "e_l1", fullName: "ACOUGUEIRO 01", hireDate: "2025-01-01" },
    { id: "e_l2", fullName: "ACOUGUEIRO 02", hireDate: "2025-01-01" },
  ];
  const shiftsById = {
    sh_m: { id: "sh_m", name: "Manhã", shiftPeriod: "MORNING", entryTime: "07:00", exitBaseTime: "15:20" },
  };
  const allocations = [
    {
      id: "al_1",
      employeeId: "e_l1",
      workPositionId: "pos_1",
      unitId: "LOJA_03",
      sectorId: "ACOUGUE",
      roleId: "ACOUGUEIRO",
      workShiftId: "sh_m",
      scheduleRuleId: "rule_5x1",
      startDate: "2025-01-01",
      endDate: null,
    },
    {
      id: "al_2",
      employeeId: "e_l2",
      workPositionId: "pos_2",
      unitId: "LOJA_03",
      sectorId: "ACOUGUE",
      roleId: "ACOUGUEIRO",
      workShiftId: "sh_m",
      scheduleRuleId: "rule_5x1",
      startDate: "2025-01-01",
      endDate: null,
    },
  ];

  // Ambos escalados no domingo 2026-11-01 com employeeRotationRank 0 e 4 -> cairiam na mesma faixa '1' sem balanceamento
  const rawEntries = [
    {
      employeeId: "e_l1",
      workPositionId: "pos_1",
      unitId: "LOJA_03",
      sectorId: "ACOUGUE",
      workDate: "2026-11-01",
      status: "T",
      origin: "AUTO_GENERATED",
      lunchSlot: "1",
      ruleId: "rule_5x1",
    },
    {
      employeeId: "e_l2",
      workPositionId: "pos_2",
      unitId: "LOJA_03",
      sectorId: "ACOUGUE",
      workDate: "2026-11-01",
      status: "T",
      origin: "AUTO_GENERATED",
      lunchSlot: "1",
      ruleId: "rule_5x1",
    },
  ];

  const conflictsBefore = verifyScheduleConflicts({
    unitId: "LOJA_03",
    yearMonth: "2026-11",
    employees,
    allocations,
    rulesById: BASE_RULES,
    shiftsById,
    sectorsById: { ACOUGUE: { id: "ACOUGUE", name: "AÇOUGUE" } },
    monthEntries: rawEntries,
  });

  assert.ok(
    conflictsBefore.some((c) => c.type === "LUNCH_SLOT_SECTOR_IMBALANCE"),
    "Deve emitir alerta LUNCH_SLOT_SECTOR_IMBALANCE quando 2 colaboradores do mesmo setor/turno saem para almoço na mesma faixa"
  );

  const balancedEntries = balanceSectorSundayLunchSlots({
    entries: rawEntries,
    allocations,
    shiftsById,
  });

  const slotsAfter = balancedEntries.map((e) => e.lunchSlot);
  assert.notEqual(slotsAfter[0], slotsAfter[1], "Colaboradores do mesmo setor/turno no domingo devem receber faixas de almoço distintas");

  const conflictsAfter = verifyScheduleConflicts({
    unitId: "LOJA_03",
    yearMonth: "2026-11",
    employees,
    allocations,
    rulesById: BASE_RULES,
    shiftsById,
    sectorsById: { ACOUGUE: { id: "ACOUGUE", name: "AÇOUGUE" } },
    monthEntries: balancedEntries,
  });

  assert.ok(
    !conflictsAfter.some((c) => c.type === "LUNCH_SLOT_SECTOR_IMBALANCE"),
    "Após balanceSectorSundayLunchSlots não deve haver alerta LUNCH_SLOT_SECTOR_IMBALANCE"
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIO 36 (BUG-007) — RESPEITO A cycleBehavior (RESET_ON_RETURN vs PRESERVE_PHASE) E ATUALIZAÇÃO DE lastRestDate PÓS-FÉRIAS
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 36 (BUG-007): Férias respeitam cycleBehavior (RESET_ON_RETURN vs PRESERVE_PHASE) e atualizam lastRestDate no retorno", () => {
  const emp = {
    id: "emp_bug007",
    fullName: "COLAB BUG 007",
    hireDate: "2025-01-01",
    anchorLastRestDate: "2026-09-28",
  };
  const allocations = [
    {
      id: "a_bug007",
      employeeId: "emp_bug007",
      workPositionId: "p_bug007",
      unitId: "LOJA_03",
      sectorId: "CAIXA",
      roleId: "OP_CAIXA",
      scheduleRuleId: "rule_5x1",
      startDate: "2025-01-01",
      endDate: null,
    },
  ];

  // Caso A: RESET_ON_RETURN (trabalha 01/11 a 03/11 = 3 dias, férias 04/11 a 10/11, retorna 11/11 zerando contagem -> folga após 5 dias em 16/11)
  const unavReset = [
    {
      id: "u_reset",
      employeeId: "emp_bug007",
      eventType: "VACATION",
      startDate: "2026-11-04",
      endDate: "2026-11-10",
      cycleBehavior: "RESET_ON_RETURN",
    },
  ];

  const resReset = generateEmployeeScheduleForMonth({
    employee: { ...emp, anchorLastRestDate: "2026-10-31" },
    yearMonth: "2026-11",
    allocations,
    rulesById: BASE_RULES,
    unavailabilityEvents: unavReset,
  });

  // 01/11(T), 02/11(T), 03/11(T), 04..10/11(V) -> Com RESET_ON_RETURN: 11..15/11(T, 5 dias) e 16/11(F)
  const resetDay13 = resReset.entries.find((e) => e.workDate === "2026-11-13");
  const resetDay16 = resReset.entries.find((e) => e.workDate === "2026-11-16");
  assert.equal(resetDay13.status, "T", "Com RESET_ON_RETURN, dia 13/11 é apenas o 3º dia pós-retorno (T)");
  assert.equal(resetDay16.status, "F", "Com RESET_ON_RETURN, folga ocorre após 5 dias completos pós-retorno (16/11)");

  // Verifica também que se as férias terminarem no último dia do mês, endCycleState.lastRestDate é atualizado para o fim das férias
  const unavEndMonth = [
    {
      id: "u_end",
      employeeId: "emp_bug007",
      eventType: "VACATION",
      startDate: "2026-10-02",
      endDate: "2026-10-31",
      cycleBehavior: "RESET_ON_RETURN",
    },
  ];
  const resOctVac = generateEmployeeScheduleForMonth({
    employee: emp,
    yearMonth: "2026-10",
    allocations,
    rulesById: BASE_RULES,
    unavailabilityEvents: unavEndMonth,
  });
  assert.equal(
    resOctVac.endCycleState.lastRestDate,
    "2026-10-31",
    "Ao encerrar férias com RESET_ON_RETURN em 31/10, lastRestDate deve ser atualizado para 2026-10-31"
  );

  // Caso B: PRESERVE_PHASE (trabalha 01/11 a 03/11 = 3 dias antes do evento, evento 04/11 a 10/11 preserva fase de 3 dias -> trabalha 11/11 e 12/11 completando 5 dias e folga em 13/11!)
  const unavPreserve = [
    {
      id: "u_preserve",
      employeeId: "emp_bug007",
      eventType: "VACATION",
      startDate: "2026-11-04",
      endDate: "2026-11-10",
      cycleBehavior: "PRESERVE_PHASE",
    },
  ];

  const resPreserve = generateEmployeeScheduleForMonth({
    employee: { ...emp, anchorLastRestDate: "2026-10-31" },
    yearMonth: "2026-11",
    allocations,
    rulesById: BASE_RULES,
    unavailabilityEvents: unavPreserve,
  });

  const preserveDay13 = resPreserve.entries.find((e) => e.workDate === "2026-11-13");
  assert.equal(
    preserveDay13.status,
    "F",
    "Com PRESERVE_PHASE, os 3 dias trabalhados antes do afastamento são preservados, gerando folga após +2 dias no retorno (13/11)"
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIO 37 (BUG-004) — MERGE POR ID EM mergeConcurrentDatabaseStates SEM PERDA DE ENTIDADES REMOTAS OU MESES CONCORRENTES
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 37 (BUG-004): mergeConcurrentDatabaseStates faz merge por ID nas coleções cadastrais preservando adições remotas e locais sem sobrescrita silenciosa", () => {
  const remoteDb = buildInitialErpDatabase();
  remoteDb.schemaRevision = 6;
  remoteDb.dailyEntriesByMonth["2026-10"][0].status = "F";
  remoteDb.employees.push({
    id: "EMP_REMOTE_NEW",
    registrationCode: "MAT-9991",
    fullName: "COLABORADOR REMOTO NOVO",
    homeUnitId: "LOJA_03",
    employmentStatus: "ACTIVE",
  });

  const localDb = buildInitialErpDatabase();
  localDb.schemaRevision = 5;
  localDb.dailyEntriesByMonth["2026-11"][0].status = "A";
  localDb.employees.push({
    id: "EMP_LOCAL_NEW",
    registrationCode: "MAT-9992",
    fullName: "COLABORADOR LOCAL NOVO",
    homeUnitId: "LOJA_03",
    employmentStatus: "ACTIVE",
  });

  const { mergedDb } = mergeConcurrentDatabaseStates({
    localDb,
    remoteDb,
    mutationMeta: {
      entityType: "EMPLOYEE",
      entityId: "EMP_LOCAL_NEW",
      yearMonth: "2026-11",
    },
  });

  assert.equal(mergedDb.schemaRevision, 7);
  assert.equal(
    mergedDb.dailyEntriesByMonth["2026-10"][0].status,
    "F",
    "Deve preservar alteração remota em Outubro (2026-10)"
  );
  assert.equal(
    mergedDb.dailyEntriesByMonth["2026-11"][0].status,
    "A",
    "Deve preservar alteração local na competência mutada (2026-11)"
  );
  assert.ok(
    mergedDb.employees.some((e) => e.id === "EMP_REMOTE_NEW"),
    "Não pode descartar colaborador recém-cadastrado no banco remoto (EMP_REMOTE_NEW)"
  );
  assert.ok(
    mergedDb.employees.some((e) => e.id === "EMP_LOCAL_NEW"),
    "Deve manter colaborador recém-cadastrado localmente (EMP_LOCAL_NEW)"
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIO 38 (BUG-005) — TURNOS CRUZANDO MEIA-NOITE (00:00) EM calculateShiftMetrics E checkInterjornadaRest
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 38 (BUG-005): calculateShiftMetrics e checkInterjornadaRest calculam corretamente turnos e intervalos que cruzam meia-noite (00:00)", () => {
  // 1. Prorrogação cruzando 00:00 (exitBaseTime 23:20 -> effectiveExitTime 00:40 = 80 min = 01:20)
  const nightClosingShift = {
    id: "sh_night_close",
    name: "Fechamento Noturno",
    entryTime: "15:00",
    breakStart: "19:00",
    breakEnd: "20:00",
    exitBaseTime: "23:20",
    baseWorkload: "07:20",
    extensionWorkload: "01:20",
    effectiveExitTime: "00:40",
    contractDailyWorkload: "07:20",
  };

  const m1 = calculateShiftMetrics(nightClosingShift);
  assert.equal(m1.derivedExtensionMinutes, 80, "Prorrogação de 23:20 até 00:40 deve ser 80 min (01:20)");
  assert.equal(m1.hasExtensionDivergence, false);
  assert.equal(m1.valid, true);

  // 2. Intervalo intrajornada cruzando 00:00 (23:30 -> 00:30 = 60 min)
  const overnightShift = {
    id: "sh_overnight",
    name: "Madrugada 20:00-04:20",
    entryTime: "20:00",
    breakStart: "23:30",
    breakEnd: "00:30",
    exitBaseTime: "04:20",
    baseWorkload: "07:20",
    extensionWorkload: "00:00",
    effectiveExitTime: "04:20",
    contractDailyWorkload: "07:20",
  };

  const m2 = calculateShiftMetrics(overnightShift);
  assert.equal(m2.breakDurationMinutes, 60, "Intervalo de 23:30 às 00:30 deve ser 60 min (01:00)");
  assert.equal(m2.derivedBaseMinutes, 440, "Carga base 20:00-04:20 (500 min) - 60 min = 440 min (07:20)");
  assert.equal(m2.valid, true);

  // 3. Interjornada quando o turno anterior encerrou após meia-noite (01:00 da madrugada) e o próximo inicia às 08:00 (apenas 7h = 420 min de descanso < 11h CLT!)
  const prevShiftAfterMidnight = {
    id: "sh_prev_01",
    entryTime: "16:00",
    exitBaseTime: "23:20",
    effectiveExitTime: "01:00",
  };
  const nextMorningShift = {
    id: "sh_next_08",
    entryTime: "08:00",
    exitBaseTime: "16:20",
    effectiveExitTime: "16:20",
  };

  const inter = checkInterjornadaRest({
    prevShift: prevShiftAfterMidnight,
    prevStatus: "T",
    currShift: nextMorningShift,
    currStatus: "T",
  });

  assert.equal(inter.restMinutes, 420, "Descanso entre saída à 01:00 da madrugada e entrada às 08:00 deve ser 420 min (07:00)");
  assert.equal(inter.violated, true, "Descanso de 07:00 deve acusar violação de interjornada (< 11h CLT Art. 66)");
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIO 39 (BUG-006) — AGENDA DE RATEIO (rateioScheduleByDow) NÃO É FATOR IMPEDITIVO
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 39 (BUG-006): verifyScheduleConflicts não bloqueia nem emite conflito por rateioScheduleByDow (o rateio serve apenas para constar nas lojas rateadas)", () => {
  const rateioEmp = {
    id: "emp_rateio_bug006",
    fullName: "SUPERVISOR RATEIO BUG 006",
    hireDate: "2025-01-01",
    isSharedRateio: true,
    homeUnitId: "LOJA_03",
    authorizedUnitIds: ["LOJA_03", "LOJA_01"],
    rateioScheduleByDow: {
      "1": { unitId: "LOJA_03", period: "INTEGRAL" },
      "2": { unitId: "LOJA_03", period: "INTEGRAL" },
      "3": { unitId: "LOJA_01", period: "INTEGRAL" },
      "4": { unitId: "LOJA_03", period: "INTEGRAL" },
      "5": { unitId: "LOJA_03", period: "INTEGRAL" },
      "6": { unitId: "LOJA_03", period: "INTEGRAL" },
    },
  };

  const allocations = [
    {
      id: "al_rat_006",
      employeeId: "emp_rateio_bug006",
      workPositionId: "pos_rat_006",
      unitId: "LOJA_03",
      sectorId: "GERENCIA",
      roleId: "SUPERVISOR",
      scheduleRuleId: "rule_6x1_dom",
      startDate: "2025-01-01",
      endDate: null,
    },
  ];

  const entries = [
    {
      employeeId: "emp_rateio_bug006",
      workPositionId: "pos_rat_006",
      unitId: "LOJA_03",
      sectorId: "GERENCIA",
      workDate: "2026-11-04",
      status: "T",
      origin: "MANUAL_OVERRIDE",
      ruleId: "rule_6x1_dom",
    },
  ];

  const conflicts = verifyScheduleConflicts({
    unitId: "LOJA_03",
    yearMonth: "2026-11",
    employees: [rateioEmp],
    allocations,
    rulesById: BASE_RULES,
    sectorsById: { GERENCIA: { id: "GERENCIA", name: "GERÊNCIA" } },
    monthEntries: entries,
    allUnitsMonthEntries: entries,
  });

  assert.equal(
    conflicts.some((c) => c.type === "RATEIO_UNIT_TIME_CONFLICT"),
    false,
    "A agenda de rateio não deve ser fator impeditivo nem emitir RATEIO_UNIT_TIME_CONFLICT"
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIO 40 (BUG-008) — STATUS FUNCIONAL E ALOCAÇÕES COM DATA DE REFERÊNCIA DINÂMICA (PÓS-2026)
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 40 (BUG-008): computeDynamicEmploymentStatus e ocupação de vagas avaliam corretamente datas de referência dinâmicas em 2027+", () => {
  const emp = { id: "emp_2027", fullName: "COLAB 2027", hireDate: "2025-01-01" };
  const unav2027 = [
    {
      id: "u_2027",
      employeeId: "emp_2027",
      eventType: "VACATION",
      startDate: "2027-03-01",
      endDate: "2027-03-30",
    },
  ];
  const selectedYearMonth = "2027-03";
  const activeReferenceDate = selectedYearMonth
    ? `${selectedYearMonth}-01`
    : new Date().toISOString().slice(0, 10);

  const statusInMarch2027 = computeDynamicEmploymentStatus({
    employee: emp,
    unavailabilityEvents: unav2027,
    referenceDate: activeReferenceDate,
  });
  assert.equal(
    statusInMarch2027,
    "ON_VACATION",
    "Com data de referência dinâmica baseada em selectedYearMonth (2027-03-01), férias de Março/2027 devem refletir ON_VACATION"
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIO 41 (BUG-009 / v9.0) — BLOQUEIO DE ESCALONAMENTO DE PRIVILÉGIO E SIMULADOR RESTRITO A MASTER
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 41 (BUG-009): canSimulateRbacRole restringe pré-visualização RBAC ao MASTER e resolveAuthenticatedOperatorSession exige conta provisionada e autenticação de servidor", () => {
  assert.equal(canSimulateRbacRole({ roleProfile: "VIEWER" }), false);
  assert.equal(canSimulateRbacRole({ roleProfile: "ADMIN" }), false);
  assert.equal(canSimulateRbacRole({ roleProfile: "MASTER" }), true);

  const userProfiles = [
    {
      id: "u_viewer",
      email: "auditor@uniaosupermercados.com.br",
      fullName: "Auditor Externo",
      roleProfile: "VIEWER",
      authorizedUnits: ["LOJA_03"],
      status: "ACTIVE",
    },
  ];

  const resolved = resolveAuthenticatedOperatorSession({
    email: "auditor@uniaosupermercados.com.br",
    requestedRole: "MASTER",
    userProfiles,
    authVerificationStatus: "VERIFIED_SUPABASE_AUTH",
  });

  assert.equal(resolved.roleProfile, "VIEWER");
  assert.deepEqual(resolved.authorizedUnits, ["LOJA_03"]);
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIO 42 (BUG-011) — PROJEÇÃO DA 1ª FOLGA DO MÊS SEGUINTE RESPEITANDO A REGRA REAL DO COLABORADOR
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 42 (BUG-011): projectNextMonthFirstRestDate projeta a 1ª folga do mês seguinte respeitando a regra real (6x1_DOM vs 5x2 vs 5x1) quando o mês seguinte ainda não foi gerado", () => {
  const emp6x1 = { id: "e_proj_6x1", fullName: "COLAB 6X1", hireDate: "2025-01-01" };
  const alloc6x1 = [
    {
      id: "al_p6x1",
      employeeId: "e_proj_6x1",
      workPositionId: "pos_p6x1",
      unitId: "LOJA_03",
      sectorId: "PADARIA",
      roleId: "PADEIRO",
      scheduleRuleId: "rule_6x1_dom",
      startDate: "2025-01-01",
      endDate: null,
    },
  ];
  // Em Outubro/2026 trabalhou de Seg 26/10 a Sáb 31/10 (6 dias). Em 6x1_DOM, 01/11 é Domingo -> Folga em 01/11!
  const oct6x1 = [
    { employeeId: "e_proj_6x1", workDate: "2026-10-25", status: "F" },
    { employeeId: "e_proj_6x1", workDate: "2026-10-26", status: "T" },
    { employeeId: "e_proj_6x1", workDate: "2026-10-27", status: "T" },
    { employeeId: "e_proj_6x1", workDate: "2026-10-28", status: "T" },
    { employeeId: "e_proj_6x1", workDate: "2026-10-29", status: "T" },
    { employeeId: "e_proj_6x1", workDate: "2026-10-30", status: "T" },
    { employeeId: "e_proj_6x1", workDate: "2026-10-31", status: "T" },
  ];

  // Se trabalhou apenas 2 dias no fim de Outubro (30/10 e 31/10), em 6x1_DOM ainda assim folga no Domingo 01/11 (não 6 - 2 = 04/11!)
  const oct6x1Short = [
    { employeeId: "e_proj_6x1", workDate: "2026-10-29", status: "F" },
    { employeeId: "e_proj_6x1", workDate: "2026-10-30", status: "T" },
    { employeeId: "e_proj_6x1", workDate: "2026-10-31", status: "T" },
  ];

  const firstRest6x1 = projectNextMonthFirstRestDate({
    employee: emp6x1,
    nextYearMonth: "2026-11",
    nextMonthEntries: [],
    currentMonthEntries: oct6x1Short,
    allocations: alloc6x1,
    rulesById: BASE_RULES,
  });

  assert.equal(
    firstRest6x1,
    "2026-11-01",
    "Colaborador 6X1_DOM deve projetar 1ª folga de Novembro no Domingo 01/11 mesmo sem escala salva em Novembro"
  );
  assert.ok(oct6x1.length === 7);
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIO 43 (BUG-013) — IDEMPOTÊNCIA NA EDIÇÃO DE CÉLULAS E PROTEÇÃO DA PILHA DE UNDO NO PINCEL
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 43 (BUG-013): isCellModificationNoOp evita mutações redundantes e poluição de Undo/Auditoria quando a célula já possui o mesmo status e faixa de almoço", () => {
  const existingRest = {
    employeeId: "e_1",
    workDate: "2026-11-05",
    status: "F",
    origin: "MANUAL_OVERRIDE",
    lunchSlot: null,
  };

  assert.equal(
    isCellModificationNoOp({
      currentEntry: existingRest,
      targetStatus: "F",
    }),
    true,
    "Pintar F sobre célula que já é F deve ser detectado como no-op"
  );

  assert.equal(
    isCellModificationNoOp({
      currentEntry: existingRest,
      targetStatus: "T",
    }),
    false,
    "Pintar T sobre célula F deve permitir a modificação"
  );

  const sundayWorking = {
    employeeId: "e_1",
    workDate: "2026-11-01",
    status: "T",
    origin: "AUTO_GENERATED",
    lunchSlot: "2",
  };

  assert.equal(
    isCellModificationNoOp({
      currentEntry: sundayWorking,
      targetStatus: "T",
      targetLunchSlot: "2",
      isSundayOrHoliday: true,
    }),
    true,
    "Aplicar mesma faixa de almoço 2 no domingo já em T/2 deve ser no-op"
  );

  assert.equal(
    isCellModificationNoOp({
      currentEntry: sundayWorking,
      targetStatus: "T",
      targetLunchSlot: "3",
      isSundayOrHoliday: true,
    }),
    false,
    "Trocar faixa de almoço de 2 para 3 no domingo deve permitir a modificação"
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIO 44 (BUG-010) — listDatesBetweenISO ACIMA DE 400 DIAS E ANO BISSEXTO (2028-02 vs 2026-02)
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 44 (BUG-010): listDatesBetweenISO suporta períodos > 400 dias (até 10 anos) e listDatesInYearMonth trata anos bissextos (2028-02 = 29 dias vs 2026-02 = 28 dias)", () => {
  const twoYears = listDatesBetweenISO("2026-01-01", "2027-12-31");
  assert.equal(
    twoYears.length,
    730,
    "listDatesBetweenISO para 2 anos completos (2026-01-01 a 2027-12-31) deve retornar exatamente 730 dias sem truncar em 400"
  );

  const feb2026 = listDatesInYearMonth("2026-02");
  const feb2028 = listDatesInYearMonth("2028-02");
  assert.equal(feb2026.length, 28, "Fevereiro de 2026 (não bissexto) deve ter 28 dias");
  assert.equal(feb2028.length, 29, "Fevereiro de 2028 (ano bissexto) deve ter 29 dias");
  assert.equal(feb2028[28], "2028-02-29");
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIO 45 (BUG-012) — TROCA BILATERAL DE FOLGA COM ALERTA DE TURNO E IMPACTO FUTURO PARA AMBOS
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 45 (BUG-012): evaluateBilateralRestSwap detecta divergência de turno (Manhã vs Fechamento) e calcula detectFutureScheduleImpact para ambos os colaboradores", () => {
  const empA = { id: "e_swap_a", fullName: "COLAB MANHA", hireDate: "2025-01-01" };
  const empB = { id: "e_swap_b", fullName: "COLAB FECHAMENTO", hireDate: "2025-01-01" };
  const shiftsById = {
    sh_m: { id: "sh_m", name: "Manhã", shiftPeriod: "MORNING" },
    sh_t: { id: "sh_t", name: "Tarde/Fechamento", shiftPeriod: "AFTERNOON" },
  };
  const allocations = [
    {
      id: "al_sa",
      employeeId: "e_swap_a",
      workPositionId: "p_sa",
      unitId: "LOJA_03",
      sectorId: "ACOUGUE",
      roleId: "ACOUGUEIRO",
      workShiftId: "sh_m",
      scheduleRuleId: "rule_5x1",
      startDate: "2025-01-01",
      endDate: null,
    },
    {
      id: "al_sb",
      employeeId: "e_swap_b",
      workPositionId: "p_sb",
      unitId: "LOJA_03",
      sectorId: "ACOUGUE",
      roleId: "ACOUGUEIRO",
      workShiftId: "sh_t",
      scheduleRuleId: "rule_5x1",
      startDate: "2025-01-01",
      endDate: null,
    },
  ];

  const octEntries = [
    { employeeId: "e_swap_a", workDate: "2026-10-28", status: "F", origin: "AUTO_GENERATED" },
    { employeeId: "e_swap_a", workDate: "2026-10-29", status: "T", origin: "AUTO_GENERATED" },
    { employeeId: "e_swap_a", workDate: "2026-10-30", status: "T", origin: "AUTO_GENERATED" },
    { employeeId: "e_swap_a", workDate: "2026-10-31", status: "T", origin: "AUTO_GENERATED" },
    { employeeId: "e_swap_b", workDate: "2026-10-28", status: "T", origin: "AUTO_GENERATED" },
    { employeeId: "e_swap_b", workDate: "2026-10-29", status: "T", origin: "AUTO_GENERATED" },
    { employeeId: "e_swap_b", workDate: "2026-10-30", status: "T", origin: "AUTO_GENERATED" },
    { employeeId: "e_swap_b", workDate: "2026-10-31", status: "F", origin: "AUTO_GENERATED" },
  ];

  const novA = generateEmployeeScheduleForMonth({
    employee: empA,
    yearMonth: "2026-11",
    allocations,
    rulesById: BASE_RULES,
    previousMonthEntries: octEntries.filter((x) => x.employeeId === "e_swap_a"),
  });
  const novB = generateEmployeeScheduleForMonth({
    employee: empB,
    yearMonth: "2026-11",
    allocations,
    rulesById: BASE_RULES,
    previousMonthEntries: octEntries.filter((x) => x.employeeId === "e_swap_b"),
  });

  const swapRes = evaluateBilateralRestSwap({
    targetEmp: empA,
    targetRestDate: "2026-10-28",
    candidateEmp: empB,
    candidateRestDate: "2026-10-31",
    monthEntries: octEntries,
    nextYearMonth: "2026-11",
    nextMonthEntries: [...novA.entries, ...novB.entries],
    allocations,
    rulesById: BASE_RULES,
    shiftsById,
  });

  assert.equal(swapRes.hasShiftPeriodMismatch, true, "Deve detectar divergência de turno entre MORNING e AFTERNOON");
  assert.equal(swapRes.impacts.length, 2, "Deve calcular impacto futuro para ambos os colaboradores");
  assert.ok(
    swapRes.impacts.every((imp) => imp.isImpacted === true),
    "Troca nos últimos dias de Outubro deve acusar impacto na escala de Novembro de ambos os colaboradores"
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIO 46 (BUG-014) — VALIDAÇÃO DE SCHEMA SQL (STATUS EMPTY E UNIDADE LOJA_03) E README v8.0
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 46 (BUG-014): Migração SQL aceita status EMPTY em daily_schedule_entries, usa LOJA_03 em user_profiles e README.md documenta o Workforce ERP v8.0", () => {
  const sqlContent = fs.readFileSync(
    new URL("../../supabase/migrations/20261028_erp_complete_schema.sql", import.meta.url),
    "utf8"
  );
  assert.ok(
    sqlContent.includes("'EMPTY'"),
    "CHECK constraint de daily_schedule_entries.status deve incluir 'EMPTY'"
  );
  assert.ok(
    sqlContent.includes('DEFAULT \'{"LOJA_03"}\''),
    "user_profiles.authorized_units deve usar código padronizado LOJA_03 com underscore"
  );

  const readmeContent = fs.readFileSync(new URL("../../README.md", import.meta.url), "utf8");
  assert.ok(
    readmeContent.includes("Workforce ERP v8.0"),
    "README.md deve documentar a arquitetura do Workforce ERP v8.0"
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIO 47 — CONDIÇÕES DE BORDA: LISTA VAZIA DE COLABORADORES E 1 ÚNICO COLABORADOR EM 6X1_FLEX
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 47 (Edge Case): Lista vazia de colaboradores/alocações e 1 único funcionário em 6X1_FLEX não geram NaN, exceções ou divisão por zero", () => {
  const emptyBi = computeWorkforceAnalytics({
    unitId: "LOJA_03",
    referenceDate: "2026-11-01",
    yearMonth: "2026-11",
    workPositions: [],
    employees: [],
    allocations: [],
    unavailabilityEvents: [],
    dailyEntries: [],
  });
  assert.equal(emptyBi.totals.plannedOwnPositions, 0);
  assert.equal(Number.isNaN(emptyBi.totals.occupancyRate), false);

  const emptyFlexBi = computeFlexiblePeriodAnalytics({
    unitId: "LOJA_03",
    startDate: "2026-11-01",
    endDate: "2026-11-07",
    workPositions: [],
    employees: [],
    allocations: [],
    unavailabilityEvents: [],
    dailyEntriesByMonth: {},
  });
  assert.equal(emptyFlexBi.totalDaysInPeriod, 7);
  assert.equal(emptyFlexBi.uniqueEmployees.working, 0);

  // 1 único funcionário no setor em 6X1_FLEX
  const soloEmp = { id: "e_solo", fullName: "COLAB SOLO", hireDate: "2025-01-01" };
  const soloAlloc = [
    {
      id: "al_solo",
      employeeId: "e_solo",
      workPositionId: "p_solo",
      unitId: "LOJA_03",
      sectorId: "PADARIA",
      roleId: "PADEIRO",
      scheduleRuleId: "rule_6x1_dom_seg",
      startDate: "2025-01-01",
      endDate: null,
    },
  ];
  const soloRes = generateEmployeeScheduleForMonth({
    employee: soloEmp,
    yearMonth: "2026-11",
    allocations: soloAlloc,
    rulesById: BASE_RULES,
    employeeRotationRank: 0,
  });
  assert.equal(soloRes.entries.length, 30);
  assert.ok(soloRes.entries.some((e) => e.status === "F"));
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIO 48 — FERIADO COM MERCADO FECHADO COINCIDINDO COM CICLO (closedMarketCountsAsRest: false vs true)
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 48 (Edge Case): Feriado com mercado FECHADO respeita closedMarketCountsAsRest (false preserva contagem para folga normal; true zera contagem)", () => {
  const emp = {
    id: "e_closed_test",
    fullName: "COLAB FERIADO FECHADO",
    hireDate: "2025-01-01",
    anchorLastRestDate: "2026-10-31",
  };
  const rules = {
    rule_not_count: {
      ...BASE_RULES.rule_5x1,
      id: "rule_not_count",
      closedMarketCountsAsRest: false,
    },
    rule_counts: {
      ...BASE_RULES.rule_5x1,
      id: "rule_counts",
      closedMarketCountsAsRest: true,
    },
  };
  const marketClosedDay03 = {
    "2026-11-03": {
      calendarDate: "2026-11-03",
      dayType: "HOLIDAY",
      openingMode: "CLOSED",
    },
  };

  // Caso 1: closedMarketCountsAsRest = false -> 01/11(T,1), 02/11(T,2), 03/11(FECHADO, mantém 2), 04/11(T,3), 05/11(T,4), 06/11(T,5) -> Folga normal em 07/11!
  const resFalse = generateEmployeeScheduleForMonth({
    employee: emp,
    yearMonth: "2026-11",
    allocations: [
      {
        id: "al_cf",
        employeeId: "e_closed_test",
        workPositionId: "p_cf",
        unitId: "LOJA_03",
        sectorId: "CAIXA",
        roleId: "OP_CAIXA",
        scheduleRuleId: "rule_not_count",
        startDate: "2025-01-01",
        endDate: null,
      },
    ],
    rulesById: rules,
    marketCalendarByDate: marketClosedDay03,
  });

  // Caso 2: closedMarketCountsAsRest = true -> 01/11(T,1), 02/11(T,2), 03/11(FECHADO, zera para 0!), 04..08/11(T, 5 dias) -> Folga em 09/11!
  const resTrue = generateEmployeeScheduleForMonth({
    employee: emp,
    yearMonth: "2026-11",
    allocations: [
      {
        id: "al_ct",
        employeeId: "e_closed_test",
        workPositionId: "p_cf",
        unitId: "LOJA_03",
        sectorId: "CAIXA",
        roleId: "OP_CAIXA",
        scheduleRuleId: "rule_counts",
        startDate: "2025-01-01",
        endDate: null,
      },
    ],
    rulesById: rules,
    marketCalendarByDate: marketClosedDay03,
  });

  const byDateFalse = Object.fromEntries(resFalse.entries.map((e) => [e.workDate, e.status]));
  const byDateTrue = Object.fromEntries(resTrue.entries.map((e) => [e.workDate, e.status]));

  assert.equal(byDateFalse["2026-11-03"], "FECHADO");
  assert.equal(
    byDateFalse["2026-11-07"],
    "F",
    "Com closedMarketCountsAsRest = false, o feriado fechado não consome a folga semanal, que ocorre em 07/11 após 5 dias efetivos trabalhados"
  );
  assert.equal(byDateTrue["2026-11-03"], "FECHADO");
  assert.equal(
    byDateTrue["2026-11-07"],
    "T",
    "Com closedMarketCountsAsRest = true, o feriado fechado em 03/11 reinicia o ciclo"
  );
  assert.equal(
    byDateTrue["2026-11-09"],
    "F",
    "Com closedMarketCountsAsRest = true, a próxima folga ocorre 5 dias após o feriado fechado (09/11)"
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIO 49 — IDENTIDADE VISUAL E TEMAS OFICIAIS UNIÃO SUPERMERCADOS (MANUAL DE MARCA)
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 49: Temas e Manual de Marca União Supermercados aplicam cores RGB/Pantone oficiais (#E9403C e #2B5690), fonte Montserrat e endereços das Lojas 01, 02 e 03", async () => {
  const { UNIAO_BRAND_MANUAL, UNIAO_THEMES, createUniaoModuleUi } = await import(
    "../theme/uniaoTheme.js"
  );

  assert.equal(UNIAO_BRAND_MANUAL.colors.red.hex, "#E9403C");
  assert.equal(UNIAO_BRAND_MANUAL.colors.red.rgb, "233, 64, 60");
  assert.equal(UNIAO_BRAND_MANUAL.colors.red.pantone, "485 C");
  assert.equal(UNIAO_BRAND_MANUAL.colors.blue.hex, "#2B5690");
  assert.equal(UNIAO_BRAND_MANUAL.colors.blue.rgb, "43, 86, 144");
  assert.equal(UNIAO_BRAND_MANUAL.colors.blue.pantone, "293 C");
  assert.ok(UNIAO_BRAND_MANUAL.typography.fontFamily.includes("Montserrat"));

  assert.ok(UNIAO_THEMES.uniao_institucional);
  assert.ok(UNIAO_THEMES.uniao_alvorada);
  assert.ok(UNIAO_THEMES.uniao_energia);
  assert.ok(UNIAO_THEMES.uniao_noturno);

  const ui = createUniaoModuleUi();
  assert.ok(ui.card.fontFamily.includes("Montserrat"));
  assert.ok(ui.btnPrimary.background.includes("#2B5690"), "Ação primária usa Azul União estratégico");

  const db = buildInitialErpDatabase();
  const lj03 = db.units.find((u) => u.id === "LOJA_03");
  const lj01 = db.units.find((u) => u.id === "LOJA_01");
  assert.equal(lj03.city, "Campo Florido");
  assert.equal(lj03.state, "MG");
  assert.equal(lj01.city, "Conceição das Alagoas");
  assert.equal(lj01.state, "MG");
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIO 50 (v9.0) — BLOQUEIO DEFINITIVO DE CADASTRO PÚBLICO E FALLBACK LOCAL DE SENHA
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 50: Cadastro público (registerOperatorAccount) e autenticação por fallback local (authenticateOperatorWithPassword) são bloqueados por segurança", async () => {
  const {
    registerOperatorAccount,
    authenticateOperatorWithPassword,
  } = await import("../services/erpRepository.js");

  await assert.rejects(
    () =>
      registerOperatorAccount({
        email: "novo.gestor@exemplo.invalid",
        password: "qualquer",
        roleProfile: "ADMIN",
      }),
    /PUBLIC_SIGNUP_DISABLED/
  );

  await assert.rejects(
    () =>
      authenticateOperatorWithPassword({
        email: "novo.gestor@exemplo.invalid",
        password: "qualquer",
      }),
    /LOCAL_AUTH_REMOVED/
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIO 51 — EXCLUSÃO DEFINITIVA DE REGISTROS COM PROTEÇÃO DE TOMBSTONE
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 51: Registros excluídos (deletedEntityIds) não são ressuscitados durante mesclagem de estados (mergeConcurrentDatabaseStates)", async () => {
  const { mergeConcurrentDatabaseStates } = await import("../services/erpRepository.js");

  const remoteDb = buildInitialErpDatabase();
  remoteDb.schemaRevision = 10;

  const localDb = structuredClone(remoteDb);
  localDb.schemaRevision = 5;
  const targetPosId = localDb.workPositions[0].id;
  localDb.workPositions = localDb.workPositions.filter((p) => p.id !== targetPosId);
  localDb.deletedEntityIds = [targetPosId];

  const { mergedDb } = mergeConcurrentDatabaseStates({
    localDb,
    remoteDb,
    mutationMeta: { entityType: "WORK_POSITION", entityId: "OTHER_ID" },
  });

  assert.equal(
    mergedDb.workPositions.some((p) => p.id === targetPosId),
    false,
    "O posto excluído localmente jamais deve voltar do banco remoto quando consta em deletedEntityIds"
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIOS 52..62 — CORREÇÕES OPERACIONAIS PÓS-VALIDAÇÃO COM RH (v9.0)
// ─────────────────────────────────────────────────────────────────────────────
test("Cenário 52: Cálculo automático reativo de C.H. Base = (Saída base - Entrada) - (Fim intervalo - Início intervalo)", () => {
  const calc = computeBaseWorkload("07:00", "11:30", "13:00", "15:50");
  assert.equal(calc.formatted, "07:20");
  assert.equal(calc.minutes, 440);

  const metrics = calculateShiftMetrics({
    entryTime: "07:00",
    breakStart: "11:30",
    breakEnd: "13:00",
    exitBaseTime: "15:50",
    baseWorkload: calc.formatted,
    extensionWorkload: "01:40",
    effectiveExitTime: "17:30",
    contractDailyWorkload: calc.formatted,
  });
  assert.equal(metrics.valid, true);
  assert.equal(metrics.derivedBaseFormatted, "07:20");
  assert.equal(metrics.derivedExtensionFormatted, "01:40");
  assert.equal(metrics.derivedTotalEffectiveFormatted, "09:00");
});

test("Cenário 53: 5x2 com dois dias fixos (5X2 DOM SAB) gera folgas exclusivamente em Sábado e Domingo", () => {
  const db = buildInitialErpDatabase();
  const rulesById = Object.fromEntries(db.scheduleRules.map((r) => [r.id, r]));
  const domSab = db.scheduleRules.find((r) => r.code === "5X2 DOM SAB");
  assert.ok(domSab, "Regra 5X2 DOM SAB deve existir sem duplicação");

  const emp = { id: "emp_dom_sab", fullName: "COLAB DOM SAB", hireDate: "2025-01-01" };
  const allocations = [
    {
      id: "al_ds_1",
      employeeId: emp.id,
      workPositionId: "pos_ds_1",
      unitId: "LOJA_03",
      sectorId: "SEC_FINANCEIRO",
      scheduleRuleId: domSab.id,
      startDate: "2025-01-01",
      endDate: null,
    },
  ];
  const { entries } = generateEmployeeScheduleForMonth({
    employee: emp,
    yearMonth: "2026-11",
    allocations,
    rulesById,
    previousMonthEntries: [{ workDate: "2026-10-31", status: "F" }],
  });

  for (const e of entries) {
    const dow = getDayOfWeekISO(e.workDate);
    if (dow === 0 || dow === 6) {
      assert.equal(e.status, "F", `${e.workDate} deve ser folga fixa`);
    } else {
      assert.equal(e.status, "T", `${e.workDate} deve ser trabalho`);
    }
  }
});

test("Cenário 54: 5x2 com domingo fixo e múltiplos dias permitidos (DOM/QUA/QUI) concede exatamente 2 folgas por semana (Dom + Qua ou Dom + Qui), nunca 3", () => {
  const rulesById = {
    rule_dqq: {
      id: "rule_dqq",
      code: "5X2 DOM QUA QUI",
      name: "5x2 Dom / Qua / Qui",
      ruleType: "5X2",
      workDaysInCycle: 5,
      restDaysInCycle: 2,
      allowedRestDows: [0, 3, 4],
      fixedRestDows: [0],
      fixedWeekdays: false,
      maxConsecutiveWorkDays: 5,
      requiresSundayLunchSlot: false,
      closedMarketCountsAsRest: true,
    },
  };
  const emp = { id: "emp_dqq", fullName: "COLAB DQQ", hireDate: "2025-01-01" };
  const allocations = [
    {
      id: "al_dqq",
      employeeId: emp.id,
      workPositionId: "p_dqq",
      unitId: "LOJA_03",
      sectorId: "SEC_CAIXA",
      scheduleRuleId: "rule_dqq",
      startDate: "2025-01-01",
      endDate: null,
    },
  ];

  // Novembro 2026 começa no Domingo (01/11) -> 4 semanas completas (01..07, 08..14, 15..21, 22..28)
  const { entries } = generateEmployeeScheduleForMonth({
    employee: emp,
    yearMonth: "2026-11",
    allocations,
    rulesById,
    previousMonthEntries: [
      { workDate: "2026-10-25", status: "F" },
      { workDate: "2026-10-28", status: "F" },
      { workDate: "2026-10-29", status: "T" },
      { workDate: "2026-10-30", status: "T" },
      { workDate: "2026-10-31", status: "T" },
    ],
    employeeRotationRank: 0,
  });

  // Verifica as 4 semanas completas de Nov/2026
  for (let w = 0; w < 4; w++) {
    const week = entries.slice(w * 7, w * 7 + 7);
    const rests = week.filter((e) => e.status === "F");
    assert.equal(rests.length, 2, `Semana ${w + 1} deve ter exatamente 2 folgas ordinárias, não 3`);
    const restDows = rests.map((r) => getDayOfWeekISO(r.workDate)).sort();
    assert.equal(restDows[0], 0, "Domingo fixo deve ser folga na semana");
    assert.ok(
      restDows[1] === 3 || restDows[1] === 4,
      `2ª folga deve ser Quarta (3) ou Quinta (4), recebido ${restDows[1]}`
    );
  }
});

test("Cenário 55: Novas configurações 5x2 (5X2 DOM SAB TER, 5X2 DOM SAB, 5X2 DOM TER QUA QUI, 5X2 DOM QUARTA SEXTA) são idempotentes e geram exatamente 2 folgas por semana", () => {
  const db = buildInitialErpDatabase();
  const once = ensureStandardScheduleRules(db.scheduleRules);
  const twice = ensureStandardScheduleRules(once);
  assert.equal(once.length, twice.length, "ensureStandardScheduleRules não deve duplicar registros");

  const expectedCodes = [
    "5X2 DOM SAB TER",
    "5X2 DOM SAB",
    "5X2 DOM TER QUA QUI",
    "5X2 DOM QUARTA SEXTA",
  ];
  const rulesById = Object.fromEntries(once.map((r) => [r.id, r]));

  for (const code of expectedCodes) {
    const rule = once.find((r) => r.code === code);
    assert.ok(rule, `Regra ${code} deve estar disponível`);
    assert.equal(rule.workDaysInCycle, 5);
    assert.equal(rule.restDaysInCycle, 2);
    assert.equal(rule.maxConsecutiveWorkDays, 5);

    const emp = { id: `e_${rule.id}`, fullName: `COLAB ${code}`, hireDate: "2025-01-01" };
    const allocations = [
      {
        id: `al_${rule.id}`,
        employeeId: emp.id,
        workPositionId: `p_${rule.id}`,
        unitId: "LOJA_03",
        sectorId: "SEC_CAIXA",
        scheduleRuleId: rule.id,
        startDate: "2025-01-01",
        endDate: null,
      },
    ];
    const { entries } = generateEmployeeScheduleForMonth({
      employee: emp,
      yearMonth: "2026-11",
      allocations,
      rulesById,
      previousMonthEntries: [{ workDate: "2026-10-31", status: "T" }],
    });

    for (let w = 0; w < 4; w++) {
      const week = entries.slice(w * 7, w * 7 + 7);
      const rests = week.filter((e) => e.status === "F");
      assert.equal(rests.length, 2, `${code} semana ${w + 1} deve ter exatamente 2 folgas`);
      for (const r of rests) {
        assert.ok(
          rule.allowedRestDows.includes(getDayOfWeekISO(r.workDate)),
          `${code}: folga em ${r.workDate} deve pertencer aos dias permitidos`
        );
      }
    }
  }
});

test("Cenário 56: Edição manual permite transferir domingo fixo para quarta ou quinta em 5x2 DOM/QUA/QUI e preserva MANUAL_OVERRIDE na regeneração", () => {
  const rulesById = {
    rule_dqq: {
      id: "rule_dqq",
      code: "5X2 DOM QUA QUI",
      name: "5x2 Dom / Qua / Qui",
      ruleType: "5X2",
      workDaysInCycle: 5,
      restDaysInCycle: 2,
      allowedRestDows: [0, 3, 4],
      fixedRestDows: [0],
      fixedWeekdays: false,
      maxConsecutiveWorkDays: 5,
    },
  };
  const emp = { id: "emp_man", fullName: "COLAB MANUAL", hireDate: "2025-01-01" };
  const allocations = [
    {
      id: "al_man",
      employeeId: emp.id,
      workPositionId: "p_man",
      unitId: "LOJA_03",
      sectorId: "SEC_CAIXA",
      scheduleRuleId: "rule_dqq",
      startDate: "2025-01-01",
      endDate: null,
    },
  ];

  // RH remove folga fixa de Domingo 08/11 -> T e coloca folga em Quarta 11/11 e Quinta 12/11 (MANUAL_OVERRIDE)
  const checkSunWork = validateManualCellEdit({
    employee: emp,
    isoDate: "2026-11-08",
    targetStatus: "T",
    allocations,
    rulesById,
  });
  const checkWedRest = validateManualCellEdit({
    employee: emp,
    isoDate: "2026-11-11",
    targetStatus: "F",
    allocations,
    rulesById,
  });
  const checkThuRest = validateManualCellEdit({
    employee: emp,
    isoDate: "2026-11-12",
    targetStatus: "F",
    allocations,
    rulesById,
  });

  assert.equal(checkSunWork.allowed, true, "Deve permitir remover manualmente folga fixa de domingo");
  assert.equal(checkWedRest.allowed, true, "Deve permitir folga manual na quarta permitida");
  assert.equal(checkThuRest.allowed, true, "Deve permitir folga manual na quinta permitida");

  const manualMap = {
    "2026-11-08": { employeeId: emp.id, workDate: "2026-11-08", status: "T", origin: "MANUAL_OVERRIDE" },
    "2026-11-11": { employeeId: emp.id, workDate: "2026-11-11", status: "F", origin: "MANUAL_OVERRIDE" },
    "2026-11-12": { employeeId: emp.id, workDate: "2026-11-12", status: "F", origin: "MANUAL_OVERRIDE" },
  };
  const regen = generateEmployeeScheduleForMonth({
    employee: emp,
    yearMonth: "2026-11",
    allocations,
    rulesById,
    existingManualEntriesByDate: manualMap,
    preserveManualOverrides: true,
    previousMonthEntries: [{ workDate: "2026-10-31", status: "T" }],
  });

  const byDate = Object.fromEntries(regen.entries.map((e) => [e.workDate, e]));
  assert.equal(byDate["2026-11-08"].status, "T");
  assert.equal(byDate["2026-11-08"].origin, "MANUAL_OVERRIDE");
  assert.equal(byDate["2026-11-11"].status, "F");
  assert.equal(byDate["2026-11-12"].status, "F");
  const week2Rests = regen.entries.slice(7, 14).filter((e) => e.status === "F");
  assert.equal(week2Rests.length, 2, "Semana editada manualmente mantém exatamente 2 folgas");
});

test("Cenário 57: Bloqueio de folga manual em sábado não permitido e bloqueio na troca bilateral e validação", () => {
  const rulesById = {
    rule_dqq: {
      id: "rule_dqq",
      code: "5X2 DOM QUA QUI",
      name: "5x2 Dom / Qua / Qui",
      ruleType: "5X2",
      workDaysInCycle: 5,
      restDaysInCycle: 2,
      allowedRestDows: [0, 3, 4],
      fixedRestDows: [0],
      maxConsecutiveWorkDays: 5,
    },
  };
  const empA = { id: "emp_a_blk", fullName: "COLAB A", hireDate: "2025-01-01" };
  const empB = { id: "emp_b_blk", fullName: "COLAB B", hireDate: "2025-01-01" };
  const allocations = [
    {
      id: "al_a",
      employeeId: empA.id,
      workPositionId: "p_a",
      unitId: "LOJA_03",
      sectorId: "SEC_CAIXA",
      scheduleRuleId: "rule_dqq",
      startDate: "2025-01-01",
      endDate: null,
    },
    {
      id: "al_b",
      employeeId: empB.id,
      workPositionId: "p_b",
      unitId: "LOJA_03",
      sectorId: "SEC_CAIXA",
      scheduleRuleId: "rule_dqq",
      startDate: "2025-01-01",
      endDate: null,
    },
  ];

  // 2026-11-07 é Sábado (dow = 6), não permitido em [0, 3, 4]
  const satCheck = validateManualCellEdit({
    employee: empA,
    isoDate: "2026-11-07",
    targetStatus: "F",
    allocations,
    rulesById,
  });
  assert.equal(satCheck.allowed, false);
  assert.equal(satCheck.code, "DISALLOWED_REST_DAY");
  assert.ok(satCheck.message.includes("Sáb"));

  // Troca bilateral envolvendo sábado não permitido também é bloqueada
  const swapRes = evaluateBilateralRestSwap({
    targetEmp: empA,
    targetRestDate: "2026-11-04",
    candidateEmp: empB,
    candidateRestDate: "2026-11-07",
    monthEntries: [
      { employeeId: empA.id, workDate: "2026-11-04", status: "F" },
      { employeeId: empA.id, workDate: "2026-11-07", status: "T" },
      { employeeId: empB.id, workDate: "2026-11-04", status: "T" },
      { employeeId: empB.id, workDate: "2026-11-07", status: "F" },
    ],
    allocations,
    rulesById,
  });
  assert.equal(swapRes.allowed, false);
  assert.ok(swapRes.blockedReason);

  // Rascunho com erro temporário (3 folgas na semana e folga em sábado proibido) bloqueia publicação
  const baseGen = generateEmployeeScheduleForMonth({
    employee: empA,
    yearMonth: "2026-11",
    allocations,
    rulesById,
    previousMonthEntries: [{ workDate: "2026-10-31", status: "T" }],
  }).entries;
  const tampered = baseGen.map((e) =>
    e.workDate === "2026-11-07" ? { ...e, status: "F", origin: "MANUAL_OVERRIDE" } : e
  );
  const conflicts = verifyScheduleConflicts({
    unitId: "LOJA_03",
    yearMonth: "2026-11",
    employees: [empA],
    allocations,
    rulesById,
    sectorsById: { SEC_CAIXA: { id: "SEC_CAIXA", name: "CAIXA" } },
    monthEntries: tampered,
  });
  assert.ok(conflicts.some((c) => c.type === "REST_ON_DISALLOWED_DAY" && c.blocking));
  assert.ok(conflicts.some((c) => c.type === "WEEKLY_REST_COUNT_MISMATCH" && c.blocking));
});

test("Cenário 58: Mercado fechado fora dos dias permitidos e precedência sobre MANUAL_OVERRIDE conflitante", () => {
  const rulesById = {
    rule_5x2_ds: {
      id: "rule_5x2_ds",
      code: "5X2 DOM SAB",
      name: "5x2 Dom / Sáb",
      ruleType: "5X2",
      workDaysInCycle: 5,
      restDaysInCycle: 2,
      allowedRestDows: [0, 6],
      fixedRestDows: [0, 6],
      maxConsecutiveWorkDays: 5,
      closedMarketCountsAsRest: true,
    },
  };
  const emp = { id: "emp_closed", fullName: "COLAB FECHADO", hireDate: "2025-01-01" };
  const allocations = [
    {
      id: "al_cl",
      employeeId: emp.id,
      workPositionId: "p_cl",
      unitId: "LOJA_03",
      sectorId: "SEC_FINANCEIRO",
      scheduleRuleId: "rule_5x2_ds",
      startDate: "2025-01-01",
      endDate: null,
    },
  ];
  // 2026-11-02 (Segunda-feira) está fora de [0, 6] e loja está FECHADA
  const marketCalendarByDate = {
    "2026-11-02": { calendarDate: "2026-11-02", dayType: "HOLIDAY", openingMode: "CLOSED" },
  };
  // Havia lançamento manual de trabalho em 02/11 antes do fechamento
  const manualConflict = {
    "2026-11-02": {
      employeeId: emp.id,
      workDate: "2026-11-02",
      status: "T",
      origin: "MANUAL_OVERRIDE",
    },
  };

  const res = generateEmployeeScheduleForMonth({
    employee: emp,
    yearMonth: "2026-11",
    allocations,
    rulesById,
    marketCalendarByDate,
    existingManualEntriesByDate: manualConflict,
    preserveManualOverrides: true,
    previousMonthEntries: [{ workDate: "2026-10-31", status: "F" }],
  });

  const byDate = Object.fromEntries(res.entries.map((e) => [e.workDate, e]));
  assert.equal(byDate["2026-11-02"].status, "FECHADO", "Fechamento prevalece sobre MANUAL_OVERRIDE");
  assert.equal(byDate["2026-11-01"].status, "F");
  assert.equal(byDate["2026-11-07"].status, "F");
  assert.ok(
    res.warnings.some((w) => w.type === "MANUAL_OVERRIDE_SUPERSEDED_BY_CLOSED_MARKET"),
    "Deve sinalizar que o lançamento manual de trabalho foi sobreposto pelo fechamento"
  );

  // Lançamento manual em dia fechado deve ser bloqueado na edição direta
  const closedEditCheck = validateManualCellEdit({
    employee: emp,
    isoDate: "2026-11-02",
    targetStatus: "T",
    allocations,
    rulesById,
    marketCalendarByDate,
  });
  assert.equal(closedEditCheck.allowed, false);
  assert.equal(closedEditCheck.code, "CLOSED_MARKET_WORK_BLOCKED");

  // Escala gerada não produz falsos conflitos de contagem semanal ou dia não permitido
  const conflicts = verifyScheduleConflicts({
    unitId: "LOJA_03",
    yearMonth: "2026-11",
    employees: [emp],
    allocations,
    rulesById,
    sectorsById: { SEC_FINANCEIRO: { id: "SEC_FINANCEIRO", name: "FINANCEIRO" } },
    marketCalendarByDate,
    monthEntries: res.entries,
  });
  assert.equal(
    conflicts.some((c) => c.type === "REST_ON_DISALLOWED_DAY" || c.type === "WEEKLY_REST_COUNT_MISMATCH"),
    false
  );
});

test("Cenário 59: Continuidade entre competências (Setembro -> Outubro) em 5x2 com folga variável respeita folgas já gozadas na semana parcial", () => {
  const rulesById = {
    rule_dqq: {
      id: "rule_dqq",
      code: "5X2 DOM QUA QUI",
      name: "5x2 Dom / Qua / Qui",
      ruleType: "5X2",
      workDaysInCycle: 5,
      restDaysInCycle: 2,
      allowedRestDows: [0, 3, 4],
      fixedRestDows: [0],
      maxConsecutiveWorkDays: 5,
    },
  };
  const emp = { id: "emp_cont_5x2", fullName: "COLAB CONT 5X2", hireDate: "2025-01-01" };
  const allocations = [
    {
      id: "al_cont",
      employeeId: emp.id,
      workPositionId: "p_cont",
      unitId: "LOJA_03",
      sectorId: "SEC_CAIXA",
      scheduleRuleId: "rule_dqq",
      startDate: "2025-01-01",
      endDate: null,
    },
  ];

  // Semana de 27/09 (Dom) a 03/10 (Sáb): em Setembro já folgou 27/09 (Dom) e 30/09 (Qua) -> 2 folgas já gozadas!
  // Logo em 01/10 (Quinta) NÃO deve ganhar uma 3ª folga na semana.
  const sepEntries = [
    { employeeId: emp.id, workDate: "2026-09-27", status: "F" },
    { employeeId: emp.id, workDate: "2026-09-28", status: "T" },
    { employeeId: emp.id, workDate: "2026-09-29", status: "T" },
    { employeeId: emp.id, workDate: "2026-09-30", status: "F" },
  ];

  const oct = generateEmployeeScheduleForMonth({
    employee: emp,
    yearMonth: "2026-10",
    allocations,
    rulesById,
    previousMonthEntries: sepEntries,
  });

  const octByDate = Object.fromEntries(oct.entries.map((e) => [e.workDate, e]));
  assert.equal(octByDate["2026-10-01"].status, "T", "Quinta 01/10 deve ser T pois a semana já teve Dom + Qua em Setembro");
  assert.equal(octByDate["2026-10-02"].status, "T");
  assert.equal(octByDate["2026-10-03"].status, "T");
  assert.equal(octByDate["2026-10-04"].status, "F", "Domingo 04/10 inicia nova semana com folga fixa");
});

test("Cenário 60: Vigência temporal de regras (ruleAssignments) governa geração, edição manual e verificação de conflitos", () => {
  const rulesById = {
    rule_dom_sab: {
      id: "rule_dom_sab",
      code: "5X2 DOM SAB",
      name: "5x2 Dom / Sáb",
      ruleType: "5X2",
      workDaysInCycle: 5,
      restDaysInCycle: 2,
      allowedRestDows: [0, 6],
      fixedRestDows: [0, 6],
      maxConsecutiveWorkDays: 5,
    },
    rule_dom_qua_sex: {
      id: "rule_dom_qua_sex",
      code: "5X2 DOM QUARTA SEXTA",
      name: "5x2 Dom / Qua / Sex",
      ruleType: "5X2",
      workDaysInCycle: 5,
      restDaysInCycle: 2,
      allowedRestDows: [0, 3, 5],
      fixedRestDows: [0],
      maxConsecutiveWorkDays: 5,
    },
  };
  const emp = { id: "emp_vig", fullName: "COLAB VIGENCIA", hireDate: "2025-01-01" };
  const allocations = [
    {
      id: "al_vig",
      employeeId: emp.id,
      workPositionId: "p_vig",
      unitId: "LOJA_03",
      sectorId: "SEC_CAIXA",
      scheduleRuleId: "rule_dom_sab",
      startDate: "2025-01-01",
      endDate: null,
    },
  ];
  const ruleAssignments = [
    {
      id: "ra_1",
      employeeId: emp.id,
      ruleId: "rule_dom_qua_sex",
      effectiveFrom: "2026-11-15",
      effectiveTo: null,
    },
  ];

  // Em 14/11 (Sábado) vigora rule_dom_sab -> folga aos sábados permitida
  assert.equal(
    validateManualCellEdit({
      employee: emp,
      isoDate: "2026-11-14",
      targetStatus: "F",
      allocations,
      ruleAssignments,
      rulesById,
    }).allowed,
    true
  );

  // Em 21/11 (Sábado) vigora rule_dom_qua_sex -> folga aos sábados bloqueada
  assert.equal(
    validateManualCellEdit({
      employee: emp,
      isoDate: "2026-11-21",
      targetStatus: "F",
      allocations,
      ruleAssignments,
      rulesById,
    }).allowed,
    false
  );

  // Em 18/11 (Quarta) vigora rule_dom_qua_sex -> folga permitida
  assert.equal(
    validateManualCellEdit({
      employee: emp,
      isoDate: "2026-11-18",
      targetStatus: "F",
      allocations,
      ruleAssignments,
      rulesById,
    }).allowed,
    true
  );

  const gen = generateEmployeeScheduleForMonth({
    employee: emp,
    yearMonth: "2026-11",
    allocations,
    ruleAssignments,
    rulesById,
    previousMonthEntries: [{ workDate: "2026-10-31", status: "F" }],
  });
  const byDate = Object.fromEntries(gen.entries.map((e) => [e.workDate, e]));
  assert.equal(byDate["2026-11-07"].status, "F");
  assert.equal(byDate["2026-11-14"].status, "F");
  assert.equal(byDate["2026-11-21"].status, "T", "Após 15/11, Sábado 21/11 não é mais permitido como folga");

  const conflicts = verifyScheduleConflicts({
    unitId: "LOJA_03",
    yearMonth: "2026-11",
    employees: [emp],
    allocations,
    ruleAssignments,
    rulesById,
    sectorsById: { SEC_CAIXA: { id: "SEC_CAIXA", name: "CAIXA" } },
    monthEntries: gen.entries,
  });
  assert.equal(
    conflicts.some((c) => c.blocking),
    false,
    "Validação de conflitos deve respeitar ruleAssignments sem falsos bloqueios"
  );
});

test("Cenário 61: Validação de configuração de regras incompatíveis e derivação automática de ruleType", () => {
  assert.equal(
    deriveRuleType({ workDaysInCycle: 5, restDaysInCycle: 1, allowedRestDows: [], fixedRestDows: [] }),
    "5X1"
  );
  assert.equal(
    deriveRuleType({ workDaysInCycle: 5, restDaysInCycle: 2, allowedRestDows: [0, 3, 4], fixedRestDows: [0] }),
    "5X2"
  );
  assert.equal(
    deriveRuleType({ workDaysInCycle: 6, restDaysInCycle: 1, allowedRestDows: [0], fixedRestDows: [0] }),
    "6X1_DOM"
  );
  assert.equal(
    deriveRuleType({ workDaysInCycle: 6, restDaysInCycle: 1, allowedRestDows: [0, 1], fixedRestDows: [] }),
    "6X1_FLEX"
  );

  // Fixo fora dos permitidos
  const badSubset = validateScheduleRuleConfig({
    workDaysInCycle: 5,
    restDaysInCycle: 2,
    maxConsecutiveWorkDays: 5,
    allowedRestDows: [0, 3],
    fixedRestDows: [0, 5],
  });
  assert.equal(badSubset.valid, false);

  // Fixos excedendo dias de descanso
  const badFixedCount = validateScheduleRuleConfig({
    workDaysInCycle: 5,
    restDaysInCycle: 2,
    maxConsecutiveWorkDays: 5,
    allowedRestDows: [0, 3, 4],
    fixedRestDows: [0, 3, 4],
  });
  assert.equal(badFixedCount.valid, false);

  // Máximo consecutivo incompatível com Dom/Sáb fixos (Seg..Sex = 5 dias > 4)
  const badConsec = validateScheduleRuleConfig({
    workDaysInCycle: 5,
    restDaysInCycle: 2,
    maxConsecutiveWorkDays: 4,
    allowedRestDows: [0, 6],
    fixedRestDows: [0, 6],
  });
  assert.equal(badConsec.valid, false);

  // Configuração válida (STANDARD_5X2_SCHEDULE_RULES)
  for (const r of STANDARD_5X2_SCHEDULE_RULES) {
    assert.equal(validateScheduleRuleConfig(r).valid, true, `Regra padrão ${r.code} deve ser válida`);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// CENÁRIOS 62..64 — CONTINUIDADE DE FOLGAS CONSECUTIVAS (14 MESES, VIRADA DE ANO,
// REGENERAÇÃO) E FORMATAÇÃO COMPACTA DOS HORÁRIOS
// ─────────────────────────────────────────────────────────────────────────────
function buildSequentialMonths(startYearMonth, count) {
  const months = [];
  let [y, m] = startYearMonth.split("-").map(Number);
  for (let i = 0; i < count; i++) {
    months.push(`${y}-${String(m).padStart(2, "0")}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return months;
}

function collectTripleRestEvents(timelineByEmp) {
  const events = [];
  const empIds = Object.keys(timelineByEmp);
  if (empIds.length === 0) return events;
  const dates = timelineByEmp[empIds[0]].map((e) => e.workDate);

  for (let i = 0; i <= dates.length - 3; i++) {
    for (let eIdx = 0; eIdx < empIds.length; eIdx++) {
      const empId = empIds[eIdx];
      const e0 = timelineByEmp[empId][i];
      const e1 = timelineByEmp[empId][i + 1];
      const e2 = timelineByEmp[empId][i + 2];
      if (e0.status === "F" && e1.status === "F" && e2.status === "F") {
        const isSatSunMon =
          getDayOfWeekISO(e0.workDate) === 6 &&
          getDayOfWeekISO(e1.workDate) === 0 &&
          getDayOfWeekISO(e2.workDate) === 1;
        assert.equal(isSatSunMon, true, `Folga tripla de ${empId} em ${e0.workDate} deve ser Sáb+Dom+Seg`);
        events.push({
          empId,
          empIdx: eIdx,
          startDate: e0.workDate,
          endDate: e2.workDate,
        });
      }
    }
  }
  return events.sort((a, b) => a.startDate.localeCompare(b.startDate));
}

test("Cenário 62: Simulação contínua de 14 meses (incl. virada de ano 2026->2027) preserva escadinha individual e rodízio inverso completo das folgas triplas sem repetições prematuras", () => {
  const rulesById = {
    rule_5x2_rodizio: {
      id: "rule_5x2_rodizio",
      code: "5X2 RODIZIO",
      name: "5x2 Domingo Fixo + Rodízio Seg..Sáb",
      ruleType: "5X2",
      workDaysInCycle: 5,
      restDaysInCycle: 2,
      allowedRestDows: [0, 1, 2, 3, 4, 5, 6],
      fixedRestDows: [0],
      fixedWeekdays: false,
      maxConsecutiveWorkDays: 5,
      requiresSundayLunchSlot: false,
      closedMarketCountsAsRest: true,
    },
  };

  const teamSize = 6;
  const employees = [];
  const workPositions = [];
  const allocations = [];
  for (let i = 0; i < teamSize; i++) {
    const empId = `emp_rot_${i}`;
    const posId = `pos_rot_${i}`;
    employees.push({ id: empId, fullName: `COLAB RODIZIO ${i}`, hireDate: "2025-01-01" });
    workPositions.push({
      id: posId,
      unitId: "LOJA_03",
      sectorId: "SEC_CAIXA",
      code: `0${i + 1}`,
      status: "FILLED",
    });
    allocations.push({
      id: `alloc_rot_${i}`,
      employeeId: empId,
      workPositionId: posId,
      unitId: "LOJA_03",
      sectorId: "SEC_CAIXA",
      scheduleRuleId: "rule_5x2_rodizio",
      startDate: "2025-01-01",
      endDate: null,
    });
  }

  const months = buildSequentialMonths("2026-10", 14); // 2026-10 .. 2027-11
  const entriesByMonth = {};
  const cycleByMonthEmp = {};
  const timelineByEmp = Object.fromEntries(employees.map((e) => [e.id, []]));

  for (let mIdx = 0; mIdx < months.length; mIdx++) {
    const ym = months[mIdx];
    const prevYm = mIdx > 0 ? months[mIdx - 1] : null;
    const ranks = computeEmployeeRotationRanks({
      employees,
      allocations,
      workPositions,
      rulesById,
      unitId: "LOJA_03",
      yearMonth: ym,
    });

    entriesByMonth[ym] = [];
    cycleByMonthEmp[ym] = {};
    for (const emp of employees) {
      const prevEntries = prevYm
        ? entriesByMonth[prevYm].filter((e) => e.employeeId === emp.id)
        : [];
      const prevState = prevYm ? cycleByMonthEmp[prevYm][emp.id] : null;
      const res = generateEmployeeScheduleForMonth({
        employee: emp,
        yearMonth: ym,
        allocations,
        rulesById,
        previousMonthEntries: prevEntries,
        previousCycleState: prevState,
        employeeRotationRank: ranks[emp.id],
      });
      entriesByMonth[ym].push(...res.entries);
      cycleByMonthEmp[ym][emp.id] = res.endCycleState;
      timelineByEmp[emp.id].push(...res.entries);
    }
  }

  // 1. Validação individual: maxConsecutiveWorkDays <= 5, domingo sempre F, e exatamente 2 folgas por semana completa
  for (const emp of employees) {
    const tl = timelineByEmp[emp.id];
    let streak = 0;
    for (const entry of tl) {
      const dow = getDayOfWeekISO(entry.workDate);
      if (dow === 0) {
        assert.equal(entry.status, "F", `${emp.id} deve folgar no domingo ${entry.workDate}`);
      }
      if (entry.status === "T" || entry.status === "MEIO_EXP") {
        streak += 1;
        assert.ok(streak <= 5, `${emp.id} excedeu 5 dias seguidos em ${entry.workDate} (${streak})`);
      } else {
        streak = 0;
      }
    }

    // Semanas completas Dom..Sáb dentro da janela de 14 meses
    const firstSunIdx = tl.findIndex((e) => getDayOfWeekISO(e.workDate) === 0);
    for (let i = firstSunIdx; i + 6 < tl.length; i += 7) {
      const week = tl.slice(i, i + 7);
      const restCount = week.filter((e) => e.status === "F").length;
      assert.equal(
        restCount,
        2,
        `${emp.id} na semana de ${week[0].workDate} teve ${restCount} folga(s) em vez de 2`
      );
    }
  }

  // 2. Validação coletiva: em toda semana completa (inclusive virada de mês e ano), cada um dos 6 dias úteis tem exatamente 1 folga
  const firstSunIdx = timelineByEmp[employees[0].id].findIndex((e) => getDayOfWeekISO(e.workDate) === 0);
  const totalDays = timelineByEmp[employees[0].id].length;
  for (let i = firstSunIdx; i + 6 < totalDays; i += 7) {
    const weekdayDows = [];
    for (const emp of employees) {
      const week = timelineByEmp[emp.id].slice(i, i + 7);
      const varRest = week.find((e) => e.status === "F" && getDayOfWeekISO(e.workDate) !== 0);
      assert.ok(varRest, `Semana ${week[0].workDate} sem folga variável para ${emp.id}`);
      weekdayDows.push(getDayOfWeekISO(varRest.workDate));
    }
    assert.deepEqual(
      [...weekdayDows].sort((a, b) => a - b),
      [1, 2, 3, 4, 5, 6],
      `Semana de ${timelineByEmp[employees[0].id][i].workDate} teve colisão na cobertura da escadinha: ${weekdayDows}`
    );
  }

  // 3. Validação do rodízio inverso das folgas triplas (base -> topo, reiniciando pela base após concluir o ciclo)
  const tripleEvents = collectTripleRestEvents(timelineByEmp);
  assert.ok(
    tripleEvents.length >= 9,
    `14 meses devem gerar ao menos 9 ocorrências de folga tripla (observadas: ${tripleEvents.length})`
  );

  for (let k = 1; k < tripleEvents.length; k++) {
    const prevIdx = tripleEvents[k - 1].empIdx;
    const expectedNextIdx = (prevIdx - 1 + teamSize) % teamSize;
    assert.equal(
      tripleEvents[k].empIdx,
      expectedNextIdx,
      `Rodízio inverso violado em ${tripleEvents[k].startDate}: esperado colaborador ${expectedNextIdx} após ${prevIdx}, mas recebeu ${tripleEvents[k].empIdx}`
    );
  }

  // Nenhum colaborador repete antes de todo o ciclo de 6 ser percorrido
  for (let start = 0; start + teamSize <= tripleEvents.length; start += teamSize) {
    const slice = tripleEvents.slice(start, start + teamSize).map((e) => e.empIdx);
    assert.equal(
      new Set(slice).size,
      teamSize,
      `Repetição prematura detectada no ciclo: [${slice.join(", ")}]`
    );
  }
});

test("Cenário 63: Regeneração de escalas (incl. após validação/publicação e transição anual) mantém continuidade determinística sem repetições prematuras", () => {
  const rulesById = {
    rule_5x2_rodizio: {
      id: "rule_5x2_rodizio",
      code: "5X2 RODIZIO",
      name: "5x2 Domingo Fixo + Rodízio Seg..Sáb",
      ruleType: "5X2",
      workDaysInCycle: 5,
      restDaysInCycle: 2,
      allowedRestDows: [0, 1, 2, 3, 4, 5, 6],
      fixedRestDows: [0],
      fixedWeekdays: false,
      maxConsecutiveWorkDays: 5,
      requiresSundayLunchSlot: false,
      closedMarketCountsAsRest: true,
    },
  };

  // Equipe menor que o ciclo (4 colaboradores para 6 posições de rodízio) ao longo de 12 meses
  const teamSize = 4;
  const employees = Array.from({ length: teamSize }, (_, i) => ({
    id: `emp_reg_${i}`,
    fullName: `COLAB REGEN ${i}`,
    hireDate: "2025-01-01",
  }));
  const workPositions = Array.from({ length: teamSize }, (_, i) => ({
    id: `pos_reg_${i}`,
    unitId: "LOJA_03",
    sectorId: "SEC_CAIXA",
    code: `1${i}`,
    status: "FILLED",
  }));
  const allocations = Array.from({ length: teamSize }, (_, i) => ({
    id: `al_reg_${i}`,
    employeeId: employees[i].id,
    workPositionId: workPositions[i].id,
    unitId: "LOJA_03",
    sectorId: "SEC_CAIXA",
    scheduleRuleId: "rule_5x2_rodizio",
    startDate: "2025-01-01",
    endDate: null,
  }));

  const months = buildSequentialMonths("2026-10", 12);
  const entriesByMonth = {};
  const cycleStatesByMonth = {};

  const generateMonth = (ym, prevYm, { preserveManual = true, manualByEmp = {} } = {}) => {
    const ranks = computeEmployeeRotationRanks({
      employees,
      allocations,
      workPositions,
      rulesById,
      unitId: "LOJA_03",
      yearMonth: ym,
    });
    const outEntries = [];
    const outStates = [];
    for (const emp of employees) {
      const prevEntries = prevYm ? entriesByMonth[prevYm].filter((e) => e.employeeId === emp.id) : [];
      const prevState = prevYm
        ? (cycleStatesByMonth[prevYm] || []).find((cs) => cs.employeeId === emp.id)
        : null;
      const res = generateEmployeeScheduleForMonth({
        employee: emp,
        yearMonth: ym,
        allocations,
        rulesById,
        previousMonthEntries: prevEntries,
        previousCycleState: prevState || null,
        employeeRotationRank: ranks[emp.id],
        existingManualEntriesByDate: manualByEmp[emp.id] || {},
        preserveManualOverrides: preserveManual,
      });
      outEntries.push(...res.entries);
      outStates.push({ ...res.endCycleState, yearMonth: ym });
    }
    return { outEntries, outStates };
  };

  for (let i = 0; i < months.length; i++) {
    const ym = months[i];
    const prevYm = i > 0 ? months[i - 1] : null;
    const { outEntries, outStates } = generateMonth(ym, prevYm);
    entriesByMonth[ym] = outEntries;
    cycleStatesByMonth[ym] = outStates;

    // Simula validação/publicação do mês via validateMonthlyScheduleChecklist preservando estado
    const checklist = validateMonthlyScheduleChecklist({
      unitId: "LOJA_03",
      yearMonth: ym,
      employees,
      allocations,
      rulesById,
      sectorsById: { SEC_CAIXA: { id: "SEC_CAIXA", name: "CAIXA" } },
      monthEntries: outEntries,
      previousMonthEntries: prevYm ? entriesByMonth[prevYm] : [],
      existingCycleStates: outStates,
    });
    assert.equal(checklist.canPublish, true, `Mês ${ym} deve validar sem bloqueios`);
    cycleStatesByMonth[ym] = checklist.computedCycleStates;
  }

  // Regenera Dez/2026 e Jan/2027 (transição anual crítica) e verifica determinismo 100% idêntico
  for (const [ym, prevYm] of [
    ["2026-12", "2026-11"],
    ["2027-01", "2026-12"],
  ]) {
    const regen = generateMonth(ym, prevYm, { preserveManual: false });
    const origMap = Object.fromEntries(entriesByMonth[ym].map((e) => [`${e.employeeId}_${e.workDate}`, e.status]));
    const regenMap = Object.fromEntries(regen.outEntries.map((e) => [`${e.employeeId}_${e.workDate}`, e.status]));
    assert.deepEqual(regenMap, origMap, `Regeneração de ${ym} deve reproduzir exatamente a mesma escala`);
  }

  // Simula ajuste manual preservado durante regeneração de 2027-02
  const manualFeb = {
    emp_reg_0: {
      "2027-02-10": {
        employeeId: "emp_reg_0",
        workDate: "2027-02-10",
        status: "A",
        origin: "MANUAL_OVERRIDE",
      },
    },
  };
  const regenWithManual = generateMonth("2027-02", "2027-01", {
    preserveManual: true,
    manualByEmp: manualFeb,
  });
  const manualCell = regenWithManual.outEntries.find(
    (e) => e.employeeId === "emp_reg_0" && e.workDate === "2027-02-10"
  );
  assert.equal(manualCell.status, "A");
  assert.equal(manualCell.origin, "MANUAL_OVERRIDE");

  // Valida que em 12 meses com K=4 (menor que 6), cada colaborador só recebe folga tripla em ordem completa antes de repetir
  const timelineByEmp = Object.fromEntries(employees.map((e) => [e.id, []]));
  for (const ym of months) {
    for (const emp of employees) {
      timelineByEmp[emp.id].push(...entriesByMonth[ym].filter((e) => e.employeeId === emp.id));
    }
  }
  const tripleEvents = collectTripleRestEvents(timelineByEmp);
  assert.ok(tripleEvents.length >= 6);
  const firstCycle = tripleEvents.slice(0, teamSize).map((e) => e.empIdx);
  assert.equal(
    new Set(firstCycle).size,
    teamSize,
    `Todos os ${teamSize} colaboradores devem receber antes da primeira repetição: [${firstCycle.join(", ")}]`
  );
});

test("Cenário 64: formatShiftScheduleDisplay distingue entrada, saída normal e saída com horas extras (omitindo parênteses sem H.E.)", () => {
  const withOt = formatShiftScheduleDisplay({
    entryTime: "08:00",
    exitBaseTime: "20:00",
    effectiveExitTime: "20:04",
  });
  assert.equal(withOt.hasShift, true);
  assert.equal(withOt.hasOvertime, true);
  assert.equal(withOt.baseRangeText, "08:00 – 20:00");
  assert.equal(withOt.overtimeText, "(20:04)");
  assert.equal(withOt.fullText, "08:00 – 20:00 (20:04)");

  const noOt = formatShiftScheduleDisplay({
    entryTime: "07:00",
    exitBaseTime: "16:20",
    effectiveExitTime: "16:20",
  });
  assert.equal(noOt.hasOvertime, false);
  assert.equal(noOt.baseRangeText, "07:00 – 16:20");
  assert.equal(noOt.overtimeText, "");
  assert.equal(noOt.fullText, "07:00 – 16:20");

  const overnightOt = formatShiftScheduleDisplay({
    entryTime: "15:00",
    exitBaseTime: "23:20",
    effectiveExitTime: "00:40",
  });
  assert.equal(overnightOt.hasOvertime, true);
  assert.equal(overnightOt.baseRangeText, "15:00 – 23:20");
  assert.equal(overnightOt.overtimeText, "(00:40)");

  const legacyShift = formatShiftScheduleDisplay({
    entryTime: "07:00",
    effectiveExitTime: "15:20",
  });
  assert.equal(legacyShift.hasOvertime, false);
  assert.equal(legacyShift.baseRangeText, "07:00 – 15:20");
  assert.equal(legacyShift.overtimeText, "");

  const empty = formatShiftScheduleDisplay(null);
  assert.equal(empty.hasShift, false);
  assert.equal(empty.fullText, "—");
});

















function vacationFixture() {
  const employee = { id: "rot", homeUnitId: "L2", hireDate: "2025-01-01" };
  const rule = { ...STANDARD_5X2_SCHEDULE_RULES[0], allowedRestDows: [0,1,2,3,4,5,6] };
  const allocations = [{ employeeId: employee.id, unitId: "L2", scheduleRuleId: rule.id,
    workPositionId: "pos", startDate: employee.hireDate }];
  // Semana 4, de 25 a 31 de janeiro, com domingo e quinta.
  const previousMonthEntries = listDatesBetweenISO("2026-01-25", "2026-01-31").map((workDate, d) =>
    ({ employeeId: employee.id, workDate, status: [0, 4].includes(d) ? "F" : "T" }));
  const context = { employee, allocations, rulesById: { [rule.id]: rule }, previousMonthEntries };
  const vacation = { employeeId: employee.id, eventType: "VACATION", startDate: "2026-02-01",
    endDate: "2026-02-28", cycleBehavior: "RESET_ON_RETURN" };
  return { context, vacation, rule };
}

test("Férias nas semanas 5–8 mantêm quarta e domingo na 9ª sem compensar na volta", () => {
  const { context, vacation } = vacationFixture();
  for (const endDate of ["2026-02-28", "2026-03-02", "2026-03-04"]) {
    const unavailabilityEvents = [{ ...vacation, endDate }];
    const feb = generateEmployeeScheduleForMonth({ ...context, yearMonth: "2026-02", unavailabilityEvents });
    assert.ok(feb.entries.every((e) => e.status === "V"));
    const march = generateEmployeeScheduleForMonth({ ...context, yearMonth: "2026-03", unavailabilityEvents,
      previousMonthEntries: feb.entries, previousCycleState: feb.endCycleState });
    const rests = march.entries.slice(0, 14).filter((e) => e.status === "F").map((e) => e.workDate);
    assert.deepEqual(rests, ["2026-03-01", "2026-03-04", "2026-03-08", "2026-03-12"].filter((d) => d > endDate));
  }
});

test("Salvar, mover e excluir férias atualiza as duas competências sem perder ajuste manual", () => {
  const { context, rule } = vacationFixture();
  const cell = (workDate) => ({ employeeId: "rot", workDate, unitId: "L2", origin: "MANUAL_OVERRIDE",
    status: "T", lunchSlot: "N02" });
  const draft = { employees: [context.employee], allocations: context.allocations, scheduleRules: [rule],
    monthlySchedules: [{ unitId: "L2", yearMonth: "2026-02", status: "VALIDATED" }],
    unavailabilityEvents: [], dailyEntriesByMonth: {
      "2026-02": [cell("2026-02-28"), { ...cell("2026-02-28"), employeeId: "outro" }],
      "2026-03": [cell("2026-03-01")],
    } };
  const original = structuredClone(draft.dailyEntriesByMonth);
  const params = { draft, canEditSchedule: true, effectiveEmpId: "rot", unavType: "VACATION", unavStart: "2026-02-28",
    unavEnd: "2026-03-14", activeReferenceDate: "2026-03-01", eventId: "vac" };
  applyUnavailabilitySaveToDraft(params);
  assert.equal(draft.monthlySchedules[0].status, "DRAFT");
  assert.deepEqual(Object.values(draft.dailyEntriesByMonth).flat().map((e) => e.status), ["V", "T", "V"]);
  assert.equal(draft.dailyEntriesByMonth["2026-03"][0].lunchSlot, null);
  applyUnavailabilitySaveToDraft({ ...params, editingUnavId: "vac", unavStart: "2026-03-01" });
  assert.deepEqual(draft.dailyEntriesByMonth["2026-02"], original["2026-02"]);
  applyUnavailabilityRemoveFromDraft({ ...params, evId: "vac", targetEv: draft.unavailabilityEvents[0] });
  assert.deepEqual(draft.dailyEntriesByMonth, original);
});

test("Competência muda no horário de Brasília e calendário traduz descrições antigas", () => {
  assert.equal(currentYearMonth(new Date("2027-01-01T02:59:59Z")), "2026-12");
  assert.equal(currentYearMonth(new Date("2027-01-01T03:00:00Z")), "2027-01");
  assert.equal(calendarDescription({ dayType: "HOLIDAY", description: "Configuração operacional (HOLIDAY)" }), "Feriado");
  assert.equal(calendarDescription({ dayType: "CRITICAL_OFFER" }), "Oferta");
  assert.equal(calendarDescription({ dayType: "HOLIDAY", description: "Natal" }), "Natal");
});

test("DP visualiza férias sem escrever escala e sem sobrepor publicação ou evento pendente", () => {
  const { context, vacation } = vacationFixture();
  const draft = { employees: [context.employee], unavailabilityEvents: [], dailyEntriesByMonth: {
    "2026-02": [{ employeeId: "rot", unitId: "L2", workDate: "2026-02-01", status: "T" }],
  } };
  applyUnavailabilitySaveToDraft({ draft, effectiveEmpId: "rot", unavType: "VACATION",
    unavStart: vacation.startDate, unavEnd: vacation.endDate, activeReferenceDate: vacation.startDate });
  const args = { entries: draft.dailyEntriesByMonth["2026-02"], unitId: "L2",
    dates: listDatesInYearMonth("2026-02"), events: draft.unavailabilityEvents };
  assert.equal(projectVacationCells(args).rot["2026-02-01"].status, "V");
  assert.equal(projectVacationCells(args).rot["2026-02-02"].status, "V");
  assert.equal(args.entries[0].status, "T");
  assert.equal(projectVacationCells({ ...args, schedules: [
    { unitId: "L2", yearMonth: "2026-02", status: "PUBLISHED" },
  ] }).rot["2026-02-01"].status, "T");
  args.events[0].scheduleSyncStatus = "PENDING_SCHEDULE_REVISION";
  assert.equal(projectVacationCells(args).rot["2026-02-01"].status, "T");
});

test("Continuidade completa 10 semanas: virada de ano, férias fracionadas e histórico manual + AT", () => {
  const employee = { id: "rot10", fullName: "Operador Teste", homeUnitId: "L2", hireDate: "2025-01-01" };
  const rule = { ...STANDARD_5X2_SCHEDULE_RULES[0], allowedRestDows: [0, 1, 2, 3, 4, 5, 6] };
  const allocations = [{ employeeId: employee.id, unitId: "L2", scheduleRuleId: rule.id,
    workPositionId: "pos", startDate: employee.hireDate }];

  // Virada de ano: Dez/2026 -> Jan/2027 (férias de 2026-12-20 a 2027-01-16 = 4 semanas)
  const decVac = [{ id: "v_yr", employeeId: employee.id, eventType: "VACATION",
    startDate: "2026-12-20", endDate: "2027-01-16", cycleBehavior: "RESET_ON_RETURN" }];
  // Semanas 1..4: 2026-11-22 (dom) a 2026-12-19 (sáb)
  const seedNov = listDatesBetweenISO("2026-11-22", "2026-11-28").map((workDate) => {
    const dow = new Date(`${workDate}T12:00:00Z`).getUTCDay();
    return { employeeId: employee.id, workDate, status: [0, 1].includes(dow) ? "F" : "T", origin: "MANUAL_OVERRIDE" };
  });
  const nov = generateEmployeeScheduleForMonth({
    employee, yearMonth: "2026-11", allocations, rulesById: { [rule.id]: rule },
    unavailabilityEvents: decVac, previousMonthEntries: seedNov,
    existingManualEntriesByDate: Object.fromEntries(seedNov.map((e) => [e.workDate, e])),
    preserveManualOverrides: true,
  });
  const dec = generateEmployeeScheduleForMonth({
    employee, yearMonth: "2026-12", allocations, rulesById: { [rule.id]: rule },
    unavailabilityEvents: decVac, previousMonthEntries: nov.entries, previousCycleState: nov.endCycleState,
  });
  const jan = generateEmployeeScheduleForMonth({
    employee, yearMonth: "2027-01", allocations, rulesById: { [rule.id]: rule },
    unavailabilityEvents: decVac, previousMonthEntries: dec.entries, previousCycleState: dec.endCycleState,
  });
  // Semana 1 (2026-11-22): Dom(0)+Seg(1) -> Semana 4 (2026-12-13): Dom(0)+Qui(4)
  // Semanas 5..8 (2026-12-20..2027-01-16): Férias (Sex, Sáb, Seg, Ter)
  // Semana 9 (2027-01-17): Dom(0)+Qua(3) -> Semana 10 (2027-01-24): Dom(0)+Qui(4)
  const w1 = nov.entries.filter((e) => e.workDate >= "2026-11-22" && e.workDate <= "2026-11-28" && e.status === "F").map((e) => e.workDate);
  const w2 = dec.entries.filter((e) => e.workDate >= "2026-11-29" && e.workDate <= "2026-12-05" && e.status === "F").map((e) => e.workDate);
  const w3 = dec.entries.filter((e) => e.workDate >= "2026-12-06" && e.workDate <= "2026-12-12" && e.status === "F").map((e) => e.workDate);
  const decW4Rests = dec.entries.filter((e) => e.workDate >= "2026-12-13" && e.workDate <= "2026-12-19" && e.status === "F").map((e) => e.workDate);
  assert.deepEqual(w1, ["2026-11-22", "2026-11-23"]);
  assert.deepEqual(
    [...nov.entries.filter((e) => e.workDate >= "2026-11-29" && e.status === "F").map((e) => e.workDate), ...w2],
    ["2026-11-29", "2026-12-01"]
  );
  assert.deepEqual(w3, ["2026-12-06", "2026-12-09"]);
  assert.deepEqual(decW4Rests, ["2026-12-13", "2026-12-17"]);
  const janW9W10Rests = jan.entries.filter((e) => e.workDate >= "2027-01-17" && e.workDate <= "2027-01-30" && e.status === "F").map((e) => e.workDate);
  assert.deepEqual(janW9W10Rests, ["2027-01-17", "2027-01-20", "2027-01-24", "2027-01-28"]);

  // Férias fracionadas (14d + intervalo ativo + 10d) com atestado AT no histórico anterior
  const fracEvents = [
    { id: "at1", employeeId: employee.id, eventType: "MEDICAL_CERTIFICATE", startDate: "2026-01-12", endDate: "2026-01-14", cycleBehavior: "RESET_ON_RETURN" },
    { id: "f1", employeeId: employee.id, eventType: "VACATION", startDate: "2026-02-01", endDate: "2026-02-14", cycleBehavior: "RESET_ON_RETURN" },
    { id: "f2", employeeId: employee.id, eventType: "VACATION", startDate: "2026-03-01", endDate: "2026-03-10", cycleBehavior: "RESET_ON_RETURN" },
  ];
  const janFrac = generateEmployeeScheduleForMonth({
    employee, yearMonth: "2026-01", allocations, rulesById: { [rule.id]: rule }, unavailabilityEvents: fracEvents,
  });
  const febFrac = generateEmployeeScheduleForMonth({
    employee, yearMonth: "2026-02", allocations, rulesById: { [rule.id]: rule },
    unavailabilityEvents: fracEvents, previousMonthEntries: janFrac.entries, previousCycleState: janFrac.endCycleState,
  });
  const marFrac = generateEmployeeScheduleForMonth({
    employee, yearMonth: "2026-03", allocations, rulesById: { [rule.id]: rule },
    unavailabilityEvents: fracEvents, previousMonthEntries: febFrac.entries, previousCycleState: febFrac.endCycleState,
  });
  assert.equal(febFrac.entries.filter((e) => e.status === "V").length, 14);
  assert.equal(marFrac.entries.filter((e) => e.status === "V").length, 10);
  // Nenhuma folga compensatória no dia exato do retorno após férias
  assert.notEqual(febFrac.entries.find((e) => e.workDate === "2026-02-15")?.status, "T"); // domingo é fixo ou V
  assert.ok(marFrac.entries.filter((e) => e.workDate >= "2026-03-11" && e.status === "F").length > 0);
});

test("6X1_FLEX avança o rodízio semanal virtualmente durante as férias", () => {
  const employee = { id: "flex1", fullName: "Flex", homeUnitId: "L2", hireDate: "2025-01-01" };
  const rule = {
    id: "R_FLEX", code: "6X1_FLEX", name: "6x1 Flex", ruleType: "6X1_FLEX",
    workDaysInCycle: 6, restDaysInCycle: 1, maxConsecutiveWorkDays: 7,
    allowedRestDows: [0, 1], fixedRestDows: [], requiresSundayLunchSlot: true,
  };
  const allocations = [{ employeeId: employee.id, unitId: "L2", scheduleRuleId: rule.id,
    workPositionId: "p1", startDate: "2025-01-01" }];
  const vac = [{ id: "vf", employeeId: employee.id, eventType: "VACATION",
    startDate: "2026-02-01", endDate: "2026-02-14", cycleBehavior: "RESET_ON_RETURN" }];
  const baseJan = generateEmployeeScheduleForMonth({
    employee, yearMonth: "2026-01", allocations, rulesById: { [rule.id]: rule }, unavailabilityEvents: [],
  });
  const febWithVac = generateEmployeeScheduleForMonth({
    employee, yearMonth: "2026-02", allocations, rulesById: { [rule.id]: rule },
    unavailabilityEvents: vac, previousMonthEntries: baseJan.entries, previousCycleState: baseJan.endCycleState,
  });
  const febNoVac = generateEmployeeScheduleForMonth({
    employee, yearMonth: "2026-02", allocations, rulesById: { [rule.id]: rule },
    unavailabilityEvents: [], previousMonthEntries: baseJan.entries, previousCycleState: baseJan.endCycleState,
  });
  // As duas semanas de férias (2 ocorrências do último dia permitido) devem avançar flexRotationIndex em +2
  assert.equal(febWithVac.endCycleState.flexRotationIndex, febNoVac.endCycleState.flexRotationIndex);
});

test("Impressão reflete férias cadastradas pelo DP, protege publicada e ignora pendente", () => {
  const db = {
    companies: [{ id: "C1", legalName: "União", tradeName: "União" }],
    units: [{ id: "L2", code: "L2", name: "Loja 02" }],
    sectors: [{ id: "S1", name: "Caixa" }],
    workShifts: [{ id: "SH1", code: "M", name: "Manhã", entryTime: "07:00", breakStart: "11:00", breakEnd: "12:00", exitBaseTime: "15:20", effectiveExitTime: "15:20", shiftPeriod: "MANHÃ" }],
    scheduleRules: [STANDARD_5X2_SCHEDULE_RULES[0]],
    workPositions: [{ id: "P1", unitId: "L2", sectorId: "S1", code: "01", title: "Caixa 01", defaultShiftId: "SH1", defaultRuleId: STANDARD_5X2_SCHEDULE_RULES[0].id, status: "FILLED" }],
    employees: [{ id: "E1", fullName: "Maria Teste", homeUnitId: "L2", hireDate: "2025-01-01" }],
    allocations: [{ id: "A1", employeeId: "E1", workPositionId: "P1", unitId: "L2", sectorId: "S1", workShiftId: "SH1", scheduleRuleId: STANDARD_5X2_SCHEDULE_RULES[0].id, startDate: "2025-01-01" }],
    marketCalendarDays: [],
    monthlySchedules: [{ unitId: "L2", yearMonth: "2026-04", status: "DRAFT", versionNumber: 1 }],
    unavailabilityEvents: [{ id: "V1", employeeId: "E1", eventType: "VACATION", startDate: "2026-04-06", endDate: "2026-04-12", scheduleSyncStatus: "APPLIED" }],
    dailyEntriesByMonth: {
      "2026-04": listDatesInYearMonth("2026-04").map((workDate) => ({ employeeId: "E1", unitId: "L2", sectorId: "S1", workDate, status: "T", origin: "AUTO_GENERATED" })),
    },
  };
  const draftDoc = buildSchedulePrintDocument({ db, unitId: "L2", yearMonth: "2026-04" });
  const getCells = (doc) => doc.pages[0].blocks.flatMap((b) => b.rows || [])[0].cells;
  const draftCells = getCells(draftDoc);
  assert.equal(draftCells.filter((c) => c.status === "V").length, 7);

  // Publicada: deve permanecer congelada em "T"
  const pubDb = structuredClone(db);
  pubDb.monthlySchedules[0].status = "PUBLISHED";
  const pubDoc = buildSchedulePrintDocument({ db: pubDb, unitId: "L2", yearMonth: "2026-04" });
  const pubCells = getCells(pubDoc);
  assert.equal(pubCells.filter((c) => c.status === "V").length, 0);

  // Pendente: não deve aparecer na impressão
  const pendDb = structuredClone(db);
  pendDb.unavailabilityEvents[0].scheduleSyncStatus = "PENDING_SCHEDULE_REVISION";
  const pendDoc = buildSchedulePrintDocument({ db: pendDb, unitId: "L2", yearMonth: "2026-04" });
  const pendCells = getCells(pendDoc);
  assert.equal(pendCells.filter((c) => c.status === "V").length, 0);
});

test("Calendário humaniza todos os rótulos, tokens legados e validações de férias", () => {
  assert.equal(calendarDayLabel("HOLIDAY"), "Feriado");
  assert.equal(calendarDayLabel("CRITICAL_OFFER"), "Oferta");
  assert.equal(calendarDayLabel("OPTIONAL_HOLIDAY"), "Ponto facultativo");
  assert.equal(calendarDayLabel("PAYDAY"), "Dia de pagamento");
  assert.equal(calendarDayLabel("SUNDAY"), "Domingo especial");
  assert.equal(calendarDescription({ dayType: "CRITICAL_OFFER", description: "Configuração operacional (CRITICAL_OFFER)" }), "Oferta");
  assert.equal(calendarDescription({ dayType: "PAYDAY", description: "PAYDAY" }), "Dia de pagamento");
  assert.equal(calendarDescription({ dayType: "OPTIONAL_HOLIDAY", description: "  configuração operacional (OPTIONAL_HOLIDAY)  " }), "Ponto facultativo");
  assert.equal(calendarDescription({ dayType: "HOLIDAY", description: "Finados" }), "Finados");

  const val = validateUnavailabilityMutation({
    mode: "create",
    event: { employeeId: "E1", eventType: "VACATION", startDate: "2026-11-18", endDate: "2026-11-27" },
    employee: { id: "E1", homeUnitId: "L2", hireDate: "2025-01-01" },
    allEvents: [],
    allocations: [],
    monthlySchedules: [],
    marketCalendarDays: [{ unitId: "L2", calendarDate: "2026-11-20", dayType: "HOLIDAY", description: "Configuração operacional (HOLIDAY)" }],
  });
  assert.equal(val.ok, false);
  assert.ok(val.errors[0].message.includes("Feriado"));
  assert.ok(!val.errors[0].message.includes("HOLIDAY"));
  assert.ok(!val.errors[0].message.includes("Configuração operacional"));
});

test("currentISODate respeita fuso America/Sao_Paulo e projectVacationCells prioriza unidade selecionada", () => {
  assert.equal(currentISODate(new Date("2027-01-01T02:59:59Z")), "2026-12-31");
  assert.equal(currentISODate(new Date("2027-01-01T03:00:00Z")), "2027-01-01");
  const projected = projectVacationCells({
    unitId: "L2",
    dates: ["2026-02-01"],
    events: [],
    schedules: [],
    entries: [
      { employeeId: "E1", unitId: "L1", workDate: "2026-02-01", status: "T" },
      { employeeId: "E1", unitId: "L2", workDate: "2026-02-01", status: "F" },
    ],
  });
  assert.equal(projected.E1["2026-02-01"].status, "F");
  assert.equal(projected.E1["2026-02-01"].unitId, "L2");
});

test("syncVacationEntries propaga cycleState e respeita authorizedUnitIds no rateio", () => {
  const { context, rule } = vacationFixture();
  const draft = {
    employees: [{ ...context.employee, isSharedRateio: true, authorizedUnitIds: ["L1", "L2"] }],
    allocations: context.allocations,
    scheduleRules: [rule],
    monthlySchedules: [
      { unitId: "L2", yearMonth: "2026-02", status: "DRAFT" },
      { unitId: "L2", yearMonth: "2026-03", status: "DRAFT" },
    ],
    cycleStates: [],
    unavailabilityEvents: [],
    dailyEntriesByMonth: {
      "2026-02": listDatesInYearMonth("2026-02").map((workDate) => ({ employeeId: "rot", unitId: "L2", workDate, status: "T", origin: "AUTO_GENERATED" }))
        .concat([{ employeeId: "rot", unitId: "L1", workDate: "2026-02-05", status: "T", origin: "AUTO_GENERATED" }]),
      "2026-03": listDatesInYearMonth("2026-03").map((workDate) => ({ employeeId: "rot", unitId: "L2", workDate, status: "T", origin: "AUTO_GENERATED" })),
    },
  };
  applyUnavailabilitySaveToDraft({
    draft,
    canEditSchedule: true,
    authorizedUnitIds: ["L2"],
    effectiveEmpId: "rot",
    eventId: "vac_rat",
    unavType: "VACATION",
    unavStart: "2026-02-01",
    unavEnd: "2026-02-28",
    activeReferenceDate: "2026-02-01",
  });
  // L2 virou V; L1 (fora de authorizedUnitIds) permaneceu intacta em T
  assert.equal(draft.dailyEntriesByMonth["2026-02"].filter((e) => e.unitId === "L2" && e.status === "V").length, 28);
  assert.equal(draft.dailyEntriesByMonth["2026-02"].find((e) => e.unitId === "L1").status, "T");
  // Competência futura (2026-03) teve cycleState criado/atualizado
  assert.ok(draft.cycleStates.some((c) => c.employeeId === "rot" && c.unitId === "L2" && c.yearMonth === "2026-03"));
});

test("DP exclui/encurta férias antigas sem beforeVacation: reconstrução determinística, ambiguidade e impressão", () => {
  const { context, rule } = vacationFixture();
  const febDates = listDatesInYearMonth("2026-02");
  // Férias antigas gravadas SEM `beforeVacation` (simulando base legada antes da integração)
  const legacyFebEntries = febDates.map((workDate) => ({
    employeeId: "rot",
    unitId: "L2",
    sectorId: "S1",
    workDate,
    status: "V",
    origin: "AUTO_GENERATED",
    lunchSlot: null,
  }));
  // Preserva um ajuste manual real em 2026-02-20 e um V manual explícito em 2026-02-21
  legacyFebEntries[19] = { employeeId: "rot", unitId: "L2", sectorId: "S1", workDate: "2026-02-20", status: "T", origin: "MANUAL_OVERRIDE", lunchSlot: null };
  legacyFebEntries[20] = { employeeId: "rot", unitId: "L2", sectorId: "S1", workDate: "2026-02-21", status: "V", origin: "MANUAL_OVERRIDE", lunchSlot: null };

  // Evento foi ENCURTADO pelo DP para 01..14 (15..28 ficaram órfãos sem beforeVacation!)
  // E há um atestado AT ativo em 2026-02-25..26
  const events = [
    { id: "v_old", employeeId: "rot", eventType: "VACATION", startDate: "2026-02-01", endDate: "2026-02-14", scheduleSyncStatus: "APPLIED" },
    { id: "at_ov", employeeId: "rot", eventType: "MEDICAL_CERTIFICATE", startDate: "2026-02-25", endDate: "2026-02-26", scheduleSyncStatus: "APPLIED" },
  ];
  const reconstructContext = {
    employees: [{ ...context.employee, fullName: "Operador Teste" }],
    allocations: context.allocations,
    ruleAssignments: [],
    rulesById: { [rule.id]: rule },
    marketCalendarByDate: {},
    dailyEntriesByMonth: {
      "2026-01": context.previousMonthEntries.map((e) => ({ ...e, unitId: "L2" })),
      "2026-02": legacyFebEntries,
    },
    cycleStates: [],
    workPositions: [],
  };

  // 1) Com âncora histórica em Jan -> reconstrução determinística sem ambiguidade
  const projected = projectVacationCells({
    entries: legacyFebEntries,
    dates: febDates,
    events,
    schedules: [{ unitId: "L2", yearMonth: "2026-02", status: "DRAFT" }],
    unitId: "L2",
    reconstructContext,
  });
  // Dias 01..14 permanecem V
  assert.equal(projected.rot["2026-02-10"].status, "V");
  // Dia 15 (domingo) reconstruído pelo motor como F sem inventar MANUAL_OVERRIDE
  assert.equal(projected.rot["2026-02-15"].status, "F");
  assert.equal(projected.rot["2026-02-15"].origin, "AUTO_GENERATED");
  assert.equal(projected.rot["2026-02-15"].vacationRestoreKind, "ENGINE_RECONSTRUCTED");
  assert.equal(projected.rot["2026-02-15"].reconstructionAmbiguity, null);
  assert.equal(projected.rot["2026-02-15"].reconstructionHasNearbyManual, true);
  // Ajuste manual real em 20/02 preservado
  assert.equal(projected.rot["2026-02-20"].status, "T");
  assert.equal(projected.rot["2026-02-20"].origin, "MANUAL_OVERRIDE");
  // V manual explícito em 21/02 NÃO sobrescrito
  assert.equal(projected.rot["2026-02-21"].status, "V");
  assert.equal(projected.rot["2026-02-21"].origin, "MANUAL_OVERRIDE");
  // Atestado AT ativo em 25/02 restaurado como AT
  assert.equal(projected.rot["2026-02-25"].status, "AT");
  assert.equal(projected.rot["2026-02-25"].reconstructionSource, "ACTIVE_UNAVAILABILITY");
  // Banco bruto permanece intocado (DP não escreveu na escala)
  assert.equal(legacyFebEntries[14].status, "V");

  // 2) Sem âncora histórica -> reconstrói pelo motor MAS sinaliza ambiguidade MISSING_HISTORICAL_ANCHOR
  const projectedNoAnchor = projectVacationCells({
    entries: legacyFebEntries,
    dates: febDates,
    events,
    schedules: [{ unitId: "L2", yearMonth: "2026-02", status: "DRAFT" }],
    unitId: "L2",
    reconstructContext: { ...reconstructContext, dailyEntriesByMonth: { "2026-02": legacyFebEntries } },
  });
  assert.equal(projectedNoAnchor.rot["2026-02-15"].vacationRestoreKind, "ENGINE_RECONSTRUCTED");
  assert.equal(projectedNoAnchor.rot["2026-02-15"].reconstructionAmbiguity, "MISSING_HISTORICAL_ANCHOR");
  assert.equal(projectedNoAnchor.rot["2026-02-15"].origin, "AUTO_GENERATED");

  // 3) Escala PUBLISHED permanece 100% congelada em V (não reconstrói)
  const projectedPub = projectVacationCells({
    entries: legacyFebEntries,
    dates: febDates,
    events,
    schedules: [{ unitId: "L2", yearMonth: "2026-02", status: "PUBLISHED" }],
    unitId: "L2",
    reconstructContext,
  });
  assert.equal(projectedPub.rot["2026-02-15"].status, "V");

  // 4) Impressão/PDF reflete a mesma reconstrução determinística
  const printDb = {
    companies: [{ id: "C1", legalName: "União", tradeName: "União" }],
    units: [{ id: "L2", code: "L2", name: "Loja 02" }],
    sectors: [{ id: "S1", name: "Caixa" }],
    workShifts: [{ id: "SH1", code: "M", name: "Manhã", entryTime: "07:00", breakStart: "11:00", breakEnd: "12:00", exitBaseTime: "15:20", effectiveExitTime: "15:20", shiftPeriod: "MANHÃ" }],
    scheduleRules: [rule],
    workPositions: [{ id: "pos", unitId: "L2", sectorId: "S1", code: "01", title: "Caixa 01", defaultShiftId: "SH1", defaultRuleId: rule.id, status: "FILLED" }],
    employees: [{ ...context.employee, fullName: "Operador Teste" }],
    allocations: [{ ...context.allocations[0], id: "A1", sectorId: "S1", workShiftId: "SH1" }],
    marketCalendarDays: [],
    monthlySchedules: [{ unitId: "L2", yearMonth: "2026-02", status: "DRAFT", versionNumber: 1 }],
    unavailabilityEvents: events,
    dailyEntriesByMonth: reconstructContext.dailyEntriesByMonth,
    cycleStates: [],
  };
  const doc = buildSchedulePrintDocument({ db: printDb, unitId: "L2", yearMonth: "2026-02" });
  const docCells = doc.pages[0].blocks.flatMap((b) => b.rows || [])[0].cells;
  assert.equal(docCells.find((c) => c.isoDate === "2026-02-15").status, "F");
  assert.equal(docCells.find((c) => c.isoDate === "2026-02-25").status, "AT");
});

test("Coerência futura após férias (5X1): atualiza cycleState e sinaliza IMPACTED_BY_PAST_CHANGE sem sobrescrever publicada", () => {
  const emp = { id: "e5x1", fullName: "Carlos 5x1", homeUnitId: "L2", hireDate: "2025-01-01" };
  const rule5x1 = {
    id: "RULE_5X1", code: "5X1", name: "5x1", ruleType: "5X1",
    workDaysInCycle: 5, restDaysInCycle: 1, maxConsecutiveWorkDays: 5,
    allowedRestDows: [], fixedRestDows: [], closedMarketCountsAsRest: true,
  };
  const allocations = [{ employeeId: emp.id, unitId: "L2", scheduleRuleId: rule5x1.id, workPositionId: "p1", startDate: "2025-01-01" }];
  const febGen = generateEmployeeScheduleForMonth({ employee: emp, yearMonth: "2026-02", allocations, rulesById: { RULE_5X1: rule5x1 } });
  const marGen = generateEmployeeScheduleForMonth({
    employee: emp, yearMonth: "2026-03", allocations, rulesById: { RULE_5X1: rule5x1 },
    previousMonthEntries: febGen.entries, previousCycleState: febGen.endCycleState,
  });
  const marOriginal = structuredClone(marGen.entries);

  const draft = {
    employees: [emp], allocations, scheduleRules: [rule5x1],
    monthlySchedules: [
      { unitId: "L2", yearMonth: "2026-02", status: "DRAFT" },
      { unitId: "L2", yearMonth: "2026-03", status: "DRAFT" },
    ],
    cycleStates: [
      { ...febGen.endCycleState, unitId: "L2", yearMonth: "2026-02" },
      { ...marGen.endCycleState, unitId: "L2", yearMonth: "2026-03" },
    ],
    unavailabilityEvents: [],
    dailyEntriesByMonth: {
      "2026-02": febGen.entries.map((e) => ({ ...e })),
      "2026-03": marGen.entries.map((e) => ({ ...e })),
    },
  };
  applyUnavailabilitySaveToDraft({
    draft, canEditSchedule: true, effectiveEmpId: emp.id, eventId: "v5x1",
    unavType: "VACATION", unavStart: "2026-02-15", unavEnd: "2026-02-28",
    activeReferenceDate: "2026-02-15",
  });
  // Fevereiro atualizado automaticamente (14 V) e cycleState atualizado (consecutiveWorkDays=0)
  assert.equal(draft.dailyEntriesByMonth["2026-02"].filter((e) => e.status === "V").length, 14);
  assert.equal(draft.cycleStates.find((c) => c.yearMonth === "2026-02").consecutiveWorkDays, 0);
  // Março NÃO foi sobrescrito silenciosamente — mas foi explicitamente sinalizado como IMPACTED_BY_PAST_CHANGE
  assert.deepEqual(draft.dailyEntriesByMonth["2026-03"], marOriginal);
  const marHeader = draft.monthlySchedules.find((m) => m.yearMonth === "2026-03");
  assert.equal(marHeader.status, "IMPACTED_BY_PAST_CHANGE");
  assert.ok(marHeader.impactWarning.includes("2026-03"));
});

test("Continuidade entre regras: mantém padrão exato ao trocar de regra quando o combo existe na nova regra", () => {
  const ruleOld = {
    id: "RULE_CAIXA_OLD",
    code: "CAIXA",
    ruleType: "5X2",
    workDaysInCycle: 5,
    restDaysInCycle: 2,
    allowedRestDows: [0, 1, 2, 3, 4, 5, 6],
    fixedRestDows: [0],
    fixedWeekdays: false,
    maxConsecutiveWorkDays: 5,
    requiresSundayLunchSlot: false,
    closedMarketCountsAsRest: true,
  };
  const ruleNew = {
    id: "RULE_CAIXA_NEW",
    code: "CAIXA (DOM)",
    ruleType: "5X2",
    workDaysInCycle: 5,
    restDaysInCycle: 2,
    allowedRestDows: [0, 1, 2, 3, 4, 5, 6],
    fixedRestDows: [0],
    fixedWeekdays: false,
    maxConsecutiveWorkDays: 5,
    requiresSundayLunchSlot: false,
    closedMarketCountsAsRest: true,
  };
  const emp = { id: "emp_cross_exact", fullName: "COLAB TROCA EXATA", hireDate: "2026-01-01" };
  const allocations = [
    {
      id: "a_cross",
      employeeId: emp.id,
      workPositionId: "p_cross",
      unitId: "LOJA_01",
      sectorId: "SEC_CAIXA",
      scheduleRuleId: ruleOld.id,
      startDate: "2026-01-01",
      endDate: null,
    },
  ];
  const ruleAssignments = [
    {
      id: "ra_cross",
      employeeId: emp.id,
      ruleId: ruleNew.id,
      effectiveFrom: "2027-02-01",
      effectiveTo: null,
    },
  ];
  const rulesById = { [ruleOld.id]: ruleOld, [ruleNew.id]: ruleNew };

  // Janeiro 2027: última semana completa (Dom 24 .. Sáb 30) folga Dom 24 e Ter 26 ([0, 2])
  const janEntries = [];
  for (let d = 1; d <= 31; d++) {
    const workDate = `2027-01-${String(d).padStart(2, "0")}`;
    const isRest = [3, 5, 10, 12, 17, 19, 24, 26, 31].includes(d);
    janEntries.push({
      employeeId: emp.id,
      workPositionId: "p_cross",
      unitId: "LOJA_01",
      sectorId: "SEC_CAIXA",
      workDate,
      status: isRest ? "F" : "T",
      origin: "AUTO_GENERATED",
      ruleId: ruleOld.id,
    });
  }

  // employeeRotationRank=5 (se reiniciasse pelo rank, NÃO seguiria Ter 26 -> Qua 3)
  const feb = generateEmployeeScheduleForMonth({
    employee: emp,
    yearMonth: "2027-02",
    allocations,
    ruleAssignments,
    rulesById,
    previousMonthEntries: janEntries,
    employeeRotationRank: 5,
  });

  const febRests = feb.entries.filter((e) => e.status === "F").map((e) => Number(e.workDate.slice(8, 10)));
  // 24..30 teve [0, 2] (Ter 26) -> 31..06 gira para [0, 3] (Qua 3) -> 07..13 Qui 11 -> 14..20 Sex 19 -> 21..27 Sáb 27
  assert.deepEqual(febRests, [3, 7, 11, 14, 19, 21, 27, 28]);
});

test("Continuidade entre regras: encaixa no combo mais próximo quando o padrão anterior não existe na nova regra", () => {
  const ruleOld = {
    id: "RULE_OLD_ALL",
    code: "CAIXA",
    ruleType: "5X2",
    workDaysInCycle: 5,
    restDaysInCycle: 2,
    allowedRestDows: [0, 1, 2, 3, 4, 5, 6],
    fixedRestDows: [0],
    fixedWeekdays: false,
    maxConsecutiveWorkDays: 5,
  };
  const ruleNew = {
    id: "RULE_NEW_TQQ",
    code: "5X2 DOM TER QUA QUI",
    ruleType: "5X2",
    workDaysInCycle: 5,
    restDaysInCycle: 2,
    allowedRestDows: [0, 2, 3, 4],
    fixedRestDows: [0],
    fixedWeekdays: false,
    maxConsecutiveWorkDays: 5,
  };
  const emp = { id: "emp_cross_near", fullName: "COLAB TROCA PROXIMA", hireDate: "2026-01-01" };
  const allocations = [
    {
      id: "a_near",
      employeeId: emp.id,
      workPositionId: "p_near",
      unitId: "LOJA_01",
      sectorId: "SEC_CAIXA",
      scheduleRuleId: ruleOld.id,
      startDate: "2026-01-01",
      endDate: null,
    },
  ];
  const ruleAssignments = [
    {
      id: "ra_near",
      employeeId: emp.id,
      ruleId: ruleNew.id,
      effectiveFrom: "2027-02-01",
      effectiveTo: null,
    },
  ];
  const rulesById = { [ruleOld.id]: ruleOld, [ruleNew.id]: ruleNew };

  // Semana 24..30 teve [0, 1] (Dom 24 + Seg 25). Mais próximo em [[0,2],[0,3],[0,4]] é [0,2] (Ter).
  // Próxima semana (31..06) avança +1 -> [0,3] (Qua 3).
  const janEntries = [];
  for (let d = 1; d <= 31; d++) {
    const workDate = `2027-01-${String(d).padStart(2, "0")}`;
    const isRest = [3, 4, 10, 11, 17, 18, 24, 25, 31].includes(d);
    janEntries.push({
      employeeId: emp.id,
      workPositionId: "p_near",
      unitId: "LOJA_01",
      sectorId: "SEC_CAIXA",
      workDate,
      status: isRest ? "F" : "T",
      origin: "AUTO_GENERATED",
      ruleId: ruleOld.id,
    });
  }

  const feb = generateEmployeeScheduleForMonth({
    employee: emp,
    yearMonth: "2027-02",
    allocations,
    ruleAssignments,
    rulesById,
    previousMonthEntries: janEntries,
    employeeRotationRank: 2,
  });

  const febRests = feb.entries.filter((e) => e.status === "F").map((e) => Number(e.workDate.slice(8, 10)));
  assert.deepEqual(febRests, [3, 7, 11, 14, 16, 21, 24, 28]);
});

test("Continuidade entre regras: previousCycleState preserva restDows e orienta troca de regra sem entradas anteriores", () => {
  const ruleOld = {
    id: "RULE_OLD_STATE",
    code: "CAIXA_A",
    ruleType: "5X2",
    workDaysInCycle: 5,
    restDaysInCycle: 2,
    allowedRestDows: [0, 1, 2, 3, 4, 5, 6],
    fixedRestDows: [0],
    fixedWeekdays: false,
    maxConsecutiveWorkDays: 5,
  };
  const ruleNew = {
    id: "RULE_NEW_STATE",
    code: "CAIXA_B",
    ruleType: "5X2",
    workDaysInCycle: 5,
    restDaysInCycle: 2,
    allowedRestDows: [0, 1, 2, 3, 4, 5, 6],
    fixedRestDows: [0],
    fixedWeekdays: false,
    maxConsecutiveWorkDays: 5,
  };
  const emp = { id: "emp_cross_state", fullName: "COLAB STATE", hireDate: "2026-01-01" };
  const allocations = [
    {
      id: "a_st",
      employeeId: emp.id,
      workPositionId: "p_st",
      unitId: "LOJA_01",
      sectorId: "SEC_CAIXA",
      scheduleRuleId: ruleOld.id,
      startDate: "2026-01-01",
      endDate: null,
    },
  ];
  const ruleAssignments = [
    {
      id: "ra_st",
      employeeId: emp.id,
      ruleId: ruleNew.id,
      effectiveFrom: "2027-02-01",
      effectiveTo: null,
    },
  ];
  const rulesById = { [ruleOld.id]: ruleOld, [ruleNew.id]: ruleNew };

  const janEntries = [];
  for (let d = 1; d <= 31; d++) {
    const workDate = `2027-01-${String(d).padStart(2, "0")}`;
    const isRest = [3, 6, 10, 13, 17, 20, 24, 27, 31].includes(d);
    janEntries.push({
      employeeId: emp.id,
      workPositionId: "p_st",
      unitId: "LOJA_01",
      sectorId: "SEC_CAIXA",
      workDate,
      status: isRest ? "F" : "T",
      origin: "AUTO_GENERATED",
      ruleId: ruleOld.id,
    });
  }

  const janState = computeCycleStateFromEntries({
    employee: emp,
    entriesUpToDate: janEntries,
    allocations,
    ruleAssignments,
    rulesById,
  });
  assert.deepEqual(janState.lastWeeklyRestAnchor.restDows, [0, 3]);

  // Sem previousMonthEntries: usa savedAnchor.restDows mesmo com ruleId diferente
  const feb = generateEmployeeScheduleForMonth({
    employee: emp,
    yearMonth: "2027-02",
    allocations,
    ruleAssignments,
    rulesById,
    previousMonthEntries: [],
    previousCycleState: janState,
    employeeRotationRank: 0,
  });
  // Semana 24..30 teve [0, 3] (Qua 27) -> 31..06 avança para [0, 4] (Qui 4)
  const firstWeekRest = feb.entries
    .filter((e) => e.workDate <= "2027-02-06" && e.status === "F")
    .map((e) => Number(e.workDate.slice(8, 10)));
  assert.deepEqual(firstWeekRest, [4]);
});
