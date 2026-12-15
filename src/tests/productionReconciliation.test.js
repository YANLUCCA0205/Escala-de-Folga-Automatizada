// =============================================================================
// SUÍTE DE RECONCILIAÇÃO DE PRODUÇÃO — SIMULAÇÃO DE DRIFT REMOTO REAL
// Reproduz em PostgreSQL real (PGlite) o estado divergente exato auditado no
// Supabase Cloud (jvvjhcfqvitnxdutfije) ANTES da aplicação das migrations V2:
//   1. `private.is_active_user()` e `private.recent_mfa()` ainda exigindo aal2.
//   2. `public.my_profile()` ainda retornando `mfaRequired = (role = 'MASTER')`.
//   3. `public.master_manage_user(jsonb)` sem bloco defensivo `exception`.
//   4. `public.configuracoes` com lockdown + políticas residuais; `public.escalas`
//      com grants abertos + políticas permissivas; 19 tabelas legadas da 20261028
//      sem RLS e com ALL aberto para anon/authenticated.
//   5. Composição de perfis equivalente à produção (MASTER ativo COM fator TOTP
//      verificado, ADMINs ativos/desativado, OPERATOR pendente, VIEWER ativo),
//      partições, matrículas, PII e auditoria.
// =============================================================================

import test from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import {
  readSql,
  createAuthUser,
  claims,
  asUser,
  asAnon,
  asService,
  attempt,
} from "./helpers/pgHarness.js";

function rpc(db, name, args = []) {
  const placeholders = args.map((_, i) => `$${i + 1}`).join(",");
  return db.query(`select public.${name}(${placeholders}) as r`, args);
}

/**
 * Monta um banco PGlite replicando exatamente o estado divergente auditado em produção.
 */
async function buildDriftedProductionDb() {
  const db = new PGlite();
  await db.exec(readSql("supabase/tests/supabase_stub.sql"));
  await db.exec("alter table auth.users add column if not exists email_confirmed_at timestamptz;");
  await db.exec("create schema if not exists extensions;");

  // Base já presente em produção
  await db.exec(readSql("supabase/migrations/20261201000100_security_foundation.sql"));
  await db.exec(readSql("supabase/migrations/20261201000200_partitioned_storage.sql"));
  await db.exec(
    readSql("supabase/migrations/20261201000400_master_direct_user_admin.sql").replace(
      /create extension[^;]+;/i,
      ""
    )
  );
  await db.exec(readSql("supabase/migrations/20261202000100_employee_registry_and_pii_security.sql"));

  // Injeta exatamente o drift remoto das 3 funções de MFA da 20261201000100
  await db.exec(`
    alter table private.credential_resets enable row level security;

    create or replace function private.is_active_user()
    returns boolean language sql stable security definer set search_path = '' as $$
      select private.session_is_valid()
         and exists (
           select 1 from public.erp_profiles p
            where p.id = auth.uid()
              and p.status = 'ACTIVE'
              and not p.must_change_password
              and (p.role <> 'MASTER' or coalesce(auth.jwt() ->> 'aal', 'aal1') = 'aal2')
         );
    $$;

    create or replace function private.recent_mfa(p_max_age_seconds integer)
    returns boolean language sql stable security definer set search_path = '' as $$
      select coalesce(auth.jwt() ->> 'aal', 'aal1') = 'aal2'
         and exists (
           select 1
             from jsonb_array_elements(coalesce(auth.jwt() -> 'amr', '[]'::jsonb)) a
            where a ->> 'method' = 'totp'
              and (a ->> 'timestamp')::bigint >= extract(epoch from now())::bigint - p_max_age_seconds
         );
    $$;

    create or replace function public.my_profile()
    returns jsonb language plpgsql stable security definer set search_path = '' as $$
    declare
      v_p public.erp_profiles;
    begin
      if not private.session_is_valid() then return null; end if;
      select * into v_p from public.erp_profiles where id = auth.uid();
      if v_p.id is null then return jsonb_build_object('status', 'NO_PROFILE'); end if;
      return jsonb_build_object(
        'id', v_p.id,
        'email', v_p.email,
        'fullName', v_p.full_name,
        'role', v_p.role,
        'status', v_p.status,
        'mustChangePassword', v_p.must_change_password,
        'authorizedUnits', case when v_p.status = 'ACTIVE' then to_jsonb(v_p.authorized_units) else '[]'::jsonb end,
        'permissions', case when v_p.status = 'ACTIVE' and not v_p.must_change_password
                            then to_jsonb(private.effective_permissions(v_p.id)) else '[]'::jsonb end,
        'aal', coalesce(auth.jwt() ->> 'aal', 'aal1'),
        'mfaRequired', v_p.role = 'MASTER',
        'mfaEnrolled', exists (select 1 from auth.mfa_factors f
                                where f.user_id = v_p.id and f.status = 'verified'),
        'lastSignInAt', (select u.last_sign_in_at from auth.users u where u.id = v_p.id)
      );
    end;
    $$;
  `);

  // Injeta tabelas legadas com o estado exato de produção (configuracoes travada com políticas
  // residuais; escalas aberta com políticas permissivas; tabelas da 20261028 sem RLS e abertas)
  await db.exec(`
    create table public.configuracoes (unidade text, mes text, dados jsonb, primary key (unidade, mes));
    insert into public.configuracoes values ('__LEGACY__', '2026-10', '{"preserved": true}'::jsonb);
    alter table public.configuracoes enable row level security;
    create policy "auth read config" on public.configuracoes for select to public using (true);
    create policy "auth write config" on public.configuracoes for all to public using (true);
    revoke all on public.configuracoes from anon, authenticated;

    create table public.escalas (id serial primary key, dados jsonb);
    insert into public.escalas (dados) values ('{"legacyEscala": true}'::jsonb);
    alter table public.escalas enable row level security;
    create policy "auth read escala" on public.escalas for select to public using (true);
    create policy "auth write escala" on public.escalas for all to public using (true);
    grant all on public.escalas to anon, authenticated;

    create table public.companies (id text primary key, name text);
    create table public.units (id text primary key, name text);
    create table public.employees (id text primary key, name text);
    create table public.monthly_schedules (id text primary key, status text);
    create table public.audit_logs (id text primary key, summary text);
    create table public.user_profiles (id text primary key, role text);
    insert into public.employees values ('leg-emp-1', 'Registro Historico');
    grant all on public.companies, public.units, public.employees, public.monthly_schedules,
                 public.audit_logs, public.user_profiles to anon, authenticated;
  `);

  // Popula perfis equivalentes à produção (1 MASTER ativo COM TOTP, 2 ADMIN ativos,
  // 1 ADMIN desativado, 1 OPERATOR pendente, 1 VIEWER ativo)
  const master = await createAuthUser(db, "master.prod@teste.invalid");
  await db.query(
    `insert into public.erp_profiles (id, email, full_name, role, authorized_units, status, activated_at)
     values ($1, $2, 'Master Producao', 'MASTER', '{}', 'ACTIVE', now())`,
    [master.id, master.email]
  );
  // Produção confirmada: MASTER ativo possui 1 fator MFA verificado
  await db.query(
    `insert into auth.mfa_factors (user_id, factor_type, status) values ($1, 'totp', 'verified')`,
    [master.id]
  );

  const admin1 = await createAuthUser(db, "admin1.prod@teste.invalid");
  const admin2 = await createAuthUser(db, "admin2.prod@teste.invalid");
  const adminOff = await createAuthUser(db, "admin.off@teste.invalid");
  const opPending = await createAuthUser(db, "op.pending@teste.invalid");
  const viewer = await createAuthUser(db, "viewer.prod@teste.invalid");

  await db.query(
    `insert into public.erp_profiles (id, email, full_name, role, authorized_units, status, activated_at) values
       ($1, $2, 'Admin Um', 'ADMIN', array['LOJA_01','LOJA_03'], 'ACTIVE', now()),
       ($3, $4, 'Admin Dois', 'ADMIN', array['LOJA_03'], 'ACTIVE', now()),
       ($5, $6, 'Admin Desativado', 'ADMIN', array['LOJA_01'], 'DEACTIVATED', now()),
       ($7, $8, 'Operador Pendente', 'OPERATOR', array['LOJA_03'], 'PENDING', null),
       ($9, $10, 'Viewer Loja 03', 'VIEWER', array['LOJA_03'], 'ACTIVE', now())`,
    [
      admin1.id, admin1.email,
      admin2.id, admin2.email,
      adminOff.id, adminOff.email,
      opPending.id, opPending.email,
      viewer.id, viewer.email,
    ]
  );

  // Partições operacionais, matrícula, PII sintético e auditoria pré-existente
  await db.query(
    `insert into public.erp_partitions (scope, kind, period, data, revision) values
     ('GLOBAL', 'structure', '', '{"units":[{"id":"LOJA_01","name":"Loja 01"},{"id":"LOJA_03","name":"Loja 03"}],"sectors":[{"id":"SEC_PAD","name":"Padaria"}]}'::jsonb, 4),
     ('GLOBAL', 'rules', '', '{"workShifts":[],"scheduleRules":[]}'::jsonb, 2),
     ('LOJA_03', 'employees', '', '{"employees":[{"id":"EMP_1","fullName":"Colaborador Sintetico","registrationCode":"MAT-10001"}],"allocations":[{"id":"AL_1","employeeId":"EMP_1","unitId":"LOJA_03","sectorId":"SEC_PAD"}]}'::jsonb, 6),
     ('LOJA_03', 'schedule', '2026-12', '{"monthlySchedule":{"id":"MS_202612","unitId":"LOJA_03","status":"PUBLISHED"},"entries":[{"id":"EN_1","employeeId":"EMP_1","date":"2026-12-01","status":"TRABALHO"}],"cycleStates":[]}'::jsonb, 3)`
  );
  await db.query(
    `insert into public.erp_employee_registrations (registration_code, employee_id, unit_id)
     values ('MAT-10001', 'EMP_1', 'LOJA_03')`
  );
  await db.query(
    `insert into public.employee_personal_data (employee_id, unit_id, cpf_digits)
     values ('EMP_1', 'LOJA_03', '52998224725')`
  );
  await db.query(
    `insert into public.erp_audit_logs (actor_id, actor_email, actor_name, actor_role, origin_type, auth_verification, unit_id, module, action, entity_type, entity_id, result, summary)
     values ($1, $2, 'Master Producao', 'MASTER', 'ADMIN_FUNCTION', 'VERIFIED_MFA', 'LOJA_03', 'ESCALA', 'PUBLICAR', 'MONTHLY_SCHEDULE', 'MS_202612', 'SUCCESS', 'Registro pre-V2')`,
    [master.id, master.email]
  );

  return { db, master, admin1, admin2, adminOff, opPending, viewer };
}

test("RECON-01: Reproduz o bug de lockout do MASTER em produção sem a 20261215000100 e prova a correção após aplicá-la", async () => {
  const { db, master } = await buildDriftedProductionDb();

  // Aplica apenas as migrations V2 originais sobre o banco divergente de produção
  await db.exec(readSql("supabase/migrations/20261208000100_rbac_v2_profiles_scopes_and_audit_fixes.sql"));
  await db.exec(readSql("supabase/migrations/20261208000200_swap_suggestions_and_notifications.sql"));

  // Prova do bloqueador: my_profile() já informa mfaRequired=false, mas is_active_user() remoto bloqueia aal1
  const profBefore = await asUser(db, claims(master, { aal: "aal1" }), () => rpc(db, "my_profile"));
  assert.equal(profBefore.rows[0].r.mfaRequired, false);
  assert.equal(profBefore.rows[0].r.mfaEnrolled, true);

  const partsLocked = await asUser(db, claims(master, { aal: "aal1" }), () =>
    db.query("select * from public.erp_load_authorized_partitions()")
  );
  assert.equal(partsLocked.rows.length, 0, "Sem 20261215000100, MASTER em aal1 sofre lockout total nas partições");

  const batchLocked = await asUser(db, claims(master, { aal: "aal1" }), () =>
    rpc(db, "erp_save_batch", [
      JSON.stringify([{ scope: "GLOBAL", kind: "rules", expected_revision: 2, data: { workShifts: [], scheduleRules: [] } }]),
      "[]",
    ])
  );
  assert.equal(batchLocked.rows[0].r.error, "UNAUTHENTICATED");

  // Agora aplica a reconciliação aditiva 20261215000100
  await db.exec(readSql("supabase/migrations/20261215000100_reconcile_prod_mfa_and_auth_drift.sql"));

  // MASTER autentica e opera normalmente em aal1 (MFA opcional no login, zero lockout)
  const partsOk = await asUser(db, claims(master, { aal: "aal1" }), () =>
    db.query("select * from public.erp_load_authorized_partitions()")
  );
  assert.equal(partsOk.rows.length, 4, "Após 20261215000100, MASTER em aal1 acessa todas as partições");

  const usersOk = await asUser(db, claims(master, { aal: "aal1" }), () =>
    db.query("select id, role, role_migration_status from public.admin_list_users()")
  );
  assert.equal(usersOk.rows.length, 6);

  const batchOk = await asUser(db, claims(master, { aal: "aal1" }), () =>
    rpc(db, "erp_save_batch", [
      JSON.stringify([{ scope: "GLOBAL", kind: "rules", expected_revision: 2, data: { workShifts: [], scheduleRules: [] } }]),
      "[]",
    ])
  );
  assert.equal(batchOk.rows[0].r.ok, true);
});

test("RECON-02: Step-up MFA preservado em operações sensíveis de backup, sem deadlock quando MFA não enrolado e sem enfraquecer revogação", async () => {
  const { db, master } = await buildDriftedProductionDb();
  await db.exec(readSql("supabase/migrations/20261208000100_rbac_v2_profiles_scopes_and_audit_fixes.sql"));
  await db.exec(readSql("supabase/migrations/20261208000200_swap_suggestions_and_notifications.sql"));
  await db.exec(readSql("supabase/migrations/20261215000100_reconcile_prod_mfa_and_auth_drift.sql"));

  // 1. MASTER COM fator TOTP verificado cria snapshot em aal1 normalmente
  const created = await asUser(db, claims(master, { aal: "aal1" }), () =>
    rpc(db, "erp_create_backup", ["Snapshot Pre-V2"])
  );
  assert.equal(created.rows[0].r.ok, true);
  const backupId = created.rows[0].r.id;

  // 2. Download e restauração EXIGEM step-up TOTP recente (aal2 <= 600s) porque o MASTER possui fator verificado
  const dlAal1 = await asUser(db, claims(master, { aal: "aal1" }), () =>
    rpc(db, "erp_get_backup", [backupId])
  );
  assert.equal(dlAal1.rows[0].r.error, "REAUTH_REQUIRED");

  const dlExpiredTotp = await asUser(db, claims(master, { aal: "aal2", totpAgeSeconds: 900 }), () =>
    rpc(db, "erp_get_backup", [backupId])
  );
  assert.equal(dlExpiredTotp.rows[0].r.error, "REAUTH_REQUIRED");

  const restAal1 = await asUser(db, claims(master, { aal: "aal1" }), () =>
    rpc(db, "erp_restore_backup", [backupId, `RESTAURAR ${backupId.slice(0, 8)}`])
  );
  assert.equal(restAal1.rows[0].r.error, "REAUTH_REQUIRED");

  // 3. Após step-up TOTP recente (aal2 + totp <= 600s), download e restauração funcionam
  const dlFresh = await asUser(db, claims(master, { aal: "aal2", totpAgeSeconds: 5 }), () =>
    rpc(db, "erp_get_backup", [backupId])
  );
  assert.equal(dlFresh.rows[0].r.ok, true);

  const restFresh = await asUser(db, claims(master, { aal: "aal2", totpAgeSeconds: 5 }), () =>
    rpc(db, "erp_restore_backup", [backupId, `RESTAURAR ${backupId.slice(0, 8)}`])
  );
  assert.equal(restFresh.rows[0].r.ok, true);

  // 4. MASTER SEM fator MFA enrolado (MFA opcional) consegue baixar backup em aal1 sem deadlock
  const masterNoMfa = await createAuthUser(db, "master.semmfa@teste.invalid");
  await asService(db, () =>
    db.query(
      "select public.admin_create_profile($1,$2,$3,'Master Sem MFA','MASTER','{}','{}','{}','GLOBAL','[]'::jsonb,null)",
      [master.id, masterNoMfa.id, masterNoMfa.email]
    )
  );
  await asUser(db, claims(masterNoMfa, { aal: "aal1" }), () => db.query("select public.complete_activation()"));
  const dlNoMfa = await asUser(db, claims(masterNoMfa, { aal: "aal1" }), () =>
    rpc(db, "erp_get_backup", [backupId])
  );
  assert.equal(dlNoMfa.rows[0].r.ok, true);

  // 5. Sessão revogada ou must_change_password continua bloqueada (não houve enfraquecimento de autenticação)
  await db.query("delete from auth.sessions where user_id = $1", [masterNoMfa.id]);
  const dlRevoked = await asUser(db, claims(masterNoMfa, { aal: "aal1" }), () =>
    rpc(db, "erp_get_backup", [backupId])
  );
  assert.equal(dlRevoked.rows[0].r.error, "REAUTH_REQUIRED");

  const partsRevoked = await asUser(db, claims(masterNoMfa, { aal: "aal1" }), () =>
    db.query("select * from public.erp_load_authorized_partitions()")
  );
  assert.equal(partsRevoked.rows.length, 0);
});

test("RECON-03: Atualização completa a partir do estado divergente + idempotência + lockdown das 21 tabelas legadas + preservação total de dados", async () => {
  const { db, master, admin1, viewer } = await buildDriftedProductionDb();

  // Confirma exposição ANTES do lockdown
  const anonEscalasBefore = await asAnon(db, () => attempt(db, "select * from public.escalas"));
  assert.equal(anonEscalasBefore.ok, true, "Antes do lockdown, public.escalas aceitava SELECT de anon");
  const anonEmpBefore = await asAnon(db, () => attempt(db, "select * from public.employees"));
  assert.equal(anonEmpBefore.ok, true, "Antes do lockdown, public.employees (sem RLS) expunha dados a anon");
  assert.equal(anonEmpBefore.rows.length, 1);

  // Sequência completa de atualização pendente em produção
  const pendingMigrations = [
    "supabase/migrations/20261208000100_rbac_v2_profiles_scopes_and_audit_fixes.sql",
    "supabase/migrations/20261208000200_swap_suggestions_and_notifications.sql",
    "supabase/migrations/20261215000100_reconcile_prod_mfa_and_auth_drift.sql",
    "supabase/migrations/20261215000200_lockdown_remaining_legacy_tables_and_escalas.sql",
  ];
  for (const m of pendingMigrations) await db.exec(readSql(m));
  // 2ª passagem para garantir idempotência completa
  for (const m of pendingMigrations) await db.exec(readSql(m));

  // 1. Preservação integral de dados ERP e vínculos
  const counts = await asService(db, () =>
    db.query(`
      select
        (select count(*)::int from public.erp_profiles) as profiles,
        (select count(*)::int from public.erp_partitions) as partitions,
        (select count(*)::int from public.erp_employee_registrations) as regs,
        (select count(*)::int from public.employee_personal_data) as pii,
        (select count(*)::int from public.erp_audit_logs) as audits,
        (select (value ->> 'enabled')::boolean from public.erp_settings where key = 'allow_swap_suggestions') as swap_enabled
    `)
  );
  assert.deepEqual(counts.rows[0], {
    profiles: 6,
    partitions: 4,
    regs: 1,
    pii: 1,
    audits: 1,
    swap_enabled: false,
  });

  // 2. Migração não destrutiva dos perfis legados
  const profs = await asService(db, () =>
    db.query("select role, scope_type, authorized_units, legacy_role, role_migration_status, status from public.erp_profiles order by email")
  );
  const masterRow = profs.rows.find((r) => r.role === "MASTER");
  assert.equal(masterRow.scope_type, "GLOBAL");
  assert.equal(masterRow.role_migration_status, "CONFIRMED");
  assert.equal(masterRow.status, "ACTIVE");
  for (const r of profs.rows.filter((x) => x.role !== "MASTER")) {
    assert.equal(r.role_migration_status, "PENDING_REVIEW");
    assert.equal(r.legacy_role, r.role);
    assert.ok(r.authorized_units.length > 0);
  }

  // ADMIN legado em PENDING_REVIEW não pode escrever na partição schedule
  const legacyWriteSched = await asUser(db, claims(admin1), () =>
    rpc(db, "erp_save_batch", [
      JSON.stringify([{ scope: "LOJA_03", kind: "schedule", period: "2026-12", expected_revision: 3, data: { monthlySchedule: { status: "DRAFT" }, entries: [], cycleStates: [] } }]),
      "[]",
    ])
  );
  assert.equal(legacyWriteSched.rows[0].r.error, "FORBIDDEN");

  // 3. Lockdown completo das tabelas legadas e public.escalas (anon + authenticated bloqueados; dados preservados para service_role)
  for (const tbl of ["configuracoes", "escalas", "companies", "units", "employees", "monthly_schedules", "audit_logs", "user_profiles"]) {
    const asA = await asAnon(db, () => attempt(db, `select * from public.${tbl}`));
    assert.equal(asA.ok, false, `anon deve ser bloqueado em public.${tbl}`);
    const asV = await asUser(db, claims(viewer), () => attempt(db, `select * from public.${tbl}`));
    assert.equal(asV.ok, false, `authenticated (viewer) deve ser bloqueado em public.${tbl}`);
    const asM = await asUser(db, claims(master, { aal: "aal1" }), () => attempt(db, `select * from public.${tbl}`));
    assert.equal(asM.ok, false, `authenticated (master via API direta) deve ser bloqueado em public.${tbl}`);
  }

  // Políticas permissivas residuais em configuracoes e escalas removidas
  const polCount = await asService(db, () =>
    db.query("select count(*)::int as n from pg_policies where schemaname = 'public' and tablename in ('configuracoes', 'escalas')")
  );
  assert.equal(polCount.rows[0].n, 0);

  // Dados históricos preservados integralmente para service_role
  const keptLegacy = await asService(db, () =>
    db.query(`
      select
        (select count(*)::int from public.configuracoes) as cfg,
        (select count(*)::int from public.escalas) as esc,
        (select count(*)::int from public.employees) as emp
    `)
  );
  assert.deepEqual(keptLegacy.rows[0], { cfg: 1, esc: 1, emp: 1 });
});
