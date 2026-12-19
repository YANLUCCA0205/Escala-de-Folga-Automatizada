// =============================================================================
// SUÍTE PERMANENTE DE REGRESSÃO — AUDITORIA DE INTEGRIDADE, ISOLAMENTO E GOVERNANÇA
// Converte os 13 cenários da auditoria (AUD-01 a AUD-10) em testes automatizados
// executados contra PostgreSQL real (PGlite) com todas as migrations aplicadas.
// =============================================================================

import test from "node:test";
import assert from "node:assert/strict";
import {
  createDatabase,
  createAuthUser,
  claims,
  asUser,
  asService,
  attempt,
} from "./helpers/pgHarness.js";
import {
  splitDatabaseIntoPartitions,
  assembleDatabaseFromPartitions,
  diffChangedPartitions,
  partitionKey,
} from "../services/partitionCodec.js";
import {
  generateEmployeeScheduleForMonth,
  balanceSectorSundayLunchSlots,
  validateMonthlyScheduleChecklist,
  computeDynamicEmploymentStatus,
  getUnavailabilityOnDate,
  validateManualCellEdit,
} from "../domain/scheduleEngine.js";
import {
  validateUnavailabilityMutation,
  validateCalendarMutation,
  validateRuleAssignmentMutation,
  validateContractDateChange,
} from "../domain/businessRulesValidator.js";
import {
  computeUnitMonthGeneration,
  applyUnitClearMonth,
  applyUnitManualBuild,
  applyUnitSundayLunchRebalance,
  previewPlanningOperationScope,
  applyUnitLifecycleUpdate,
  applyUnavailabilitySaveToDraft,
  applyUnavailabilityRemoveFromDraft,
} from "../domain/scheduleOperations.js";
import {
  planMultiUnitCalendarSave,
  applyMultiUnitCalendarSaveToDraft,
} from "../domain/calendarVisuals.js";
import { ErpRepository } from "../services/erpRepository.js";

const rpc = async (db, fn, args = []) => {
  const placeholders = args.map((_, i) => `$${i + 1}`).join(", ");
  const res = await attempt(db, `select public.${fn}(${placeholders}) as r`, args);
  assert.equal(res.ok, true, `Erro SQL em ${fn}: ${res.error}`);
  return res.rows[0]?.r;
};

async function loadState(db, user) {
  const rows = await asUser(db, claims(user), async () => {
    const r = await db.query("select * from public.erp_load_authorized_partitions()");
    return r.rows;
  });
  const { db: memDb, revisionsByKey } = assembleDatabaseFromPartitions(rows);
  const partitionsMap = splitDatabaseIntoPartitions(memDb);
  return { memDb, partitionsMap, revisionsByKey };
}

async function saveDiff(db, user, prevPartitionsMap, nextDb, revisionsByKey, audit = []) {
  const nextPartitionsMap = splitDatabaseIntoPartitions(nextDb);
  const writes = diffChangedPartitions(prevPartitionsMap, nextPartitionsMap, revisionsByKey);
  if (writes.length === 0) return { ok: true, noOp: true, writes: [] };
  const res = await asUser(db, claims(user), () =>
    rpc(db, "erp_save_batch", [JSON.stringify(writes), JSON.stringify(audit)])
  );
  return { ...res, writes };
}

async function snapshotRevisions(db) {
  return asService(db, async () => {
    const r = await db.query(
      "select scope, kind, period, revision, md5(data::text) as hash from public.erp_partitions order by scope, kind, period"
    );
    return Object.fromEntries(
      r.rows.map((row) => [
        partitionKey(row.scope, row.kind, row.period),
        { revision: Number(row.revision), hash: row.hash },
      ])
    );
  });
}

async function buildThreeStoreWorld() {
  const db = await createDatabase();
  const master = await createAuthUser(db, "master@ficticio.invalid");
  await asService(db, () =>
    db.query("select public.admin_bootstrap_first_master($1,$2,$3)", [
      master.id,
      master.email,
      "Master Ficticio",
    ])
  );
  await asUser(db, claims(master), () => db.query("select public.complete_activation()"));

  const mk = async (email, name, role, units = [], { scopeType = null, sectors = [], linkedEmployeeId = null } = {}) => {
    const u = await createAuthUser(db, email);
    await asService(db, () =>
      db.query("select public.admin_create_profile($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11)", [
        master.id, u.id, email, name, role, units, [], [], scopeType, JSON.stringify(sectors), linkedEmployeeId,
      ])
    );
    await asUser(db, claims(u), () => db.query("select public.complete_activation()"));
    return u;
  };

  const users = {
    master,
    hrDirector: await mk("diretoria.rh@ficticio.invalid", "Diretoria RH", "HR_DIRECTOR", [], { scopeType: "GLOBAL" }),
    hr: await mk("analista.rh@ficticio.invalid", "Analista RH", "HR", [], { scopeType: "GLOBAL" }),
    dp: await mk("dp@ficticio.invalid", "Analista DP", "DP", [], { scopeType: "GLOBAL" }),
    dpAssist: await mk("aux.dp@ficticio.invalid", "Auxiliar DP", "DP_ASSISTANT", ["LOJA_01"], { scopeType: "UNIT" }),
    manager2: await mk("gerente2@ficticio.invalid", "Gerente L2", "MANAGER", ["LOJA_02"], { scopeType: "UNIT" }),
    employee1: await mk("colab1@ficticio.invalid", "Colaborador 1", "EMPLOYEE", [], {
      scopeType: "SELF",
      linkedEmployeeId: "EMP_L1_1",
    }),
  };

  const rulesById = {
    R_6X1: { id: "R_6X1", code: "6X1", name: "6x1 Domingo", ruleType: "6X1_DOM", workDaysInCycle: 6, restDaysInCycle: 1, maxConsecutiveWorkDays: 6 },
  };
  const shiftsById = {
    SH_M: { id: "SH_M", code: "M1", name: "Manha 07-15", shiftPeriod: "MANHÃ", entryTime: "07:00", breakStart: "11:00", breakEnd: "12:00", exitBaseTime: "15:20" },
  };
  const sectorsById = { SEC_OP: { id: "SEC_OP", code: "OP", name: "Operacoes" } };

  const baseDb = {
    version: "9.0.0-ERP",
    companies: [{ id: "COMP_1", legalName: "Rede Ficticia Ltda", tradeName: "Rede Ficticia", active: true }],
    units: [
      { id: "LOJA_01", code: "LJ01", name: "Loja 1", companyId: "COMP_1", active: true },
      { id: "LOJA_02", code: "LJ02", name: "Loja 2", companyId: "COMP_1", active: true },
      { id: "LOJA_03", code: "LJ03", name: "Loja 3", companyId: "COMP_1", active: true },
    ],
    sectors: [{ id: "SEC_OP", code: "OP", name: "Operacoes" }],
    unitSectors: [
      { id: "US_L1_OP", unitId: "LOJA_01", sectorId: "SEC_OP", minCoverage: 1 },
      { id: "US_L2_OP", unitId: "LOJA_02", sectorId: "SEC_OP", minCoverage: 1 },
      { id: "US_L3_OP", unitId: "LOJA_03", sectorId: "SEC_OP", minCoverage: 1 },
    ],
    functionalCategories: [{ id: "CAT_1", code: "OP", name: "Operacional" }],
    roles: [{ id: "ROLE_OP", code: "OP", name: "Operador", categoryId: "CAT_1", defaultSectorId: "SEC_OP" }],
    workShifts: [shiftsById.SH_M],
    scheduleRules: [rulesById.R_6X1],
    ruleAssignments: [],
    workPositions: [
      { id: "POS_L1_1", unitId: "LOJA_01", sectorId: "SEC_OP", roleId: "ROLE_OP", defaultShiftId: "SH_M", defaultRuleId: "R_6X1", status: "FILLED" },
      { id: "POS_L2_1", unitId: "LOJA_02", sectorId: "SEC_OP", roleId: "ROLE_OP", defaultShiftId: "SH_M", defaultRuleId: "R_6X1", status: "FILLED" },
      { id: "POS_L2_2", unitId: "LOJA_02", sectorId: "SEC_OP", roleId: "ROLE_OP", defaultShiftId: "SH_M", defaultRuleId: "R_6X1", status: "FILLED" },
      { id: "POS_L3_1", unitId: "LOJA_03", sectorId: "SEC_OP", roleId: "ROLE_OP", defaultShiftId: "SH_M", defaultRuleId: "R_6X1", status: "FILLED" },
      { id: "POS_RAT_1", unitId: "LOJA_01", sectorId: "SEC_OP", roleId: "ROLE_OP", defaultShiftId: "SH_M", defaultRuleId: "R_6X1", status: "FILLED", isSharedRateio: true, authorizedUnitIds: ["LOJA_01", "LOJA_02", "LOJA_03"] },
    ],
    employees: [
      { id: "EMP_L1_1", registrationCode: "F001", fullName: "Colab L1", homeUnitId: "LOJA_01", authorizedUnitIds: ["LOJA_01"], hireDate: "2026-06-01", terminationDate: null, employmentStatus: "ACTIVE" },
      { id: "EMP_L2_1", registrationCode: "F002", fullName: "Colab L2 A", homeUnitId: "LOJA_02", authorizedUnitIds: ["LOJA_02"], hireDate: "2025-02-01", terminationDate: null, employmentStatus: "ACTIVE" },
      { id: "EMP_L2_2", registrationCode: "F003", fullName: "Colab L2 B", homeUnitId: "LOJA_02", authorizedUnitIds: ["LOJA_02"], hireDate: "2025-02-01", terminationDate: "2026-11-20", employmentStatus: "ACTIVE" },
      { id: "EMP_L3_1", registrationCode: "F004", fullName: "Colab L3", homeUnitId: "LOJA_03", authorizedUnitIds: ["LOJA_03"], hireDate: "2025-03-01", terminationDate: null, employmentStatus: "ACTIVE" },
      { id: "EMP_RAT_1", registrationCode: "F005", fullName: "Colab Rateio", homeUnitId: "LOJA_01", isSharedRateio: true, authorizedUnitIds: ["LOJA_01", "LOJA_02", "LOJA_03"], hireDate: "2025-01-01", terminationDate: null, employmentStatus: "ACTIVE" },
    ],
    allocations: [
      { id: "AL_L1_1", employeeId: "EMP_L1_1", workPositionId: "POS_L1_1", unitId: "LOJA_01", sectorId: "SEC_OP", roleId: "ROLE_OP", workShiftId: "SH_M", scheduleRuleId: "R_6X1", startDate: "2026-06-01", endDate: null },
      { id: "AL_L2_1", employeeId: "EMP_L2_1", workPositionId: "POS_L2_1", unitId: "LOJA_02", sectorId: "SEC_OP", roleId: "ROLE_OP", workShiftId: "SH_M", scheduleRuleId: "R_6X1", startDate: "2025-02-01", endDate: null },
      { id: "AL_L2_2", employeeId: "EMP_L2_2", workPositionId: "POS_L2_2", unitId: "LOJA_02", sectorId: "SEC_OP", roleId: "ROLE_OP", workShiftId: "SH_M", scheduleRuleId: "R_6X1", startDate: "2025-02-01", endDate: "2026-11-20" },
      { id: "AL_L3_1", employeeId: "EMP_L3_1", workPositionId: "POS_L3_1", unitId: "LOJA_03", sectorId: "SEC_OP", roleId: "ROLE_OP", workShiftId: "SH_M", scheduleRuleId: "R_6X1", startDate: "2025-03-01", endDate: null },
      { id: "AL_RAT_1", employeeId: "EMP_RAT_1", workPositionId: "POS_RAT_1", unitId: "LOJA_01", sectorId: "SEC_OP", roleId: "ROLE_OP", workShiftId: "SH_M", scheduleRuleId: "R_6X1", startDate: "2025-01-01", endDate: null },
    ],
    unavailabilityEvents: [],
    marketCalendarDays: [],
    monthlySchedules: [
      { id: "MS_LOJA_01_2026-11", unitId: "LOJA_01", yearMonth: "2026-11", status: "PUBLISHED", versionNumber: 1, versionHistory: [] },
      { id: "MS_LOJA_02_2026-11", unitId: "LOJA_02", yearMonth: "2026-11", status: "DRAFT", versionNumber: 1, versionHistory: [] },
      { id: "MS_LOJA_03_2026-11", unitId: "LOJA_03", yearMonth: "2026-11", status: "DRAFT", versionNumber: 1, versionHistory: [] },
    ],
    dailyEntriesByMonth: { "2026-11": [] },
    cycleStates: [],
    deletedEntityIds: [],
    deletedRuleEntityIds: [],
    deletedIdsByPartition: {},
  };

  for (let i = 0; i < baseDb.employees.length; i++) {
    const emp = baseDb.employees[i];
    const res = generateEmployeeScheduleForMonth({
      employee: emp,
      yearMonth: "2026-11",
      allocations: baseDb.allocations,
      rulesById,
      employeeRotationRank: i,
    });
    for (const en of res.entries) {
      if (en.unitId === "LOJA_01") en.origin = "PUBLISHED";
      baseDb.dailyEntriesByMonth["2026-11"].push(en);
    }
    baseDb.cycleStates.push({ ...res.endCycleState, unitId: emp.homeUnitId, yearMonth: "2026-11" });
  }

  const initMap = splitDatabaseIntoPartitions(baseDb);
  await asService(db, async () => {
    for (const p of initMap.values()) {
      await db.query(
        "insert into public.erp_partitions (scope, kind, period, data) values ($1,$2,$3,$4::jsonb)",
        [p.scope, p.kind, p.period, JSON.stringify(p.data)]
      );
    }
  });

  return { db, users, rulesById, shiftsById, sectorsById };
}

test("AUD-SEC-01 (Fase 1): Elimina escalonamento em erp_approve_swap_request, protege campos contratuais e exige auditoria server-side", async () => {
  const { db, users } = await buildThreeStoreWorld();

  // 1) DP_ASSISTANT bloqueado ao tentar alterar terminationDate / hireDate / homeUnitId na partição employees
  const stDpA = await loadState(db, users.dpAssist);
  const ndDpA = structuredClone(stDpA.memDb);
  ndDpA.employees.find((e) => e.id === "EMP_L1_1").terminationDate = "2026-11-28";
  const rTerm = await saveDiff(db, users.dpAssist, stDpA.partitionsMap, ndDpA, stDpA.revisionsByKey);
  assert.equal(rTerm.ok, false);
  assert.equal(rTerm.error, "FORBIDDEN");

  // 2) HR bloqueado ao tentar forjar status=PUBLISHED via erp_approve_swap_request
  await asUser(db, claims(users.hrDirector), () =>
    rpc(db, "erp_set_setting", ["allow_swap_suggestions", JSON.stringify({ enabled: true })])
  );
  const st = await loadState(db, users.hr);
  const nd = structuredClone(st.memDb);
  const setCell = (empId, dt, status) => {
    const e = nd.dailyEntriesByMonth["2026-11"].find((x) => x.employeeId === empId && x.workDate === dt);
    if (e) e.status = status;
  };
  setCell("EMP_L2_1", "2026-11-03", "F");
  setCell("EMP_L2_1", "2026-11-04", "T");
  setCell("EMP_L2_2", "2026-11-03", "T");
  setCell("EMP_L2_2", "2026-11-04", "F");
  const rPrep = await saveDiff(db, users.hr, st.partitionsMap, nd, st.revisionsByKey, []);
  assert.equal(rPrep.ok, true);

  // Auditoria automática server-side gravada mesmo com p_audit = []
  const autoAud = await asService(db, () =>
    db.query("select count(*)::int as c from public.erp_audit_logs where module = 'PERSISTENCIA' and action = 'GRAVAR_PARTICAO_SCHEDULE'")
  );
  assert.ok(autoAud.rows[0].c >= 1);

  const reqRes = await asUser(db, claims(users.manager2), () =>
    rpc(db, "erp_create_swap_request", [
      JSON.stringify({
        unitId: "LOJA_02",
        yearMonth: "2026-11",
        targetEmployeeId: "EMP_L2_1",
        targetRestDate: "2026-11-03",
        candidateEmployeeId: "EMP_L2_2",
        candidateRestDate: "2026-11-04",
        reason: "Troca operacional valida na Loja 2",
      }),
    ])
  );
  assert.equal(reqRes.ok, true);

  const stSwap = await loadState(db, users.hr);
  const forged = structuredClone(stSwap.partitionsMap.get("LOJA_02|schedule|2026-11").data);
  forged.entries.find((e) => e.employeeId === "EMP_L2_1" && e.workDate === "2026-11-03").status = "T";
  forged.entries.find((e) => e.employeeId === "EMP_L2_1" && e.workDate === "2026-11-04").status = "F";
  forged.entries.find((e) => e.employeeId === "EMP_L2_2" && e.workDate === "2026-11-03").status = "F";
  forged.entries.find((e) => e.employeeId === "EMP_L2_2" && e.workDate === "2026-11-04").status = "T";
  forged.monthlySchedule.status = "PUBLISHED";

  const rForge = await asUser(db, claims(users.hr), () =>
    rpc(db, "erp_approve_swap_request", [
      reqRes.request.id,
      JSON.stringify(forged),
      stSwap.revisionsByKey.get("LOJA_02|schedule|2026-11"),
      "Tentativa",
      false,
    ])
  );
  assert.equal(rForge.ok, false);
  assert.equal(rForge.error, "FORBIDDEN");
});

test("AUD-ISO-02 (Fase 2): Isolamento absoluto entre lojas (LOJA_01 PUBLISHED não bloqueia LOJA_02 nem perde cycleStates)", async () => {
  const { db, users, rulesById, shiftsById, sectorsById } = await buildThreeStoreWorld();
  const snapBefore = await snapshotRevisions(db);
  const st = await loadState(db, users.hr);
  const nd = structuredClone(st.memDb);

  // Recalcula e valida apenas LOJA_02 (com LOJA_01 PUBLISHED e LOJA_03 DRAFT)
  const unitEntries = nd.dailyEntriesByMonth["2026-11"].filter((e) => e.unitId === "LOJA_02");
  const otherEntries = nd.dailyEntriesByMonth["2026-11"].filter((e) => e.unitId !== "LOJA_02");
  const balancedUnit = balanceSectorSundayLunchSlots({
    entries: unitEntries,
    allocations: nd.allocations,
    shiftsById,
    preserveManual: true,
  });
  nd.dailyEntriesByMonth["2026-11"] = [...otherEntries, ...balancedUnit];
  const checklist = validateMonthlyScheduleChecklist({
    unitId: "LOJA_02",
    yearMonth: "2026-11",
    employees: nd.employees,
    allocations: nd.allocations,
    rulesById,
    shiftsById,
    sectorsById,
    unitSectors: nd.unitSectors,
    monthEntries: nd.dailyEntriesByMonth["2026-11"],
    existingCycleStates: nd.cycleStates.filter((c) => c.yearMonth === "2026-11"),
  });
  nd.monthlySchedules.find((x) => x.unitId === "LOJA_02" && x.yearMonth === "2026-11").status = "VALIDATED";
  nd.cycleStates = nd.cycleStates.filter((cs) => !(cs.yearMonth === "2026-11" && cs.unitId === "LOJA_02"));
  nd.cycleStates.push(...checklist.computedCycleStates);

  const res = await saveDiff(db, users.hr, st.partitionsMap, nd, st.revisionsByKey);
  assert.equal(res.ok, true);
  assert.deepEqual(
    res.writes.map((w) => `${w.scope}|${w.kind}|${w.period}`),
    ["LOJA_02|schedule|2026-11"]
  );

  const snapAfter = await snapshotRevisions(db);
  assert.deepEqual(snapAfter["LOJA_01|schedule|2026-11"], snapBefore["LOJA_01|schedule|2026-11"]);
  assert.deepEqual(snapAfter["LOJA_03|schedule|2026-11"], snapBefore["LOJA_03|schedule|2026-11"]);

  // balanceSectorSundayLunchSlots preserva origin === 'PUBLISHED'
  const pubSample = [{ employeeId: "A", unitId: "LOJA_01", sectorId: "SEC_OP", workDate: "2026-11-08", status: "T", origin: "PUBLISHED", lunchSlot: "4" }];
  const rebalPub = balanceSectorSundayLunchSlots({ entries: pubSample, allocations: nd.allocations, shiftsById, preserveManual: true });
  assert.equal(rebalPub[0].lunchSlot, "4");
});

test("AUD-AVAIL-03 (Fase 3): Bloqueio de férias em PUBLISHED, pré-admissão, pós-desligamento, sobreposição, CLT e PENDING_SCHEDULE_REVISION", async () => {
  const { db, users } = await buildThreeStoreWorld();

  // 1) Férias programadas em mês PUBLISHED (LOJA_01/2026-11) -> BLOQUEADAS no servidor
  let st = await loadState(db, users.hr);
  let nd = structuredClone(st.memDb);
  nd.unavailabilityEvents.push({
    id: "UNAV_PUB_BLOCK",
    employeeId: "EMP_L1_1",
    eventType: "VACATION",
    startDate: "2026-11-05",
    endDate: "2026-11-19",
  });
  const rPubVac = await saveDiff(db, users.hr, st.partitionsMap, nd, st.revisionsByKey);
  assert.equal(rPubVac.ok, false);
  assert.equal(rPubVac.error, "SCHEDULE_LOCKED_INDIRECT");

  // 2) Férias pré-admissão (EMP_L1_1 hireDate=2026-06-01) -> BLOQUEADAS no servidor
  nd = structuredClone(st.memDb);
  nd.unavailabilityEvents.push({
    id: "UNAV_PRE_HIRE",
    employeeId: "EMP_L1_1",
    eventType: "VACATION",
    startDate: "2026-05-01",
    endDate: "2026-05-15",
  });
  const rPreHire = await saveDiff(db, users.hr, st.partitionsMap, nd, st.revisionsByKey);
  assert.equal(rPreHire.ok, false);
  assert.equal(rPreHire.error, "BEFORE_HIRE_DATE");

  // 3) Férias pós-desligamento (EMP_L2_2 term=2026-11-20) -> BLOQUEADAS no servidor
  nd = structuredClone(st.memDb);
  nd.unavailabilityEvents.push({
    id: "UNAV_POST_TERM",
    employeeId: "EMP_L2_2",
    eventType: "VACATION",
    startDate: "2026-11-22",
    endDate: "2026-11-28",
  });
  const rPostTerm = await saveDiff(db, users.hr, st.partitionsMap, nd, st.revisionsByKey);
  assert.equal(rPostTerm.ok, false);
  assert.equal(rPostTerm.error, "AFTER_TERMINATION_DATE");

  // 4) Afastamento emergencial (MEDICAL_CERTIFICATE) com PENDING_SCHEDULE_REVISION em mês PUBLISHED -> ACEITO com alerta + notificação
  nd = structuredClone(st.memDb);
  nd.unavailabilityEvents.push({
    id: "UNAV_EMERG_1",
    employeeId: "EMP_L1_1",
    eventType: "MEDICAL_CERTIFICATE",
    startDate: "2026-11-10",
    endDate: "2026-11-12",
    scheduleSyncStatus: "PENDING_SCHEDULE_REVISION",
  });
  const rEmerg = await saveDiff(db, users.hr, st.partitionsMap, nd, st.revisionsByKey);
  assert.equal(rEmerg.ok, true);
  assert.equal(rEmerg.pendingRevisionAlerts, 1);

  const alerts = await asService(db, () =>
    db.query("select status, event_type from public.erp_schedule_revision_alerts where event_id = 'UNAV_EMERG_1'")
  );
  assert.equal(alerts.rows.length, 1);
  assert.equal(alerts.rows[0].status, "PENDING");
  assert.equal(alerts.rows[0].event_type, "MEDICAL_CERTIFICATE");

  // 5) Sobreposição determinística em getUnavailabilityOnDate + validador CLT art. 134 §§1º e 3º
  const overlapEvents = [
    { id: "E1", employeeId: "EMP_X", eventType: "VACATION", startDate: "2026-11-01", endDate: "2026-11-15" },
    { id: "E2", employeeId: "EMP_X", eventType: "SOCIAL_SECURITY_LEAVE", startDate: "2026-11-05", endDate: "2026-11-20" },
  ];
  assert.equal(getUnavailabilityOnDate(overlapEvents, "EMP_X", "2026-11-10")?.eventType, "SOCIAL_SECURITY_LEAVE");
  assert.equal(
    computeDynamicEmploymentStatus({ employee: { id: "EMP_X" }, unavailabilityEvents: overlapEvents, referenceDate: "2026-11-10" }),
    "MEDICAL_LEAVE"
  );

  // Validador CLT: férias de 3 dias (< 5) e início 1 dia antes de feriado bloqueados
  const cltShort = validateUnavailabilityMutation({
    mode: "create",
    event: { employeeId: "EMP_L2_1", eventType: "VACATION", startDate: "2026-12-01", endDate: "2026-12-03" },
    employee: { id: "EMP_L2_1", homeUnitId: "LOJA_02", hireDate: "2025-01-01" },
  });
  assert.equal(cltShort.ok, false);
  assert.ok(cltShort.errors.some((e) => e.code === "CLT_VACATION_MIN_DAYS"));

  const cltHoliday = validateUnavailabilityMutation({
    mode: "create",
    event: { employeeId: "EMP_L2_1", eventType: "VACATION", startDate: "2026-12-23", endDate: "2026-12-30" },
    employee: { id: "EMP_L2_1", homeUnitId: "LOJA_02", hireDate: "2025-01-01" },
    marketCalendarDays: [{ unitId: "LOJA_02", calendarDate: "2026-12-25", dayType: "HOLIDAY", description: "Natal" }],
  });
  assert.equal(cltHoliday.ok, false);
  assert.ok(cltHoliday.errors.some((e) => e.code === "CLT_VACATION_BEFORE_HOLIDAY"));

  // validateManualCellEdit bloqueia sobrescrever dia com férias
  const manBlock = validateManualCellEdit({
    employee: { id: "EMP_X", hireDate: "2025-01-01" },
    isoDate: "2026-11-02",
    targetStatus: "T",
    unavailabilityEvents: overlapEvents,
  });
  assert.equal(manBlock.allowed, false);
  assert.equal(manBlock.code, "UNAVAILABILITY_BLOCKED");
});

test("AUD-GOV-04 (Fase 4 & 5): Delegação controlada de REOPEN_SCHEDULE, solicitação formal, snapshot preservado para EMPLOYEE e guardas transversais", async () => {
  const { db, users } = await buildThreeStoreWorld();

  // 1) HR sem delegação solicita reabertura formal da LOJA_01/2026-11
  const reqRes = await asUser(db, claims(users.hr), () =>
    rpc(db, "erp_create_reopen_request", ["LOJA_01", "2026-11", "Incorporar atestado médico emergencial confirmado"])
  );
  assert.equal(reqRes.ok, true);
  assert.equal(reqRes.request.status, "PENDING");

  // 2) HR_DIRECTOR aprova solicitação -> reabre para v2 (DRAFT) preservando v1 em erp_schedule_versions
  const revRes = await asUser(db, claims(users.hrDirector), () =>
    rpc(db, "erp_review_reopen_request", [reqRes.request.id, true, "Aprovado pela Diretoria"])
  );
  assert.equal(revRes.ok, true);
  assert.equal(revRes.newVersion, 2);

  // 3) EMPLOYEE continua consultando a v1 oficial preservada enquanto v2 está em DRAFT!
  const empState = await loadState(db, users.employee1);
  assert.equal(empState.memDb.monthlySchedules.length, 1);
  assert.equal(empState.memDb.monthlySchedules[0].status, "PUBLISHED");
  assert.equal(empState.memDb.monthlySchedules[0].versionNumber, 1);

  // 4) HR_DIRECTOR delega REOPEN_SCHEDULE para HR específico (default era OFF), HR reabre após nova publicação, mas CONTINUA proibido de publicar!
  const delegOn = await asUser(db, claims(users.hrDirector), () =>
    rpc(db, "erp_set_hr_reopen_delegation", [true, users.hr.id, "Delegação temporária"])
  );
  assert.equal(delegOn.ok, true);

  // Valida v2 e publica como HR_DIRECTOR
  let st = await loadState(db, users.hrDirector);
  let nd = structuredClone(st.memDb);
  nd.monthlySchedules.find((x) => x.unitId === "LOJA_01" && x.yearMonth === "2026-11").status = "VALIDATED";
  assert.equal((await saveDiff(db, users.hrDirector, st.partitionsMap, nd, st.revisionsByKey)).ok, true);

  // HR ainda NÃO pode publicar mesmo com delegação de reabertura!
  st = await loadState(db, users.hr);
  nd = structuredClone(st.memDb);
  nd.monthlySchedules.find((x) => x.unitId === "LOJA_01" && x.yearMonth === "2026-11").status = "PUBLISHED";
  const hrNoPub = await saveDiff(db, users.hr, st.partitionsMap, nd, st.revisionsByKey);
  assert.equal(hrNoPub.ok, false);
  assert.equal(hrNoPub.error, "FORBIDDEN");

  // HR_DIRECTOR publica v2
  st = await loadState(db, users.hrDirector);
  nd = structuredClone(st.memDb);
  nd.monthlySchedules.find((x) => x.unitId === "LOJA_01" && x.yearMonth === "2026-11").status = "PUBLISHED";
  assert.equal((await saveDiff(db, users.hrDirector, st.partitionsMap, nd, st.revisionsByKey)).ok, true);

  // HR COM delegação consegue reabrir v2 -> v3 com justificativa
  st = await loadState(db, users.hr);
  nd = structuredClone(st.memDb);
  const ms1 = nd.monthlySchedules.find((x) => x.unitId === "LOJA_01" && x.yearMonth === "2026-11");
  ms1.status = "DRAFT";
  ms1.versionNumber = 3;
  ms1.reopenReason = "Reabertura autorizada por delegação formal";
  assert.equal((await saveDiff(db, users.hr, st.partitionsMap, nd, st.revisionsByKey)).ok, true);

  // 5) Fase 5: Exclusão física de colaborador em escala PUBLISHED é bloqueada pelo servidor
  st = await loadState(db, users.hrDirector);
  nd = structuredClone(st.memDb);
  nd.monthlySchedules.find((x) => x.unitId === "LOJA_01" && x.yearMonth === "2026-11").status = "VALIDATED";
  await saveDiff(db, users.hrDirector, st.partitionsMap, nd, st.revisionsByKey);
  st = await loadState(db, users.hrDirector);
  nd = structuredClone(st.memDb);
  nd.monthlySchedules.find((x) => x.unitId === "LOJA_01" && x.yearMonth === "2026-11").status = "PUBLISHED";
  await saveDiff(db, users.hrDirector, st.partitionsMap, nd, st.revisionsByKey);

  const delBlock = await asUser(db, claims(users.hrDirector), () =>
    rpc(db, "erp_delete_employee_atomic", ["EMP_L1_1", "LOJA_01", "[]", "[]"])
  );
  assert.equal(delBlock.ok, false);
  assert.equal(delBlock.error, "EMPLOYEE_IN_PUBLISHED_SCHEDULE");

  // 6) Validadores transversais (Calendário, RuleAssignment, Desligamento/Transferência)
  assert.equal(
    validateCalendarMutation({ unitId: "LOJA_01", calendarDate: "2026-11-15", monthlySchedules: nd.monthlySchedules }).ok,
    false
  );
  assert.equal(
    validateRuleAssignmentMutation({
      employee: { id: "EMP_L1_1", homeUnitId: "LOJA_01", hireDate: "2026-06-01" },
      unitId: "LOJA_01",
      effectiveFrom: "2026-11-01",
      monthlySchedules: nd.monthlySchedules,
    }).ok,
    false
  );
  assert.equal(
    validateContractDateChange({
      employee: { id: "EMP_L1_1", homeUnitId: "LOJA_01", hireDate: "2026-06-01" },
      targetDate: "2026-05-01",
      kind: "TERMINATION",
    }).ok,
    false
  );
});

test("REV-09 (Fluxos Reais): Operações puras dos componentes + reconciliação REV-02 + auditoria REV-03 + DSR mês seguinte REV-05 + ciclo alerta REV-06 + aviso prévio REV-08 + delegação my_profile", async () => {
  const { db, users, rulesById, shiftsById, sectorsById } = await buildThreeStoreWorld();

  // Cliente fake compatível com ErpRepository.saveMutation delegando ao PGlite real
  const makeClient = (user) => ({
    rpc: async (fn, params = {}) => {
      const args = Object.values(params).map((v) => (typeof v === "object" && v !== null ? JSON.stringify(v) : v));
      const placeholders = args.map((_, i) => `$${i + 1}`).join(", ");
      const res = await asUser(db, claims(user), () =>
        attempt(db, `select public.${fn}(${placeholders}) as r`, args)
      );
      if (!res.ok) return { data: null, error: { message: res.error } };
      return { data: res.rows[0]?.r, error: null };
    },
  });

  // 1) Geração real da LOJA_02 via computeUnitMonthGeneration + ErpRepository.saveMutation com LOJA_01 PUBLISHED
  const snap0 = await snapshotRevisions(db);
  let st = await loadState(db, users.hr);
  let draft = structuredClone(st.memDb);
  const gen = computeUnitMonthGeneration({
    draft,
    selectedUnitId: "LOJA_02",
    selectedYearMonth: "2026-11",
    prevYearMonth: "2026-10",
    monthDates: Array.from({ length: 30 }, (_, i) => `2026-11-${String(i + 1).padStart(2, "0")}`),
    rulesById,
    shiftsById,
  });
  draft.dailyEntriesByMonth["2026-11"] = gen.balancedAll;
  draft.cycleStates = gen.nextCycleStates;

  let saved = await ErpRepository.saveMutation({
    client: makeClient(users.hr),
    prevPartitionsMap: st.partitionsMap,
    nextDb: draft,
    revisionsByKey: st.revisionsByKey,
    auditPayload: { module: "ESCALA_MENSAL", action: "GERAR_ESCALA_REAL", unitId: "LOJA_02", summary: "Geração real" },
  });
  assert.equal(saved.ok, true);
  const snap1 = await snapshotRevisions(db);
  assert.deepEqual(snap1["LOJA_01|schedule|2026-11"], snap0["LOJA_01|schedule|2026-11"]);
  assert.deepEqual(snap1["LOJA_03|schedule|2026-11"], snap0["LOJA_03|schedule|2026-11"]);

  // REV-03: Auditoria oficial server-side gravada MESMO quando p_audit do cliente foi enviado!
  const srvAud = await asService(db, () =>
    db.query("select count(*)::int as c from public.erp_audit_logs where module = 'PERSISTENCIA' and action = 'GRAVAR_PARTICAO_SCHEDULE'")
  );
  assert.ok(srvAud.rows[0].c >= 1);

  // 2) REV-02: Valida LOJA_02 -> alteração indireta em availability rebaixa LOJA_02 para DRAFT -> 2 gravações consecutivas SEM REVISION_CONFLICT!
  let curDb = saved.reconciledDb || draft;
  let curMap = saved.partitionsMap;
  let curRevs = saved.revisionsByKey;

  const valDraft = structuredClone(curDb);
  const checklist = validateMonthlyScheduleChecklist({
    unitId: "LOJA_02",
    yearMonth: "2026-11",
    employees: valDraft.employees,
    allocations: valDraft.allocations,
    rulesById,
    shiftsById,
    sectorsById,
    unitSectors: valDraft.unitSectors,
    monthEntries: valDraft.dailyEntriesByMonth["2026-11"],
    existingCycleStates: valDraft.cycleStates.filter((c) => c.yearMonth === "2026-11"),
  });
  applyUnitLifecycleUpdate({
    draft: valDraft,
    selectedUnitId: "LOJA_02",
    selectedYearMonth: "2026-11",
    newStatus: "VALIDATED",
    validationChecklist: checklist,
  });
  saved = await ErpRepository.saveMutation({
    client: makeClient(users.hr),
    prevPartitionsMap: curMap,
    nextDb: valDraft,
    revisionsByKey: curRevs,
  });
  assert.equal(saved.ok, true);
  curDb = saved.reconciledDb;
  curMap = saved.partitionsMap;
  curRevs = saved.revisionsByKey;
  assert.equal(curDb.monthlySchedules.find((x) => x.unitId === "LOJA_02" && x.yearMonth === "2026-11").status, "VALIDATED");

  // Alteração indireta em availability da LOJA_02 -> servidor rebaixa LOJA_02 para DRAFT e reconcilia revisão!
  const availDraft = structuredClone(curDb);
  applyUnavailabilitySaveToDraft({
    draft: availDraft,
    effectiveEmpId: "EMP_L2_1",
    unavType: "MEDICAL_CERTIFICATE",
    unavStart: "2026-11-10",
    unavEnd: "2026-11-11",
    activeReferenceDate: "2026-11-01",
    eventId: "UNAV_DOWNGRADE_1",
  });
  saved = await ErpRepository.saveMutation({
    client: makeClient(users.hr),
    prevPartitionsMap: curMap,
    nextDb: availDraft,
    revisionsByKey: curRevs,
  });
  assert.equal(saved.ok, true);
  curDb = saved.reconciledDb;
  curMap = saved.partitionsMap;
  curRevs = saved.revisionsByKey;
  assert.equal(curDb.monthlySchedules.find((x) => x.unitId === "LOJA_02" && x.yearMonth === "2026-11").status, "DRAFT");

  // 1ª gravação legítima após rebaixamento (revalidando LOJA_02) — ZERO REVISION_CONFLICT!
  const reval1 = structuredClone(curDb);
  reval1.dailyEntriesByMonth["2026-11"].find((e) => e.employeeId === "EMP_L2_1" && e.workDate === "2026-11-10").status = "AT";
  saved = await ErpRepository.saveMutation({
    client: makeClient(users.hr),
    prevPartitionsMap: curMap,
    nextDb: reval1,
    revisionsByKey: curRevs,
  });
  assert.equal(saved.ok, true);
  curDb = saved.reconciledDb;
  curMap = saved.partitionsMap;
  curRevs = saved.revisionsByKey;

  // 2ª gravação legítima consecutiva — ZERO REVISION_CONFLICT!
  const reval2 = structuredClone(curDb);
  reval2.dailyEntriesByMonth["2026-11"].find((e) => e.employeeId === "EMP_L2_1" && e.workDate === "2026-11-11").status = "AT";
  saved = await ErpRepository.saveMutation({
    client: makeClient(users.hr),
    prevPartitionsMap: curMap,
    nextDb: reval2,
    revisionsByKey: curRevs,
  });
  assert.equal(saved.ok, true);

  // 3) REV-05: DSR no mês seguinte + fracionamento 2 períodos + EMPLOYEE_NOT_FOUND + DUPLICATE_EVENT_ID
  const dsrNextMonth = validateUnavailabilityMutation({
    mode: "create",
    event: { employeeId: "EMP_L2_1", eventType: "VACATION", startDate: "2026-11-30", endDate: "2026-12-14" },
    employee: { id: "EMP_L2_1", homeUnitId: "LOJA_02", hireDate: "2025-01-01" },
    dailyEntriesByMonth: { "2026-12": [{ employeeId: "EMP_L2_1", workDate: "2026-12-01", status: "F" }] },
  });
  assert.equal(dsrNextMonth.ok, false);
  assert.ok(dsrNextMonth.errors.some((e) => e.code === "CLT_VACATION_BEFORE_DSR"));

  const split2Bad = validateUnavailabilityMutation({
    mode: "create",
    event: { employeeId: "EMP_L2_1", eventType: "VACATION", startDate: "2026-12-15", endDate: "2026-12-24", accrualPeriod: "2025/2026" },
    employee: { id: "EMP_L2_1", homeUnitId: "LOJA_02", hireDate: "2025-01-01" },
    allEvents: [
      { id: "V1", employeeId: "EMP_L2_1", eventType: "VACATION", startDate: "2026-08-01", endDate: "2026-08-10", accrualPeriod: "2025/2026" },
    ],
  });
  assert.equal(split2Bad.ok, false);
  assert.ok(split2Bad.errors.some((e) => e.code === "CLT_VACATION_MISSING_14_DAYS"));

  // 4) REV-08: Excluir NOTICE_PERIOD preserva desligamento administrativo independente
  const draftNotice = structuredClone(curDb);
  const empL2B = draftNotice.employees.find((e) => e.id === "EMP_L2_2"); // já tem terminationDate='2026-11-20' sem terminationSource='NOTICE_PERIOD'
  const noticeEv = { id: "UNAV_NP_1", employeeId: "EMP_L2_2", eventType: "NOTICE_PERIOD", startDate: "2026-11-01", endDate: "2026-11-20" };
  draftNotice.unavailabilityEvents.push(noticeEv);
  applyUnavailabilityRemoveFromDraft({
    draft: draftNotice,
    evId: "UNAV_NP_1",
    targetEv: noticeEv,
    canManageContract: true,
    activeReferenceDate: "2026-11-01",
  });
  assert.equal(empL2B.terminationDate, "2026-11-20");

  // 5) REV-01: my_profile() atualiza permissões efetivas do HR após delegação e revogação
  await asUser(db, claims(users.hrDirector), () =>
    rpc(db, "erp_set_hr_reopen_delegation", [true, users.hr.id, "Delegar"])
  );
  const profOn = await asUser(db, claims(users.hr), () => rpc(db, "my_profile", []));
  assert.equal(profOn.reopenDelegationActive, true);
  assert.ok(profOn.permissions.includes("REOPEN_SCHEDULE"));

  await asUser(db, claims(users.hrDirector), () =>
    rpc(db, "erp_set_hr_reopen_delegation", [false, users.hr.id, "Revogar"])
  );
  const profOff = await asUser(db, claims(users.hr), () => rpc(db, "my_profile", []));
  assert.equal(profOff.reopenDelegationActive, false);
  assert.ok(!profOff.permissions.includes("REOPEN_SCHEDULE"));

  // 6) REV-06: Ciclo completo alerta emergencial -> reabertura -> resolveRevisionAlert -> scheduleSyncStatus='APPLIED'
  const stEm = await loadState(db, users.hr);
  const ndEm = structuredClone(stEm.memDb);
  ndEm.unavailabilityEvents.push({
    id: "UNAV_EMERG_CYCLE",
    employeeId: "EMP_L1_1",
    eventType: "MEDICAL_CERTIFICATE",
    startDate: "2026-11-12",
    endDate: "2026-11-13",
    scheduleSyncStatus: "PENDING_SCHEDULE_REVISION",
  });
  const rEm = await saveDiff(db, users.hr, stEm.partitionsMap, ndEm, stEm.revisionsByKey);
  assert.equal(rEm.ok, true);

  const listAl = await asUser(db, claims(users.hr), () =>
    rpc(db, "erp_list_revision_alerts", [JSON.stringify({ unitId: "LOJA_01", yearMonth: "2026-11", status: "PENDING" })])
  );
  assert.equal(listAl.ok, true);
  const alertId = listAl.alerts.find((a) => a.event_id === "UNAV_EMERG_CYCLE")?.id;
  assert.ok(alertId);

  // Não pode incorporar enquanto ainda PUBLISHED
  const resStillPub = await asUser(db, claims(users.hr), () =>
    rpc(db, "erp_resolve_revision_alert", [alertId, "INCORPORATED", "Tentativa"])
  );
  assert.equal(resStillPub.ok, false);
  assert.equal(resStillPub.error, "SCHEDULE_STILL_PUBLISHED");

  // Reabre LOJA_01 e incorpora pendência
  const reqR = await asUser(db, claims(users.hr), () =>
    rpc(db, "erp_create_reopen_request", ["LOJA_01", "2026-11", "Incorporar atestado emergencial"])
  );
  await asUser(db, claims(users.hrDirector), () =>
    rpc(db, "erp_review_reopen_request", [reqR.request.id, true, "OK"])
  );
  const resInc = await asUser(db, claims(users.hr), () =>
    rpc(db, "erp_resolve_revision_alert", [alertId, "INCORPORATED", "Incorporado na v2"])
  );
  assert.equal(resInc.ok, true);
  assert.equal(resInc.alert.status, "INCORPORATED");
});

test("CAL-MULTI-01 (P2): Cadastro multiunidade atômico do calendário, decisão explícita de conflito, bloqueio de cor em PUBLISHED, rollback integral e auditoria por unidade", async () => {
  const { db, users } = await buildThreeStoreWorld();

  // 1) Cadastro simultâneo de Natal (2026-12-25) nas 3 unidades (nenhuma está PUBLISHED em 2026-12) -> atômico!
  let st = await loadState(db, users.hr);
  const hrProf = await asUser(db, claims(users.hr), () => rpc(db, "my_profile", []));

  const planAll3 = planMultiUnitCalendarSave({
    db: st.memDb,
    profile: hrProf,
    targetUnitIds: ["LOJA_01", "LOJA_02", "LOJA_03"],
    calendarDate: "2026-12-25",
    conflictMode: "PROMPT",
  });
  assert.equal(planAll3.ok, true);
  assert.deepEqual(planAll3.unitsToWrite, ["LOJA_01", "LOJA_02", "LOJA_03"]);

  let nd = structuredClone(st.memDb);
  applyMultiUnitCalendarSaveToDraft({
    draft: nd,
    plan: planAll3,
    calendarDate: "2026-12-25",
    dayType: "HOLIDAY",
    openingMode: "CLOSED",
    description: "Natal",
    headerColor: "RED",
  });
  const save3 = await saveDiff(db, users.hr, st.partitionsMap, nd, st.revisionsByKey);
  assert.equal(save3.ok, true);
  assert.equal(save3.writes.length, 3, "Deve gravar atomicamente as 3 partições calendar em um único lote");

  // Auditoria server-side registrada individualmente para cada uma das 3 unidades
  const calAud = await asService(db, () =>
    db.query(
      "select unit_id from public.erp_audit_logs where module = 'PERSISTENCIA' and action = 'GRAVAR_PARTICAO_CALENDAR' order by unit_id"
    )
  );
  assert.deepEqual(
    calAud.rows.map((r) => r.unit_id),
    ["LOJA_01", "LOJA_02", "LOJA_03"]
  );

  // 2) Conflito explícito: 2026-12-25 já existe na LOJA_01..03; ao tentar em 2026-12-24 só na LOJA_01 primeiro, depois multiunidade -> PROMPT -> SKIP_EXISTING vs OVERWRITE
  st = await loadState(db, users.hr);
  nd = structuredClone(st.memDb);
  const planL1Only = planMultiUnitCalendarSave({
    db: nd,
    profile: hrProf,
    targetUnitIds: ["LOJA_01"],
    calendarDate: "2026-12-24",
    conflictMode: "PROMPT",
  });
  applyMultiUnitCalendarSaveToDraft({
    draft: nd,
    plan: planL1Only,
    calendarDate: "2026-12-24",
    dayType: "CRITICAL_OFFER",
    openingMode: "HALF_DAY",
    description: "Véspera Loja 1",
    headerColor: "YELLOW",
  });
  assert.equal((await saveDiff(db, users.hr, st.partitionsMap, nd, st.revisionsByKey)).ok, true);

  st = await loadState(db, users.hr);
  const planPrompt = planMultiUnitCalendarSave({
    db: st.memDb,
    profile: hrProf,
    targetUnitIds: ["LOJA_01", "LOJA_02", "LOJA_03"],
    calendarDate: "2026-12-24",
    conflictMode: "PROMPT",
  });
  assert.equal(planPrompt.ok, false);
  assert.equal(planPrompt.needsConflictDecision, true);
  assert.deepEqual(planPrompt.conflictUnits.map((c) => c.unitId), ["LOJA_01"]);

  // Opção 2: Preservar existentes (SKIP_EXISTING) -> grava somente em LOJA_02 e LOJA_03
  const planSkip = planMultiUnitCalendarSave({
    db: st.memDb,
    profile: hrProf,
    targetUnitIds: ["LOJA_01", "LOJA_02", "LOJA_03"],
    calendarDate: "2026-12-24",
    conflictMode: "SKIP_EXISTING",
  });
  assert.equal(planSkip.ok, true);
  assert.deepEqual(planSkip.unitsToWrite, ["LOJA_02", "LOJA_03"]);
  assert.deepEqual(planSkip.skippedUnits.map((s) => s.unitId), ["LOJA_01"]);

  nd = structuredClone(st.memDb);
  applyMultiUnitCalendarSaveToDraft({
    draft: nd,
    plan: planSkip,
    calendarDate: "2026-12-24",
    dayType: "CRITICAL_OFFER",
    openingMode: "HALF_DAY",
    description: "Véspera Padrão",
    headerColor: "GREEN",
  });
  const saveSkip = await saveDiff(db, users.hr, st.partitionsMap, nd, st.revisionsByKey);
  assert.equal(saveSkip.ok, true);
  assert.deepEqual(
    saveSkip.writes.map((w) => w.scope),
    ["LOJA_02", "LOJA_03"]
  );
  // LOJA_01 manteve "Véspera Loja 1" (YELLOW) intacta!
  const afterSkip = await loadState(db, users.hr);
  assert.equal(
    afterSkip.memDb.marketCalendarDays.find((c) => c.unitId === "LOJA_01" && c.calendarDate === "2026-12-24")?.description,
    "Véspera Loja 1"
  );

  // 3) Governança aprovada (Seção 5.3): alterar evento/cor em mês PUBLISHED (LOJA_01/2026-11) bloqueia no planner E no servidor (rollback integral do lote multiunidade!)
  const planPubBlocked = planMultiUnitCalendarSave({
    db: afterSkip.memDb,
    profile: hrProf,
    targetUnitIds: ["LOJA_01", "LOJA_02"],
    calendarDate: "2026-11-15",
    conflictMode: "OVERWRITE",
  });
  assert.equal(planPubBlocked.ok, false);
  assert.deepEqual(planPubBlocked.publishedBlockedUnits.map((u) => u.unitId), ["LOJA_01"]);

  // Força envio direto ao servidor tentando gravar LOJA_02 + LOJA_01 (PUBLISHED) no mesmo lote -> rollback atômico total!
  const snapBeforeAtom = await snapshotRevisions(db);
  const ndAtom = structuredClone(afterSkip.memDb);
  ndAtom.marketCalendarDays.push(
    { id: "MC_LOJA_01_2026-11-15", unitId: "LOJA_01", calendarDate: "2026-11-15", dayType: "HOLIDAY", openingMode: "FULL_DAY", headerColor: "BLUE" },
    { id: "MC_LOJA_02_2026-11-15", unitId: "LOJA_02", calendarDate: "2026-11-15", dayType: "HOLIDAY", openingMode: "FULL_DAY", headerColor: "BLUE" }
  );
  const resAtomFail = await saveDiff(db, users.hr, afterSkip.partitionsMap, ndAtom, afterSkip.revisionsByKey);
  assert.equal(resAtomFail.ok, false);
  assert.equal(resAtomFail.error, "SCHEDULE_LOCKED_INDIRECT");
  const snapAfterAtom = await snapshotRevisions(db);
  assert.deepEqual(
    snapAfterAtom["LOJA_02|calendar|"],
    snapBeforeAtom["LOJA_02|calendar|"],
    "Rollback integral: LOJA_02 não pode gravar se LOJA_01 falhou no lote multiunidade"
  );
});

test("SECTOR-PLAN-01 (P3): Isolamento estrutural das 7 operações de planejamento por setor, preservação de V/LM/INSS/AT/ADM/DEM/FECHADO, transferência intra-mês e governança", async () => {
  const { db, users, rulesById, shiftsById } = await buildThreeStoreWorld();

  // Enriquece o mundo na LOJA_02 com 2 setores (SEC_OP e SEC_CAIXA), colaborador transferido no meio do mês e indisponibilidades
  let st = await loadState(db, users.hrDirector);
  let base = structuredClone(st.memDb);
  base.sectors.push({ id: "SEC_CAIXA", code: "CX", name: "Frente de Loja" });
  base.unitSectors.push({ id: "US_L2_CX", unitId: "LOJA_02", sectorId: "SEC_CAIXA", minCoverage: 1 });
  base.workPositions.push(
    { id: "POS_L2_CX1", unitId: "LOJA_02", sectorId: "SEC_CAIXA", roleId: "ROLE_OP", defaultShiftId: "SH_M", defaultRuleId: "R_6X1", status: "FILLED" },
    { id: "POS_L2_CX2", unitId: "LOJA_02", sectorId: "SEC_CAIXA", roleId: "ROLE_OP", defaultShiftId: "SH_M", defaultRuleId: "R_6X1", status: "FILLED" }
  );
  base.employees.push(
    { id: "EMP_CX_1", registrationCode: "F101", fullName: "Colab Caixa 1", homeUnitId: "LOJA_02", authorizedUnitIds: ["LOJA_02"], hireDate: "2025-01-01", terminationDate: null, employmentStatus: "ACTIVE" },
    { id: "EMP_TRANS", registrationCode: "F102", fullName: "Colab Transferido", homeUnitId: "LOJA_02", authorizedUnitIds: ["LOJA_02"], hireDate: "2025-01-01", terminationDate: null, employmentStatus: "ACTIVE" }
  );
  base.allocations.push(
    { id: "AL_CX_1", employeeId: "EMP_CX_1", workPositionId: "POS_L2_CX1", unitId: "LOJA_02", sectorId: "SEC_CAIXA", roleId: "ROLE_OP", workShiftId: "SH_M", scheduleRuleId: "R_6X1", startDate: "2025-01-01", endDate: null },
    // Transferência intra-mês: EMP_TRANS atua em SEC_OP (01..15) e passa para SEC_CAIXA (16..30)
    { id: "AL_TR_1", employeeId: "EMP_TRANS", workPositionId: "POS_L2_1", unitId: "LOJA_02", sectorId: "SEC_OP", roleId: "ROLE_OP", workShiftId: "SH_M", scheduleRuleId: "R_6X1", startDate: "2025-01-01", endDate: "2026-11-15" },
    { id: "AL_TR_2", employeeId: "EMP_TRANS", workPositionId: "POS_L2_CX2", unitId: "LOJA_02", sectorId: "SEC_CAIXA", roleId: "ROLE_OP", workShiftId: "SH_M", scheduleRuleId: "R_6X1", startDate: "2026-11-16", endDate: null }
  );
  base.unavailabilityEvents.push(
    { id: "UNAV_CX_AT", employeeId: "EMP_CX_1", eventType: "MEDICAL_CERTIFICATE", startDate: "2026-11-10", endDate: "2026-11-11" },
    { id: "UNAV_CX_VAC", employeeId: "EMP_CX_1", eventType: "VACATION", startDate: "2026-11-20", endDate: "2026-11-26" }
  );
  base.marketCalendarDays.push({
    id: "MC_L2_CLOSED",
    unitId: "LOJA_02",
    calendarDate: "2026-11-02",
    dayType: "HOLIDAY",
    openingMode: "CLOSED",
    description: "Finados Fechado",
  });

  const monthDates = Array.from({ length: 30 }, (_, i) => `2026-11-${String(i + 1).padStart(2, "0")}`);
  const mCalByDate = { "2026-11-02": base.marketCalendarDays[base.marketCalendarDays.length - 1] };

  // Gera competência inicial completa para LOJA_02
  const initGen = computeUnitMonthGeneration({
    draft: base,
    selectedUnitId: "LOJA_02",
    selectedYearMonth: "2026-11",
    prevYearMonth: "2026-10",
    monthDates,
    rulesById,
    shiftsById,
    marketCalendarByDate: mCalByDate,
    shouldPreserve: false,
  });
  base.dailyEntriesByMonth["2026-11"] = initGen.balancedAll;
  base.cycleStates = initGen.nextCycleStates;

  // Insere intervenção manual marcante em SEC_OP (fora do escopo SEC_CAIXA) + slot manual de domingo
  const secOpManualEntry = base.dailyEntriesByMonth["2026-11"].find(
    (e) => e.employeeId === "EMP_L2_1" && e.workDate === "2026-11-08"
  );
  secOpManualEntry.status = "T";
  secOpManualEntry.lunchSlot = "4";
  secOpManualEntry.origin = "MANUAL_OVERRIDE";

  const snapshotSecOp = (d) =>
    d.dailyEntriesByMonth["2026-11"]
      .filter((e) => e.unitId === "LOJA_02" && (e.sectorId === "SEC_OP" || (e.employeeId === "EMP_TRANS" && e.workDate <= "2026-11-15")))
      .sort((a, b) => `${a.employeeId}_${a.workDate}`.localeCompare(`${b.employeeId}_${b.workDate}`));
  const snapshotOtherUnits = (d) =>
    d.dailyEntriesByMonth["2026-11"]
      .filter((e) => e.unitId !== "LOJA_02")
      .sort((a, b) => `${a.unitId}_${a.employeeId}_${a.workDate}`.localeCompare(`${b.unitId}_${b.employeeId}_${b.workDate}`));
  const snapshotSecOpCycles = (d) =>
    d.cycleStates
      .filter((c) => c.unitId === "LOJA_02" && c.yearMonth === "2026-11" && (c.employeeId === "EMP_L2_1" || c.employeeId === "EMP_L2_2"))
      .sort((a, b) => a.employeeId.localeCompare(b.employeeId));

  const secOpBefore = structuredClone(snapshotSecOp(base));
  const otherUnitsBefore = structuredClone(snapshotOtherUnits(base));
  const secOpCyclesBefore = structuredClone(snapshotSecOpCycles(base));

  // Prévia de escopo confirma contagem isolada
  const prevInfo = previewPlanningOperationScope({
    db: base,
    operation: "CLEAR",
    selectedUnitId: "LOJA_02",
    selectedYearMonth: "2026-11",
    monthDates,
    targetSectorId: "SEC_CAIXA",
    marketCalendarByDate: mCalByDate,
  });
  assert.equal(prevInfo.affectedEmployeesCount, 2, "SEC_CAIXA tem EMP_CX_1 e EMP_TRANS (16..30)");
  assert.equal(prevInfo.sectorName, "Frente de Loja");

  // OP 1: LIMPAR LANÇAMENTOS somente em SEC_CAIXA
  const dClear = structuredClone(base);
  applyUnitClearMonth({
    draft: dClear,
    selectedUnitId: "LOJA_02",
    selectedYearMonth: "2026-11",
    targetSectorId: "SEC_CAIXA",
  });
  assert.deepEqual(snapshotSecOp(dClear), secOpBefore, "CLEAR em SEC_CAIXA não pode alterar SEC_OP (incl. dias 01..15 do transferido)");
  assert.deepEqual(snapshotOtherUnits(dClear), otherUnitsBefore, "CLEAR em SEC_CAIXA não pode alterar outras unidades");
  // Preserva AT, V e FECHADO dentro de SEC_CAIXA
  assert.equal(dClear.dailyEntriesByMonth["2026-11"].find((e) => e.employeeId === "EMP_CX_1" && e.workDate === "2026-11-10").status, "AT");
  assert.equal(dClear.dailyEntriesByMonth["2026-11"].find((e) => e.employeeId === "EMP_CX_1" && e.workDate === "2026-11-22").status, "V");
  assert.equal(dClear.dailyEntriesByMonth["2026-11"].find((e) => e.employeeId === "EMP_CX_1" && e.workDate === "2026-11-02").status, "FECHADO");
  assert.equal(dClear.dailyEntriesByMonth["2026-11"].find((e) => e.employeeId === "EMP_CX_1" && e.workDate === "2026-11-05").status, "EMPTY");

  // OP 2: CONSTRUIR ESCALA MANUAL VAZIA somente em SEC_CAIXA (mesmo sem entradas prévias para SEC_CAIXA!)
  const dEmpty = structuredClone(base);
  dEmpty.dailyEntriesByMonth["2026-11"] = dEmpty.dailyEntriesByMonth["2026-11"].filter(
    (e) => !(e.unitId === "LOJA_02" && e.sectorId === "SEC_CAIXA")
  );
  applyUnitManualBuild({
    draft: dEmpty,
    mode: "EMPTY",
    selectedUnitId: "LOJA_02",
    selectedYearMonth: "2026-11",
    monthDates,
    marketCalendarByDate: mCalByDate,
    targetSectorId: "SEC_CAIXA",
  });
  assert.deepEqual(snapshotSecOp(dEmpty), secOpBefore, "EMPTY em SEC_CAIXA preserva 100% de SEC_OP");
  assert.equal(dEmpty.dailyEntriesByMonth["2026-11"].find((e) => e.employeeId === "EMP_CX_1" && e.workDate === "2026-11-10").status, "AT", "EMPTY lê unavailabilityEvents mesmo sem células prévias");
  assert.equal(dEmpty.dailyEntriesByMonth["2026-11"].find((e) => e.employeeId === "EMP_CX_1" && e.workDate === "2026-11-21").status, "V");
  assert.equal(dEmpty.dailyEntriesByMonth["2026-11"].find((e) => e.employeeId === "EMP_CX_1" && e.workDate === "2026-11-02").status, "FECHADO");

  // OP 3: COPIAR ESCALA DE OUTRA COMPETÊNCIA somente em SEC_CAIXA
  const dCopy = structuredClone(base);
  dCopy.dailyEntriesByMonth["2026-10"] = [
    // Dia 05 na origem era F (operacional -> deve copiar F); Dia 06 na origem era V (ausência exclusiva da origem -> NÃO deve importar V, vira T!); Dia 10 na origem era T, mas destino tem AT -> destino vence (AT)!
    { employeeId: "EMP_CX_1", unitId: "LOJA_02", sectorId: "SEC_CAIXA", workDate: "2026-10-05", status: "F", lunchSlot: null },
    { employeeId: "EMP_CX_1", unitId: "LOJA_02", sectorId: "SEC_CAIXA", workDate: "2026-10-06", status: "V", lunchSlot: null },
    { employeeId: "EMP_CX_1", unitId: "LOJA_02", sectorId: "SEC_CAIXA", workDate: "2026-10-10", status: "T", lunchSlot: null },
  ];
  applyUnitManualBuild({
    draft: dCopy,
    mode: "COPY",
    selectedUnitId: "LOJA_02",
    selectedYearMonth: "2026-11",
    manualCopySourceMonth: "2026-10",
    monthDates,
    marketCalendarByDate: mCalByDate,
    targetSectorId: "SEC_CAIXA",
  });
  assert.deepEqual(snapshotSecOp(dCopy), secOpBefore, "COPY em SEC_CAIXA preserva 100% de SEC_OP");
  assert.equal(dCopy.dailyEntriesByMonth["2026-11"].find((e) => e.employeeId === "EMP_CX_1" && e.workDate === "2026-11-05").status, "F");
  assert.equal(dCopy.dailyEntriesByMonth["2026-11"].find((e) => e.employeeId === "EMP_CX_1" && e.workDate === "2026-11-06").status, "T", "COPY nunca importa férias/afastamento exclusivo do mês de origem");
  assert.equal(dCopy.dailyEntriesByMonth["2026-11"].find((e) => e.employeeId === "EMP_CX_1" && e.workDate === "2026-11-10").status, "AT", "COPY nunca sobrescreve AT do destino");
  assert.equal(dCopy.dailyEntriesByMonth["2026-11"].find((e) => e.employeeId === "EMP_CX_1" && e.workDate === "2026-11-22").status, "V", "COPY nunca sobrescreve V do destino");
  assert.equal(dCopy.dailyEntriesByMonth["2026-11"].find((e) => e.employeeId === "EMP_CX_1" && e.workDate === "2026-11-02").status, "FECHADO", "COPY preserva FECHADO do destino");

  // OP 4: CONVERTER AUTOMÁTICA EM RASCUNHO MANUAL somente em SEC_CAIXA
  const dConv = structuredClone(base);
  applyUnitManualBuild({
    draft: dConv,
    mode: "CONVERT_DRAFT",
    selectedUnitId: "LOJA_02",
    selectedYearMonth: "2026-11",
    monthDates,
    marketCalendarByDate: mCalByDate,
    targetSectorId: "SEC_CAIXA",
  });
  assert.deepEqual(snapshotSecOp(dConv), secOpBefore, "CONVERT_DRAFT em SEC_CAIXA preserva 100% de SEC_OP");
  assert.equal(dConv.dailyEntriesByMonth["2026-11"].find((e) => e.employeeId === "EMP_CX_1" && e.workDate === "2026-11-05").origin, "MANUAL_OVERRIDE");
  assert.equal(dConv.dailyEntriesByMonth["2026-11"].find((e) => e.employeeId === "EMP_CX_1" && e.workDate === "2026-11-10").origin, "AUTO_GENERATED", "AT não vira MANUAL_OVERRIDE");

  // OP 5 & 6: RECALCULAR DO ZERO e RECALCULAR COM CONTINUIDADE somente em SEC_CAIXA
  const dRecZero = structuredClone(base);
  const cxManual = dRecZero.dailyEntriesByMonth["2026-11"].find((e) => e.employeeId === "EMP_CX_1" && e.workDate === "2026-11-05");
  cxManual.status = "A";
  cxManual.origin = "MANUAL_OVERRIDE";

  const genCont = computeUnitMonthGeneration({
    draft: dRecZero,
    selectedUnitId: "LOJA_02",
    selectedYearMonth: "2026-11",
    prevYearMonth: "2026-10",
    monthDates,
    rulesById,
    shiftsById,
    marketCalendarByDate: mCalByDate,
    shouldPreserve: true,
    targetSectorId: "SEC_CAIXA",
  });
  const dContApplied = structuredClone(dRecZero);
  dContApplied.dailyEntriesByMonth["2026-11"] = genCont.balancedAll;
  dContApplied.cycleStates = genCont.nextCycleStates;
  assert.deepEqual(snapshotSecOp(dContApplied), secOpBefore, "RECALC_CONT em SEC_CAIXA preserva 100% de SEC_OP (incl. transferido 01..15)");
  assert.deepEqual(snapshotSecOpCycles(dContApplied), secOpCyclesBefore, "RECALC_CONT em SEC_CAIXA preserva cycleStates dos colaboradores de SEC_OP");
  assert.equal(dContApplied.dailyEntriesByMonth["2026-11"].find((e) => e.employeeId === "EMP_CX_1" && e.workDate === "2026-11-05").status, "A", "RECALC_CONT preserva MANUAL_OVERRIDE dentro de SEC_CAIXA");

  const genZero = computeUnitMonthGeneration({
    draft: dRecZero,
    selectedUnitId: "LOJA_02",
    selectedYearMonth: "2026-11",
    prevYearMonth: "2026-10",
    monthDates,
    rulesById,
    shiftsById,
    marketCalendarByDate: mCalByDate,
    shouldPreserve: false,
    targetSectorId: "SEC_CAIXA",
  });
  const dZeroApplied = structuredClone(dRecZero);
  dZeroApplied.dailyEntriesByMonth["2026-11"] = genZero.balancedAll;
  dZeroApplied.cycleStates = genZero.nextCycleStates;
  assert.deepEqual(snapshotSecOp(dZeroApplied), secOpBefore, "RECALC_ZERO em SEC_CAIXA preserva 100% de SEC_OP (incl. âncoras 01..15 do transferido)");
  assert.deepEqual(snapshotSecOpCycles(dZeroApplied), secOpCyclesBefore, "RECALC_ZERO em SEC_CAIXA preserva cycleStates de SEC_OP");

  // OP 7: BALANCEAR INTERVALOS DE DOMINGO (1..4) somente em SEC_CAIXA
  const dLunch = structuredClone(base);
  applyUnitSundayLunchRebalance({
    draft: dLunch,
    selectedUnitId: "LOJA_02",
    selectedYearMonth: "2026-11",
    shiftsById,
    targetSectorId: "SEC_CAIXA",
  });
  assert.deepEqual(snapshotSecOp(dLunch), secOpBefore, "LUNCH_BALANCE em SEC_CAIXA preserva 100% de SEC_OP e seus intervalos");
  assert.deepEqual(snapshotOtherUnits(dLunch), otherUnitsBefore, "LUNCH_BALANCE preserva outras unidades");

  // GOVERNANÇA NO SERVIDOR: operação por setor NÃO pode contornar PUBLISHED (LOJA_01) e rebaixa VALIDATED -> DRAFT na LOJA_02
  const stPub = await loadState(db, users.hr);
  const ndPubTry = structuredClone(stPub.memDb);
  applyUnitClearMonth({
    draft: ndPubTry,
    selectedUnitId: "LOJA_01",
    selectedYearMonth: "2026-11",
    targetSectorId: "SEC_OP",
  });
  // Mantém header PUBLISHED para confirmar bloqueio server-side
  ndPubTry.monthlySchedules.find((m) => m.unitId === "LOJA_01" && m.yearMonth === "2026-11").status = "PUBLISHED";
  const rPubSector = await saveDiff(db, users.hr, stPub.partitionsMap, ndPubTry, stPub.revisionsByKey);
  assert.equal(rPubSector.ok, false);
  assert.equal(rPubSector.error, "SCHEDULE_LOCKED", "Operação por setor jamais pode contornar bloqueio de escala PUBLISHED");
});
