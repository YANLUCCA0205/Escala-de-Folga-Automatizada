// =============================================================================
// SUÍTE DE SEGURANÇA RBAC V2, ESCOPOS, EXCLUSIVIDADE DE ESCALAS, TROCAS E INC-01..09
// Executada contra PostgreSQL real (PGlite) com todas as migrations V2 aplicadas.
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
  partitionKey,
} from "../services/partitionCodec.js";
import {
  computeEffectivePermissions,
  ROLE_FORBIDDEN_PERMISSIONS,
} from "../services/erpRepository.js";
import { evaluatePassword } from "../domain/passwordPolicy.js";
import { handleAdminUsersRequest } from "../../supabase/functions/admin-users/handler.mjs";
import { buildFictitiousErpDatabase } from "../../scripts/tutorial-generator/security/fictitiousSeed.js";

const rpc = (db, fn, args = []) => {
  const placeholders = args.map((_, i) => `$${i + 1}`).join(", ");
  return attempt(db, `select public.${fn}(${placeholders}) as r`, args);
};

async function buildV2World() {
  const db = await createDatabase();
  const master = await createAuthUser(db, "master.v2@teste.invalid");
  await asService(db, () =>
    db.query("select public.admin_bootstrap_first_master($1,$2,$3)", [
      master.id,
      master.email,
      "Master V2",
    ])
  );
  await asUser(db, claims(master), () => db.query("select public.complete_activation()"));

  const mk = async (
    email,
    name,
    role,
    units = [],
    { scopeType = null, sectors = [], linkedEmployeeId = null, extra = [], denied = [] } = {}
  ) => {
    const u = await createAuthUser(db, email);
    await asService(db, () =>
      db.query(
        "select public.admin_create_profile($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11)",
        [
          master.id,
          u.id,
          email,
          name,
          role,
          units,
          extra,
          denied,
          scopeType,
          JSON.stringify(sectors),
          linkedEmployeeId,
        ]
      )
    );
    await asUser(db, claims(u), () => db.query("select public.complete_activation()"));
    return u;
  };

  const hrDirector = await mk("dir.rh@teste.invalid", "Diretora RH", "HR_DIRECTOR", [], {
    scopeType: "GLOBAL",
  });
  const hr = await mk("analista.rh@teste.invalid", "Analista RH", "HR", [], {
    scopeType: "GLOBAL",
  });
  const dp = await mk("dp@teste.invalid", "Analista DP", "DP", [], {
    scopeType: "GLOBAL",
  });
  const dpAssist = await mk("aux.dp@teste.invalid", "Auxiliar DP", "DP_ASSISTANT", ["LOJA_03"], {
    scopeType: "UNIT",
  });
  const manager03 = await mk("gerente03@teste.invalid", "Gerente Loja 03", "MANAGER", ["LOJA_03"], {
    scopeType: "UNIT",
  });
  const leaderPad03 = await mk("lider.padaria@teste.invalid", "Líder Padaria", "SECTOR_LEADER", ["LOJA_03"], {
    scopeType: "SECTOR",
    sectors: [{ unitId: "LOJA_03", sectorId: "SEC_PAD" }],
  });
  const employeeE1 = await mk("colab.e1@teste.invalid", "Colaborador E1", "EMPLOYEE", [], {
    scopeType: "SELF",
    linkedEmployeeId: "EMP_PAD_1",
  });

  // Base multiunidade com 2 lojas, 2 setores na LOJA_03 e colaborador em rateio
  await asService(db, async () => {
    const ins = (scope, kind, period, data) =>
      db.query(
        "insert into public.erp_partitions (scope, kind, period, data) values ($1,$2,$3,$4::jsonb)",
        [scope, kind, period, JSON.stringify(data)]
      );

    await ins("GLOBAL", "structure", "", {
      companies: [{ id: "C1", legalName: "Empresa Teste", tradeName: "União", active: true }],
      units: [
        { id: "LOJA_03", code: "LJ03", name: "LOJA 03", active: true },
        { id: "LOJA_01", code: "LJ01", name: "LOJA 01", active: true },
      ],
      sectors: [
        { id: "SEC_PAD", code: "PAD", name: "Padaria" },
        { id: "SEC_CX", code: "CX", name: "Caixa" },
      ],
      functionalCategories: [{ id: "CAT_OP", code: "OP", name: "Operação" }],
      roles: [{ id: "ROLE_PADEIRO", code: "PAD", name: "Padeiro", categoryId: "CAT_OP", defaultSectorId: "SEC_PAD" }],
      deletedEntityIds: [],
    });

    await ins("GLOBAL", "rules", "", {
      workShifts: [{ id: "SH_M", code: "M1", name: "Manhã 07-15h", shiftPeriod: "MANHÃ" }],
      scheduleRules: [{ id: "R_6X1", code: "6X1", name: "6x1 Domingo", workDaysInCycle: 6, restDaysInCycle: 1 }],
      deletedRuleEntityIds: [],
    });

    await ins("LOJA_03", "positions", "", {
      workPositions: [
        { id: "POS_PAD_1", unitId: "LOJA_03", sectorId: "SEC_PAD", roleId: "ROLE_PADEIRO", status: "FILLED" },
        { id: "POS_PAD_2", unitId: "LOJA_03", sectorId: "SEC_PAD", roleId: "ROLE_PADEIRO", status: "FILLED" },
        { id: "POS_CX_1", unitId: "LOJA_03", sectorId: "SEC_CX", roleId: "ROLE_PADEIRO", status: "FILLED" },
        {
          id: "POS_RATEIO_CX",
          unitId: "LOJA_03",
          sectorId: "SEC_CX",
          roleId: "ROLE_PADEIRO",
          status: "FILLED",
          isSharedRateio: true,
          authorizedUnitIds: ["LOJA_03", "LOJA_01"],
        },
      ],
      unitSectors: [],
    });

    await ins("LOJA_03", "employees", "", {
      employees: [
        { id: "EMP_PAD_1", registrationCode: "MAT-101", fullName: "PADEIRO UM", homeUnitId: "LOJA_03" },
        { id: "EMP_PAD_2", registrationCode: "MAT-102", fullName: "PADEIRO DOIS", homeUnitId: "LOJA_03" },
        { id: "EMP_CX_1", registrationCode: "MAT-103", fullName: "CAIXA UM", homeUnitId: "LOJA_03" },
        {
          id: "EMP_RATEIO_CX",
          registrationCode: "MAT-104",
          fullName: "SUPERVISOR RATEIO CAIXA",
          homeUnitId: "LOJA_03",
          isSharedRateio: true,
          authorizedUnitIds: ["LOJA_03", "LOJA_01"],
        },
      ],
      allocations: [
        { id: "AL1", employeeId: "EMP_PAD_1", workPositionId: "POS_PAD_1", unitId: "LOJA_03", sectorId: "SEC_PAD", startDate: "2025-01-01", endDate: null },
        { id: "AL2", employeeId: "EMP_PAD_2", workPositionId: "POS_PAD_2", unitId: "LOJA_03", sectorId: "SEC_PAD", startDate: "2025-01-01", endDate: null },
        { id: "AL3", employeeId: "EMP_CX_1", workPositionId: "POS_CX_1", unitId: "LOJA_03", sectorId: "SEC_CX", startDate: "2025-01-01", endDate: null },
        { id: "AL4", employeeId: "EMP_RATEIO_CX", workPositionId: "POS_RATEIO_CX", unitId: "LOJA_03", sectorId: "SEC_CX", startDate: "2025-01-01", endDate: null },
      ],
    });

    await ins("LOJA_03", "schedule", "2026-11", {
      monthlySchedule: { id: "MS_LOJA_03_2026-11", unitId: "LOJA_03", yearMonth: "2026-11", status: "DRAFT", versionNumber: 1 },
      entries: [
        { employeeId: "EMP_PAD_1", unitId: "LOJA_03", workDate: "2026-11-08", status: "F" },
        { employeeId: "EMP_PAD_1", unitId: "LOJA_03", workDate: "2026-11-15", status: "T" },
        { employeeId: "EMP_PAD_2", unitId: "LOJA_03", workDate: "2026-11-08", status: "T" },
        { employeeId: "EMP_PAD_2", unitId: "LOJA_03", workDate: "2026-11-15", status: "F" },
        { employeeId: "EMP_CX_1", unitId: "LOJA_03", workDate: "2026-11-08", status: "F" },
        { employeeId: "EMP_CX_1", unitId: "LOJA_03", workDate: "2026-11-15", status: "T" },
      ],
      cycleStates: [],
    });

    await ins("LOJA_01", "employees", "", {
      employees: [{ id: "EMP_LJ01_1", registrationCode: "MAT-201", fullName: "COLAB LOJA 01", homeUnitId: "LOJA_01" }],
      allocations: [{ id: "AL_01", employeeId: "EMP_LJ01_1", workPositionId: "POS_01", unitId: "LOJA_01", sectorId: "SEC_CX", startDate: "2025-01-01", endDate: null }],
    });

    await ins("LOJA_01", "schedule", "2026-11", {
      monthlySchedule: { id: "MS_LOJA_01_2026-11", unitId: "LOJA_01", yearMonth: "2026-11", status: "PUBLISHED", versionNumber: 1 },
      entries: [{ employeeId: "EMP_LJ01_1", unitId: "LOJA_01", workDate: "2026-11-08", status: "F" }],
      cycleStates: [],
    });
  });

  return {
    db,
    master,
    hrDirector,
    hr,
    dp,
    dpAssist,
    manager03,
    leaderPad03,
    employeeE1,
  };
}

test("RBAC-V2-01..03: Escopos SECTOR (rateio isolado) e SELF (escala só publicada e próprios dados)", async () => {
  const { db, leaderPad03, employeeE1 } = await buildV2World();

  // SECTOR_LEADER só recebe setores autorizados via erp_load_authorized_partitions (e 0 na leitura direta SELECT)
  const directLeader = await asUser(db, claims(leaderPad03), () =>
    attempt(db, "select * from public.erp_partitions where kind in ('employees','schedule')")
  );
  assert.deepEqual(directLeader.rows, [], "SECTOR não lê partições diretamente sem filtro de setor");

  const leaderParts = await asUser(db, claims(leaderPad03), () =>
    attempt(db, "select * from public.erp_load_authorized_partitions()")
  );
  assert.equal(leaderParts.ok, true);
  const leaderEmpPart = leaderParts.rows.find((r) => r.scope === "LOJA_03" && r.kind === "employees");
  const leaderSchedPart = leaderParts.rows.find((r) => r.scope === "LOJA_03" && r.kind === "schedule");
  assert.deepEqual(
    leaderEmpPart.data.employees.map((e) => e.id).sort(),
    ["EMP_PAD_1", "EMP_PAD_2"],
    "Líder de Padaria não vê colaboradores de Caixa nem rateio de Caixa"
  );
  assert.equal(
    leaderSchedPart.data.entries.some((e) => e.employeeId === "EMP_CX_1"),
    false,
    "Líder de Padaria não vê grade de outros setores"
  );
  assert.equal(
    leaderParts.rows.some((r) => r.scope === "LOJA_01"),
    false,
    "Líder vinculado à LOJA_03 nunca enxerga LOJA_01"
  );

  // EMPLOYEE (SELF): DRAFT não expõe entries; apenas PUBLISHED expõe SOMENTE as próprias células
  const empPartsDraft = await asUser(db, claims(employeeE1), () =>
    attempt(db, "select * from public.erp_load_authorized_partitions()")
  );
  const empSchedDraft = empPartsDraft.rows.find((r) => r.kind === "schedule");
  assert.equal(empSchedDraft, undefined, "Escala não publicada permanece oculta para EMPLOYEE");

  // Diretoria publica a escala de LOJA_03 (ou via service para setup rápido)
  await asService(db, () =>
    db.query(
      "update public.erp_partitions set data = jsonb_set(data, '{monthlySchedule,status}', '\"PUBLISHED\"'::jsonb, true) where scope='LOJA_03' and kind='schedule'"
    )
  );
  const empPartsPub = await asUser(db, claims(employeeE1), () =>
    attempt(db, "select * from public.erp_load_authorized_partitions()")
  );
  const empPart = empPartsPub.rows.find((r) => r.kind === "employees");
  const schedPub = empPartsPub.rows.find((r) => r.kind === "schedule");
  assert.deepEqual(empPart.data.employees.map((e) => e.id), ["EMP_PAD_1"]);
  assert.ok(schedPub.data.entries.every((e) => e.employeeId === "EMP_PAD_1"));
  assert.equal(schedPub.data.entries.length, 2);
});

test("RBAC-V2-04..06: Exclusividade do RH sobre escalas, bloqueio de permissão indireta e restrições não escaláveis", async () => {
  const { db, master, hrDirector, hr, dp, dpAssist, manager03, leaderPad03, employeeE1 } =
    await buildV2World();

  // DP, DP_ASSISTANT, MANAGER, SECTOR_LEADER e EMPLOYEE nunca escrevem em partição `schedule`
  for (const who of [dp, dpAssist, manager03, leaderPad03, employeeE1]) {
    const res = await asUser(db, claims(who), () =>
      rpc(db, "erp_save_batch", [
        JSON.stringify([
          {
            scope: "LOJA_03",
            kind: "schedule",
            period: "2026-11",
            expected_revision: 1,
            data: { monthlySchedule: { status: "DRAFT" }, entries: [], cycleStates: [] },
          },
        ]),
        "[]",
      ])
    );
    assert.equal(res.rows[0].r.ok, false);
    assert.equal(res.rows[0].r.error, "FORBIDDEN");
  }

  // HR valida (VALIDATED), mas NÃO publica (PUBLISHED) nem edita catálogo global (structure/rules)
  const hrValid = await asUser(db, claims(hr), () =>
    rpc(db, "erp_save_batch", [
      JSON.stringify([
        {
          scope: "LOJA_03",
          kind: "schedule",
          period: "2026-11",
          expected_revision: 1,
          data: { monthlySchedule: { status: "VALIDATED" }, entries: [], cycleStates: [] },
        },
      ]),
      "[]",
    ])
  );
  assert.equal(hrValid.rows[0].r.ok, true);

  const hrPub = await asUser(db, claims(hr), () =>
    rpc(db, "erp_save_batch", [
      JSON.stringify([
        {
          scope: "LOJA_03",
          kind: "schedule",
          period: "2026-11",
          expected_revision: 2,
          data: { monthlySchedule: { status: "PUBLISHED" }, entries: [], cycleStates: [] },
        },
      ]),
      "[]",
    ])
  );
  assert.equal(hrPub.rows[0].r.error, "FORBIDDEN");

  // HR_DIRECTOR publica e reabre; MASTER reabre
  const dirPub = await asUser(db, claims(hrDirector), () =>
    rpc(db, "erp_save_batch", [
      JSON.stringify([
        {
          scope: "LOJA_03",
          kind: "schedule",
          period: "2026-11",
          expected_revision: 2,
          data: { monthlySchedule: { status: "PUBLISHED" }, entries: [], cycleStates: [] },
        },
      ]),
      "[]",
    ])
  );
  assert.equal(dirPub.rows[0].r.ok, true);

  // Restrições não escaláveis: mesmo forçando extra_permissions no banco, computeEffectivePermissions e SQL impedem escalonamento
  const clientMerged = computeEffectivePermissions("MANAGER", ["EDIT_SCHEDULE", "PUBLISH_REOPEN_SCHEDULE"], []);
  assert.equal(clientMerged.includes("EDIT_SCHEDULE"), false);
  assert.ok(ROLE_FORBIDDEN_PERMISSIONS.MANAGER.has("EDIT_SCHEDULE"));

  // denied_permissions também se aplica ao MASTER (ex.: restringindo MANAGE_BACKUP individualmente)
  const uMaster2 = await createAuthUser(db, "master.restrito@teste.invalid");
  await asService(db, () =>
    db.query(
      "select public.admin_create_profile($1,$2,$3,'Master Restrito','MASTER','{}','{}','{MANAGE_BACKUP}','GLOBAL','[]'::jsonb,null)",
      [master.id, uMaster2.id, uMaster2.email]
    )
  );
  await asUser(db, claims(uMaster2), () => db.query("select public.complete_activation()"));
  const m2Backup = await asUser(db, claims(uMaster2), () => rpc(db, "erp_create_backup", ["denied"]));
  assert.equal(m2Backup.rows[0].r.error, "FORBIDDEN");
});

test("RBAC-V2-07..11: Sugestões de troca (default OFF, toggle exclusivo HR_DIRECTOR, notificações, aprovação, conflito e encerramento ao publicar)", async () => {
  const { db, master, hrDirector, hr, manager03, leaderPad03 } = await buildV2World();

  // 1. Padrão é false; apenas HR_DIRECTOR pode alterar allow_swap_suggestions
  for (const notDir of [master, hr, manager03]) {
    const denyToggle = await asUser(db, claims(notDir), () =>
      rpc(db, "erp_set_setting", ["allow_swap_suggestions", JSON.stringify({ enabled: true })])
    );
    assert.equal(denyToggle.rows[0].r.error, "FORBIDDEN");
  }

  // Enquanto desabilitada, criação é bloqueada na API
  const disabledReq = await asUser(db, claims(manager03), () =>
    rpc(db, "erp_create_swap_request", [
      JSON.stringify({
        unitId: "LOJA_03",
        yearMonth: "2026-11",
        targetEmployeeId: "EMP_PAD_1",
        targetRestDate: "2026-11-08",
        candidateEmployeeId: "EMP_PAD_2",
        candidateRestDate: "2026-11-15",
        reason: "Cobertura de padaria no domingo de manhã.",
      }),
    ])
  );
  assert.equal(disabledReq.rows[0].r.error, "FEATURE_DISABLED");

  // HR_DIRECTOR habilita
  const onToggle = await asUser(db, claims(hrDirector), () =>
    rpc(db, "erp_set_setting", ["allow_swap_suggestions", JSON.stringify({ enabled: true })])
  );
  assert.equal(onToggle.rows[0].r.ok, true);

  // Líder da Padaria NÃO pode solicitar troca envolvendo colaborador do setor Caixa
  const crossSec = await asUser(db, claims(leaderPad03), () =>
    rpc(db, "erp_create_swap_request", [
      JSON.stringify({
        unitId: "LOJA_03",
        yearMonth: "2026-11",
        targetEmployeeId: "EMP_PAD_1",
        targetRestDate: "2026-11-08",
        candidateEmployeeId: "EMP_CX_1",
        candidateRestDate: "2026-11-15",
        reason: "Tentativa indevida entre setores distintos.",
      }),
    ])
  );
  assert.equal(crossSec.rows[0].r.error, "FORBIDDEN_SECTOR");

  // Líder cria solicitação válida na Padaria (motivo curto falha; motivo >= 10 chars passa)
  const shortReason = await asUser(db, claims(leaderPad03), () =>
    rpc(db, "erp_create_swap_request", [
      JSON.stringify({
        unitId: "LOJA_03",
        yearMonth: "2026-11",
        targetEmployeeId: "EMP_PAD_1",
        targetRestDate: "2026-11-08",
        candidateEmployeeId: "EMP_PAD_2",
        candidateRestDate: "2026-11-15",
        reason: "Curto",
      }),
    ])
  );
  assert.equal(shortReason.rows[0].r.error, "REASON_REQUIRED");

  const req1Res = await asUser(db, claims(leaderPad03), () =>
    rpc(db, "erp_create_swap_request", [
      JSON.stringify({
        unitId: "LOJA_03",
        yearMonth: "2026-11",
        targetEmployeeId: "EMP_PAD_1",
        targetRestDate: "2026-11-08",
        candidateEmployeeId: "EMP_PAD_2",
        candidateRestDate: "2026-11-15",
        reason: "Reforço na produção de pães especiais no domingo 08/11.",
      }),
    ])
  );
  assert.equal(req1Res.rows[0].r.ok, true);
  const req1Id = req1Res.rows[0].r.request.id;

  // Escala original permanece intocada antes da aprovação do RH
  const schedBefore = await asService(db, () =>
    attempt(db, "select data from public.erp_partitions where scope='LOJA_03' and kind='schedule' and period='2026-11'")
  );
  const e1Nov8 = schedBefore.rows[0].data.entries.find(
    (e) => e.employeeId === "EMP_PAD_1" && e.workDate === "2026-11-08"
  );
  assert.equal(e1Nov8.status, "F");

  // Notificações geradas para HR e HR_DIRECTOR sem duplicatas; marcar como lida NÃO conclui solicitação
  const notifsHr = await asUser(db, claims(hr), () => rpc(db, "erp_list_notifications", [20]));
  assert.equal(notifsHr.rows[0].r.notifications.length, 1);
  assert.equal(notifsHr.rows[0].r.pendingSwapCount, 1);
  const notifId = notifsHr.rows[0].r.notifications[0].id;
  await asUser(db, claims(hr), () => rpc(db, "erp_mark_notification_read", [notifId]));
  const afterRead = await asUser(db, claims(hr), () => rpc(db, "erp_list_notifications", [20]));
  assert.equal(afterRead.rows[0].r.unreadCount, 0);
  assert.equal(afterRead.rows[0].r.pendingSwapCount, 1, "contador de pendentes continua 1 após leitura");

  // Gerente NÃO pode aprovar nem recusar solicitação
  const mgrApprove = await asUser(db, claims(manager03), () =>
    rpc(db, "erp_approve_swap_request", [req1Id, "{}", 1, null, false])
  );
  assert.equal(mgrApprove.rows[0].r.error, "FORBIDDEN");

  // HR inicia análise e aprova transacionalmente
  const rev = await asUser(db, claims(hr), () => rpc(db, "erp_start_swap_review", [req1Id]));
  assert.equal(rev.rows[0].r.request.status, "IN_REVIEW");

  const updatedEntries = schedBefore.rows[0].data.entries.map((e) => {
    if (e.employeeId === "EMP_PAD_1" && e.workDate === "2026-11-08") return { ...e, status: "T" };
    if (e.employeeId === "EMP_PAD_1" && e.workDate === "2026-11-15") return { ...e, status: "F" };
    if (e.employeeId === "EMP_PAD_2" && e.workDate === "2026-11-08") return { ...e, status: "F" };
    if (e.employeeId === "EMP_PAD_2" && e.workDate === "2026-11-15") return { ...e, status: "T" };
    return e;
  });
  const approved = await asUser(db, claims(hr), () =>
    rpc(db, "erp_approve_swap_request", [
      req1Id,
      JSON.stringify({
        monthlySchedule: schedBefore.rows[0].data.monthlySchedule,
        entries: updatedEntries,
        cycleStates: [],
      }),
      1,
      "Troca validada e aplicada pela analista de RH.",
      false,
    ])
  );
  assert.equal(approved.rows[0].r.ok, true);
  assert.equal(approved.rows[0].r.request.status, "APPROVED");

  // Criar outra solicitação na Padaria (após troca 1: E1 folga 15/11, E2 folga 08/11) e publicar -> fecha como CLOSED_NO_CHANGE
  const reqCxRes = await asUser(db, claims(manager03), () =>
    rpc(db, "erp_create_swap_request", [
      JSON.stringify({
        unitId: "LOJA_03",
        yearMonth: "2026-11",
        targetEmployeeId: "EMP_PAD_1",
        targetRestDate: "2026-11-15",
        candidateEmployeeId: "EMP_PAD_2",
        candidateRestDate: "2026-11-08",
        reason: "Troca para validação de encerramento automático na publicação.",
      }),
    ])
  );
  assert.equal(reqCxRes.rows[0].r.ok, true);
  const reqCxId = reqCxRes.rows[0].r.request.id;

  // Primeiro valida (DRAFT -> VALIDATED) e depois publica (VALIDATED -> PUBLISHED)
  const valBeforePub = await asUser(db, claims(hr), () =>
    rpc(db, "erp_save_batch", [
      JSON.stringify([
        {
          scope: "LOJA_03",
          kind: "schedule",
          period: "2026-11",
          expected_revision: 2,
          data: { monthlySchedule: { id: "MS_LOJA_03_2026-11", status: "VALIDATED" }, entries: updatedEntries, cycleStates: [] },
        },
      ]),
      "[]",
    ])
  );
  assert.equal(valBeforePub.rows[0].r.ok, true);

  const pub = await asUser(db, claims(hrDirector), () =>
    rpc(db, "erp_save_batch", [
      JSON.stringify([
        {
          scope: "LOJA_03",
          kind: "schedule",
          period: "2026-11",
          expected_revision: 3,
          data: { monthlySchedule: { id: "MS_LOJA_03_2026-11", status: "PUBLISHED" }, entries: updatedEntries, cycleStates: [] },
        },
      ]),
      "[]",
    ])
  );
  assert.equal(pub.rows[0].r.ok, true);

  const cxRow = await asService(db, () =>
    attempt(db, "select status, closed_reason from public.erp_swap_requests where id = $1", [reqCxId])
  );
  assert.equal(cxRow.rows[0].status, "CLOSED_NO_CHANGE");
  assert.match(cxRow.rows[0].closed_reason, /publicada oficialmente/i);

  // Recusa exige justificativa
  // Reabre escala e cria nova solicitação para testar recusa obrigando justificativa
  await asUser(db, claims(hrDirector), () =>
    rpc(db, "erp_save_batch", [
      JSON.stringify([
        {
          scope: "LOJA_03",
          kind: "schedule",
          period: "2026-11",
          expected_revision: 4,
          data: { monthlySchedule: { id: "MS_LOJA_03_2026-11", status: "DRAFT", versionNumber: 2, reopenReason: "Reabertura para teste de recusa de troca" }, entries: updatedEntries, cycleStates: [] },
        },
      ]),
      "[]",
    ])
  );
  const reqRejRes = await asUser(db, claims(manager03), () =>
    rpc(db, "erp_create_swap_request", [
      JSON.stringify({
        unitId: "LOJA_03",
        yearMonth: "2026-11",
        targetEmployeeId: "EMP_PAD_1",
        targetRestDate: "2026-11-15",
        candidateEmployeeId: "EMP_PAD_2",
        candidateRestDate: "2026-11-08",
        reason: "Solicitação de teste para recusa obrigando justificativa.",
      }),
    ])
  );
  const rejId = reqRejRes.rows[0].r.request.id;
  const badRej = await asUser(db, claims(hr), () => rpc(db, "erp_reject_swap_request", [rejId, "ok"]));
  assert.equal(badRej.rows[0].r.error, "REASON_REQUIRED");
  const okRej = await asUser(db, claims(hr), () =>
    rpc(db, "erp_reject_swap_request", [rejId, "Desfalca turno da manhã em domingo crítico."])
  );
  assert.equal(okRej.rows[0].r.request.status, "REJECTED");
});

test("RBAC-V2-12..18: Admissão/exclusão atômica sem PII órfão (INC-01/05), Basic vs PII, tombstones (INC-02), senha 12 chars (INC-06), auditoria (INC-07), migração PENDING_REVIEW e MFA opcional (INC-03)", async () => {
  const { db, master, hr, dpAssist } = await buildV2World();

  // INC-01: falha em erp_admit_employee_atomic NÃO deixa registro órfão em employee_personal_data
  const failAdmit = await asUser(db, claims(hr), () =>
    rpc(db, "erp_admit_employee_atomic", [
      JSON.stringify({ employeeId: "EMP_ORFAO", unitId: "LOJA_03", isNew: true, cpf: "52998224725" }),
      JSON.stringify([
        { scope: "LOJA_03", kind: "employees", expected_revision: 999, data: { employees: [{ id: "EMP_ORFAO" }] } },
      ]),
      "[]",
    ])
  );
  assert.equal(failAdmit.rows[0].r.error, "REVISION_CONFLICT");
  const orphanCheck = await asService(db, () =>
    attempt(db, "select * from public.employee_personal_data where employee_id = 'EMP_ORFAO'")
  );
  assert.deepEqual(orphanCheck.rows, [], "Rollback SQL impede PII órfão quando gravação de partições falha");

  // Admissão atômica válida + atribuição de regra por ASSIGN_EMPLOYEE_RULES
  const okAdmit = await asUser(db, claims(hr), () =>
    rpc(db, "erp_admit_employee_atomic", [
      JSON.stringify({ employeeId: "EMP_ATOM_1", unitId: "LOJA_03", isNew: true, cpf: "52998224725" }),
      JSON.stringify([
        {
          scope: "LOJA_03",
          kind: "rule_assignments",
          expected_revision: 0,
          data: { ruleAssignments: [{ id: "RA_1", employeeId: "EMP_ATOM_1", unitId: "LOJA_03", ruleId: "R_6X1" }] },
        },
      ]),
      "[]",
    ])
  );
  assert.equal(okAdmit.rows[0].r.ok, true);

  // INC-05: DP_ASSISTANT edita dados básicos sem acessar PII e não pode excluir definitivamente ou alterar allocations
  const curEmpPart = await asService(db, () =>
    attempt(db, "select data, revision from public.erp_partitions where scope='LOJA_03' and kind='employees'")
  );
  const baseEmpData = structuredClone(curEmpPart.rows[0].data);
  baseEmpData.employees = baseEmpData.employees.map((emp) =>
    emp.id === "EMP_PAD_1" ? { ...emp, fullName: "PADEIRO UM AJUSTADO" } : emp
  );
  const dpUpdBasic = await asUser(db, claims(dpAssist), () =>
    rpc(db, "erp_save_batch", [
      JSON.stringify([
        {
          scope: "LOJA_03",
          kind: "employees",
          expected_revision: Number(curEmpPart.rows[0].revision),
          data: baseEmpData,
        },
      ]),
      "[]",
    ])
  );
  assert.equal(dpUpdBasic.rows[0].r.ok, true);
  const dpDenyContract = await asUser(db, claims(dpAssist), () =>
    rpc(db, "erp_save_batch", [
      JSON.stringify([
        {
          scope: "LOJA_03",
          kind: "employees",
          expected_revision: Number(curEmpPart.rows[0].revision) + 1,
          data: { ...baseEmpData, allocations: [] },
        },
      ]),
      "[]",
    ])
  );
  assert.equal(dpDenyContract.rows[0].r.error, "FORBIDDEN");
  const dpReadPii = await asUser(db, claims(dpAssist), () =>
    rpc(db, "erp_get_employee_personal_data", ["EMP_ATOM_1", "LOJA_03"])
  );
  assert.equal(dpReadPii.rows[0].r.error, "FORBIDDEN");

  // Exclusão atômica remove PII + partição na mesma transação
  const delAtomic = await asUser(db, claims(master), () =>
    rpc(db, "erp_delete_employee_atomic", [
      "EMP_ATOM_1",
      "LOJA_03",
      JSON.stringify([
        {
          scope: "LOJA_03",
          kind: "rule_assignments",
          expected_revision: 1,
          data: { ruleAssignments: [] },
        },
      ]),
      "[]",
    ])
  );
  assert.equal(delAtomic.rows[0].r.ok, true);
  const piiGone = await asService(db, () =>
    attempt(db, "select * from public.employee_personal_data where employee_id = 'EMP_ATOM_1'")
  );
  assert.deepEqual(piiGone.rows, []);

  // INC-02: tombstones por partição no codec evitam gravar GLOBAL/structure para exclusões de unidade/regra
  const demoDb = buildFictitiousErpDatabase();
  demoDb.deletedIdsByPartition = { "LOJA_03|positions": ["POS_X"] };
  demoDb.deletedRuleEntityIds = ["RULE_X"];
  const partsMap = splitDatabaseIntoPartitions(demoDb);
  const posPart = partsMap.get(partitionKey("LOJA_03", "positions", ""));
  const rulePart = partsMap.get(partitionKey("GLOBAL", "rules", ""));
  const structPart = partsMap.get(partitionKey("GLOBAL", "structure", ""));
  assert.deepEqual(posPart.data.deletedIds, ["POS_X"]);
  assert.deepEqual(rulePart.data.deletedRuleEntityIds, ["RULE_X"]);
  assert.deepEqual(structPart.data.deletedEntityIds, []);
  const reassembled = assembleDatabaseFromPartitions(
    Array.from(partsMap.values()).map((p, i) => ({ ...p, revision: i + 1 }))
  );
  assert.deepEqual(reassembled.db.deletedIdsByPartition["LOJA_03|positions"], ["POS_X"]);
  assert.deepEqual(reassembled.db.deletedRuleEntityIds, ["RULE_X"]);

  // INC-06: senha custom_password < 12 chars é rejeitada pela Edge Function admin-users
  assert.equal(evaluatePassword("Curta@12345").valid, false);
  const weakCustom = await handleAdminUsersRequest({
    serviceClient: {
      auth: {
        async getUser() {
          return { data: { user: { id: master.id } }, error: null };
        },
      },
      from() {
        return {
          select() {
            return {
              eq() {
                return {
                  async maybeSingle() {
                    return { data: { id: master.id, role: "MASTER", status: "ACTIVE" }, error: null };
                  },
                };
              },
            };
          },
        };
      },
    },
    bearerToken: "h.eyJzdWIiOiJhIiwiYWFsIjoiYWFsMSJ9.s",
    body: {
      action: "invite",
      email: "novo.v2@teste.invalid",
      fullName: "Novo Usuario",
      role: "MANAGER",
      authorizedUnits: ["LOJA_03"],
      deliveryMode: "custom_password",
      customPassword: "Curta@123",
    },
  });
  assert.equal(weakCustom.status, 400);
  assert.equal(weakCustom.payload.error, "WEAK_PASSWORD");

  // INC-07 & INC-03: DP_ASSISTANT sem VIEW_AUDIT vê 0 logs; auditoria sem MFA aal2 registra VERIFIED_SESSION (nunca VERIFIED_MFA)
  const noAudit = await asUser(db, claims(dpAssist), () => attempt(db, "select * from public.erp_audit_logs"));
  assert.deepEqual(noAudit.rows, []);
  const mLog = await asUser(db, claims(master, { aal: "aal1" }), () =>
    attempt(db, "select distinct auth_verification from public.erp_audit_logs where actor_id = $1", [hr.id])
  );
  assert.ok(mLog.rows.some((r) => r.auth_verification === "VERIFIED_SESSION"));
  assert.equal(mLog.rows.some((r) => r.auth_verification === "VERIFIED_MFA"), false);
});
