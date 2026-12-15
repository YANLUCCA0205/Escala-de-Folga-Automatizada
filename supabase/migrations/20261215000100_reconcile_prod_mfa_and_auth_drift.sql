-- =============================================================================
-- MIGRATION 20261215000100 — RECONCILIAÇÃO ADITIVA DE MFA E DIVERGÊNCIAS DE PROD
--
-- Contexto (auditoria somente-leitura no banco remoto jvvjhcfqvitnxdutfije):
--   1. As migrations históricas 20261201000100 e 20261201000400 foram aplicadas
--      em produção antes da revisão local que tornou o MFA opcional no login do
--      MASTER. Embora a 20261208000100 atualize `public.my_profile()` (passando
--      a retornar `mfaRequired = false`) e `public.master_manage_user(jsonb)`,
--      ela NÃO redefinia `private.is_active_user()` nem `private.recent_mfa()`.
--   2. Sem esta reconciliação aditiva, `private.is_active_user()` em produção
--      continuaria exigindo `aal2` para o MASTER enquanto o frontend V2 não
--      dispararia o desafio MFA no login (`mfaRequired = false`), causando
--      lockout total do MASTER em sessão `aal1`.
--
-- Política preservada:
--   - Login do MASTER: MFA OPCIONAL (`aal1` ou `aal2`), exigindo sempre sessão
--     ativa válida em `auth.sessions`, perfil `ACTIVE` e `not must_change_password`.
--   - Operações sensíveis (`erp_get_backup` e `erp_restore_backup`, consumidoras
--     de `private.recent_mfa(600)`):
--       * Se o usuário POSSUI fator MFA verificado em `auth.mfa_factors`, exige
--         step-up TOTP recente (`aal = 'aal2'` com evento `totp` em `amr` dentro
--         da janela `p_max_age_seconds`). O frontend (`BackupRecoveryModule`)
--         trata `REAUTH_REQUIRED` abrindo o modal TOTP.
--       * Se o usuário NÃO possui fator MFA verificado (MFA opcional no login),
--         exige `private.is_active_user()`, evitando deadlock operacional sem
--         abrir mão da permissão `MANAGE_BACKUP`, frase de confirmação e ponto
--         automático `PRE_RESTORE`.
--
-- Escopo: 100% ADITIVA, IDEMPOTENTE E NÃO DESTRUTIVA (sem reescrever histórico).
-- =============================================================================

-- 1. Alinha `private.is_active_user()` à política de MFA opcional no login,
--    mantendo validação estrita de sessão não revogada, status ACTIVE e senha definitiva.
create or replace function private.is_active_user()
returns boolean language sql stable security definer set search_path = '' as $$
  select private.session_is_valid()
     and exists (
       select 1 from public.erp_profiles p
        where p.id = auth.uid()
          and p.status = 'ACTIVE'
          and not p.must_change_password
     );
$$;

-- 2. Reconcilia `private.recent_mfa(integer)` preservando step-up MFA para contas
--    com fator TOTP verificado e evitando lockout/deadlock quando MFA não está
--    enrolado (política MFA opcional no login).
create or replace function private.recent_mfa(p_max_age_seconds integer)
returns boolean language sql stable security definer set search_path = '' as $$
  select private.is_active_user()
     and (
       not exists (
         select 1
           from auth.mfa_factors f
          where f.user_id = auth.uid()
            and f.status = 'verified'
       )
       or (
         coalesce(auth.jwt() ->> 'aal', 'aal1') = 'aal2'
         and exists (
           select 1
             from jsonb_array_elements(coalesce(auth.jwt() -> 'amr', '[]'::jsonb)) a
            where a ->> 'method' = 'totp'
              and (a ->> 'timestamp')::bigint >= extract(epoch from now())::bigint - greatest(1, coalesce(p_max_age_seconds, 600))
         )
       )
     );
$$;

-- 3. Alinha RLS em `private.credential_resets` (já ativo em produção; reforça paridade local/remoto).
alter table if exists private.credential_resets enable row level security;

-- 4. Reafirma privilégios mínimos de execução das funções privadas reconciliadas.
revoke execute on function private.is_active_user() from public, anon;
grant execute on function private.is_active_user() to authenticated, service_role;

revoke execute on function private.recent_mfa(integer) from public, anon, authenticated;

notify pgrst, 'reload schema';
