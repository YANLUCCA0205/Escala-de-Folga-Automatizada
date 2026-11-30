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

  const mk = async (email, name, role, units) => {
    const u = await createAuthUser(db, email);
    await asService(db, () =>
      db.query("select public.admin_create_profile($1,$2,$3,$4,$5,$6,'{}','{}')", [
        master.id, u.id, email, name, role, units,
      ])
    );
    await asUser(db, claims(u), () => db.query("select public.complete_activation()"));
    return u;
  };

  const managerLj03 = await mk("mgr03@teste.invalid", "Gerente 03", "MANAGER", ["LOJA_03"]);
  const operatorLj03 = await mk("op03@teste.invalid", "Operador 03", "OPERATOR", ["LOJA_03"]);
  const managerLj01 = await mk("mgr01@teste.invalid", "Gerente 01", "MANAGER", ["LOJA_01"]);
  const viewerLj03 = await mk("view03@teste.invalid", "Viewer 03", "VIEWER", ["LOJA_03"]);

  await asService(db, () =>
    db.query("insert into public.erp_partitions (scope,kind,period,data) values ('LOJA_03','employees','','{\"employees\":[{\"id\":\"EMP_LEGADO\",\"registrationCode\":\"MAT-10001\",\"fullName\":\"LEGADO PRESERVADO\"}]}'::jsonb)")
  );

  // 1. Alocação automática salta matrícula legada existente (MAT-10001 -> MAT-10002), é idempotente e nunca reutiliza
  const alloc1 = await asUser(db, claims(managerLj03), () =>
    rpc(db, "erp_allocate_employee_registration", ["EMP_NEW_1", "LOJA_03"])
  );
  assert.equal(alloc1.rows[0].r.ok, true);
  assert.equal(alloc1.rows[0].r.registrationCode, "MAT-10002");

  const alloc1Repeat = await asUser(db, claims(managerLj03), () =>
    rpc(db, "erp_allocate_employee_registration", ["EMP_NEW_1", "LOJA_03"])
  );
  assert.equal(alloc1Repeat.rows[0].r.registrationCode, "MAT-10002");

  const alloc2 = await asUser(db, claims(managerLj03), () =>
    rpc(db, "erp_allocate_employee_registration", ["EMP_NEW_2", "LOJA_03"])
  );
  assert.equal(alloc2.rows[0].r.registrationCode, "MAT-10003");

  // 2. Tentativa de alteração manual da matrícula de colaborador existente em erp_save_batch é recusada
  const tamper = await asUser(db, claims(managerLj03), () =>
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
  const saveWithAccidentalPii = await asUser(db, claims(managerLj03), () =>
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

  // 4. Dados pessoais (PII): validação de CPF, unicidade, RBAC e isolamento de unidade
  const badCpf = await asUser(db, claims(managerLj03), () =>
    rpc(db, "erp_upsert_employee_personal_data", [
      JSON.stringify({ employeeId: "EMP_NEW_1", unitId: "LOJA_03", isNew: true, cpf: "111.111.111-11" }),
    ])
  );
  assert.equal(badCpf.rows[0].r.error, "INVALID_CPF");

  const okPii = await asUser(db, claims(managerLj03), () =>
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

  const dupCpf = await asUser(db, claims(managerLj03), () =>
    rpc(db, "erp_upsert_employee_personal_data", [
      JSON.stringify({ employeeId: "EMP_NEW_2", unitId: "LOJA_03", isNew: true, cpf: "529.982.247-25" }),
    ])
  );
  assert.equal(dupCpf.rows[0].r.error, "DUPLICATE_CPF");

  // OPERATOR sem VIEW_EMPLOYEE_PII e VIEWER e Gerente de outra unidade não lêem PII
  for (const who of [operatorLj03, viewerLj03, managerLj01]) {
    const r = await asUser(db, claims(who), () =>
      rpc(db, "erp_get_employee_personal_data", ["EMP_NEW_1", "LOJA_03"])
    );
    assert.equal(r.rows[0].r.ok, false);
    assert.ok(["FORBIDDEN", "FORBIDDEN_UNIT"].includes(r.rows[0].r.error));
  }

  // Gerente autorizado da LOJA_03 lê normalmente
  const readOk = await asUser(db, claims(managerLj03), () =>
    rpc(db, "erp_get_employee_personal_data", ["EMP_NEW_1", "LOJA_03"])
  );
  assert.equal(readOk.rows[0].r.ok, true);
  assert.equal(readOk.rows[0].r.data.cpf, "529.982.247-25");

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
  const alloc3 = await asUser(db, claims(managerLj03), () =>
    rpc(db, "erp_allocate_employee_registration", ["EMP_NEW_3", "LOJA_03"])
  );
  assert.equal(alloc3.rows[0].r.registrationCode, "MAT-10004");
});

test("EMP-05 (SSR): Listagem profissional, página dedicada de cadastro e ficha individual substituem a antiga Central", async () => {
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

    // 1. Listagem principal: tem "Cadastrar colaborador", não tem formulário inline, não tem Central / Promover nem UNIT_FILIAL_II_400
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
    assert.equal(listHtml.includes("Central / Promover"), false);
    assert.equal(listHtml.includes("Cadastrar &amp; Alocar"), false);
    assert.equal(listHtml.includes("UNIT_FILIAL_II_400"), false);

    // 2. Página dedicada de cadastro: exibe todas as 7 seções e matrícula automática
    const createHtml = renderToStaticMarkup(
      createElement(EmployeeCreatePage, {
        db,
        selectedUnitId: "UNIT_FILIAL_II_400",
        activeReferenceDate: "2026-11-01",
        onMutateDb: () => {},
        onCancel: () => {},
      })
    );
    for (const sec of [
      "1. Identificação",
      "2. Contato",
      "3. Endereço",
      "4. Dados contratuais",
      "5. Dados organizacionais",
      "6. Jornada de trabalho",
      "7. Informações complementares",
    ]) {
      assert.ok(createHtml.includes(sec), `Deve conter seção ${sec}`);
    }
    const stripTags = (html) => html.replace(/<[^>]+>/g, " ");
    assert.ok(createHtml.includes("Geração automática"));
    assert.equal(stripTags(createHtml).includes("UNIT_FILIAL_II_400"), false);

    // 3. Ficha individual: cabeçalho + 5 abas + nome humano do posto + sem UNIT_FILIAL_II_400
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
    assert.ok(detailHtml.includes("Dados pessoais"));
    assert.ok(detailHtml.includes("Vínculo profissional"));
    assert.ok(detailHtml.includes("Jornada e escala"));
    assert.ok(detailHtml.includes("Histórico funcional"));
    assert.ok(detailHtml.includes("Gerente — Posto 01"));
    assert.equal(detailHtml.includes("Central de Gestão"), false);
    assert.equal(stripTags(detailHtml).includes("UNIT_FILIAL_II_400"), false);
  } finally {
    await vite.close();
  }
});
