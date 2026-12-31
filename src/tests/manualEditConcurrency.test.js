// =============================================================================
// SUÍTE DE CONCORRÊNCIA, EDIÇÃO MANUAL, RECONCILIAÇÃO (REV-02) E RATEIO (P4)
// Reproduz formalmente a condição de corrida legada e comprova a correção sem
// reversão visual, sem perda silenciosa e com ownership íntegro em postos rateados.
// =============================================================================

import test from "node:test";
import assert from "node:assert/strict";

import { createMutationQueueController } from "../services/mutationQueueController.js";
import { ErpRepository } from "../services/erpRepository.js";
import {
  splitDatabaseIntoPartitions,
  assembleDatabaseFromPartitions,
  partitionKey,
} from "../services/partitionCodec.js";
import {
  resolveCellOwningUnitId,
  applyCellEditsBatchToDraft,
  reconcileEditSessionConflicts,
} from "../domain/scheduleOperations.js";

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildTestDb() {
  const days = ["2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05", "2026-11-06", "2026-11-07"];
  return {
    schemaRevision: 1,
    companies: [{ id: "COMP_1", name: "União" }],
    units: [
      { id: "LOJA_01", name: "Loja 01", active: true },
      { id: "LOJA_02", name: "Loja 02", active: true },
    ],
    sectors: [{ id: "SEC_CAIXA", name: "Frente de Caixa", active: true }],
    functionalCategories: [],
    roles: [{ id: "ROLE_OP", name: "Operador" }],
    workShifts: [{ id: "SH_1", name: "Manhã", startTime: "07:00", endTime: "15:20" }],
    scheduleRules: [
      {
        id: "RULE_5X1",
        name: "5x1",
        code: "5X1",
        type: "CYCLIC_WORK_REST",
        workDays: 5,
        restDays: 1,
      },
    ],
    unitSectors: [
      { id: "US_1", unitId: "LOJA_01", sectorId: "SEC_CAIXA", active: true },
      { id: "US_2", unitId: "LOJA_02", sectorId: "SEC_CAIXA", active: true },
    ],
    workPositions: [
      {
        id: "POS_L1",
        unitId: "LOJA_01",
        sectorId: "SEC_CAIXA",
        shiftId: "SH_1",
        defaultRuleId: "RULE_5X1",
        status: "OCCUPIED",
      },
      {
        id: "POS_RATEIO",
        unitId: "LOJA_01",
        sectorId: "SEC_CAIXA",
        shiftId: "SH_1",
        defaultRuleId: "RULE_5X1",
        status: "OCCUPIED",
        isSharedRateio: true,
        authorizedUnitIds: ["LOJA_01", "LOJA_02"],
      },
    ],
    employees: [
      {
        id: "EMP_1",
        fullName: "Colaborador Um",
        homeUnitId: "LOJA_01",
        hireDate: "2024-01-01",
        active: true,
      },
      {
        id: "EMP_RATEIO",
        fullName: "Colaborador Rateado",
        homeUnitId: "LOJA_01",
        authorizedUnitIds: ["LOJA_01", "LOJA_02"],
        hireDate: "2024-01-01",
        active: true,
      },
    ],
    allocations: [
      {
        id: "AL_1",
        employeeId: "EMP_1",
        workPositionId: "POS_L1",
        unitId: "LOJA_01",
        sectorId: "SEC_CAIXA",
        startDate: "2024-01-01",
        endDate: null,
      },
      {
        id: "AL_R",
        employeeId: "EMP_RATEIO",
        workPositionId: "POS_RATEIO",
        unitId: "LOJA_01",
        sectorId: "SEC_CAIXA",
        startDate: "2024-01-01",
        endDate: null,
      },
    ],
    unavailabilityEvents: [],
    marketCalendarDays: [],
    ruleAssignments: [],
    monthlySchedules: [
      {
        id: "MS_LOJA_01_2026-11",
        unitId: "LOJA_01",
        yearMonth: "2026-11",
        status: "VALIDATED",
        validatedEntriesHash: "hash_inicial_validado",
        versionNumber: 1,
        versionHistory: [],
      },
      {
        id: "MS_LOJA_02_2026-11",
        unitId: "LOJA_02",
        yearMonth: "2026-11",
        status: "DRAFT",
        versionNumber: 1,
        versionHistory: [],
      },
    ],
    dailyEntriesByMonth: {
      "2026-11": [
        ...days.map((d) => ({
          employeeId: "EMP_1",
          workPositionId: "POS_L1",
          unitId: "LOJA_01",
          sectorId: "SEC_CAIXA",
          workDate: d,
          status: "T",
          origin: "AUTO_GENERATED",
          lunchSlot: null,
          ruleId: "RULE_5X1",
        })),
        ...days.map((d) => ({
          employeeId: "EMP_RATEIO",
          workPositionId: "POS_RATEIO",
          unitId: "LOJA_01",
          sectorId: "SEC_CAIXA",
          workDate: d,
          status: "T",
          origin: "AUTO_GENERATED",
          lunchSlot: null,
          ruleId: "RULE_5X1",
        })),
      ],
    },
    cycleStates: [],
    deletedEntityIds: [],
    deletedRuleEntityIds: [],
    deletedIdsByPartition: {},
  };
}

/**
 * Simulador fiel da RPC `erp_save_batch` (incluindo retorno obrigatório de
 * `updatedPartitions` para partições `schedule`, rebaixamento `VALIDATED -> DRAFT`,
 * latência configurável por chamada, conflito de revisão e injeção de falhas).
 */
function createMockBatchServer(initialDb, options = {}) {
  const partitions = splitDatabaseIntoPartitions(initialDb);
  const store = new Map();
  for (const [k, p] of partitions.entries()) {
    store.set(k, { ...structuredClone(p), revision: 1 });
  }

  let callCount = 0;
  const callLog = [];

  const client = {
    async rpc(fnName, params) {
      assert.equal(fnName, "erp_save_batch");
      callCount += 1;
      const seq = callCount;
      const latencyMs =
        typeof options.getLatencyMs === "function"
          ? options.getLatencyMs(seq, params)
          : (options.latencyMs ?? 20);

      if (latencyMs > 0) await delay(latencyMs);

      if (typeof options.beforeApply === "function") {
        const injected = options.beforeApply(seq, params, store);
        if (injected?.throwError) {
          return { data: null, error: { message: injected.throwError } };
        }
        if (injected?.rejectPayload) {
          return { data: injected.rejectPayload, error: null };
        }
      }

      const writes = params.p_writes || [];
      const conflicts = [];
      for (const w of writes) {
        const k = partitionKey(w.scope, w.kind, w.period || "");
        const existing = store.get(k);
        const curRev = existing ? existing.revision : 0;
        if (w.expected_revision !== null && w.expected_revision !== undefined && Number(w.expected_revision) !== curRev) {
          conflicts.push({ scope: w.scope, kind: w.kind, period: w.period || "", expected: w.expected_revision, current: curRev });
        }
      }
      if (conflicts.length > 0) {
        return { data: { ok: false, error: "REVISION_CONFLICT", conflicts }, error: null };
      }

      const revisions = [];
      const updatedPartitions = [];
      for (const w of writes) {
        const k = partitionKey(w.scope, w.kind, w.period || "");
        const existing = store.get(k);
        const nextRev = (existing ? existing.revision : 0) + 1;
        const dataCopy = structuredClone(w.data);

        // Emula comportamento real do servidor (20261217000500:1110-1135):
        // rebaixa VALIDATED -> DRAFT quando há alteração nos lançamentos e sempre devolve schedule em updatedPartitions
        if (w.kind === "schedule") {
          if (dataCopy.monthlySchedule?.status === "VALIDATED") {
            dataCopy.monthlySchedule.status = "DRAFT";
            delete dataCopy.monthlySchedule.validatedEntriesHash;
          }
          updatedPartitions.push({
            scope: w.scope,
            kind: w.kind,
            period: w.period || "",
            data: structuredClone(dataCopy),
            revision: nextRev,
          });
        }

        store.set(k, {
          scope: w.scope,
          kind: w.kind,
          period: w.period || "",
          data: dataCopy,
          revision: nextRev,
        });
        revisions.push({
          scope: w.scope,
          kind: w.kind,
          period: w.period || "",
          revision: nextRev,
        });
      }

      callLog.push({ seq, writesCount: writes.length, revisions });
      return {
        data: {
          ok: true,
          revisions,
          updatedPartitions,
          pendingRevisionAlerts: 0,
        },
        error: null,
      };
    },
  };

  const getServerDb = () => {
    const rows = Array.from(store.values()).map((r) => structuredClone(r));
    return assembleDatabaseFromPartitions(rows);
  };

  return { client, store, callLog, getServerDb };
}

function setCellStatus(draft, empId, isoDate, status) {
  const list = draft.dailyEntriesByMonth["2026-11"];
  const idx = list.findIndex((e) => e.employeeId === empId && e.workDate === isoDate);
  assert.ok(idx >= 0, `Entrada esperada para ${empId} em ${isoDate}`);
  list[idx] = { ...list[idx], status, origin: "MANUAL_OVERRIDE" };
}

function getCellStatus(db, empId, isoDate) {
  return db.dailyEntriesByMonth["2026-11"].find(
    (e) => e.employeeId === empId && e.workDate === isoDate
  )?.status;
}

// -----------------------------------------------------------------------------
// P4-01: Reprodução documentada do defeito legado (reversão visual + perda real)
// -----------------------------------------------------------------------------
test("P4-01: reproduz a condição de corrida legada quando updatedPartitions sobrescreve dbRef com fila pendente", async () => {
  const initialDb = buildTestDb();
  const server = createMockBatchServer(initialDb, { latencyMs: 25 });
  const initialLoaded = server.getServerDb();

  // Simula exatamente o pipeline legado de App.jsx (linhas 466-526 antes da Fase P4)
  let dbRefCurrent = initialLoaded.db;
  let partitionsRefCurrent = splitDatabaseIntoPartitions(initialLoaded.db);
  let revisionsRefCurrent = new Map(initialLoaded.revisionsByKey);
  let saveQueue = Promise.resolve();
  const observedSnapshots = [];

  const legacyMutate = (updater) => {
    const nextDb = structuredClone(dbRefCurrent);
    updater(nextDb);
    nextDb.schemaRevision = Number(nextDb.schemaRevision || 1) + 1;
    dbRefCurrent = nextDb;
    observedSnapshots.push(structuredClone(nextDb));

    saveQueue = saveQueue.then(async () => {
      const saved = await ErpRepository.saveMutation({
        client: server.client,
        prevPartitionsMap: partitionsRefCurrent,
        nextDb,
        revisionsByKey: revisionsRefCurrent,
      });
      partitionsRefCurrent = saved.partitionsMap;
      revisionsRefCurrent = saved.revisionsByKey;
      // BUG LEGADO: sobrescreve dbRefCurrent incondicionalmente com reconciledDb do RPC #1
      if (saved.reconciledDb) {
        dbRefCurrent = saved.reconciledDb;
        observedSnapshots.push(structuredClone(saved.reconciledDb));
      }
      return saved;
    });
    return saveQueue;
  };

  // Dispara 5 edições rápidas consecutivas
  const p1 = legacyMutate((d) => setCellStatus(d, "EMP_1", "2026-11-02", "F"));
  legacyMutate((d) => setCellStatus(d, "EMP_1", "2026-11-03", "F"));
  legacyMutate((d) => setCellStatus(d, "EMP_1", "2026-11-04", "F"));
  legacyMutate((d) => setCellStatus(d, "EMP_1", "2026-11-05", "F"));
  legacyMutate((d) => setCellStatus(d, "EMP_1", "2026-11-06", "F"));

  // Aguarda apenas a conclusão do RPC #1 (enquanto #2..#5 ainda estão na fila)
  await p1;

  // COMPROVAÇÃO DE REVERSÃO VISUAL NO LEGADO:
  // Logo após RPC #1 retornar, o estado exibido regrediu 2026-11-03..06 de volta para "T"!
  assert.equal(getCellStatus(dbRefCurrent, "EMP_1", "2026-11-02"), "F");
  assert.equal(
    getCellStatus(dbRefCurrent, "EMP_1", "2026-11-03"),
    "T",
    "Defeito legado reproduzido: dia 03 regrediu visualmente para T"
  );

  // Agora o usuário clica na 6ª célula (dia 07) enquanto a tela regredida está ativa:
  const p6 = legacyMutate((d) => setCellStatus(d, "EMP_1", "2026-11-07", "F"));
  await p6;

  // COMPROVAÇÃO DE PERDA PERMANENTE NO BANCO NO LEGADO:
  // Como p6 clonou dbRefCurrent regredido (que só tinha dia 02 = F), p6 gravou [02=F, 07=F]
  // apagando permanentemente as edições #2..#5 (dias 03, 04, 05, 06) no PostgreSQL!
  const finalServerDb = server.getServerDb().db;
  assert.equal(getCellStatus(finalServerDb, "EMP_1", "2026-11-02"), "F");
  assert.equal(getCellStatus(finalServerDb, "EMP_1", "2026-11-07"), "F");
  assert.equal(
    getCellStatus(finalServerDb, "EMP_1", "2026-11-03"),
    "T",
    "Defeito legado reproduzido: edição #2 foi permanentemente perdida no servidor"
  );
  assert.equal(
    getCellStatus(finalServerDb, "EMP_1", "2026-11-06"),
    "T",
    "Defeito legado reproduzido: edição #5 foi permanentemente perdida no servidor"
  );
});

// -----------------------------------------------------------------------------
// P4-02: Correção — 6 edições rápidas com latência variável, snapshots antigos
//        e edição #6 chegando no meio da fila (ZERO reversão e ZERO perda)
// -----------------------------------------------------------------------------
test("P4-02: controlador P4 elimina reversão visual e perda de dados com 6 edições rápidas + latência + mutação server-side", async () => {
  const initialDb = buildTestDb();
  const latencies = [35, 15, 30, 10, 25, 20];
  const server = createMockBatchServer(initialDb, {
    getLatencyMs: (seq) => latencies[(seq - 1) % latencies.length],
  });
  const initialLoaded = server.getServerDb();

  const dbHistory = [];
  const syncHistory = [];
  let currentUiDb = null;

  const controller = createMutationQueueController({
    persistMutation: ({ prevPartitionsMap, nextDb, revisionsByKey, spec }) =>
      ErpRepository.saveMutation({
        client: server.client,
        prevPartitionsMap,
        nextDb,
        revisionsByKey,
        auditPayload: spec,
      }),
    onDbChange: (nextDb) => {
      currentUiDb = nextDb;
      if (nextDb) dbHistory.push(structuredClone(nextDb));
    },
    onSyncStateChange: (s) => {
      syncHistory.push({ ...s });
    },
  });

  controller.hydrate({
    db: initialLoaded.db,
    partitionsMap: splitDatabaseIntoPartitions(initialLoaded.db),
    revisionsByKey: initialLoaded.revisionsByKey,
  });

  // 5 edições rápidas consecutivas
  const p1 = controller.enqueue({
    module: "ESCALA_MENSAL",
    action: "EDICAO_DIRETA_CELULA",
    updater: (d) => setCellStatus(d, "EMP_1", "2026-11-02", "F"),
  });
  const p2 = controller.enqueue({
    module: "ESCALA_MENSAL",
    action: "EDICAO_DIRETA_CELULA",
    updater: (d) => setCellStatus(d, "EMP_1", "2026-11-03", "F"),
  });
  const p3 = controller.enqueue({
    module: "ESCALA_MENSAL",
    action: "EDICAO_DIRETA_CELULA",
    updater: (d) => setCellStatus(d, "EMP_1", "2026-11-04", "F"),
  });
  const p4 = controller.enqueue({
    module: "ESCALA_MENSAL",
    action: "EDICAO_DIRETA_CELULA",
    updater: (d) => setCellStatus(d, "EMP_1", "2026-11-05", "F"),
  });
  const p5 = controller.enqueue({
    module: "ESCALA_MENSAL",
    action: "EDICAO_DIRETA_CELULA",
    updater: (d) => setCellStatus(d, "EMP_1", "2026-11-06", "F"),
  });

  // Aguarda RPC #1 finalizar (devolvendo updatedPartitions com snapshot só do dia 02 + rebaixamento VALIDATED -> DRAFT)
  await p1;

  // ZERO reversão visual após RPC #1! Dias 02..06 continuam todos "F" na UI
  for (const d of ["2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05", "2026-11-06"]) {
    assert.equal(
      getCellStatus(currentUiDb, "EMP_1", d),
      "F",
      `Nenhuma célula pendente pode regredir após RPC #1 (${d})`
    );
  }
  // Além disso, a mutação server-side (VALIDATED -> DRAFT) já foi refletida no rebase!
  const headerAfterP1 = currentUiDb.monthlySchedules.find((ms) => ms.unitId === "LOJA_01");
  assert.equal(headerAfterP1.status, "DRAFT");
  assert.equal(headerAfterP1.validatedEntriesHash, undefined);
  assert.equal(controller.getState().pendingCount, 4);

  // Dispara edição #6 (dia 07) enquanto #2..#5 ainda estão drenando
  const p6 = controller.enqueue({
    module: "ESCALA_MENSAL",
    action: "EDICAO_DIRETA_CELULA",
    updater: (d) => setCellStatus(d, "EMP_1", "2026-11-07", "F"),
  });

  await Promise.all([p2, p3, p4, p5, p6]);

  // Verifica que NENHUM snapshot intermediário da UI jamais reverteu uma célula já marcada como "F"
  const daysOrdered = ["2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05", "2026-11-06", "2026-11-07"];
  for (const day of daysOrdered) {
    let seenF = false;
    for (const snap of dbHistory) {
      const st = getCellStatus(snap, "EMP_1", day);
      if (st === "F") seenF = true;
      else if (seenF) {
        assert.fail(`Reversão visual detectada no dia ${day}: voltou de F para ${st}`);
      }
    }
    assert.ok(seenF, `Dia ${day} deveria ter sido marcado como F`);
  }

  // Estado final no servidor e na UI são 100% idênticos com todas as 6 alterações intactas
  const finalServerDb = server.getServerDb().db;
  for (const day of daysOrdered) {
    assert.equal(getCellStatus(currentUiDb, "EMP_1", day), "F");
    assert.equal(getCellStatus(finalServerDb, "EMP_1", day), "F");
  }
  assert.equal(
    finalServerDb.monthlySchedules.find((ms) => ms.unitId === "LOJA_01").status,
    "DRAFT"
  );
  assert.equal(controller.getState().pendingCount, 0);
  assert.equal(controller.getState().syncState.status, "saved");
  assert.equal(server.callLog.length, 6);
  // Revisão final = 1 inicial + 6 gravações sequenciais = 7
  assert.equal(
    controller.getState().revisionsByKey.get(partitionKey("LOJA_01", "schedule", "2026-11")),
    7
  );
  assert.ok(syncHistory.some((s) => s.status === "saving" && s.pendingCount >= 5));
});

// -----------------------------------------------------------------------------
// P4-03: Conflito de revisão por outra aba (REVISION_CONFLICT)
// -----------------------------------------------------------------------------
test("P4-03: conflito de revisão por outra aba reverte para último confirmado, aborta fila dependente e solicita reload", async () => {
  const initialDb = buildTestDb();
  const server = createMockBatchServer(initialDb, {
    latencyMs: 15,
    beforeApply: (seq, _params, store) => {
      // Entre o RPC #1 e o RPC #2, outra aba grava a mesma partição (sobe revision de 2 para 3)
      if (seq === 2) {
        const k = partitionKey("LOJA_01", "schedule", "2026-11");
        const cur = store.get(k);
        const tabBData = structuredClone(cur.data);
        const entry = tabBData.entries.find(
          (e) => e.employeeId === "EMP_1" && e.workDate === "2026-11-05"
        );
        entry.status = "A";
        entry.origin = "MANUAL_OVERRIDE";
        store.set(k, { ...cur, data: tabBData, revision: cur.revision + 1 });
      }
      return null;
    },
  });
  const initialLoaded = server.getServerDb();

  let currentUiDb = null;
  let reloadTriggered = 0;
  const errorsReceived = [];

  const controller = createMutationQueueController({
    persistMutation: ({ prevPartitionsMap, nextDb, revisionsByKey, spec }) =>
      ErpRepository.saveMutation({
        client: server.client,
        prevPartitionsMap,
        nextDb,
        revisionsByKey,
        auditPayload: spec,
      }),
    onDbChange: (d) => {
      currentUiDb = d;
    },
    onMutationError: (err, _spec, info) => {
      errorsReceived.push({ code: err?.code, abortedCount: info?.abortedCount || 0 });
    },
    onReloadRequired: () => {
      reloadTriggered += 1;
    },
  });

  controller.hydrate({
    db: initialLoaded.db,
    partitionsMap: splitDatabaseIntoPartitions(initialLoaded.db),
    revisionsByKey: initialLoaded.revisionsByKey,
  });

  const p1 = controller.enqueue({ updater: (d) => setCellStatus(d, "EMP_1", "2026-11-02", "F") });
  const p2 = controller.enqueue({ updater: (d) => setCellStatus(d, "EMP_1", "2026-11-03", "F") });
  const p3 = controller.enqueue({ updater: (d) => setCellStatus(d, "EMP_1", "2026-11-04", "F") });

  await p1;
  await assert.rejects(p2, (err) => err?.code === "REVISION_CONFLICT");
  await assert.rejects(p3, (err) => err?.code === "QUEUE_ABORTED_AFTER_ERROR");

  // UI restaurada exatamente para o último estado confirmado (dia 02 = F, dias 03 e 04 = T)
  assert.equal(getCellStatus(currentUiDb, "EMP_1", "2026-11-02"), "F");
  assert.equal(getCellStatus(currentUiDb, "EMP_1", "2026-11-03"), "T");
  assert.equal(getCellStatus(currentUiDb, "EMP_1", "2026-11-04"), "T");
  assert.equal(reloadTriggered, 1);
  assert.equal(errorsReceived.length, 1);
  assert.equal(errorsReceived[0].code, "REVISION_CONFLICT");
  assert.equal(errorsReceived[0].abortedCount, 1);

  // Recarregamento traz a edição da aba B (dia 05 = A) sem sobrescrita silenciosa
  const reloaded = server.getServerDb();
  controller.hydrate({
    db: reloaded.db,
    partitionsMap: splitDatabaseIntoPartitions(reloaded.db),
    revisionsByKey: reloaded.revisionsByKey,
  });
  assert.equal(getCellStatus(currentUiDb, "EMP_1", "2026-11-02"), "F");
  assert.equal(getCellStatus(currentUiDb, "EMP_1", "2026-11-05"), "A");
});

// -----------------------------------------------------------------------------
// P4-04: Falha intermediária de persistência (rede/servidor na 3ª de 5 edições)
// -----------------------------------------------------------------------------
test("P4-04: falha intermediária restaura estritamente o último confirmedDb e permite recuperação limpa", async () => {
  const initialDb = buildTestDb();
  const server = createMockBatchServer(initialDb, {
    latencyMs: 10,
    beforeApply: (seq) => {
      if (seq === 3) {
        return { throwError: "Falha transitória de rede durante gravação." };
      }
      return null;
    },
  });
  const initialLoaded = server.getServerDb();

  let currentUiDb = null;
  let lastErrorMeta = null;
  const controller = createMutationQueueController({
    persistMutation: ({ prevPartitionsMap, nextDb, revisionsByKey, spec }) =>
      ErpRepository.saveMutation({
        client: server.client,
        prevPartitionsMap,
        nextDb,
        revisionsByKey,
        auditPayload: spec,
      }),
    onDbChange: (d) => {
      currentUiDb = d;
    },
    onMutationError: (err, _spec, info) => {
      lastErrorMeta = { message: err?.message, abortedCount: info?.abortedCount || 0 };
    },
  });

  controller.hydrate({
    db: initialLoaded.db,
    partitionsMap: splitDatabaseIntoPartitions(initialLoaded.db),
    revisionsByKey: initialLoaded.revisionsByKey,
  });

  const p1 = controller.enqueue({ updater: (d) => setCellStatus(d, "EMP_1", "2026-11-02", "F") });
  const p2 = controller.enqueue({ updater: (d) => setCellStatus(d, "EMP_1", "2026-11-03", "F") });
  const p3 = controller.enqueue({ updater: (d) => setCellStatus(d, "EMP_1", "2026-11-04", "F") });
  const p4 = controller.enqueue({ updater: (d) => setCellStatus(d, "EMP_1", "2026-11-05", "F") });
  const p5 = controller.enqueue({ updater: (d) => setCellStatus(d, "EMP_1", "2026-11-06", "F") });

  await p1;
  await p2;
  await assert.rejects(p3, /Falha transitória/);
  await assert.rejects(p4, (err) => err?.code === "QUEUE_ABORTED_AFTER_ERROR");
  await assert.rejects(p5, (err) => err?.code === "QUEUE_ABORTED_AFTER_ERROR");

  // UI e servidor coincidem 100%: apenas dias 02 e 03 confirmados; dias 04, 05 e 06 revertidos
  assert.equal(getCellStatus(currentUiDb, "EMP_1", "2026-11-02"), "F");
  assert.equal(getCellStatus(currentUiDb, "EMP_1", "2026-11-03"), "F");
  assert.equal(getCellStatus(currentUiDb, "EMP_1", "2026-11-04"), "T");
  assert.equal(getCellStatus(currentUiDb, "EMP_1", "2026-11-05"), "T");
  assert.equal(getCellStatus(currentUiDb, "EMP_1", "2026-11-06"), "T");
  assert.equal(lastErrorMeta.abortedCount, 2);
  assert.equal(controller.getState().syncState.status, "error");
  assert.equal(controller.getState().pendingCount, 0);

  // Recuperação: nova edição após a falha grava normalmente sobre a revisão 3
  await controller.enqueue({ updater: (d) => setCellStatus(d, "EMP_1", "2026-11-04", "A") });
  assert.equal(getCellStatus(currentUiDb, "EMP_1", "2026-11-04"), "A");
  assert.equal(getCellStatus(server.getServerDb().db, "EMP_1", "2026-11-04"), "A");
  assert.equal(controller.getState().syncState.status, "saved");
});

// -----------------------------------------------------------------------------
// P4-05: Colaborador em posto rateado editado a partir da unidade compartilhada
//        (ownership único em LOJA_01, sem duplicação e sem reversão por dedupeById)
//        + batching de 5 células em lote do Modo Pincel
// -----------------------------------------------------------------------------
test("P4-05: edição de colaborador rateado em LOJA_02 atualiza in-place na partição dona (LOJA_01) sem duplicação e batch de pincel usa 1 RPC", async () => {
  const initialDb = buildTestDb();
  const server = createMockBatchServer(initialDb, { latencyMs: 5 });
  const initialLoaded = server.getServerDb();

  let currentUiDb = null;
  const controller = createMutationQueueController({
    persistMutation: ({ prevPartitionsMap, nextDb, revisionsByKey, spec }) =>
      ErpRepository.saveMutation({
        client: server.client,
        prevPartitionsMap,
        nextDb,
        revisionsByKey,
        auditPayload: spec,
      }),
    onDbChange: (d) => {
      currentUiDb = d;
    },
  });

  controller.hydrate({
    db: initialLoaded.db,
    partitionsMap: splitDatabaseIntoPartitions(initialLoaded.db),
    revisionsByKey: initialLoaded.revisionsByKey,
  });

  const empRateio = currentUiDb.employees.find((e) => e.id === "EMP_RATEIO");
  const posRateio = currentUiDb.workPositions.find((p) => p.id === "POS_RATEIO");
  const rulesById = Object.fromEntries(currentUiDb.scheduleRules.map((r) => [r.id, r]));

  // Operador visualizando LOJA_02 (unidade compartilhada do posto rateado de LOJA_01)
  const selectedUnitId = "LOJA_02";
  const curEntry = currentUiDb.dailyEntriesByMonth["2026-11"].find(
    (e) => e.employeeId === "EMP_RATEIO" && e.workDate === "2026-11-03"
  );
  const owningUnitId = resolveCellOwningUnitId({
    currentEntry: curEntry,
    workPosition: posRateio,
    employee: empRateio,
    selectedUnitId,
  });
  assert.equal(owningUnitId, "LOJA_01", "Partição proprietária única deve ser LOJA_01");

  // 1) Edição única de rateio a partir de LOJA_02
  await controller.enqueue({
    module: "ESCALA_MENSAL",
    action: "EDICAO_DIRETA_CELULA",
    targetUnit: owningUnitId,
    updater: (draft) => {
      applyCellEditsBatchToDraft({
        draft,
        selectedUnitId,
        selectedYearMonth: "2026-11",
        prevYearMonth: "2026-10",
        nextYearMonth: "2026-12",
        rulesById,
        marketCalendarByDate: {},
        edits: [
          {
            emp: empRateio,
            pos: posRateio,
            isoDate: "2026-11-03",
            curEntry,
            nextStatus: "F",
            nextLunchSlot: null,
            restoreAuto: false,
            owningUnitId,
          },
        ],
      });
    },
  });

  // Garante zero duplicação e zero reversão após assembleDatabaseFromPartitions (reconciledDb)
  const rateioEntriesOnDay3 = currentUiDb.dailyEntriesByMonth["2026-11"].filter(
    (e) => e.employeeId === "EMP_RATEIO" && e.workDate === "2026-11-03"
  );
  assert.equal(rateioEntriesOnDay3.length, 1, "Não pode existir entrada duplicada para rateio");
  assert.equal(rateioEntriesOnDay3[0].status, "F", "Alteração em rateio não pode reverter no dedupeById");
  assert.equal(rateioEntriesOnDay3[0].unitId, "LOJA_01");

  // Garante que LOJA_02 não recebeu cópia indevida de entries do colaborador rateado
  const loja2Store = server.store.get(partitionKey("LOJA_02", "schedule", "2026-11"));
  assert.equal(loja2Store.data.entries.length, 0);

  // 2) Batching do Modo Pincel: 4 células editadas em um único arraste -> exatamente 1 RPC
  const callsBeforeBrush = server.callLog.length;
  const brushDays = ["2026-11-04", "2026-11-05", "2026-11-06", "2026-11-07"];
  await controller.enqueue({
    module: "ESCALA_MENSAL",
    action: "EDICAO_EM_LOTE_PINCEL",
    targetUnit: owningUnitId,
    updater: (draft) => {
      applyCellEditsBatchToDraft({
        draft,
        selectedUnitId,
        selectedYearMonth: "2026-11",
        prevYearMonth: "2026-10",
        nextYearMonth: "2026-12",
        rulesById,
        marketCalendarByDate: {},
        edits: brushDays.map((isoDate) => ({
          emp: empRateio,
          pos: posRateio,
          isoDate,
          nextStatus: "A",
          nextLunchSlot: null,
          restoreAuto: false,
          owningUnitId,
        })),
      });
    },
  });

  assert.equal(
    server.callLog.length - callsBeforeBrush,
    1,
    "Arraste de 4 células no Modo Pincel deve disparar exatamente 1 RPC"
  );
  const finalServerDb = server.getServerDb().db;
  for (const d of brushDays) {
    assert.equal(getCellStatus(finalServerDb, "EMP_RATEIO", d), "A");
  }
});

// -----------------------------------------------------------------------------
// P4-06: Expiração de sessão (UNAUTHENTICATED) durante sincronização pendente (H-28)
// -----------------------------------------------------------------------------
test("P4-06: expiração de sessão (UNAUTHENTICATED) durante fila pendente aciona onSessionExpired, cancela dependentes e restaura confirmedDb", async () => {
  const initialDb = buildTestDb();
  const server = createMockBatchServer(initialDb, {
    latencyMs: 10,
    beforeApply: (seq) => {
      if (seq === 2) {
        return { rejectPayload: { ok: false, error: "UNAUTHENTICATED" } };
      }
      return null;
    },
  });
  const initialLoaded = server.getServerDb();

  let currentUiDb = null;
  let sessionExpiredCount = 0;
  let lastAbortedCount = 0;
  const controller = createMutationQueueController({
    persistMutation: ({ prevPartitionsMap, nextDb, revisionsByKey, spec }) =>
      ErpRepository.saveMutation({
        client: server.client,
        prevPartitionsMap,
        nextDb,
        revisionsByKey,
        auditPayload: spec,
      }),
    onDbChange: (d) => {
      currentUiDb = d;
    },
    onMutationError: (_err, _spec, info) => {
      lastAbortedCount = info?.abortedCount || 0;
    },
    onSessionExpired: () => {
      sessionExpiredCount += 1;
    },
  });

  controller.hydrate({
    db: initialLoaded.db,
    partitionsMap: splitDatabaseIntoPartitions(initialLoaded.db),
    revisionsByKey: initialLoaded.revisionsByKey,
  });

  const p1 = controller.enqueue({ updater: (d) => setCellStatus(d, "EMP_1", "2026-11-02", "F") });
  const p2 = controller.enqueue({ updater: (d) => setCellStatus(d, "EMP_1", "2026-11-03", "F") });
  const p3 = controller.enqueue({ updater: (d) => setCellStatus(d, "EMP_1", "2026-11-04", "F") });

  await p1;
  await assert.rejects(p2, (err) => err?.code === "UNAUTHENTICATED");
  await assert.rejects(p3, (err) => err?.code === "QUEUE_ABORTED_AFTER_ERROR");

  assert.equal(sessionExpiredCount, 1);
  assert.equal(lastAbortedCount, 1);
  assert.equal(getCellStatus(currentUiDb, "EMP_1", "2026-11-02"), "F");
  assert.equal(getCellStatus(currentUiDb, "EMP_1", "2026-11-03"), "T");
  assert.equal(getCellStatus(currentUiDb, "EMP_1", "2026-11-04"), "T");
  assert.equal(controller.getState().syncState.status, "error");
  assert.equal(controller.getState().pendingCount, 0);
});

// -----------------------------------------------------------------------------
// P4-07: Agrupamento automático (coalescing) de cliques rápidos com coalesceKey
// -----------------------------------------------------------------------------
test("P4-07: edições rápidas com coalesceKey agrupam pendentes em 1 único RPC sem perda", async () => {
  const initialDb = buildTestDb();
  const server = createMockBatchServer(initialDb, { latencyMs: 25 });
  const initialLoaded = server.getServerDb();

  let currentUiDb = null;
  const controller = createMutationQueueController({
    persistMutation: ({ prevPartitionsMap, nextDb, revisionsByKey, spec }) =>
      ErpRepository.saveMutation({
        client: server.client,
        prevPartitionsMap,
        nextDb,
        revisionsByKey,
        auditPayload: spec,
      }),
    onDbChange: (d) => {
      currentUiDb = d;
    },
  });

  controller.hydrate({
    db: initialLoaded.db,
    partitionsMap: splitDatabaseIntoPartitions(initialLoaded.db),
    revisionsByKey: initialLoaded.revisionsByKey,
  });

  const days = ["2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05", "2026-11-06", "2026-11-07"];
  const promises = days.map((d) =>
    controller.enqueue({
      module: "ESCALA_MENSAL",
      action: "EDICAO_DIRETA_CELULA",
      targetUnit: "LOJA_01",
      coalesceKey: "ESCALA_EDIT:LOJA_01:2026-11",
      summary: `Edição em ${d}`,
      updater: (draft) => setCellStatus(draft, "EMP_1", d, "F"),
    })
  );

  await Promise.all(promises);

  assert.equal(server.callLog.length, 2, "6 edições rápidas com mesma coalesceKey devem agrupar em 2 RPCs (1ª imediata + lote das 5 restantes)");
  const finalServerDb = server.getServerDb().db;
  for (const d of days) {
    assert.equal(getCellStatus(currentUiDb, "EMP_1", d), "F");
    assert.equal(getCellStatus(finalServerDb, "EMP_1", d), "F");
  }
  assert.equal(controller.getState().pendingCount, 0);
  assert.equal(controller.getState().syncState.status, "saved");
});

// -----------------------------------------------------------------------------
// P4-08: Reconciliação de conflitos por célula ao sair do Modo Edição
// -----------------------------------------------------------------------------
test("P4-08: reconcileEditSessionConflicts faz auto-merge de células distintas e isola conflitos reais", () => {
  const emp1 = { id: "EMP_1", fullName: "Ana" };
  const emp2 = { id: "EMP_2", fullName: "Bia" };

  const pendingDescriptors = [
    // Outro operador NÃO tocou nesta célula -> autoMerge
    {
      emp: emp1,
      isoDate: "2026-11-02",
      owningUnitId: "LOJA_01",
      baseEntry: { status: "T", lunchSlot: null },
      curStatus: "T",
      nextStatus: "F",
      nextLunchSlot: null,
      restoreAuto: false,
    },
    // Outro operador mudou para o MESMO valor -> alreadySynced
    {
      emp: emp1,
      isoDate: "2026-11-03",
      owningUnitId: "LOJA_01",
      baseEntry: { status: "T", lunchSlot: null },
      curStatus: "T",
      nextStatus: "F",
      nextLunchSlot: null,
      restoreAuto: false,
    },
    // Outro operador mudou para valor DIFERENTE -> conflict
    {
      emp: emp2,
      isoDate: "2026-11-04",
      owningUnitId: "LOJA_01",
      baseEntry: { status: "T", lunchSlot: null },
      curStatus: "T",
      nextStatus: "F",
      nextLunchSlot: null,
      restoreAuto: false,
    },
  ];

  const latestDailyEntriesByMonth = {
    "2026-11": [
      { employeeId: "EMP_1", unitId: "LOJA_01", workDate: "2026-11-02", status: "T", lunchSlot: null },
      { employeeId: "EMP_1", unitId: "LOJA_01", workDate: "2026-11-03", status: "F", lunchSlot: null },
      { employeeId: "EMP_2", unitId: "LOJA_01", workDate: "2026-11-04", status: "A", lunchSlot: null },
      // Outro operador mexeu em dia 05 (fora da minha sessão)
      { employeeId: "EMP_2", unitId: "LOJA_01", workDate: "2026-11-05", status: "F", lunchSlot: null },
    ],
  };

  const result = reconcileEditSessionConflicts({
    pendingDescriptors,
    latestDailyEntriesByMonth,
  });

  assert.equal(result.autoMerge.length, 1);
  assert.equal(result.autoMerge[0].isoDate, "2026-11-02");
  assert.equal(result.alreadySynced.length, 1);
  assert.equal(result.alreadySynced[0].isoDate, "2026-11-03");
  assert.equal(result.conflicts.length, 1);
  assert.equal(result.conflicts[0].employeeName, "Bia");
  assert.equal(result.conflicts[0].serverStatus, "A");
  assert.equal(result.conflicts[0].mineStatus, "F");
});

// -----------------------------------------------------------------------------
// P4-09: Pré-escala de vaga aberta autorizada (sem titular) isolada por partição
// -----------------------------------------------------------------------------
test("P4-09: vaga aberta autorizada persiste em vacantPositionPlansByMonth sem poluir dailyEntriesByMonth e detecta conflitos", () => {
  const db = buildTestDb();
  const vacantPos = {
    id: "POS_VAGA_AUT",
    unitId: "LOJA_01",
    sectorId: "SEC_CAIXA",
    title: "OPERADOR DE LOJA 09",
    status: "OPEN_AUTHORIZED",
  };
  db.workPositions.push(vacantPos);

  const vacantEmp = {
    id: "__VACANT__POS_VAGA_AUT",
    fullName: "Vaga aberta — OPERADOR DE LOJA 09",
    isVacantPlaceholder: true,
  };

  // Salva pré-escala F no dia 03 e T no dia 04
  applyCellEditsBatchToDraft({
    draft: db,
    selectedUnitId: "LOJA_01",
    selectedYearMonth: "2026-11",
    prevYearMonth: "2026-10",
    nextYearMonth: "2026-12",
    rulesById: {},
    marketCalendarByDate: {},
    edits: [
      {
        emp: vacantEmp,
        pos: vacantPos,
        isoDate: "2026-11-03",
        isVacantPlan: true,
        workPositionId: vacantPos.id,
        owningUnitId: "LOJA_01",
        nextStatus: "F",
        nextLunchSlot: null,
        restoreAuto: false,
      },
      {
        emp: vacantEmp,
        pos: vacantPos,
        isoDate: "2026-11-04",
        isVacantPlan: true,
        workPositionId: vacantPos.id,
        owningUnitId: "LOJA_01",
        nextStatus: "T",
        nextLunchSlot: null,
        restoreAuto: false,
      },
    ],
  });

  // Não polui dailyEntriesByMonth com employeeId fictício
  assert.equal(
    db.dailyEntriesByMonth["2026-11"].some((e) => e.employeeId === vacantEmp.id),
    false
  );
  assert.equal(db.vacantPositionPlansByMonth["2026-11"].length, 2);

  // Sobrevive ao split/assemble das partições
  const parts = splitDatabaseIntoPartitions(db);
  const rows = Array.from(parts.values()).map((p) => ({ ...p, revision: 1 }));
  const { db: restored } = assembleDatabaseFromPartitions(rows);
  assert.equal(restored.vacantPositionPlansByMonth["2026-11"].length, 2);

  // Reconciliação de conflitos detecta mudança concurrente na mesma vaga
  const rec = reconcileEditSessionConflicts({
    pendingDescriptors: [
      {
        emp: vacantEmp,
        pos: vacantPos,
        isoDate: "2026-11-03",
        isVacantPlan: true,
        workPositionId: vacantPos.id,
        owningUnitId: "LOJA_01",
        baseEntry: null,
        curStatus: "EMPTY",
        nextStatus: "T",
        nextLunchSlot: null,
        restoreAuto: false,
      },
    ],
    latestDailyEntriesByMonth: restored.dailyEntriesByMonth,
    latestVacantPositionPlansByMonth: restored.vacantPositionPlansByMonth,
  });
  assert.equal(rec.conflicts.length, 1);
  assert.equal(rec.conflicts[0].serverStatus, "F");
  assert.equal(rec.conflicts[0].mineStatus, "T");

  // Limpar (EMPTY) remove a pré-escala da data
  applyCellEditsBatchToDraft({
    draft: restored,
    selectedUnitId: "LOJA_01",
    selectedYearMonth: "2026-11",
    prevYearMonth: "2026-10",
    nextYearMonth: "2026-12",
    rulesById: {},
    marketCalendarByDate: {},
    edits: [
      {
        emp: vacantEmp,
        pos: vacantPos,
        isoDate: "2026-11-03",
        isVacantPlan: true,
        workPositionId: vacantPos.id,
        owningUnitId: "LOJA_01",
        nextStatus: "EMPTY",
        nextLunchSlot: null,
        restoreAuto: false,
      },
    ],
  });
  assert.equal(restored.vacantPositionPlansByMonth["2026-11"].length, 1);
});
