// =============================================================================
// TESTES DE RENDERIZAÇÃO, ACESSIBILIDADE E HIGIENE DO BUNDLE DE PRODUÇÃO (v9.0)
// Carrega os módulos JSX reais via Vite SSR (`ssrLoadModule`) + `renderToStaticMarkup`
// para comprovar:
//   1. A nova página de login corporativa exibe apenas os controles autorizados
//      e NÃO contém criar conta, seletor RBAC, acesso sem senha ou seletor de temas.
//   2. As telas de primeiro acesso, conta desativada, sessão expirada e serviço
//      indisponível renderizam com semântica acessível.
//   3. O AppShell renderiza a navegação sanfonada, seletor global único de loja
//      e oculta módulos restritos conforme as permissões.
//   4. O bundle de produção (`dist/`) está 100% livre de PII real e chaves fixas.
// =============================================================================

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { NAV_GROUPS, filterNavGroupsByPermissions } from "../layout/navigation.js";
import { FORBIDDEN_PRODUCTION_TOKENS } from "../../scripts/tutorial-generator/security/fictitiousSeed.js";

test("UI-01..03: Telas de autenticação corporativa e AppShell renderizam via Vite SSR sem controles públicos inseguros", async () => {
  const vite = await createServer({
    cacheDir: path.join(os.tmpdir(), "uniao-erp-vite-ssr-test"),
    server: { middlewareMode: true, hmr: false, watch: null },
    appType: "custom",
    logLevel: "silent",
  });

  try {
    const AuthPages = await vite.ssrLoadModule("/src/features/auth/AuthPages.jsx");
    const { default: AppShell } = await vite.ssrLoadModule("/src/layout/AppShell.jsx");

    // 1. LoginPage pública: sóbria, sem criar conta, sem RBAC, sem seletor de temas ou lojas
    const loginHtml = renderToStaticMarkup(
      createElement(AuthPages.LoginPage, {
        environmentLabel: "Ambiente Homologação",
        onSubmit: async () => ({ ok: false }),
        onForgotPassword: () => { },
      })
    );

    assert.ok(loginHtml.includes("Ambiente Homologação"));
    assert.ok(loginHtml.includes("E-mail corporativo"));
    assert.ok(loginHtml.includes("Senha"));
    assert.ok(loginHtml.includes("Mostrar senha"));
    assert.ok(loginHtml.includes("Recuperar senha"));
    assert.ok(loginHtml.includes("Entrar"));
    assert.ok(loginHtml.includes("não permite criação pública de contas"));

    assert.equal(loginHtml.includes("Criar Conta"), false);
    assert.equal(loginHtml.includes("Acesso Operador Identificado"), false);
    assert.equal(loginHtml.includes("Perfil de Acesso"), false);
    assert.equal(loginHtml.includes("Tema Visual"), false);
    assert.equal(loginHtml.includes("LOJA 03"), false);

    // 2. Telas de ciclo de vida de acesso
    const inviteHtml = renderToStaticMarkup(
      createElement(AuthPages.SetPasswordPage, {
        environmentLabel: "Corporativo",
        mode: "invite",
        profile: { email: "novo@exemplo.invalid" },
        onSubmit: async () => ({ ok: true }),
      })
    );
    assert.ok(inviteHtml.includes("Primeiro acesso e ativação de conta"));
    assert.ok(inviteHtml.includes("Mínimo de 8 caracteres"));

    const forgotHtml = renderToStaticMarkup(
      createElement(AuthPages.ForgotPasswordPage, {
        environmentLabel: "Corporativo",
        onSubmit: async () => ({ ok: true }),
        onBack: () => { },
      })
    );
    assert.ok(forgotHtml.includes("Recuperação de senha"));

    const blockedHtml = renderToStaticMarkup(
      createElement(AuthPages.AccountBlockedPage, {
        environmentLabel: "Corporativo",
        variant: "deactivated",
        onSignOut: () => { },
      })
    );
    assert.ok(blockedHtml.includes("Conta desativada"));

    const expiredHtml = renderToStaticMarkup(
      createElement(AuthPages.SessionExpiredPage, {
        environmentLabel: "Corporativo",
        onContinue: () => { },
      })
    );
    assert.ok(expiredHtml.includes("Sessão encerrada ou expirada"));

    const unavailableHtml = renderToStaticMarkup(
      createElement(AuthPages.ServiceUnavailablePage, {
        environmentLabel: "Corporativo",
        unconfigured: false,
        onRetry: () => { },
      })
    );
    assert.ok(unavailableHtml.includes("Serviço de autenticação indisponível"));

    // 3. AppShell para HR: oculta Administração do MASTER, exibe Planejamento e Central de Trocas
    const hrNav = filterNavGroupsByPermissions(NAV_GROUPS, "HR");
    const shellHtml = renderToStaticMarkup(
      createElement(
        AppShell,
        {
          navGroups: hrNav,
          activeItemId: "schedules",
          onNavigate: () => { },
          units: [
            { id: "LOJA_03", code: "LJ03", name: "LOJA 03", city: "Cidade Fictícia" },
            { id: "LOJA_01", code: "LJ01", name: "LOJA 01", city: "Cidade Fictícia" },
          ],
          selectedUnitId: "LOJA_03",
          onSelectUnit: () => { },
          selectedYearMonth: "2026-11",
          user: { fullName: "Analista RH Fictício", email: "rh@exemplo.invalid", role: "HR" },
          themeId: "uniao_institucional",
          onSignOut: () => { },
        },
        createElement("div", null, "Conteúdo da grade")
      )
    );

    assert.ok(shellHtml.includes("Pular para o conteúdo principal"));
    assert.ok(shellHtml.includes('aria-current="page"'));
    assert.ok(shellHtml.includes("Planejamento operacional"));
    assert.ok(shellHtml.includes("Escalas mensais"));
    assert.ok(shellHtml.includes("Quadro de postos e vagas"));
    assert.ok(shellHtml.includes("Solicitações de troca"));
    assert.equal(shellHtml.includes("Usuários e acessos"), false);
    assert.equal(shellHtml.includes("Backup e recuperação"), false);
    assert.equal(shellHtml.includes("Alvorada Claro"), false);

    // 4. RulesShiftsAndCalendarModule renderiza com nomenclatura simplificada e sem jargões técnicos removidos
    const { default: RulesShiftsAndCalendarModule } = await vite.ssrLoadModule(
      "/src/modules/RulesShiftsAndCalendarModule.jsx"
    );
    const { buildFictitiousErpDatabase } = await import(
      "../../scripts/tutorial-generator/security/fictitiousSeed.js"
    );
    const {default: MobileSchedule} = await vite.ssrLoadModule("/src/modules/MobileSchedule.jsx");
    const unit="u", month="2027-01";
    const mobileDb={
      employees:[{id:"me",fullName:"Ana"},{id:"other",fullName:"Outra pessoa"}],
      sectors:[{id:"s",name:"Caixa"}], allocations:[], workShifts:[],
      monthlySchedules:[{unitId:unit,yearMonth:month,status:"PUBLISHED"}],
      dailyEntriesByMonth:{[month]:[
        {unitId:unit,sectorId:"s",employeeId:"me",workDate:month+"-01",status:"F"},
        {unitId:unit,sectorId:"b",employeeId:"other",workDate:month+"-01",status:"V"},
        {unitId:"else",employeeId:"me",workDate:month+"-02",status:"V"}
      ]}
    };
    const renderMobile=(user,scope="SELF")=>renderToStaticMarkup(createElement(MobileSchedule,{
      db:mobileDb,user,scope,unit,month,units:[{id:unit,name:"Loja"}],menu:[]
    }));
    const own={linkedEmployeeId:"me",permissions:["VIEW_OWN_SCHEDULE"]};
    assert.match(renderMobile(own),/Folga Normal/);
    assert.match(renderMobile(own),/Sem lançamento/);
    assert.doesNotMatch(renderMobile(own),/aria-label="[^"]*Férias|Outra pessoa/);
    assert.match(renderMobile({...own,linkedEmployeeId:null}),/Conta sem colaborador/);
    mobileDb.monthlySchedules[0].status="DRAFT";
    assert.doesNotMatch(renderMobile(own),/Folga Normal|aria-label="[^"]*Férias/);
    const lead={permissions:["VIEW_SCHEDULE"],authorizedSectors:[{unitId:unit,sectorId:"s"}]};
    assert.match(renderMobile(lead,"SECTOR"),/Folga Normal/);
    assert.doesNotMatch(renderMobile(lead,"SECTOR"),/Outra pessoa/);
    assert.match(renderMobile(lead,"UNIT"),/Outra pessoa/);
    assert.match(renderMobile(lead,"SECTOR"),/<button data-shift="F"/);
    assert.match(renderMobile(lead,"SECTOR"),/Buscar colaborador/);
    assert.doesNotMatch(renderMobile(own),/Buscar colaborador/);
    mobileDb.monthlySchedules.push({unitId:unit,yearMonth:"2026-12",status:"PUBLISHED"});
    mobileDb.dailyEntriesByMonth["2026-12"]=[
      {unitId:unit,sectorId:"s",employeeId:"me",workDate:"2026-12-31",status:"A"},
      {unitId:unit,sectorId:"b",employeeId:"other",workDate:"2026-12-31",status:"V"}
    ];
    assert.doesNotMatch(renderMobile(lead,"SECTOR"),/<button data-shift="A"/);
    assert.doesNotMatch(renderMobile(lead,"SECTOR"),/Outra pessoa/);
    const {default: Preview}=await vite.ssrLoadModule("/src/modules/MobilePreview.jsx");
    const {default: Roles}=await vite.ssrLoadModule("/src/modules/admin/RolesPermissionsModule.jsx");
    const renderRoles=role=>renderToStaticMarkup(createElement(Roles,{currentUser:{role},previewApp:()=>{}}));
    assert.match(renderRoles("MASTER"),/Ver app como Líder/);
    assert.doesNotMatch(renderRoles("HR"),/Ver app como Líder/);
    const simulate=initialRole=>renderToStaticMarkup(createElement(Preview,{
      db:mobileDb,initialMonth:month,initialUnit:unit,units:[{id:unit,name:"Loja"}],initialRole,
      permissions:{SECTOR_LEADER:["VIEW_SCHEDULE","SUGGEST_SCHEDULE_SWAP"],EMPLOYEE:["VIEW_OWN_SCHEDULE"]},
      enabled:false,close:()=>{}
    }));
    assert.match(simulate("SECTOR_LEADER"),/Solicitar troca de folgas/);
    assert.match(simulate("SECTOR_LEADER"),/Sugerir escala/);
    assert.match(simulate("SECTOR_LEADER"),/Trocas desativadas pelo RH/);
    assert.doesNotMatch(simulate("EMPLOYEE"),/Solicitar troca|Sugerir escala|Outra pessoa/);
    const fictDb = buildFictitiousErpDatabase();
    const rulesHtml = renderToStaticMarkup(
      createElement(RulesShiftsAndCalendarModule, {
        db: fictDb,
        selectedUnitId: fictDb.units[0]?.id || "LOJA_03",
        initialTab: "rules",
        onMutateDb: () => {},
      })
    );

    const forbiddenJargon = [
      "CRUD 8 Colunas",
      "Cálculo Aritmético Ativo",
      "8 Colunas Ativas no Motor",
      "Motor Central",
      "Modo Simples",
      "Modo Avançado",
      "Calcular Carga Base e Complemento Automaticamente",
      "Cálculo do Motor em Tempo Real",
    ];
    for (const term of forbiddenJargon) {
      assert.equal(
        rulesHtml.includes(term),
        false,
        `Texto técnico "${term}" não deve mais constar na interface`
      );
    }
    assert.ok(rulesHtml.includes("Regras de escala"));
    assert.ok(rulesHtml.includes("Jornadas contratuais"));
    assert.ok(rulesHtml.includes("Cadastrar / Editar regra de escala"));
    assert.ok(rulesHtml.includes("Regras de escala cadastradas"));
    assert.ok(rulesHtml.includes("Alteração de regra de escala"));
    assert.ok(rulesHtml.includes("Aplicar em massa por loja e setor"));
    assert.ok(rulesHtml.includes("Dias de folga fixa na geração automática"));

    const shiftsHtml = renderToStaticMarkup(
      createElement(RulesShiftsAndCalendarModule, {
        db: fictDb,
        selectedUnitId: fictDb.units[0]?.id || "LOJA_03",
        initialTab: "shifts",
        onMutateDb: () => {},
      })
    );
    assert.ok(shiftsHtml.includes("Cadastrar / Editar jornada contratual"));
    assert.ok(shiftsHtml.includes("Jornadas contratuais cadastradas"));
    assert.ok(shiftsHtml.includes(">01<"));
    assert.ok(shiftsHtml.includes(">05<"));
    assert.ok(shiftsHtml.includes(">07<"));
    assert.equal(shiftsHtml.includes("C.H. Contratual"), false);
    assert.equal(shiftsHtml.includes("Calcular Carga Base"), false);
    assert.equal(shiftsHtml.includes("Cálculo do Motor em Tempo Real"), false);

    const calendarHtml = renderToStaticMarkup(
      createElement(RulesShiftsAndCalendarModule, {
        db: fictDb,
        selectedUnitId: fictDb.units[0]?.id || "LOJA_03",
        initialTab: "calendar",
        onMutateDb: () => {},
      })
    );
    assert.ok(calendarHtml.includes("Calendário operacional"));

    // 5. Render SSR dos novos módulos V2 (Central de Trocas, Minhas Solicitações, Meu Perfil)
    const { default: SwapRequestsCenterModule } = await vite.ssrLoadModule(
      "/src/modules/SwapRequestsCenterModule.jsx"
    );
    const { default: MySwapRequestsModule } = await vite.ssrLoadModule(
      "/src/modules/MySwapRequestsModule.jsx"
    );
    const { default: EmployeeSelfProfileModule } = await vite.ssrLoadModule(
      "/src/modules/EmployeeSelfProfileModule.jsx"
    );
    const swapCenterHtml = renderToStaticMarkup(
      createElement(SwapRequestsCenterModule, {
        db: fictDb,
        currentUser: { id: "u1", role: "HR_DIRECTOR" },
        effectiveRole: "HR_DIRECTOR",
        permissions: ["REVIEW_SCHEDULE_SWAPS", "TOGGLE_SWAP_SUGGESTIONS"],
        settings: { allow_swap_suggestions: false },
      })
    );
    assert.ok(swapCenterHtml.includes("Permitir sugestões de troca de folgas"));
    assert.ok(swapCenterHtml.includes("Habilitar sugestões"));

    const mySwapsHtml = renderToStaticMarkup(
      createElement(MySwapRequestsModule, {
        db: fictDb,
        currentUser: { id: "u2", role: "MANAGER" },
        swapSuggestionsEnabled: false,
      })
    );
    assert.ok(mySwapsHtml.includes("Minhas Solicitações"));

    const selfProfileHtml = renderToStaticMarkup(
      createElement(EmployeeSelfProfileModule, {
        db: fictDb,
        currentUser: { id: "u3", role: "EMPLOYEE", linkedEmployeeId: fictDb.employees[0]?.id },
        selectedYearMonth: "2026-11",
      })
    );
    assert.ok(selfProfileHtml.includes("Meus Dados"));

    // 6. Regressão RBAC V2: AdminAndAuditModule (Perfis e permissões + demais telas admin)
    //    com ROLE_FORBIDDEN_PERMISSIONS em formato Set (produção) — previne TypeError .includes
    const { default: AdminAndAuditModule } = await vite.ssrLoadModule(
      "/src/modules/AdminAndAuditModule.jsx"
    );
    const {
      PERMISSIONS_BY_ROLE,
      ROLE_FORBIDDEN_PERMISSIONS,
      isPermissionForbiddenForRole,
    } = await vite.ssrLoadModule("/src/services/erpRepository.js");

    assert.ok(ROLE_FORBIDDEN_PERMISSIONS.MASTER instanceof Set);
    assert.equal(isPermissionForbiddenForRole("MASTER", "TOGGLE_SWAP_SUGGESTIONS"), true);
    assert.equal(isPermissionForbiddenForRole("MANAGER", "EDIT_SCHEDULE"), true);
    assert.equal(isPermissionForbiddenForRole("ADMIN", "EDIT_SCHEDULE"), true);

    const masterPerms = PERMISSIONS_BY_ROLE.MASTER;
    const masterUser = {
      id: "m1",
      email: "master@exemplo.invalid",
      fullName: "Master Sintético",
      role: "MASTER",
      scopeType: "GLOBAL",
      roleMigrationStatus: "CONFIRMED",
      status: "ACTIVE",
    };

    const rolesHtml = renderToStaticMarkup(
      createElement(AdminAndAuditModule, {
        section: "admin_roles",
        currentUser: masterUser,
        permissions: masterPerms,
        previewRole: null,
        onChangePreviewRole: () => {},
      })
    );
    assert.ok(rolesHtml.includes("Perfis e permissões"));
    assert.ok(rolesHtml.includes("Autorizado"));
    assert.ok(rolesHtml.includes("Restrito"));
    assert.ok(rolesHtml.includes("HR_DIRECTOR"));
    assert.ok(rolesHtml.includes("SECTOR_LEADER"));

    const usersHtml = renderToStaticMarkup(
      createElement(AdminAndAuditModule, {
        section: "admin_users",
        units: fictDb.units,
        sectors: fictDb.sectors,
        employees: fictDb.employees,
        currentUser: masterUser,
        permissions: masterPerms,
      })
    );
    assert.ok(usersHtml.includes("Usuários e acessos"));

    const settingsHtml = renderToStaticMarkup(
      createElement(AdminAndAuditModule, {
        section: "admin_settings",
        currentUser: masterUser,
        permissions: masterPerms,
        settings: { maintenance_mode: { enabled: true, message: "Manutenção" } },
      })
    );
    assert.ok(settingsHtml.includes("Modo de manutenção operacional"));

    const backupHtml = renderToStaticMarkup(
      createElement(AdminAndAuditModule, {
        section: "admin_backup",
        currentUser: masterUser,
        permissions: masterPerms,
      })
    );
    assert.ok(backupHtml.includes("Backup e recuperação"));
  } finally {
    await vite.close();
  }
});

test("UI-04: Bundle de produção (dist/) não empacota dados nominais reais nem chaves hardcoded", () => {
  const distAssetsDir = path.resolve("dist/assets");
  if (!fs.existsSync(distAssetsDir)) return;

  const jsFiles = fs.readdirSync(distAssetsDir).filter((f) => f.endsWith(".js"));
  assert.ok(jsFiles.length > 0, "Deve existir ao menos um chunk JS compilado em dist/assets");

  for (const file of jsFiles) {
    const content = fs.readFileSync(path.join(distAssetsDir, file), "utf8");
    for (const forbidden of FORBIDDEN_PRODUCTION_TOKENS) {
      assert.equal(
        content.includes(forbidden),
        false,
        `Token sensível proibido "${forbidden}" encontrado no bundle ${file}`
      );
    }
    assert.equal(
      content.includes("eyJhbGciOiJIUzI1NiIs"),
      false,
      `JWT hardcoded encontrado no bundle ${file}`
    );
  }
});
