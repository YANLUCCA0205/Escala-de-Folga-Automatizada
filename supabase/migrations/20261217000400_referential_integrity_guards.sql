-- =============================================================================
-- MIGRATION 20261217000400 — FASE 5: GUARDAS DE INTEGRIDADE REFERENCIAL
--
-- Escopo: 100% ADITIVA, IDEMPOTENTE E NÃO DESTRUTIVA.
--   1. Endurece `public.erp_delete_employee_atomic` bloqueando exclusão física
--      de colaboradores que possuam lançamentos em qualquer escala `PUBLISHED`
--      (orientando o uso do fluxo formal de desligamento).
-- =============================================================================

create or replace function public.erp_delete_employee_atomic(
  p_employee_id text,
  p_unit_id text,
  p_writes jsonb,
  p_audit jsonb default '[]'::jsonb
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_emp_id text := btrim(coalesce(p_employee_id, ''));
  v_unit_id text := btrim(coalesce(p_unit_id, ''));
  v_batch_res jsonb;
  v_pii_res jsonb;
  v_pub_scope text;
  v_pub_period text;
begin
  if not private.is_active_user() then
    return jsonb_build_object('ok', false, 'error', 'UNAUTHENTICATED');
  end if;
  if v_emp_id = '' then
    return jsonb_build_object('ok', false, 'error', 'INVALID_PAYLOAD');
  end if;
  if not private.has_permission('DELETE_EMPLOYEES') then
    perform private.write_audit('SEGURANCA', 'EXCLUSAO_COLABORADOR_NEGADA', 'EMPLOYEE', v_emp_id, v_unit_id,
                                'Exclusão de colaborador negada: requer DELETE_EMPLOYEES.', 'DENIED');
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN');
  end if;
  if v_unit_id <> '' and not private.can_access_unit(v_unit_id) then
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN_UNIT');
  end if;

  -- AUD-09: Bloqueia exclusão física se o colaborador constar em qualquer escala PUBLICADA
  select ep.scope, ep.period
    into v_pub_scope, v_pub_period
    from public.erp_partitions ep
   where ep.kind = 'schedule'
     and ep.data -> 'monthlySchedule' ->> 'status' = 'PUBLISHED'
     and exists (
       select 1
         from jsonb_array_elements(coalesce(ep.data -> 'entries', '[]'::jsonb)) en
        where en ->> 'employeeId' = v_emp_id
     )
   limit 1;

  if v_pub_scope is not null then
    perform private.write_audit(
      'COLABORADORES', 'EXCLUSAO_BLOQUEADA_ESCALA_PUBLICADA', 'EMPLOYEE', v_emp_id, v_pub_scope,
      'Exclusão física bloqueada: colaborador possui histórico na escala publicada ' || v_pub_scope || '/' || v_pub_period || '.',
      'DENIED'
    );
    return jsonb_build_object(
      'ok', false,
      'error', 'EMPLOYEE_IN_PUBLISHED_SCHEDULE',
      'scope', v_pub_scope,
      'period', v_pub_period
    );
  end if;

  v_batch_res := public.erp_save_batch(p_writes, p_audit);
  if not coalesce((v_batch_res ->> 'ok')::boolean, false) then
    return v_batch_res;
  end if;

  v_pii_res := public.erp_delete_employee_personal_data(v_emp_id, v_unit_id);
  if not coalesce((v_pii_res ->> 'ok')::boolean, false) then
    raise exception 'DELETE_PII_FAILED:%', coalesce(v_pii_res ->> 'error', 'UNKNOWN');
  end if;

  return v_batch_res;
end;
$$;

notify pgrst, 'reload schema';
