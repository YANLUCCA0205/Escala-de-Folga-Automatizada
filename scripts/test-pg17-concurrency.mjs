// =============================================================================
// SUÍTE PERMANENTE DE TESTES EM POSTGRESQL 17 REAL (DOCKER ISOLADO) — REV-09 / P6
//
// Requisitos:
//   • Container Docker isolado rodando `postgres:17-alpine` (ou superior 17.x).
//   • Nunca usa nem escreve no banco remoto de produção.
//   • Utiliza exclusivamente dados fictícios sanitizados.
//   • Comprova a versão real via `SELECT version()` antes de iniciar os cenários.
//
// Uso:
//   node scripts/test-pg17-concurrency.mjs [--container erp_audit_pg17_isolated]
// =============================================================================

import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const containerArgIdx = process.argv.indexOf("--container");
const CONTAINER =
  containerArgIdx >= 0 && process.argv[containerArgIdx + 1]
    ? process.argv[containerArgIdx + 1]
    : process.env.ERP_PG17_CONTAINER || "erp_audit_pg17_isolated";
const DB_NAME = process.env.ERP_PG17_DB || "erp_audit_pg17_test";

function psqlSync(sql, dbName = DB_NAME) {
  return execFileSync(
    "docker",
    ["exec", "-i", CONTAINER, "psql", "-U", "postgres", "-d", dbName, "-v", "ON_ERROR_STOP=1", "-qAt"],
    { input: sql, encoding: "utf8", maxBuffer: 50 * 1024 * 1024 }
  );
}

function psqlAsync(sql, dbName = DB_NAME) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const child = execFile(
      "docker",
      ["exec", "-i", CONTAINER, "psql", "-U", "postgres", "-d", dbName, "-v", "ON_ERROR_STOP=1", "-qAt"],
      { encoding: "utf8", maxBuffer: 10 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const elapsedMs = Date.now() - start;
        if (err) {
          reject(new Error(`psqlAsync failed (${elapsedMs}ms): ${stderr || err.message}`));
        } else {
          resolve({ stdout: stdout.trim(), elapsedMs });
        }
      }
    );
    child.stdin.write(sql);
    child.stdin.end();
  });
}

function readSql(rel) {
  return fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
}

function lastJsonLine(rawOut) {
  const lines = String(rawOut || "")
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return JSON.parse(lines[lines.length - 1]);
}

function jwtSessionSql(user, bodySql) {
  const claimsJson = JSON.stringify({
    sub: user.id,
    role: "authenticated",
    session_id: user.sid,
    aal: "aal2",
    amr: [
      { method: "password", timestamp: Math.floor(Date.now() / 1000) - 5 },
      { method: "totp", timestamp: Math.floor(Date.now() / 1000) - 5 },
    ],
    email: user.email,
  }).replace(/'/g, "''");
  return `
    SELECT set_config('request.jwt.claims', '${claimsJson}', false);
    SET ROLE authenticated;
    ${bodySql}
    RESET ROLE;
  `;
}

function rpcSql(fnCallSql) {
  return `SELECT (${fnCallSql})::text;`;
}

async function run() {
  // ---------------------------------------------------------------------------
  // 0. COMPROVAÇÃO OBRIGATÓRIA DE VERSÃO REAL DO POSTGRESQL 17
  // ---------------------------------------------------------------------------
  const pgVersion = psqlSync("SELECT version();", "postgres").trim();
  console.log("=== 0. VERSÃO REAL DO POSTGRESQL ===");
  console.log(pgVersion);
  assert.match(
    pgVersion,
    /^PostgreSQL 17\./,
    `Container '${CONTAINER}' deve executar PostgreSQL 17.x real (recebido: ${pgVersion})`
  );

  // ---------------------------------------------------------------------------
  // 1. BANCO ISOLADO + MIGRATIONS BASE (20261201..20261215)
  // ---------------------------------------------------------------------------
  console.log("=== 1. CRIANDO BANCO ISOLADO E APLICANDO MIGRATIONS PRE-V2 ===");
  psqlSync(`DROP DATABASE IF EXISTS ${DB_NAME};`, "postgres");
  psqlSync(`CREATE DATABASE ${DB_NAME};`, "postgres");

  const preMigrations = [
    "supabase/tests/supabase_stub.sql",
    "supabase/migrations/20261201000100_security_foundation.sql",
    "supabase/migrations/20261201000200_partitioned_storage.sql",
    "supabase/migrations/20261202000100_employee_registry_and_pii_security.sql",
    "supabase/migrations/20261208000100_rbac_v2_profiles_scopes_and_audit_fixes.sql",
    "supabase/migrations/20261208000200_swap_suggestions_and_notifications.sql",
    "supabase/migrations/20261215000100_reconcile_prod_mfa_and_auth_drift.sql",
  ];
  for (const m of preMigrations) {
    psqlSync(readSql(m));
  }
  console.log("OK: Schema pre-V2 aplicado.");

  // ---------------------------------------------------------------------------
  // 2. DADOS LEGADOS FICTÍCIOS (PUBLISHED SEM HASH + VALIDATED LEGADA + PERFIS)
  // ---------------------------------------------------------------------------
  console.log("=== 2. POPULANDO DADOS LEGADOS FICTÍCIOS E PERFIS RBAC V2 ===");
  const idsOut = psqlSync(`
    WITH m   AS (INSERT INTO auth.users (email, encrypted_password) VALUES ('master@pg17.invalid','h') RETURNING id, email),
         ms  AS (INSERT INTO auth.sessions (user_id) SELECT id FROM m RETURNING id, user_id),
         d   AS (INSERT INTO auth.users (email, encrypted_password) VALUES ('dir@pg17.invalid','h') RETURNING id, email),
         ds  AS (INSERT INTO auth.sessions (user_id) SELECT id FROM d RETURNING id, user_id),
         h   AS (INSERT INTO auth.users (email, encrypted_password) VALUES ('hr@pg17.invalid','h') RETURNING id, email),
         hs  AS (INSERT INTO auth.sessions (user_id) SELECT id FROM h RETURNING id, user_id),
         dp  AS (INSERT INTO auth.users (email, encrypted_password) VALUES ('dp@pg17.invalid','h') RETURNING id, email),
         dps AS (INSERT INTO auth.sessions (user_id) SELECT id FROM dp RETURNING id, user_id),
         dpa AS (INSERT INTO auth.users (email, encrypted_password) VALUES ('dpa@pg17.invalid','h') RETURNING id, email),
         dpas AS (INSERT INTO auth.sessions (user_id) SELECT id FROM dpa RETURNING id, user_id),
         mg  AS (INSERT INTO auth.users (email, encrypted_password) VALUES ('gerente2@pg17.invalid','h') RETURNING id, email),
         mgs AS (INSERT INTO auth.sessions (user_id) SELECT id FROM mg RETURNING id, user_id),
         em  AS (INSERT INTO auth.users (email, encrypted_password) VALUES ('colab1@pg17.invalid','h') RETURNING id, email),
         ems AS (INSERT INTO auth.sessions (user_id) SELECT id FROM em RETURNING id, user_id)
    SELECT json_build_object(
      'master',   (SELECT json_build_object('id', ms.user_id,   'sid', ms.id,   'email', m.email)   FROM ms, m),
      'dir',      (SELECT json_build_object('id', ds.user_id,   'sid', ds.id,   'email', d.email)   FROM ds, d),
      'hr',       (SELECT json_build_object('id', hs.user_id,   'sid', hs.id,   'email', h.email)   FROM hs, h),
      'dp',       (SELECT json_build_object('id', dps.user_id,  'sid', dps.id,  'email', dp.email)  FROM dps, dp),
      'dpAssist', (SELECT json_build_object('id', dpas.user_id, 'sid', dpas.id, 'email', dpa.email) FROM dpas, dpa),
      'manager2', (SELECT json_build_object('id', mgs.user_id,  'sid', mgs.id,  'email', mg.email)  FROM mgs, mg),
      'emp1',     (SELECT json_build_object('id', ems.user_id,  'sid', ems.id,  'email', em.email)  FROM ems, em)
    )::text;
  `);
  const users = lastJsonLine(idsOut);

  psqlSync(`
    SET ROLE service_role;
    SELECT public.admin_bootstrap_first_master('${users.master.id}', '${users.master.email}', 'Master PG17');
    UPDATE public.erp_profiles SET status = 'ACTIVE', must_change_password = false WHERE id = '${users.master.id}';
    SELECT public.admin_create_profile('${users.master.id}', '${users.dir.id}',      '${users.dir.email}',      'Diretoria PG17', 'HR_DIRECTOR',  '{}'::text[],         '{}'::text[], '{}'::text[], 'GLOBAL', '[]'::jsonb, null);
    SELECT public.admin_create_profile('${users.master.id}', '${users.hr.id}',       '${users.hr.email}',       'RH PG17',        'HR',           '{}'::text[],         '{}'::text[], '{}'::text[], 'GLOBAL', '[]'::jsonb, null);
    SELECT public.admin_create_profile('${users.master.id}', '${users.dp.id}',       '${users.dp.email}',       'DP PG17',        'DP',           '{}'::text[],         '{}'::text[], '{}'::text[], 'GLOBAL', '[]'::jsonb, null);
    SELECT public.admin_create_profile('${users.master.id}', '${users.dpAssist.id}', '${users.dpAssist.email}', 'Aux DP PG17',    'DP_ASSISTANT', ARRAY['LOJA_01'],     '{}'::text[], '{}'::text[], 'UNIT',   '[]'::jsonb, null);
    SELECT public.admin_create_profile('${users.master.id}', '${users.manager2.id}', '${users.manager2.email}', 'Gerente L2',     'MANAGER',      ARRAY['LOJA_02'],     '{}'::text[], '{}'::text[], 'UNIT',   '[]'::jsonb, null);
    SELECT public.admin_create_profile('${users.master.id}', '${users.emp1.id}',     '${users.emp1.email}',     'Colab L1',       'EMPLOYEE',     '{}'::text[],         '{}'::text[], '{}'::text[], 'SELF',   '[]'::jsonb, 'E1');
    UPDATE public.erp_profiles SET status = 'ACTIVE', must_change_password = false;

    INSERT INTO public.erp_partitions (scope, kind, period, data) VALUES
      ('GLOBAL', 'structure', '', '{"companies":[{"id":"C1","tradeName":"Rede Ficticia"}],"units":[{"id":"LOJA_01","name":"Loja 1"},{"id":"LOJA_02","name":"Loja 2"},{"id":"LOJA_03","name":"Loja 3"}],"sectors":[{"id":"SEC_OP","name":"Operacoes"},{"id":"SEC_CX","name":"Caixa"}]}'::jsonb),
      ('GLOBAL', 'rules', '', '{"workShifts":[{"id":"SH_M","name":"Manha"}],"scheduleRules":[{"id":"R_6X1","code":"6X1"}]}'::jsonb),
      ('LOJA_01', 'positions', '', '{"workPositions":[{"id":"P1","unitId":"LOJA_01","sectorId":"SEC_OP"}],"unitSectors":[]}'::jsonb),
      ('LOJA_01', 'employees', '', '{"employees":[{"id":"E1","registrationCode":"M001","fullName":"Colab 1","homeUnitId":"LOJA_01","hireDate":"2025-01-01"},{"id":"E_RAT","registrationCode":"M099","fullName":"Colab Rateio","homeUnitId":"LOJA_01","isSharedRateio":true,"authorizedUnitIds":["LOJA_01","LOJA_02"],"hireDate":"2025-01-01"}],"allocations":[]}'::jsonb),
      ('LOJA_02', 'employees', '', '{"employees":[{"id":"E2_OP","registrationCode":"M002","fullName":"Colab 2 OP","homeUnitId":"LOJA_02","hireDate":"2025-01-01"},{"id":"E2_CX","registrationCode":"M003","fullName":"Colab 2 CX","homeUnitId":"LOJA_02","hireDate":"2025-01-01"}],"allocations":[]}'::jsonb),
      ('LOJA_03', 'employees', '', '{"employees":[{"id":"E3","registrationCode":"M004","fullName":"Colab 3","homeUnitId":"LOJA_03","hireDate":"2025-01-01"}],"allocations":[]}'::jsonb),
      ('LOJA_01', 'availability', '', '{"unavailabilityEvents":[]}'::jsonb),
      ('LOJA_02', 'availability', '', '{"unavailabilityEvents":[]}'::jsonb),
      ('LOJA_03', 'availability', '', '{"unavailabilityEvents":[]}'::jsonb),
      ('LOJA_01', 'calendar', '', '{"marketCalendarDays":[]}'::jsonb),
      ('LOJA_02', 'calendar', '', '{"marketCalendarDays":[]}'::jsonb),
      ('LOJA_03', 'calendar', '', '{"marketCalendarDays":[]}'::jsonb),
      ('LOJA_01', 'schedule', '2026-11', '{"monthlySchedule":{"id":"MS1","unitId":"LOJA_01","yearMonth":"2026-11","status":"PUBLISHED","versionNumber":1},"entries":[{"employeeId":"E1","workPositionId":"P1","unitId":"LOJA_01","sectorId":"SEC_OP","ruleId":"R_6X1","workDate":"2026-11-01","status":"T"}],"cycleStates":[]}'::jsonb),
      ('LOJA_02', 'schedule', '2026-11', '{"monthlySchedule":{"id":"MS2","unitId":"LOJA_02","yearMonth":"2026-11","status":"VALIDATED","versionNumber":1},"entries":[{"employeeId":"E2_OP","unitId":"LOJA_02","sectorId":"SEC_OP","ruleId":"R_6X1","workDate":"2026-11-01","status":"T"},{"employeeId":"E2_CX","unitId":"LOJA_02","sectorId":"SEC_CX","ruleId":"R_6X1","workDate":"2026-11-01","status":"T"}],"cycleStates":[]}'::jsonb),
      ('LOJA_03', 'schedule', '2026-11', '{"monthlySchedule":{"id":"MS3","unitId":"LOJA_03","yearMonth":"2026-11","status":"DRAFT","versionNumber":1},"entries":[{"employeeId":"E3","unitId":"LOJA_03","sectorId":"SEC_OP","ruleId":"R_6X1","workDate":"2026-11-01","status":"T"}],"cycleStates":[]}'::jsonb);
    RESET ROLE;
  `);

  // ---------------------------------------------------------------------------
  // 3. APLICAR AS 5 MIGRATIONS DE INTEGRIDADE V2 (20261217000100..000500) + LEGADO
  // ---------------------------------------------------------------------------
  console.log("=== 3. APLICANDO MIGRATIONS INTEGRIDADE V2 (20261217000100..000500) ===");
  const v2Migrations = [
    "supabase/migrations/20261217000100_security_hardening_swaps_and_contract_fields.sql",
    "supabase/migrations/20261217000200_availability_integrity_and_revision_alerts.sql",
    "supabase/migrations/20261217000300_schedule_governance_reopen_and_versions.sql",
    "supabase/migrations/20261217000400_referential_integrity_guards.sql",
    "supabase/migrations/20261217000500_review_v2_hardening_and_sync.sql",
  ];
  for (const m of v2Migrations) {
    psqlSync(readSql(m));
  }

  const bfCount = Number(
    psqlSync(
      "SELECT count(*) FROM public.erp_schedule_versions WHERE unit_id='LOJA_01' AND year_month='2026-11' AND status='PUBLISHED' AND version_number=1;"
    ).trim()
  );
  assert.equal(bfCount, 1, "Backfill automático de escala legada PUBLISHED deve existir");

  // Legado VALIDATED sem hash -> VALIDATION_HASH_REQUIRED
  const legPubRes = lastJsonLine(
    psqlSync(
      jwtSessionSql(
        users.dir,
        rpcSql(
          `public.erp_save_batch('[{"scope":"LOJA_02","kind":"schedule","period":"2026-11","expected_revision":1,"data":{"monthlySchedule":{"id":"MS2","unitId":"LOJA_02","yearMonth":"2026-11","status":"PUBLISHED","versionNumber":1},"entries":[{"employeeId":"E2_OP","unitId":"LOJA_02","sectorId":"SEC_OP","ruleId":"R_6X1","workDate":"2026-11-01","status":"T"},{"employeeId":"E2_CX","unitId":"LOJA_02","sectorId":"SEC_CX","ruleId":"R_6X1","workDate":"2026-11-01","status":"T"}],"cycleStates":[]}}]'::jsonb, '[]'::jsonb)`
        )
      )
    )
  );
  assert.equal(legPubRes.ok, false);
  assert.equal(legPubRes.error, "VALIDATION_HASH_REQUIRED");
  console.log("OK: Backfill legado = 1 e VALIDATION_HASH_REQUIRED comprovado.");

  // ---------------------------------------------------------------------------
  // 4. CONCORRÊNCIA REAL #1: ADVISORY LOCK (PUBLICAÇÃO x FÉRIAS EM PARTIÇÃO NOVA)
  // ---------------------------------------------------------------------------
  console.log("=== 4. CONCORRÊNCIA #1: ADVISORY LOCK ENTRE 2 CONEXÕES PARALELAS ===");
  const advConn1 = psqlAsync(`
    BEGIN;
    SELECT private.lock_schedule_slot('LOJA_03', '2026-12');
    SELECT pg_sleep(1.1);
    INSERT INTO public.erp_partitions (scope, kind, period, data)
    VALUES ('LOJA_03', 'schedule', '2026-12', '{"monthlySchedule":{"id":"MS3_12","unitId":"LOJA_03","yearMonth":"2026-12","status":"PUBLISHED","versionNumber":1},"entries":[{"employeeId":"E3","workDate":"2026-12-05","status":"T"}],"cycleStates":[]}'::jsonb);
    COMMIT;
    SELECT 'ADV_CONN1_COMMITTED';
  `);
  await new Promise((r) => setTimeout(r, 250));
  const advConn2 = psqlAsync(
    jwtSessionSql(
      users.hr,
      rpcSql(
        `public.erp_save_batch('[{"scope":"LOJA_03","kind":"availability","period":"","expected_revision":1,"data":{"unavailabilityEvents":[{"id":"UNAV_RACE_PG17","employeeId":"E3","eventType":"VACATION","startDate":"2026-12-01","endDate":"2026-12-15"}]}}]'::jsonb, '[]'::jsonb)`
      )
    )
  );
  const [, advR2] = await Promise.all([advConn1, advConn2]);
  const advR2Json = lastJsonLine(advR2.stdout);
  assert.equal(advR2Json.ok, false);
  assert.equal(advR2Json.error, "SCHEDULE_LOCKED_INDIRECT");
  assert.ok(advR2.elapsedMs >= 700, `Conn2 deveria aguardar advisory lock (esperou ${advR2.elapsedMs}ms)`);
  console.log(`OK: Advisory lock real serializou a corrida (Conn2 aguardou ${advR2.elapsedMs}ms -> ${advR2Json.error}).`);

  // ---------------------------------------------------------------------------
  // 5. CONCORRÊNCIA REAL #2: DOIS SETORES DIFERENTES NA MESMA UNIDADE (LOJA_02/2026-11)
  // ---------------------------------------------------------------------------
  console.log("=== 5. CONCORRÊNCIA #2: OPERAÇÕES SIMULTÂNEAS EM 2 SETORES DA MESMA UNIDADE ===");
  // Sessão A edita SEC_OP e segura lock de linha brevemente; Sessão B tenta gravar SEC_CX sobre a mesma revision=1
  const secA = psqlAsync(
    jwtSessionSql(
      users.hr,
      `
      BEGIN;
      SELECT public.erp_save_batch('[{"scope":"LOJA_02","kind":"schedule","period":"2026-11","expected_revision":1,"data":{"monthlySchedule":{"id":"MS2","unitId":"LOJA_02","yearMonth":"2026-11","status":"DRAFT","versionNumber":1},"entries":[{"employeeId":"E2_OP","unitId":"LOJA_02","sectorId":"SEC_OP","ruleId":"R_6X1","workDate":"2026-11-01","status":"F"},{"employeeId":"E2_CX","unitId":"LOJA_02","sectorId":"SEC_CX","ruleId":"R_6X1","workDate":"2026-11-01","status":"T"}],"cycleStates":[]}}]'::jsonb, '[]'::jsonb)::text;
      SELECT pg_sleep(0.7);
      COMMIT;
      `
    )
  );
  await new Promise((r) => setTimeout(r, 200));
  const secB = psqlAsync(
    jwtSessionSql(
      users.hr,
      rpcSql(
        `public.erp_save_batch('[{"scope":"LOJA_02","kind":"schedule","period":"2026-11","expected_revision":1,"data":{"monthlySchedule":{"id":"MS2","unitId":"LOJA_02","yearMonth":"2026-11","status":"DRAFT","versionNumber":1},"entries":[{"employeeId":"E2_OP","unitId":"LOJA_02","sectorId":"SEC_OP","ruleId":"R_6X1","workDate":"2026-11-01","status":"T"},{"employeeId":"E2_CX","unitId":"LOJA_02","sectorId":"SEC_CX","ruleId":"R_6X1","workDate":"2026-11-01","status":"A"}],"cycleStates":[]}}]'::jsonb, '[]'::jsonb)`
      )
    )
  );
  const [secARes, secBRes] = await Promise.all([secA, secB]);
  const secAJson = lastJsonLine(secARes.stdout);
  const secBJson = lastJsonLine(secBRes.stdout);
  assert.equal(secAJson.ok, true, "Sessão A (SEC_OP) deve gravar com sucesso");
  assert.equal(secBJson.ok, false, "Sessão B (SEC_CX) com revisão obsoleta deve ser bloqueada");
  assert.equal(secBJson.error, "REVISION_CONFLICT");
  assert.equal(secBJson.conflicts[0].current_revision, 2);
  console.log(`OK: 2 setores simultâneos na mesma unidade protegidos contra sobrescrita silenciosa (Sessão B recebeu REVISION_CONFLICT rev=2 após ${secBRes.elapsedMs}ms).`);

  // ---------------------------------------------------------------------------
  // 6. CONCORRÊNCIA REAL #3: OPERAÇÕES SIMULTÂNEAS EM UNIDADES DISTINTAS (LOJA_02 x LOJA_03)
  // ---------------------------------------------------------------------------
  console.log("=== 6. CONCORRÊNCIA #3: OPERAÇÕES SIMULTÂNEAS EM UNIDADES DISTINTAS (PARALELISMO REAL) ===");
  const u2Prom = psqlAsync(
    jwtSessionSql(
      users.hr,
      `
      BEGIN;
      SELECT public.erp_save_batch('[{"scope":"LOJA_02","kind":"schedule","period":"2026-11","expected_revision":2,"data":{"monthlySchedule":{"id":"MS2","unitId":"LOJA_02","yearMonth":"2026-11","status":"DRAFT","versionNumber":1},"entries":[{"employeeId":"E2_OP","unitId":"LOJA_02","sectorId":"SEC_OP","ruleId":"R_6X1","workDate":"2026-11-01","status":"F"},{"employeeId":"E2_CX","unitId":"LOJA_02","sectorId":"SEC_CX","ruleId":"R_6X1","workDate":"2026-11-01","status":"A"}],"cycleStates":[]}}]'::jsonb, '[]'::jsonb)::text;
      SELECT pg_sleep(0.5);
      COMMIT;
      `
    )
  );
  const u3Prom = psqlAsync(
    jwtSessionSql(
      users.hr,
      `
      BEGIN;
      SELECT public.erp_save_batch('[{"scope":"LOJA_03","kind":"schedule","period":"2026-11","expected_revision":1,"data":{"monthlySchedule":{"id":"MS3","unitId":"LOJA_03","yearMonth":"2026-11","status":"DRAFT","versionNumber":1},"entries":[{"employeeId":"E3","unitId":"LOJA_03","sectorId":"SEC_OP","ruleId":"R_6X1","workDate":"2026-11-01","status":"F"}],"cycleStates":[]}}]'::jsonb, '[]'::jsonb)::text;
      SELECT pg_sleep(0.5);
      COMMIT;
      `
    )
  );
  const [u2Res, u3Res] = await Promise.all([u2Prom, u3Prom]);
  assert.equal(lastJsonLine(u2Res.stdout).ok, true);
  assert.equal(lastJsonLine(u3Res.stdout).ok, true);
  console.log(`OK: LOJA_02 (${u2Res.elapsedMs}ms) e LOJA_03 (${u3Res.elapsedMs}ms) gravaram em paralelo sem contenção entre unidades.`);

  // ---------------------------------------------------------------------------
  // 7. CADASTRO MULTIUNIDADE ATÔMICO DE CALENDÁRIO (SUCESSO + ROLLBACK INTEGRAL)
  // ---------------------------------------------------------------------------
  console.log("=== 7. CADASTRO MULTIUNIDADE ATÔMICO DE CALENDÁRIO (3 LOJAS + ROLLBACK EM PUBLISHED) ===");
  // 7a) Sucesso atômico nas 3 lojas para 2027-12-25 (Natal) com headerColor='RED'
  const calOk = lastJsonLine(
    psqlSync(
      jwtSessionSql(
        users.hr,
        rpcSql(
          `public.erp_save_batch('[
            {"scope":"LOJA_01","kind":"calendar","period":"","expected_revision":1,"data":{"marketCalendarDays":[{"id":"CAL_L1_NATAL","unitId":"LOJA_01","calendarDate":"2027-12-25","dayType":"HOLIDAY","openingMode":"CLOSED","headerColor":"RED","description":"Natal"}]}},
            {"scope":"LOJA_02","kind":"calendar","period":"","expected_revision":1,"data":{"marketCalendarDays":[{"id":"CAL_L2_NATAL","unitId":"LOJA_02","calendarDate":"2027-12-25","dayType":"HOLIDAY","openingMode":"CLOSED","headerColor":"RED","description":"Natal"}]}},
            {"scope":"LOJA_03","kind":"calendar","period":"","expected_revision":1,"data":{"marketCalendarDays":[{"id":"CAL_L3_NATAL","unitId":"LOJA_03","calendarDate":"2027-12-25","dayType":"HOLIDAY","openingMode":"CLOSED","headerColor":"RED","description":"Natal"}]}}
          ]'::jsonb, '[]'::jsonb)`
        )
      )
    )
  );
  assert.equal(calOk.ok, true);
  assert.equal(calOk.revisions.length, 3);

  const calAudCount = Number(
    psqlSync("SELECT count(*) FROM public.erp_audit_logs WHERE module='PERSISTENCIA' AND action='GRAVAR_PARTICAO_CALENDAR';").trim()
  );
  assert.equal(calAudCount, 3, "Deve registrar auditoria server-side para cada uma das 3 unidades");

  // 7b) Rollback integral: tenta gravar 2026-11-15 nas 3 lojas (LOJA_01/2026-11 está PUBLISHED!) -> TODAS 3 permanecem rev=2
  const calRollback = lastJsonLine(
    psqlSync(
      jwtSessionSql(
        users.hr,
        rpcSql(
          `public.erp_save_batch('[
            {"scope":"LOJA_02","kind":"calendar","period":"","expected_revision":2,"data":{"marketCalendarDays":[{"id":"CAL_L2_NATAL","unitId":"LOJA_02","calendarDate":"2027-12-25","dayType":"HOLIDAY","openingMode":"CLOSED","headerColor":"RED","description":"Natal"},{"id":"CAL_L2_NOV","unitId":"LOJA_02","calendarDate":"2026-11-15","dayType":"HOLIDAY","headerColor":"BLUE","description":"Proclamacao"}]}},
            {"scope":"LOJA_03","kind":"calendar","period":"","expected_revision":2,"data":{"marketCalendarDays":[{"id":"CAL_L3_NATAL","unitId":"LOJA_03","calendarDate":"2027-12-25","dayType":"HOLIDAY","openingMode":"CLOSED","headerColor":"RED","description":"Natal"},{"id":"CAL_L3_NOV","unitId":"LOJA_03","calendarDate":"2026-11-15","dayType":"HOLIDAY","headerColor":"BLUE","description":"Proclamacao"}]}},
            {"scope":"LOJA_01","kind":"calendar","period":"","expected_revision":2,"data":{"marketCalendarDays":[{"id":"CAL_L1_NATAL","unitId":"LOJA_01","calendarDate":"2027-12-25","dayType":"HOLIDAY","openingMode":"CLOSED","headerColor":"RED","description":"Natal"},{"id":"CAL_L1_NOV","unitId":"LOJA_01","calendarDate":"2026-11-15","dayType":"HOLIDAY","headerColor":"BLUE","description":"Proclamacao"}]}}
          ]'::jsonb, '[]'::jsonb)`
        )
      )
    )
  );
  assert.equal(calRollback.ok, false);
  assert.equal(calRollback.error, "SCHEDULE_LOCKED_INDIRECT");
  const calRevsAfter = psqlSync(
    "SELECT scope || '=' || revision FROM public.erp_partitions WHERE kind='calendar' ORDER BY scope;"
  )
    .trim()
    .split(/\r?\n/);
  assert.deepEqual(calRevsAfter, ["LOJA_01=2", "LOJA_02=2", "LOJA_03=2"]);
  console.log("OK: Multiunidade atômico gravou 3/3 com auditoria e realizou rollback integral 0/3 diante de PUBLISHED.");

  // ---------------------------------------------------------------------------
  // 8. VERSIONAMENTO, HASH MISMATCH, VERSION_CONFLICT, BACKUP & RESTORE + SUPERSEDED
  // ---------------------------------------------------------------------------
  console.log("=== 8. VERSIONAMENTO, VALIDATION_HASH_MISMATCH, VERSION_CONFLICT, BACKUP/RESTORE ===");
  // Valida LOJA_02 (rev=3 -> 4), tenta publicar adulterado (VALIDATION_HASH_MISMATCH), depois publica v1 (rev=4 -> 5)
  const valOk = lastJsonLine(
    psqlSync(
      jwtSessionSql(
        users.dir,
        rpcSql(
          `public.erp_save_batch('[{"scope":"LOJA_02","kind":"schedule","period":"2026-11","expected_revision":3,"data":{"monthlySchedule":{"id":"MS2","unitId":"LOJA_02","yearMonth":"2026-11","status":"VALIDATED","versionNumber":1},"entries":[{"employeeId":"E2_OP","unitId":"LOJA_02","sectorId":"SEC_OP","ruleId":"R_6X1","workDate":"2026-11-01","status":"F"},{"employeeId":"E2_CX","unitId":"LOJA_02","sectorId":"SEC_CX","ruleId":"R_6X1","workDate":"2026-11-01","status":"A"}],"cycleStates":[]}}]'::jsonb, '[]'::jsonb)`
        )
      )
    )
  );
  assert.equal(valOk.ok, true);

  const hashMis = lastJsonLine(
    psqlSync(
      jwtSessionSql(
        users.dir,
        rpcSql(
          `public.erp_save_batch('[{"scope":"LOJA_02","kind":"schedule","period":"2026-11","expected_revision":4,"data":{"monthlySchedule":{"id":"MS2","unitId":"LOJA_02","yearMonth":"2026-11","status":"PUBLISHED","versionNumber":1},"entries":[{"employeeId":"E2_OP","unitId":"LOJA_02","sectorId":"SEC_OP","ruleId":"R_6X1","workDate":"2026-11-01","status":"T"},{"employeeId":"E2_CX","unitId":"LOJA_02","sectorId":"SEC_CX","ruleId":"R_6X1","workDate":"2026-11-01","status":"A"}],"cycleStates":[]}}]'::jsonb, '[]'::jsonb)`
        )
      )
    )
  );
  assert.equal(hashMis.ok, false);
  assert.equal(hashMis.error, "VALIDATION_HASH_MISMATCH");

  const pubV1 = lastJsonLine(
    psqlSync(
      jwtSessionSql(
        users.dir,
        rpcSql(
          `public.erp_save_batch('[{"scope":"LOJA_02","kind":"schedule","period":"2026-11","expected_revision":4,"data":{"monthlySchedule":{"id":"MS2","unitId":"LOJA_02","yearMonth":"2026-11","status":"PUBLISHED","versionNumber":1},"entries":[{"employeeId":"E2_OP","unitId":"LOJA_02","sectorId":"SEC_OP","ruleId":"R_6X1","workDate":"2026-11-01","status":"F"},{"employeeId":"E2_CX","unitId":"LOJA_02","sectorId":"SEC_CX","ruleId":"R_6X1","workDate":"2026-11-01","status":"A"}],"cycleStates":[]}}]'::jsonb, '[]'::jsonb)`
        )
      )
    )
  );
  assert.equal(pubV1.ok, true);

  // Backup no estado v1 publicada
  const bkp = lastJsonLine(
    psqlSync(jwtSessionSql(users.master, rpcSql(`public.erp_create_backup('BKP_PG17_V1', 'MANUAL')`)))
  );
  assert.equal(bkp.ok, true);

  // Reabre v1 -> v2, valida v2, testa VERSION_CONFLICT (tentando publicar v1 de novo), publica v2
  assert.equal(
    lastJsonLine(
      psqlSync(
        jwtSessionSql(
          users.dir,
          rpcSql(
            `public.erp_save_batch('[{"scope":"LOJA_02","kind":"schedule","period":"2026-11","expected_revision":5,"data":{"monthlySchedule":{"id":"MS2","unitId":"LOJA_02","yearMonth":"2026-11","status":"DRAFT","versionNumber":2,"reopenReason":"Revisao oficial PG17"},"entries":[{"employeeId":"E2_OP","unitId":"LOJA_02","sectorId":"SEC_OP","ruleId":"R_6X1","workDate":"2026-11-01","status":"F"},{"employeeId":"E2_CX","unitId":"LOJA_02","sectorId":"SEC_CX","ruleId":"R_6X1","workDate":"2026-11-01","status":"A"}],"cycleStates":[]}}]'::jsonb, '[]'::jsonb)`
          )
        )
      )
    ).ok,
    true
  );
  assert.equal(
    lastJsonLine(
      psqlSync(
        jwtSessionSql(
          users.dir,
          rpcSql(
            `public.erp_save_batch('[{"scope":"LOJA_02","kind":"schedule","period":"2026-11","expected_revision":6,"data":{"monthlySchedule":{"id":"MS2","unitId":"LOJA_02","yearMonth":"2026-11","status":"VALIDATED","versionNumber":2},"entries":[{"employeeId":"E2_OP","unitId":"LOJA_02","sectorId":"SEC_OP","ruleId":"R_6X1","workDate":"2026-11-01","status":"F"},{"employeeId":"E2_CX","unitId":"LOJA_02","sectorId":"SEC_CX","ruleId":"R_6X1","workDate":"2026-11-01","status":"A"}],"cycleStates":[]}}]'::jsonb, '[]'::jsonb)`
          )
        )
      )
    ).ok,
    true
  );

  const verConflict = lastJsonLine(
    psqlSync(
      jwtSessionSql(
        users.dir,
        rpcSql(
          `public.erp_save_batch('[{"scope":"LOJA_02","kind":"schedule","period":"2026-11","expected_revision":7,"data":{"monthlySchedule":{"id":"MS2","unitId":"LOJA_02","yearMonth":"2026-11","status":"PUBLISHED","versionNumber":1},"entries":[{"employeeId":"E2_OP","unitId":"LOJA_02","sectorId":"SEC_OP","ruleId":"R_6X1","workDate":"2026-11-01","status":"F"},{"employeeId":"E2_CX","unitId":"LOJA_02","sectorId":"SEC_CX","ruleId":"R_6X1","workDate":"2026-11-01","status":"A"}],"cycleStates":[]}}]'::jsonb, '[]'::jsonb)`
        )
      )
    )
  );
  assert.equal(verConflict.ok, false);
  assert.equal(verConflict.error, "VERSION_CONFLICT");

  assert.equal(
    lastJsonLine(
      psqlSync(
        jwtSessionSql(
          users.dir,
          rpcSql(
            `public.erp_save_batch('[{"scope":"LOJA_02","kind":"schedule","period":"2026-11","expected_revision":7,"data":{"monthlySchedule":{"id":"MS2","unitId":"LOJA_02","yearMonth":"2026-11","status":"PUBLISHED","versionNumber":2},"entries":[{"employeeId":"E2_OP","unitId":"LOJA_02","sectorId":"SEC_OP","ruleId":"R_6X1","workDate":"2026-11-01","status":"F"},{"employeeId":"E2_CX","unitId":"LOJA_02","sectorId":"SEC_CX","ruleId":"R_6X1","workDate":"2026-11-01","status":"A"}],"cycleStates":[]}}]'::jsonb, '[]'::jsonb)`
          )
        )
      )
    ).ok,
    true
  );

  // Restaura backup v1 -> PRE_RESTORE criado e v2 reconciliada como SUPERSEDED sem apagar histórico
  const rest = lastJsonLine(
    psqlSync(
      jwtSessionSql(
        users.master,
        rpcSql(`public.erp_restore_backup('${bkp.id}'::uuid, 'RESTAURAR ${bkp.id.slice(0, 8)}')`)
      )
    )
  );
  assert.equal(rest.ok, true);
  assert.ok(rest.pre_restore_backup);

  const v2Status = psqlSync(
    "SELECT status FROM public.erp_schedule_versions WHERE unit_id='LOJA_02' AND year_month='2026-11' AND version_number=2;"
  ).trim();
  assert.equal(v2Status, "SUPERSEDED");
  console.log("OK: VALIDATION_HASH_MISMATCH, VERSION_CONFLICT, backup/restore e reconciliação SUPERSEDED comprovados.");

  // ---------------------------------------------------------------------------
  // 9. INTEGRIDADE REFERENCIAL, RBAC V2 E RLS NO PG17 REAL
  // ---------------------------------------------------------------------------
  console.log("=== 9. INTEGRIDADE REFERENCIAL, RBAC V2 E RLS ===");
  const getRev = (scope, kind, period = "") =>
    Number(
      psqlSync(
        `SELECT coalesce((SELECT revision FROM public.erp_partitions WHERE scope='${scope}' AND kind='${kind}' AND period='${period}'), 0);`
      ).trim()
    );

  // 9a) DUPLICATE_PARTITION_IN_BATCH
  const revL3Av = getRev("LOJA_03", "availability");
  const dupRes = lastJsonLine(
    psqlSync(
      jwtSessionSql(
        users.hr,
        rpcSql(
          `public.erp_save_batch('[{"scope":"LOJA_03","kind":"availability","period":"","expected_revision":${revL3Av},"data":{"unavailabilityEvents":[]}},{"scope":"LOJA_03","kind":"availability","period":"","expected_revision":${revL3Av},"data":{"unavailabilityEvents":[]}}]'::jsonb, '[]'::jsonb)`
        )
      )
    )
  );
  assert.equal(dupRes.ok, false);
  assert.equal(dupRes.error, "DUPLICATE_PARTITION_IN_BATCH");

  // 9b) EMPLOYEE_NOT_FOUND & DUPLICATE_EVENT_ID & rateio cross-partition overlap
  const noEmp = lastJsonLine(
    psqlSync(
      jwtSessionSql(
        users.hr,
        rpcSql(
          `public.erp_save_batch('[{"scope":"LOJA_03","kind":"availability","period":"","expected_revision":${revL3Av},"data":{"unavailabilityEvents":[{"id":"EV_X","employeeId":"GHOST","eventType":"VACATION","startDate":"2027-01-01","endDate":"2027-01-10"}]}}]'::jsonb, '[]'::jsonb)`
        )
      )
    )
  );
  assert.equal(noEmp.error, "EMPLOYEE_NOT_FOUND");

  const dupEv = lastJsonLine(
    psqlSync(
      jwtSessionSql(
        users.hr,
        rpcSql(
          `public.erp_save_batch('[{"scope":"LOJA_03","kind":"availability","period":"","expected_revision":${revL3Av},"data":{"unavailabilityEvents":[{"id":"EV_D","employeeId":"E3","eventType":"VACATION","startDate":"2027-01-01","endDate":"2027-01-10"},{"id":"EV_D","employeeId":"E3","eventType":"VACATION","startDate":"2027-02-01","endDate":"2027-02-10"}]}}]'::jsonb, '[]'::jsonb)`
        )
      )
    )
  );
  assert.equal(dupEv.error, "DUPLICATE_EVENT_ID");

  // Sobreposição cross-partition rateio (E_RAT em LOJA_01 vs LOJA_02)
  const revL1Av = getRev("LOJA_01", "availability");
  assert.equal(
    lastJsonLine(
      psqlSync(
        jwtSessionSql(
          users.hr,
          rpcSql(
            `public.erp_save_batch('[{"scope":"LOJA_01","kind":"availability","period":"","expected_revision":${revL1Av},"data":{"unavailabilityEvents":[{"id":"EV_RAT_1","employeeId":"E_RAT","eventType":"VACATION","startDate":"2027-03-01","endDate":"2027-03-15"}]}}]'::jsonb, '[]'::jsonb)`
          )
        )
      )
    ).ok,
    true
  );
  const revL2Av = getRev("LOJA_02", "availability");
  const crossOv = lastJsonLine(
    psqlSync(
      jwtSessionSql(
        users.hr,
        rpcSql(
          `public.erp_save_batch('[{"scope":"LOJA_02","kind":"availability","period":"","expected_revision":${revL2Av},"data":{"unavailabilityEvents":[{"id":"EV_RAT_2","employeeId":"E_RAT","eventType":"MEDICAL_CERTIFICATE","startDate":"2027-03-10","endDate":"2027-03-12"}]}}]'::jsonb, '[]'::jsonb)`
        )
      )
    )
  );
  assert.equal(crossOv.error, "OVERLAPPING_UNAVAILABILITY");

  // 9c) DP cria NOTICE_PERIOD em LOJA_01 (2027-04); DP_ASSISTANT bloqueado ao tentar remover
  const revL1Av2 = getRev("LOJA_01", "availability");
  assert.equal(
    lastJsonLine(
      psqlSync(
        jwtSessionSql(
          users.dp,
          rpcSql(
            `public.erp_save_batch('[{"scope":"LOJA_01","kind":"availability","period":"","expected_revision":${revL1Av2},"data":{"unavailabilityEvents":[{"id":"EV_RAT_1","employeeId":"E_RAT","eventType":"VACATION","startDate":"2027-03-01","endDate":"2027-03-15"},{"id":"EV_NP_1","employeeId":"E1","eventType":"NOTICE_PERIOD","startDate":"2027-04-01","endDate":"2027-04-30"}]}}]'::jsonb, '[]'::jsonb)`
          )
        )
      )
    ).ok,
    true
  );
  const revL1Av3 = getRev("LOJA_01", "availability");
  const dpaRem = lastJsonLine(
    psqlSync(
      jwtSessionSql(
        users.dpAssist,
        rpcSql(
          `public.erp_save_batch('[{"scope":"LOJA_01","kind":"availability","period":"","expected_revision":${revL1Av3},"data":{"unavailabilityEvents":[{"id":"EV_RAT_1","employeeId":"E_RAT","eventType":"VACATION","startDate":"2027-03-01","endDate":"2027-03-15"}]}}]'::jsonb, '[]'::jsonb)`
        )
      )
    )
  );
  assert.equal(dpaRem.ok, false);
  assert.equal(dpaRem.error, "FORBIDDEN");

  // 9d) MANAGER bloqueado de alterar schedule na própria loja (governança exclusiva RH)
  const mgrSched = lastJsonLine(
    psqlSync(
      jwtSessionSql(
        users.manager2,
        rpcSql(
          `public.erp_save_batch('[{"scope":"LOJA_02","kind":"schedule","period":"2026-12","expected_revision":0,"data":{"monthlySchedule":{"id":"MS2_12","unitId":"LOJA_02","yearMonth":"2026-12","status":"DRAFT","versionNumber":1},"entries":[],"cycleStates":[]}}]'::jsonb, '[]'::jsonb)`
        )
      )
    )
  );
  assert.equal(mgrSched.ok, false);
  assert.equal(mgrSched.error, "FORBIDDEN");

  // 9e) RLS de EMPLOYEE: após reabrir LOJA_01/2026-11 para v2 DRAFT, EMPLOYEE continua vendo v1 PUBLISHED!
  const reqR = lastJsonLine(
    psqlSync(
      jwtSessionSql(
        users.hr,
        rpcSql(`public.erp_create_reopen_request('LOJA_01', '2026-11', 'Teste RLS snapshot PG17')`)
      )
    )
  );
  assert.equal(reqR.ok, true);
  assert.equal(
    lastJsonLine(
      psqlSync(
        jwtSessionSql(
          users.dir,
          rpcSql(`public.erp_review_reopen_request('${reqR.request.id}'::uuid, true, 'Aprovado PG17')`)
        )
      )
    ).ok,
    true
  );
  const empVis = psqlSync(
    jwtSessionSql(
      users.emp1,
      `SELECT (data -> 'monthlySchedule' ->> 'status') || '|v' || (data -> 'monthlySchedule' ->> 'versionNumber')
         FROM public.erp_load_authorized_partitions()
        WHERE kind = 'schedule' AND period = '2026-11';`
    )
  )
    .trim()
    .split(/\r?\n/)
    .pop();
  assert.equal(empVis, "PUBLISHED|v1", "EMPLOYEE deve continuar vendo snapshot oficial v1 PUBLISHED enquanto v2 está em DRAFT");

  console.log("OK: Integridade referencial, RBAC V2 (DP_ASSISTANT, MANAGER) e RLS (EMPLOYEE v1 snapshot) validados.");
  console.log("\n=== TODOS OS TESTES EM POSTGRESQL 17 REAL PASSARAM 100% ===");
}

run().catch((err) => {
  console.error("FALHA NO TESTE POSTGRESQL 17 REAL:", err);
  process.exit(1);
});
