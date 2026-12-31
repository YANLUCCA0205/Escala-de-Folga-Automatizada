// =============================================================================
// TESTES DO MÓDULO DE GESTÃO DE COLABORADORES, MATRÍCULA AUTOMÁTICA E LGPD
// Cobre:
//   1. Validações puras, máscaras, nomes organizacionais e timeline (employeeDomain.js)
//   2. Segurança e atomicidade no PostgreSQL real (PGlite): matrícula automática,
//      imutabilidade de matrícula, proteção RBAC/unidade de dados pessoais (PII)
//      e ausência de PII em logs de auditoria e partições.
//   3. Renderização SSR das novas telas (Listagem, Cadastro e Ficha Individual).
// =============================================================================

import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

import {
  isValidCpf,
  formatCpf,
  maskCpf,
  formatPositionDisplay,
  formatPositionLocationLine,
  formatRateioUnitsDisplay,
  validateEmployeeCreation,
  canDeleteAllocationSafely,
  buildEmployeeFunctionalTimeline,
  stripSensitivePersonalFields,
} from "../domain/employeeDomain.js";
import { ErpRepository } from "../services/erpRepository.js";
import { applyOpenEndedEffectiveEntry } from "../domain/businessRulesValidator.js";

import {
  createDatabase,
  createAuthUser,
  claims,
  asUser,
  asService,
  attempt,
} from "./helpers/pgHarness.js";

const rpc = (db, fn, args = []) => {
  const placeholders = args.map((_, i) => `$${i + 1}`).join(", ");
  return attempt(db, `select public.${fn}(${placeholders}) as r`, args);
};

test("EMP-01: Validação de CPF, formatação humana de postos/unidades e proteção contra exclusão de alocação histórica", () => {
  // CPF válido e inválidos
  assert.equal(isValidCpf("52998224725"), true);
  assert.equal(isValidCpf("529.982.247-25"), true);
  assert.equal(isValidCpf("111.111.111-11"), false);
  assert.equal(isValidCpf("52998224720"), false);
  assert.equal(formatCpf("52998224725"), "529.982.247-25");
  assert.equal(maskCpf("52998224725"), "***.982.247-**");

  // Resolução humana sem códigos técnicos
  const unitsById = {
    UNIT_FILIAL_II_400: { id: "UNIT_FILIAL_II_400", name: "Loja 03" },
    UNIT_LJ01: { id: "UNIT_LJ01", name: "Loja 01" },
  };
  const sectorsById = {
    SEC_ADM: { id: "SEC_ADM", name: "Administrativo Operacional" },
  };
  const rolesById = {
    ROLE_GERENTE: { id: "ROLE_GERENTE", name: "Gerente" },
  };
  const pos = {
    id: "POS_01",
    code: "01",
    title: "GERENTE 01",
    unitId: "UNIT_FILIAL_II_400",
    sectorId: "SEC_ADM",
    roleId: "ROLE_GERENTE",
  };

  assert.equal(formatPositionDisplay(pos, rolesById), "Gerente — Posto 01");
  assert.equal(
    formatPositionLocationLine(pos, unitsById, sectorsById),
    "Loja 03 · Administrativo Operacional"
  );
  assert.equal(
    formatRateioUnitsDisplay(["UNIT_FILIAL_II_400", "UNIT_LJ01"], unitsById),
    "Loja 03, Loja 01"
  );

  // Proteção de exclusão de alocação única e de competência publicada
  const alloc1 = { id: "A1", unitId: "UNIT_LJ01", startDate: "2026-10-01", endDate: null };
  const alloc2 = { id: "A2", unitId: "UNIT_LJ01", startDate: "2026-11-01", endDate: null };
  assert.equal(
    canDeleteAllocationSafely({ alloc: alloc1, employeeAllocs: [alloc1], monthlySchedules: [] }).allowed,
    false
  );
  assert.equal(
    canDeleteAllocationSafely({
      alloc: alloc1,
      employeeAllocs: [alloc1, alloc2],
      monthlySchedules: [{ unitId: "UNIT_LJ01", yearMonth: "2026-10", status: "PUBLISHED" }],
    }).allowed,
    false
  );
  assert.equal(
    canDeleteAllocationSafely({
      alloc: alloc2,
      employeeAllocs: [alloc1, alloc2],
      monthlySchedules: [{ unitId: "UNIT_LJ01", yearMonth: "2026-10", status: "PUBLISHED" }],
    }).allowed,
    true
  );

  // Remoção defensiva de campos PII do objeto operacional
  const clean = stripSensitivePersonalFields({
    id: "EMP_1",
    fullName: "MARIA SILVA",
    cpf: "529.982.247-25",
    rg: "12345",
    address: { city: "Fortaleza" },
  });
  assert.equal("cpf" in clean, false);
  assert.equal("rg" in clean, false);
  assert.equal("address" in clean, false);
  assert.equal(clean.fullName, "MARIA SILVA");
});

test("EMP-02: Validação de cadastro de colaborador exige campos essenciais, valida relacionamentos e evita duplicidade", () => {
  const db = {
    companies: [{ id: "C1", tradeName: "União" }],
    units: [{ id: "U1", companyId: "C1", name: "Loja 01" }],
    sectors: [{ id: "S1", name: "Frente de Loja" }],
    roles: [{ id: "R1", name: "Operador de Caixa" }],
    workPositions: [{ id: "P1", unitId: "U1", sectorId: "S1", roleId: "R1", code: "01" }],
    workShifts: [{ id: "SH1", name: "Manhã", shiftPeriod: "MANHÃ" }],
    scheduleRules: [{ id: "RL1", code: "6X1", name: "6x1" }],
    employees: [
      {
        id: "E_EXIST",
        fullName: "ANA CLARA",
        hireDate: "2026-01-10",
        homeUnitId: "U1",
        externalRegistrationCode: "DP-100",
      },
    ],
  };

  const ok = validateEmployeeCreation({
    form: {
      fullName: "CARLOS ALBERTO",
      hireDate: "2026-11-01",
      companyId: "C1",
      unitId: "U1",
      sectorId: "S1",
      roleId: "R1",
      workPositionId: "P1",
      workShiftId: "SH1",
      scheduleRuleId: "RL1",
      effectiveStartDate: "2026-11-01",
    },
    personalData: {},
    db,
  });
  assert.equal(ok.valid, true);

  const dup = validateEmployeeCreation({
    form: {
      fullName: "ANA CLARA",
      hireDate: "2026-01-10",
      companyId: "C1",
      unitId: "U1",
      workPositionId: "P1",
      workShiftId: "SH1",
      scheduleRuleId: "RL1",
      effectiveStartDate: "2026-01-10",
      externalRegistrationCode: "DP-100",
    },
    personalData: { cpf: "111.111.111-11" },
    db,
  });
  assert.equal(dup.valid, false);
  assert.ok(dup.errors.fullName);
  assert.ok(dup.errors.externalRegistrationCode);
  assert.ok(dup.errors.cpf);
});

test("EMP-03: Timeline funcional consolida admissão, movimentações, férias e desligamento com nomes humanos", () => {
  const tl = buildEmployeeFunctionalTimeline({
    employee: {
      id: "E1",
      fullName: "JOÃO PEDRO",
      hireDate: "2026-01-01",
      homeUnitId: "UNIT_LJ01",
      terminationDate: "2026-11-25",
    },
    allocations: [
      {
        id: "AL1",
        employeeId: "E1",
        workPositionId: "P1",
        unitId: "UNIT_LJ01",
        sectorId: "S1",
        roleId: "R1",
        workShiftId: "SH1",
        scheduleRuleId: "RL1",
        startDate: "2026-01-01",
        endDate: "2026-06-30",
        transferReason: "Admissão",
      },
      {
        id: "AL2",
        employeeId: "E1",
        workPositionId: "P2",
        unitId: "UNIT_LJ02",
        sectorId: "S2",
        roleId: "R2",
        workShiftId: "SH1",
        scheduleRuleId: "RL1",
        startDate: "2026-07-01",
        endDate: null,
        transferReason: "Promoção e transferência",
      },
    ],
    unavailabilityEvents: [
      {
        id: "U1",
        employeeId: "E1",
        eventType: "VACATION",
        startDate: "2026-09-01",
        endDate: "2026-09-15",
      },
    ],
    unitsById: {
      UNIT_LJ01: { id: "UNIT_LJ01", name: "Loja 01" },
      UNIT_LJ02: { id: "UNIT_LJ02", name: "Loja 02" },
    },
    sectorsById: {
      S1: { id: "S1", name: "Frente de Loja" },
      S2: { id: "S2", name: "Administrativo" },
    },
    rolesById: {
      R1: { id: "R1", name: "Operador" },
      R2: { id: "R2", name: "Gerente" },
    },
    positionsById: {
      P1: { id: "P1", code: "01", title: "OPERADOR 01", roleId: "R1" },
      P2: { id: "P2", code: "01", title: "GERENTE 01", roleId: "R2" },
    },
    shiftsById: { SH1: { id: "SH1", name: "Comercial", entryTime: "08:00", effectiveExitTime: "16:20" } },
    rulesById: { RL1: { id: "RL1", code: "6X1", name: "6x1" } },
  });

  const visibleTimeline = tl.map((x) => ({ ...x, rawAlloc: undefined }));
  const joined = JSON.stringify(visibleTimeline);
  assert.equal(joined.includes("UNIT_LJ01"), false);
  assert.equal(joined.includes("UNIT_LJ02"), false);
  assert.ok(tl.some((x) => x.category === "Admissão"));
  assert.ok(tl.some((x) => x.category === "Promoção e transferência"));
  assert.ok(tl.some((x) => x.category === "Afastamento"));
  assert.ok(tl.some((x) => x.category === "Desligamento"));
});

test("EMP-04 (PostgreSQL Real): Geração automática de matrícula sem reutilização, imutabilidade e proteção RBAC/LGPD de PII", async () => {
  const db = await createDatabase();
  const master = await createAuthUser(db, "master.emp@teste.invalid");
  await asService(db, () =>
    db.query("select public.admin_bootstrap_first_master($1,$2,$3)", [master.id, master.email, "Master"])
  );
  await asUser(db, claims(master), () => db.query("select public.complete_activation()"));

  const mk = async (email, name, role, units, scopeType = "UNIT") => {
    const u = await createAuthUser(db, email);
    await asService(db, () =>
      db.query(
        "select public.admin_create_profile($1,$2,$3,$4,$5,$6,'{}','{}',$7,'[]'::jsonb,null)",
        [master.id, u.id, email, name, role, units, scopeType]
      )
    );
    await asUser(db, claims(u), () => db.query("select public.complete_activation()"));
    return u;
  };

  const hrLj03 = await mk("hr03@teste.invalid", "RH 03", "HR", ["LOJA_03"], "UNIT");
  const managerLj03 = await mk("mgr03@teste.invalid", "Gerente 03", "MANAGER", ["LOJA_03"], "UNIT");
  const dpAuxLj03 = await mk("dpaux03@teste.invalid", "Aux DP 03", "DP_ASSISTANT", ["LOJA_03"], "UNIT");
  const hrLj01 = await mk("hr01@teste.invalid", "RH 01", "HR", ["LOJA_01"], "UNIT");

  await asService(db, () =>
    db.query("insert into public.erp_partitions (scope,kind,period,data) values ('LOJA_03','employees','','{\"employees\":[{\"id\":\"EMP_LEGADO\",\"registrationCode\":\"MAT-10001\",\"fullName\":\"LEGADO PRESERVADO\"}]}'::jsonb)")
  );

  // 1. Alocação automática salta matrícula legada existente (MAT-10001 -> MAT-10002), é idempotente e nunca reutiliza
  const alloc1 = await asUser(db, claims(hrLj03), () =>
    rpc(db, "erp_allocate_employee_registration", ["EMP_NEW_1", "LOJA_03"])
  );
  assert.equal(alloc1.rows[0].r.ok, true);
  assert.equal(alloc1.rows[0].r.registrationCode, "MAT-10002");

  const alloc1Repeat = await asUser(db, claims(hrLj03), () =>
    rpc(db, "erp_allocate_employee_registration", ["EMP_NEW_1", "LOJA_03"])
  );
  assert.equal(alloc1Repeat.rows[0].r.registrationCode, "MAT-10002");

  const alloc2 = await asUser(db, claims(hrLj03), () =>
    rpc(db, "erp_allocate_employee_registration", ["EMP_NEW_2", "LOJA_03"])
  );
  assert.equal(alloc2.rows[0].r.registrationCode, "MAT-10003");

  // 2. Tentativa de alteração manual da matrícula de colaborador existente em erp_save_batch é recusada
  const tamper = await asUser(db, claims(hrLj03), () =>
    rpc(db, "erp_save_batch", [
      JSON.stringify([
        {
          scope: "LOJA_03",
          kind: "employees",
          expected_revision: 1,
          data: {
            employees: [
              { id: "EMP_LEGADO", registrationCode: "MAT-99999", fullName: "LEGADO PRESERVADO" },
            ],
          },
        },
      ]),
      "[]",
    ])
  );
  assert.equal(tamper.rows[0].r.ok, false);
  assert.equal(tamper.rows[0].r.error, "REGISTRATION_CODE_IMMUTABLE");

  // 3. erp_save_batch remove chaves PII caso enviadas acidentalmente em partições
  const saveWithAccidentalPii = await asUser(db, claims(hrLj03), () =>
    rpc(db, "erp_save_batch", [
      JSON.stringify([
        {
          scope: "LOJA_03",
          kind: "employees",
          expected_revision: 1,
          data: {
            employees: [
              {
                id: "EMP_LEGADO",
                registrationCode: "MAT-10001",
                fullName: "LEGADO PRESERVADO",
                cpf: "529.982.247-25",
                rg: "998877",
              },
            ],
          },
        },
      ]),
      "[]",
    ])
  );
  assert.equal(saveWithAccidentalPii.rows[0].r.ok, true);
  const partRow = await asService(db, () =>
    attempt(db, "select data from public.erp_partitions where scope='LOJA_03' and kind='employees'")
  );
  assert.equal("cpf" in partRow.rows[0].data.employees[0], false);
  assert.equal("rg" in partRow.rows[0].data.employees[0], false);

  // 4. Dados pessoais (PII): validação de CPF, unicidade, RBAC V2 e isolamento de unidade
  const badCpf = await asUser(db, claims(hrLj03), () =>
    rpc(db, "erp_upsert_employee_personal_data", [
      JSON.stringify({ employeeId: "EMP_NEW_1", unitId: "LOJA_03", isNew: true, cpf: "111.111.111-11" }),
    ])
  );
  assert.equal(badCpf.rows[0].r.error, "INVALID_CPF");

  const okPii = await asUser(db, claims(hrLj03), () =>
    rpc(db, "erp_upsert_employee_personal_data", [
      JSON.stringify({
        employeeId: "EMP_NEW_1",
        unitId: "LOJA_03",
        isNew: true,
        cpf: "52998224725",
        rg: "2001009988",
        phone: "(85) 99999-1111",
        personalEmail: "teste@exemplo.invalid",
      }),
    ])
  );
  assert.equal(okPii.rows[0].r.ok, true);

  const dupCpf = await asUser(db, claims(hrLj03), () =>
    rpc(db, "erp_upsert_employee_personal_data", [
      JSON.stringify({ employeeId: "EMP_NEW_2", unitId: "LOJA_03", isNew: true, cpf: "529.982.247-25" }),
    ])
  );
  assert.equal(dupCpf.rows[0].r.error, "DUPLICATE_CPF");

  // MANAGER, DP_ASSISTANT e RH de outra unidade não lêem PII da LOJA_03
  for (const who of [managerLj03, dpAuxLj03, hrLj01]) {
    const r = await asUser(db, claims(who), () =>
      rpc(db, "erp_get_employee_personal_data", ["EMP_NEW_1", "LOJA_03"])
    );
    assert.equal(r.rows[0].r.ok, false);
    assert.ok(["FORBIDDEN", "FORBIDDEN_UNIT"].includes(r.rows[0].r.error));
  }

  // RH autorizado da LOJA_03 lê normalmente
  const readOk = await asUser(db, claims(hrLj03), () =>
    rpc(db, "erp_get_employee_personal_data", ["EMP_NEW_1", "LOJA_03"])
  );
  assert.equal(readOk.rows[0].r.ok, true);
  assert.equal(readOk.rows[0].r.data.cpf, "529.982.247-25");

  // MASTER mantém acesso mesmo com permissões ausentes na tabela
  await asService(db, () =>
    db.query(
      "delete from public.erp_role_permissions where role = 'MASTER' and permission in ('VIEW_EMPLOYEE_PII', 'MANAGE_EMPLOYEES_CONTRACT')"
    )
  );
  try {
    const masterAlloc = await asUser(db, claims(master), () =>
      rpc(db, "erp_allocate_employee_registration", ["EMP_MASTER_1", "LOJA_03"])
    );
    assert.equal(masterAlloc.rows[0].r.ok, true);

    const masterReadPii = await asUser(db, claims(master), () =>
      rpc(db, "erp_get_employee_personal_data", ["EMP_NEW_1", "LOJA_03"])
    );
    assert.equal(masterReadPii.rows[0].r.ok, true);
    assert.equal(masterReadPii.rows[0].r.data.cpf, "529.982.247-25");

    const masterWritePii = await asUser(db, claims(master), () =>
      rpc(db, "erp_upsert_employee_personal_data", [
        JSON.stringify({
          employeeId: "EMP_MASTER_1",
          unitId: "LOJA_03",
          isNew: true,
          phone: "(85) 98888-0000",
        }),
      ])
    );
    assert.equal(masterWritePii.rows[0].r.ok, true);
  } finally {
    await asService(db, () =>
      db.query(
        "insert into public.erp_role_permissions (role, permission) values ('MASTER','VIEW_EMPLOYEE_PII'), ('MASTER','MANAGE_EMPLOYEES_CONTRACT') on conflict do nothing"
      )
    );
  }

  // Diagnóstico amigável do frontend quando PostgREST retorna PGRST202 / schema cache desatualizado
  const staleClient = {
    rpc: async () => ({
      data: null,
      error: {
        code: "PGRST202",
        message: "Could not find the function public.erp_allocate_employee_registration(p_employee_id, p_unit_id) in the schema cache",
      },
    }),
  };
  await assert.rejects(
    () => ErpRepository.allocateEmployeeRegistration(staleClient, { employeeId: "E_X", unitId: "LOJA_03" }),
    (err) =>
      err?.code === "RPC_SCHEMA_OUTDATED" &&
      err.message.includes("migration") &&
      !err.message.includes("Could not find the function")
  );

  // Logs de auditoria nunca expõem CPF/RG
  const logs = await asService(db, () =>
    attempt(db, "select summary, before_state, after_state from public.erp_audit_logs")
  );
  const logsText = JSON.stringify(logs.rows);
  assert.equal(logsText.includes("529.982.247-25"), false);
  assert.equal(logsText.includes("2001009988"), false);

  // Exclusão administrativa por MASTER remove PII mas mantém matrícula bloqueada contra reuso
  const delPii = await asUser(db, claims(master, { aal: "aal2" }), () =>
    rpc(db, "erp_delete_employee_personal_data", ["EMP_NEW_1", "LOJA_03"])
  );
  assert.equal(delPii.rows[0].r.ok, true);
  const alloc3 = await asUser(db, claims(hrLj03), () =>
    rpc(db, "erp_allocate_employee_registration", ["EMP_NEW_3", "LOJA_03"])
  );
  assert.equal(alloc3.rows[0].r.registrationCode, "MAT-10005");
});

test("EMP-05 (SSR): Listagem profissional refinada, cadastro progressivo em 5 etapas e ficha consolidada", async () => {
  const vite = await createServer({
    cacheDir: path.join(os.tmpdir(), "uniao-erp-vite-emp-test"),
    server: { middlewareMode: true, hmr: false, watch: null },
    appType: "custom",
    logLevel: "silent",
  });

  try {
    const { default: EmployeesAndAvailabilityModule } = await vite.ssrLoadModule(
      "/src/modules/EmployeesAndAvailabilityModule.jsx"
    );
    const { default: EmployeeCreatePage } = await vite.ssrLoadModule(
      "/src/modules/employees/EmployeeCreatePage.jsx"
    );
    const { default: EmployeeDetailPage } = await vite.ssrLoadModule(
      "/src/modules/employees/EmployeeDetailPage.jsx"
    );

    const db = {
      companies: [{ id: "C1", tradeName: "União Supermercados", legalName: "União Ltda" }],
      units: [{ id: "UNIT_FILIAL_II_400", code: "LJ03", name: "Loja 03", companyId: "C1", active: true }],
      sectors: [{ id: "SEC_1", name: "Administrativo Operacional" }],
      roles: [{ id: "ROLE_1", name: "Gerente" }],
      workShifts: [{ id: "SH_1", name: "Comercial", shiftPeriod: "MANHÃ", entryTime: "08:00", effectiveExitTime: "16:20" }],
      scheduleRules: [{ id: "RL_1", code: "6X1", name: "6x1 Flexível" }],
      workPositions: [
        {
          id: "POS_1",
          unitId: "UNIT_FILIAL_II_400",
          sectorId: "SEC_1",
          roleId: "ROLE_1",
          code: "01",
          title: "GERENTE 01",
          status: "FILLED",
        },
      ],
      employees: [
        {
          id: "EMP_1",
          registrationCode: "MAT-10001",
          fullName: "MARIA OLIVEIRA",
          homeUnitId: "UNIT_FILIAL_II_400",
          hireDate: "2026-01-10",
          employmentStatus: "ACTIVE",
        },
      ],
      allocations: [
        {
          id: "AL_1",
          employeeId: "EMP_1",
          workPositionId: "POS_1",
          unitId: "UNIT_FILIAL_II_400",
          sectorId: "SEC_1",
          roleId: "ROLE_1",
          workShiftId: "SH_1",
          scheduleRuleId: "RL_1",
          startDate: "2026-01-10",
          endDate: null,
        },
      ],
      unavailabilityEvents: [],
      ruleAssignments: [],
      monthlySchedules: [],
    };

    // 1. Listagem principal: ordem Matrícula -> Nome completo, contagem, seletor de colunas, sem Central nem UNIT_FILIAL_II_400
    const listHtml = renderToStaticMarkup(
      createElement(EmployeesAndAvailabilityModule, {
        db,
        selectedUnitId: "UNIT_FILIAL_II_400",
        selectedYearMonth: "2026-11",
        onMutateDb: () => {},
      })
    );
    assert.ok(listHtml.includes("Cadastrar colaborador"));
    assert.ok(listHtml.includes("MARIA OLIVEIRA"));
    assert.ok(listHtml.includes("MAT-10001"));
    assert.ok(listHtml.includes("Loja 03"));
    assert.ok(listHtml.includes("Administrativo Operacional"));
    assert.ok(listHtml.includes("Colunas"));
    assert.ok(listHtml.includes("Exibindo"));
    assert.ok(
      listHtml.indexOf("Matrícula") < listHtml.indexOf("Nome completo"),
      "Coluna Matrícula deve preceder Nome completo"
    );
    assert.equal(listHtml.includes("Central / Promover"), false);
    assert.equal(listHtml.includes("Cadastrar &amp; Alocar"), false);
    assert.equal(listHtml.includes("UNIT_FILIAL_II_400"), false);

    // 2. Página dedicada de cadastro progressivo (5 etapas): exibe Etapa 1 de 5 sem renderizar formulários das demais etapas simultaneamente
    const createHtml = renderToStaticMarkup(
      createElement(EmployeeCreatePage, {
        db,
        selectedUnitId: "UNIT_FILIAL_II_400",
        onMutateDb: () => {},
        onCancel: () => {},
      })
    );
    const stripTags = (html) => html.replace(/<[^>]+>/g, " ");
    const createText = stripTags(createHtml);
    assert.ok(createText.includes("Etapa 1 de 5"));
    assert.ok(createText.includes("1. Identificação"));
    assert.ok(createText.includes("Matrícula interna automática"));
    assert.equal(createText.includes("Data de admissão"), false);
    assert.equal(createText.includes("Posto / vaga operacional"), false);
    assert.equal(createText.includes("Endereço residencial"), false);
    assert.equal(createText.includes("UNIT_FILIAL_II_400"), false);

    // 3. Ficha individual: cabeçalho + 5 abas + Visão geral consolidada sem campos de desligamento para ativo + sem UNIT_FILIAL_II_400
    const detailHtml = renderToStaticMarkup(
      createElement(EmployeeDetailPage, {
        db,
        employee: db.employees[0],
        activeReferenceDate: "2026-11-01",
        canManageEmployees: true,
        canTransferEmployees: true,
        canManageUnavailability: true,
        canViewPii: true,
        canAdminDelete: true,
        onMutateDb: () => {},
        onBack: () => {},
      })
    );
    assert.ok(detailHtml.includes("MARIA OLIVEIRA"));
    assert.ok(detailHtml.includes("MAT-10001"));
    assert.ok(detailHtml.includes("Visão geral"));
    assert.ok(detailHtml.includes("Alocação vigente"));
    assert.ok(detailHtml.includes("Jornada e regra de escala vigentes"));
    assert.ok(detailHtml.includes("Dados pessoais"));
    assert.ok(detailHtml.includes("Vínculo profissional"));
    assert.ok(detailHtml.includes("Jornada e escala"));
    assert.ok(detailHtml.includes("Histórico funcional"));
    assert.ok(detailHtml.includes("Gerente — Posto 01"));
    assert.equal(detailHtml.includes("Desligamento registrado"), false);
    assert.equal(detailHtml.includes("Central de Gestão"), false);
    assert.equal(stripTags(detailHtml).includes("UNIT_FILIAL_II_400"), false);

    // 4. EMP-06: Controle LGPD na aba Dados pessoais (acesso autorizado vs bloqueado com terminologia jurídica correta)
    const piiAllowedHtml = renderToStaticMarkup(
      createElement(EmployeeDetailPage, {
        db,
        employee: db.employees[0],
        activeReferenceDate: "2026-11-01",
        canViewPii: true,
        canManageEmployees: true,
        initialTab: "personal",
        onMutateDb: () => {},
        onBack: () => {},
      })
    );
    assert.ok(piiAllowedHtml.includes("Dados pessoais protegidos"));
    assert.equal(piiAllowedHtml.includes("Acesso restrito a dados pessoais protegidos (LGPD)"), false);

    const piiBlockedHtml = renderToStaticMarkup(
      createElement(EmployeeDetailPage, {
        db,
        employee: db.employees[0],
        activeReferenceDate: "2026-11-01",
        canViewPii: false,
        canManageEmployees: false,
        initialTab: "personal",
        onMutateDb: () => {},
        onBack: () => {},
      })
    );
    assert.ok(piiBlockedHtml.includes("Acesso restrito a dados pessoais protegidos (LGPD)"));
    assert.ok(piiBlockedHtml.includes("dados pessoais protegidos"));
    assert.equal(piiBlockedHtml.includes("CPF, RG, Data de nascimento"), false);
  } finally {
    await vite.close();
  }
});

test("EMP-07: Correção de jornada/regra na mesma data ou data anterior substitui vigência sem inverter datas", () => {
  // Cenário real: alocação desde 2018-07-16 e regra lançada em 2027-01-01; correção em 2027-01-01
  const allocs = [
    { id: "A_OLD", employeeId: "EMP_1", workPositionId: "POS_1", startDate: "2018-07-16", endDate: null },
    { id: "A_OTHER", employeeId: "EMP_2", workPositionId: "POS_2", startDate: "2027-01-01", endDate: null },
  ];
  const allocRes = applyOpenEndedEffectiveEntry(allocs, {
    employeeId: "EMP_1",
    startDate: "2027-01-01",
    startKey: "startDate",
    endKey: "endDate",
    newEntry: { id: "A_NEW", employeeId: "EMP_1", workPositionId: "POS_1", startDate: "2027-01-01", endDate: null },
  });
  assert.equal(allocRes.closed.length, 1);
  assert.equal(allocRes.replaced.length, 0);
  const oldAlloc = allocRes.records.find((a) => a.id === "A_OLD");
  assert.equal(oldAlloc.endDate, "2026-12-31");
  assert.equal(allocRes.records.find((a) => a.id === "A_NEW")?.startDate, "2027-01-01");
  assert.equal(allocRes.records.find((a) => a.id === "A_OTHER")?.endDate, null);

  const rules = [
    { id: "RA_HIST", employeeId: "EMP_1", ruleId: "R_OLD", effectiveFrom: "2025-01-01", effectiveTo: "2026-12-31" },
    { id: "RA_SAME", employeeId: "EMP_1", ruleId: "R_WRONG", effectiveFrom: "2027-01-01", effectiveTo: null },
    { id: "RA_OTHER", employeeId: "EMP_2", ruleId: "R_KEEP", effectiveFrom: "2027-01-01", effectiveTo: null },
  ];
  const raRes = applyOpenEndedEffectiveEntry(rules, {
    employeeId: "EMP_1",
    startDate: "2027-01-01",
    startKey: "effectiveFrom",
    endKey: "effectiveTo",
    newEntry: {
      id: "RA_NEW",
      employeeId: "EMP_1",
      ruleId: "R_FIXED",
      effectiveFrom: "2027-01-01",
      effectiveTo: null,
      reason: "Correção de Regra de Escala",
    },
  });
  // Substitui no mesmo ID sem criar data final anterior à inicial
  assert.equal(raRes.replaced.length, 1);
  assert.equal(raRes.created.id, "RA_SAME");
  const emp1Rules = raRes.records.filter((r) => r.employeeId === "EMP_1");
  assert.equal(emp1Rules.length, 2);
  for (const r of emp1Rules) {
    assert.ok(!r.effectiveTo || r.effectiveTo >= r.effectiveFrom);
  }
  const activeEmp1 = emp1Rules.find((r) => r.effectiveTo === null);
  assert.equal(activeEmp1.id, "RA_SAME");
  assert.equal(activeEmp1.ruleId, "R_FIXED");
  assert.equal(raRes.records.find((r) => r.id === "RA_OTHER")?.ruleId, "R_KEEP");

  // Correção com data anterior a lançamento futuro errado: encerra anterior na véspera e substitui o futuro
  const futureRules = [
    { id: "RA_BASE", employeeId: "EMP_1", ruleId: "R_1", effectiveFrom: "2026-01-01", effectiveTo: "2027-01-04" },
    { id: "RA_FUTURE", employeeId: "EMP_1", ruleId: "R_WRONG", effectiveFrom: "2027-01-05", effectiveTo: null },
  ];
  const backRes = applyOpenEndedEffectiveEntry(futureRules, {
    employeeId: "EMP_1",
    startDate: "2027-01-01",
    startKey: "effectiveFrom",
    endKey: "effectiveTo",
    newEntry: { id: "RA_FIX", employeeId: "EMP_1", ruleId: "R_2", effectiveFrom: "2027-01-01", effectiveTo: null },
  });
  assert.equal(backRes.records.find((r) => r.id === "RA_BASE")?.effectiveTo, "2026-12-31");
  assert.equal(backRes.records.find((r) => r.id === "RA_FUTURE"), undefined);
  assert.equal(backRes.records.find((r) => r.id === "RA_FIX")?.effectiveFrom, "2027-01-01");
  assert.equal(backRes.replaced.length, 1);
});
