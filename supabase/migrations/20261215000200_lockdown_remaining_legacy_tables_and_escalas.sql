-- =============================================================================
-- MIGRATION 20261215000200 — LOCKDOWN COMPLETO DAS TABELAS LEGADAS E `public.escalas`
--
-- Contexto (auditoria somente-leitura no banco remoto jvvjhcfqvitnxdutfije):
--   1. A migration `20261201000300` foi aplicada apenas parcialmente em produção:
--      somente `public.configuracoes` teve RLS habilitado e grants revogados.
--   2. As 19 tabelas relacionais da `20261028_erp_complete_schema.sql` continuam
--      com `relrowsecurity = false` e privilégios `SELECT/INSERT/UPDATE/DELETE`
--      abertos para `anon` e `authenticated`.
--   3. A tabela legada `public.escalas` (fora da lista original da 20261201000300)
--      permanece com grants abertos para `anon`/`authenticated` e políticas
--      permissivas (`auth read escala` / `auth write escala` para `public`).
--   4. Todas as 21 tabelas legadas estão com 0 linhas, 0 leituras/escritas,
--      0 FKs cruzadas com `erp_*`, 0 views/funções/triggers dependentes e
--      nenhuma referência na aplicação em produção (`a5f2fa7`) nem na RBAC V2.
--
-- Escopo: 100% ADITIVA, IDEMPOTENTE E NÃO DESTRUTIVA.
--   - NÃO exclui nenhuma tabela nem apaga qualquer dado.
--   - Remove políticas legadas permissivas em `configuracoes` e `escalas`.
--   - Habilita RLS e revoga ALL de `public`, `anon` e `authenticated` nas 21
--     tabelas legadas, preservando acesso integral ao `service_role`.
-- =============================================================================

do $$
declare
  t text;
  pol record;
begin
  -- Remove políticas permissivas residuais em tabelas legadas conhecidas
  foreach t in array array['configuracoes', 'escalas'] loop
    if to_regclass('public.' || quote_ident(t)) is not null then
      for pol in
        select policyname
          from pg_policies
         where schemaname = 'public'
           and tablename = t
      loop
        execute format('drop policy if exists %I on public.%I', pol.policyname, t);
      end loop;
    end if;
  end loop;

  -- Habilita RLS (default-deny sem políticas) e revoga todos os privilégios de API
  -- nas 21 tabelas legadas (configuracoes + escalas + 19 tabelas da 20261028).
  foreach t in array array[
    'configuracoes',
    'escalas',
    'companies',
    'units',
    'sectors',
    'unit_sectors',
    'functional_categories',
    'roles',
    'work_shifts',
    'schedule_rules',
    'schedule_rule_versions',
    'work_positions',
    'employees',
    'employee_allocations',
    'unavailability_events',
    'market_calendar_days',
    'monthly_schedules',
    'daily_schedule_entries',
    'cycle_states',
    'user_profiles',
    'audit_logs'
  ] loop
    if to_regclass('public.' || quote_ident(t)) is not null then
      execute format('alter table public.%I enable row level security', t);
      execute format('revoke all on table public.%I from public, anon, authenticated', t);
      execute format('grant all on table public.%I to service_role', t);
      raise notice 'lockdown reconciliado em public.%', t;
    end if;
  end loop;
end;
$$;

notify pgrst, 'reload schema';
