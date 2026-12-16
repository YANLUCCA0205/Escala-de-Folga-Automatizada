-- =============================================================================
-- MIGRATION 20261217000100 — FASE 1: ENDURECIMENTO DE SEGURANÇA (AUD-03, AUD-04)
--
-- Escopo: 100% ADITIVA, IDEMPOTENTE E NÃO DESTRUTIVA.
--   1. AUD-03: Elimina escalonamento de privilégio em `erp_approve_swap_request`:
--      o servidor aplica a troca das 4 células diretamente sobre `v_sched.data`
--      atual no banco, nunca confiando em `monthlySchedule` ou outras células
--      enviadas em `p_updated_schedule_data`.
--   2. AUD-04: Protege campos contratuais (`hireDate`, `terminationDate`,
--      `noticePeriodEndDate`, `contractType`, `terminationReason`) e de
--      mobilidade/rateio (`homeUnitId`, `authorizedUnitIds`, `isSharedRateio`,
--      `rateioScheduleByDow`) na partição `employees` dentro de `erp_save_batch`.
--   3. Auditoria obrigatória gerada pelo servidor em `erp_save_batch`: nenhuma
--      gravação em `erp_partitions` ocorre sem trilha em `erp_audit_logs`,
--      mesmo quando `p_audit` vier vazio.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. AUD-03: `public.erp_approve_swap_request` (aplicação server-side das 4 células)
-- -----------------------------------------------------------------------------
create or replace function public.erp_approve_swap_request(
  p_request_id uuid,
  p_updated_schedule_data jsonb,
  p_expected_revision bigint,
  p_decision_notes text default null,
  p_allow_revalidated boolean default false
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_actor public.erp_profiles;
  v_req public.erp_swap_requests;
  v_sched public.erp_partitions;
  v_sched_status text;
  v_new_data jsonb;
  v_new_entries jsonb;
  v_new_rev bigint;
  v_notes text := nullif(btrim(coalesce(p_decision_notes, '')), '');
  v_target_d text;
  v_cand_d text;
  v_cur_a1 text; v_cur_a2 text; v_cur_b1 text; v_cur_b2 text;
  v_new_a1 text; v_new_a2 text; v_new_b1 text; v_new_b2 text;
  v_conf public.erp_swap_requests;
begin
  if not private.is_active_user() then
    return jsonb_build_object('ok', false, 'error', 'UNAUTHENTICATED');
  end if;
  select * into v_actor from public.erp_profiles where id = auth.uid();

  if v_actor.role not in ('MASTER', 'HR_DIRECTOR', 'HR')
     or not private.has_permission('REVIEW_SCHEDULE_SWAPS')
     or not private.has_permission('EDIT_SCHEDULE') then
    perform private.write_audit('SEGURANCA', 'APROVACAO_TROCA_NEGADA', 'SWAP_REQUEST', p_request_id::text, null,
                                'Tentativa não autorizada de aprovar/efetivar solicitação de troca.', 'DENIED');
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN');
  end if;

  if private.setting_maintenance() and v_actor.role <> 'MASTER' then
    return jsonb_build_object('ok', false, 'error', 'MAINTENANCE_MODE');
  end if;

  if p_updated_schedule_data is not null and jsonb_typeof(p_updated_schedule_data) is distinct from 'object' then
    return jsonb_build_object('ok', false, 'error', 'INVALID_PAYLOAD');
  end if;

  -- Trava solicitação primeiro para impedir aprovação duplicada
  select * into v_req from public.erp_swap_requests where id = p_request_id for update;
  if v_req.id is null then
    return jsonb_build_object('ok', false, 'error', 'NOT_FOUND');
  end if;
  if not private.can_access_unit(v_req.unit_id) then
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN_UNIT');
  end if;
  if v_req.status not in ('PENDING', 'IN_REVIEW') then
    return jsonb_build_object('ok', false, 'error', 'ALREADY_DECIDED');
  end if;

  -- Trava partição da escala para checagem transacional de versão, estado e células
  select * into v_sched from public.erp_partitions
   where scope = v_req.unit_id and kind = 'schedule' and period = v_req.year_month
   for update;

  if v_sched.scope is null then
    return jsonb_build_object('ok', false, 'error', 'SCHEDULE_NOT_FOUND');
  end if;

  v_sched_status := coalesce(v_sched.data -> 'monthlySchedule' ->> 'status', 'DRAFT');
  if v_sched_status = 'PUBLISHED' then
    perform private.write_audit('ESCALA_MENSAL', 'APROVACAO_TROCA_ESCALA_PUBLICADA', 'SWAP_REQUEST',
                                v_req.id::text, v_req.unit_id,
                                'Aprovação bloqueada: escala mensal já publicada.', 'DENIED');
    return jsonb_build_object('ok', false, 'error', 'SCHEDULE_PUBLISHED');
  end if;

  if v_sched.revision <> p_expected_revision then
    return jsonb_build_object('ok', false, 'error', 'REVISION_CONFLICT', 'current_revision', v_sched.revision);
  end if;

  if v_sched.revision <> v_req.schedule_revision and not coalesce(p_allow_revalidated, false) then
    return jsonb_build_object(
      'ok', false,
      'error', 'SCHEDULE_OUTDATED',
      'request_revision', v_req.schedule_revision,
      'current_revision', v_sched.revision
    );
  end if;

  v_target_d := to_char(v_req.target_rest_date, 'YYYY-MM-DD');
  v_cand_d := to_char(v_req.candidate_rest_date, 'YYYY-MM-DD');

  -- Confirma que as 4 células atuais na escala ainda correspondem à troca proposta
  select e ->> 'status' into v_cur_a1 from jsonb_array_elements(coalesce(v_sched.data -> 'entries', '[]'::jsonb)) e
   where e ->> 'employeeId' = v_req.target_employee_id and e ->> 'workDate' = v_target_d limit 1;
  select e ->> 'status' into v_cur_a2 from jsonb_array_elements(coalesce(v_sched.data -> 'entries', '[]'::jsonb)) e
   where e ->> 'employeeId' = v_req.target_employee_id and e ->> 'workDate' = v_cand_d limit 1;
  select e ->> 'status' into v_cur_b1 from jsonb_array_elements(coalesce(v_sched.data -> 'entries', '[]'::jsonb)) e
   where e ->> 'employeeId' = v_req.candidate_employee_id and e ->> 'workDate' = v_target_d limit 1;
  select e ->> 'status' into v_cur_b2 from jsonb_array_elements(coalesce(v_sched.data -> 'entries', '[]'::jsonb)) e
   where e ->> 'employeeId' = v_req.candidate_employee_id and e ->> 'workDate' = v_cand_d limit 1;

  if v_cur_a1 <> 'F' or v_cur_a2 <> 'T' or v_cur_b1 <> 'T' or v_cur_b2 <> 'F' then
    return jsonb_build_object('ok', false, 'error', 'SCHEDULE_OUTDATED_CELLS');
  end if;

  -- Se o cliente enviou payload, valida coerência das 4 células e bloqueia tentativa de forjar status
  if p_updated_schedule_data is not null then
    if coalesce(p_updated_schedule_data -> 'monthlySchedule' ->> 'status', v_sched_status) = 'PUBLISHED' then
      perform private.write_audit('SEGURANCA', 'ESCALONAMENTO_PUBLICACAO_SWAP_NEGADO', 'SWAP_REQUEST',
                                  v_req.id::text, v_req.unit_id,
                                  'Tentativa de alterar status para PUBLISHED via aprovação de troca bloqueada.', 'DENIED');
      return jsonb_build_object('ok', false, 'error', 'FORBIDDEN');
    end if;

    select e ->> 'status' into v_new_a1 from jsonb_array_elements(coalesce(p_updated_schedule_data -> 'entries', '[]'::jsonb)) e
     where e ->> 'employeeId' = v_req.target_employee_id and e ->> 'workDate' = v_target_d limit 1;
    select e ->> 'status' into v_new_a2 from jsonb_array_elements(coalesce(p_updated_schedule_data -> 'entries', '[]'::jsonb)) e
     where e ->> 'employeeId' = v_req.target_employee_id and e ->> 'workDate' = v_cand_d limit 1;
    select e ->> 'status' into v_new_b1 from jsonb_array_elements(coalesce(p_updated_schedule_data -> 'entries', '[]'::jsonb)) e
     where e ->> 'employeeId' = v_req.candidate_employee_id and e ->> 'workDate' = v_target_d limit 1;
    select e ->> 'status' into v_new_b2 from jsonb_array_elements(coalesce(p_updated_schedule_data -> 'entries', '[]'::jsonb)) e
     where e ->> 'employeeId' = v_req.candidate_employee_id and e ->> 'workDate' = v_cand_d limit 1;

    if v_new_a1 <> 'T' or v_new_a2 <> 'F' or v_new_b1 <> 'F' or v_new_b2 <> 'T' then
      return jsonb_build_object('ok', false, 'error', 'INVALID_PAYLOAD');
    end if;
  end if;

  -- AUD-03: Reconstrói `entries` exclusivamente a partir do estado atual do servidor (`v_sched.data`),
  -- alterando APENAS as 4 células da troca bilateral e preservando `monthlySchedule` e demais lançamentos.
  select coalesce(jsonb_agg(
    case
      when (e ->> 'employeeId') = v_req.target_employee_id and (e ->> 'workDate') = v_target_d then
        e || jsonb_build_object('status', 'T', 'origin', 'MANUAL_OVERRIDE')
      when (e ->> 'employeeId') = v_req.target_employee_id and (e ->> 'workDate') = v_cand_d then
        e || jsonb_build_object('status', 'F', 'origin', 'MANUAL_OVERRIDE', 'lunchSlot', null)
      when (e ->> 'employeeId') = v_req.candidate_employee_id and (e ->> 'workDate') = v_target_d then
        e || jsonb_build_object('status', 'F', 'origin', 'MANUAL_OVERRIDE', 'lunchSlot', null)
      when (e ->> 'employeeId') = v_req.candidate_employee_id and (e ->> 'workDate') = v_cand_d then
        e || jsonb_build_object('status', 'T', 'origin', 'MANUAL_OVERRIDE')
      else e
    end
  ), '[]'::jsonb)
    into v_new_entries
    from jsonb_array_elements(coalesce(v_sched.data -> 'entries', '[]'::jsonb)) e;

  v_new_data := jsonb_set(v_sched.data, '{entries}', v_new_entries, true);

  -- Se a escala estava VALIDATED, retorna para DRAFT exigindo nova validação antes da publicação
  if v_sched_status = 'VALIDATED' then
    v_new_data := jsonb_set(v_new_data, '{monthlySchedule,status}', '"DRAFT"'::jsonb, true);
  end if;

  update public.erp_partitions
     set data = v_new_data,
         revision = revision + 1,
         updated_by = auth.uid(),
         updated_at = now()
   where scope = v_req.unit_id and kind = 'schedule' and period = v_req.year_month
   returning revision into v_new_rev;

  update public.erp_swap_requests
     set status = 'APPROVED',
         reviewed_by = v_actor.id,
         reviewed_by_name = v_actor.full_name,
         reviewed_by_role = v_actor.role,
         decision_notes = v_notes,
         decided_at = now(),
         updated_at = now()
   where id = p_request_id
   returning * into v_req;

  perform private.notify_requester_swap_update(
    v_req,
    'SWAP_APPROVED',
    'Solicitação de troca aprovada e aplicada na escala',
    'A troca entre ' || v_req.target_employee_name || ' (' || to_char(v_req.target_rest_date, 'DD/MM') || ') e ' ||
      v_req.candidate_employee_name || ' (' || to_char(v_req.candidate_rest_date, 'DD/MM') || ') foi efetivada por ' || v_actor.full_name || '.'
  );

  for v_conf in
    select * from public.erp_swap_requests r
     where r.id <> v_req.id
       and r.unit_id = v_req.unit_id
       and r.year_month = v_req.year_month
       and r.status in ('PENDING', 'IN_REVIEW')
       and (
         r.target_employee_id in (v_req.target_employee_id, v_req.candidate_employee_id)
         or r.candidate_employee_id in (v_req.target_employee_id, v_req.candidate_employee_id)
       )
       and (
         r.target_rest_date in (v_req.target_rest_date, v_req.candidate_rest_date)
         or r.candidate_rest_date in (v_req.target_rest_date, v_req.candidate_rest_date)
       )
     for update
  loop
    update public.erp_swap_requests
       set status = 'CLOSED_NO_CHANGE',
           closed_reason = 'Encerrada automaticamente por conflito com troca aprovada (' || v_req.id::text || ')',
           decided_at = now(),
           updated_at = now()
     where id = v_conf.id
     returning * into v_conf;

    perform private.notify_requester_swap_update(
      v_conf,
      'SWAP_CLOSED_CONFLICT',
      'Solicitação encerrada sem alteração',
      'Outra troca envolvendo as mesmas datas/colaboradores foi aprovada na escala ' || v_conf.year_month || '.'
    );
  end loop;

  perform private.write_audit(
    'ESCALA_MENSAL', 'APROVAR_SOLICITACAO_TROCA', 'SWAP_REQUEST', v_req.id::text, v_req.unit_id,
    'Solicitação de troca aprovada e aplicada na escala ' || v_req.year_month || ' (revisão ' || v_new_rev || ').',
    'SUCCESS', null, jsonb_build_object('requestId', v_req.id, 'newRevision', v_new_rev, 'downgradedFromValidated', (v_sched_status = 'VALIDATED'))
  );

  return jsonb_build_object('ok', true, 'request', row_to_json(v_req), 'newRevision', v_new_rev);
end;
$$;

-- -----------------------------------------------------------------------------
-- 2. AUD-04 + AUDITORIA OBRIGATÓRIA SERVER-SIDE em `public.erp_save_batch`
-- -----------------------------------------------------------------------------
create or replace function public.erp_save_batch(p_writes jsonb, p_audit jsonb default '[]'::jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_role text;
  v_scope_type text;
  w jsonb;
  a jsonb;
  v_scope text; v_kind text; v_period text; v_expected bigint; v_data jsonb;
  v_cur public.erp_partitions;
  v_old_status text; v_new_status text;
  v_conflicts jsonb := '[]'::jsonb;
  v_revs jsonb := '[]'::jsonb;
  v_new_rev bigint;
  v_n integer;
  v_bad_emp_id text;
  v_emp jsonb;
  v_old_pos_ids text[];
  v_new_pos_ids text[];
  v_old_emp_ids text[];
  v_new_emp_ids text[];
  v_entries_changed boolean;
  v_audit_written integer := 0;
begin
  if not private.is_active_user() then
    return jsonb_build_object('ok', false, 'error', 'UNAUTHENTICATED');
  end if;
  v_role := private.current_role_code();
  v_scope_type := private.current_scope_type();

  if v_scope_type in ('SECTOR', 'SELF') then
    perform private.write_audit('SEGURANCA', 'ESCRITA_NEGADA_ESCOPO', 'ERP_PARTITION', null, null,
                                'Gravação direta em partições bloqueada para escopo ' || v_scope_type || '.', 'DENIED');
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN');
  end if;

  if jsonb_typeof(p_writes) is distinct from 'array' then
    return jsonb_build_object('ok', false, 'error', 'INVALID_PAYLOAD');
  end if;
  v_n := jsonb_array_length(p_writes);
  if v_n = 0 or v_n > 200 then
    return jsonb_build_object('ok', false, 'error', 'INVALID_PAYLOAD');
  end if;

  if private.setting_maintenance() and v_role <> 'MASTER' then
    perform private.write_audit('SISTEMA', 'ESCRITA_BLOQUEADA_MANUTENCAO', 'ERP_PARTITION', null, null,
                                'Gravação recusada: sistema em modo de manutenção.', 'DENIED');
    return jsonb_build_object('ok', false, 'error', 'MAINTENANCE_MODE');
  end if;

  -- PASSO 1: validar tudo (ordem determinística evita deadlock entre operadores)
  for w in
    select value from jsonb_array_elements(p_writes) as t(value)
     order by value ->> 'scope', value ->> 'kind', coalesce(value ->> 'period', '')
  loop
    v_scope := w ->> 'scope';
    v_kind := w ->> 'kind';
    v_period := coalesce(w ->> 'period', '');
    v_expected := coalesce((w ->> 'expected_revision')::bigint, 0);
    v_data := w -> 'data';

    if v_scope is null or v_kind is null or jsonb_typeof(v_data) is distinct from 'object'
       or v_kind not in ('structure','rules','positions','employees','availability','calendar','rule_assignments','schedule') then
      return jsonb_build_object('ok', false, 'error', 'INVALID_PAYLOAD');
    end if;
    if (v_scope = 'GLOBAL') <> (v_kind in ('structure','rules')) then
      return jsonb_build_object('ok', false, 'error', 'INVALID_PAYLOAD');
    end if;
    if pg_column_size(v_data) > 12582912 then
      return jsonb_build_object('ok', false, 'error', 'PAYLOAD_TOO_LARGE');
    end if;

    if not private.has_any_permission(private.partition_permissions(v_kind)) then
      perform private.write_audit('SEGURANCA', 'ESCRITA_NEGADA_PERMISSAO', 'ERP_PARTITION',
                                  v_scope || '/' || v_kind || '/' || v_period, nullif(v_scope, 'GLOBAL'),
                                  'Gravação negada: perfil sem permissão para ' || v_kind || '.', 'DENIED');
      return jsonb_build_object('ok', false, 'error', 'FORBIDDEN', 'scope', v_scope, 'kind', v_kind);
    end if;
    if v_scope <> 'GLOBAL' and not private.can_access_unit(v_scope) then
      perform private.write_audit('SEGURANCA', 'ESCRITA_NEGADA_UNIDADE', 'ERP_PARTITION',
                                  v_scope || '/' || v_kind || '/' || v_period, v_scope,
                                  'Gravação negada: unidade não autorizada (' || v_scope || ').', 'DENIED');
      return jsonb_build_object('ok', false, 'error', 'FORBIDDEN_UNIT', 'scope', v_scope, 'kind', v_kind);
    end if;

    select * into v_cur from public.erp_partitions
     where scope = v_scope and kind = v_kind and period = v_period for update;

    if (v_cur.scope is null and v_expected <> 0) or (v_cur.scope is not null and v_cur.revision <> v_expected) then
      v_conflicts := v_conflicts || jsonb_build_object('scope', v_scope, 'kind', v_kind, 'period', v_period,
                                                       'current_revision', coalesce(v_cur.revision, 0));
      continue;
    end if;

    -- Restrição granular em `positions`
    if v_kind = 'positions' and v_cur.scope is not null
       and not private.has_any_permission(array['CREATE_POSITIONS','MANAGE_STRUCTURE']) then
      select coalesce(array_agg(x ->> 'id' order by x ->> 'id'), '{}')
        into v_old_pos_ids
        from jsonb_array_elements(coalesce(v_cur.data -> 'workPositions', '[]'::jsonb)) x;
      select coalesce(array_agg(x ->> 'id' order by x ->> 'id'), '{}')
        into v_new_pos_ids
        from jsonb_array_elements(coalesce(v_data -> 'workPositions', '[]'::jsonb)) x;
      if v_old_pos_ids is distinct from v_new_pos_ids then
        perform private.write_audit('SEGURANCA', 'CRIACAO_EXCLUSAO_POSTO_NEGADA', 'ERP_PARTITION',
                                    v_scope || '/positions', v_scope,
                                    'Criação ou exclusão de posto negada sem CREATE_POSITIONS.', 'DENIED');
        return jsonb_build_object('ok', false, 'error', 'FORBIDDEN', 'scope', v_scope, 'kind', v_kind);
      end if;
    end if;

    -- Restrição granular em `employees` (inclui AUD-04: proteção de campos contratuais e mobilidade)
    if v_kind = 'employees' and v_cur.scope is not null then
      select coalesce(array_agg(x ->> 'id' order by x ->> 'id'), '{}')
        into v_old_emp_ids
        from jsonb_array_elements(coalesce(v_cur.data -> 'employees', '[]'::jsonb)) x;
      select coalesce(array_agg(x ->> 'id' order by x ->> 'id'), '{}')
        into v_new_emp_ids
        from jsonb_array_elements(coalesce(v_data -> 'employees', '[]'::jsonb)) x;

      if exists (
        select 1 from unnest(v_old_emp_ids) oid where not (oid = any (v_new_emp_ids))
      ) and not private.has_permission('DELETE_EMPLOYEES') then
        perform private.write_audit('SEGURANCA', 'EXCLUSAO_COLABORADOR_NEGADA', 'ERP_PARTITION',
                                    v_scope || '/employees', v_scope,
                                    'Exclusão de colaborador negada sem permissão DELETE_EMPLOYEES.', 'DENIED');
        return jsonb_build_object('ok', false, 'error', 'FORBIDDEN', 'scope', v_scope, 'kind', v_kind);
      end if;

      if (v_data -> 'allocations') is distinct from (v_cur.data -> 'allocations')
         and not private.has_any_permission(array['MANAGE_EMPLOYEES_CONTRACT','TRANSFER_EMPLOYEES','ASSIGN_EMPLOYEE_RULES']) then
        perform private.write_audit('SEGURANCA', 'ALTERACAO_ALOCACAO_NEGADA', 'ERP_PARTITION',
                                    v_scope || '/employees', v_scope,
                                    'Alteração de vínculo/alocação negada sem permissão contratual.', 'DENIED');
        return jsonb_build_object('ok', false, 'error', 'FORBIDDEN', 'scope', v_scope, 'kind', v_kind);
      end if;

      if jsonb_typeof(v_cur.data -> 'employees') = 'array'
         and jsonb_typeof(v_data -> 'employees') = 'array' then
        -- Imutabilidade de matrícula interna
        select old_emp ->> 'id' into v_bad_emp_id
          from jsonb_array_elements(v_cur.data -> 'employees') as old_emp
          join jsonb_array_elements(v_data -> 'employees') as new_emp
            on (old_emp ->> 'id') = (new_emp ->> 'id')
         where nullif(btrim(coalesce(old_emp ->> 'registrationCode', '')), '') is not null
           and btrim(coalesce(new_emp ->> 'registrationCode', '')) is distinct from btrim(coalesce(old_emp ->> 'registrationCode', ''))
         limit 1;

        if v_bad_emp_id is not null then
          perform private.write_audit(
            'COLABORADORES', 'ALTERACAO_MATRICULA_NEGADA', 'EMPLOYEE', v_bad_emp_id, v_scope,
            'Tentativa de alteração manual de matrícula interna bloqueada pelo servidor.', 'DENIED'
          );
          return jsonb_build_object('ok', false, 'error', 'REGISTRATION_CODE_IMMUTABLE', 'employeeId', v_bad_emp_id);
        end if;

        -- AUD-04 (1): Campos contratuais exigem MANAGE_EMPLOYEES_CONTRACT
        if not private.has_permission('MANAGE_EMPLOYEES_CONTRACT') then
          select old_emp ->> 'id' into v_bad_emp_id
            from jsonb_array_elements(v_cur.data -> 'employees') as old_emp
            join jsonb_array_elements(v_data -> 'employees') as new_emp
              on (old_emp ->> 'id') = (new_emp ->> 'id')
           where (old_emp -> 'hireDate') is distinct from (new_emp -> 'hireDate')
              or (old_emp -> 'terminationDate') is distinct from (new_emp -> 'terminationDate')
              or (old_emp -> 'noticePeriodEndDate') is distinct from (new_emp -> 'noticePeriodEndDate')
              or (old_emp -> 'contractType') is distinct from (new_emp -> 'contractType')
              or (old_emp -> 'terminationReason') is distinct from (new_emp -> 'terminationReason')
           limit 1;

          if v_bad_emp_id is not null then
            perform private.write_audit(
              'SEGURANCA', 'ALTERACAO_CONTRATUAL_NEGADA', 'EMPLOYEE', v_bad_emp_id, v_scope,
              'Alteração de dados contratuais (admissão/desligamento/aviso prévio) negada sem MANAGE_EMPLOYEES_CONTRACT.', 'DENIED'
            );
            return jsonb_build_object('ok', false, 'error', 'FORBIDDEN', 'scope', v_scope, 'kind', v_kind, 'employeeId', v_bad_emp_id);
          end if;
        end if;

        -- AUD-04 (2): Mobilidade / unidades autorizadas / rateio exigem TRANSFER_EMPLOYEES ou MANAGE_EMPLOYEES_CONTRACT
        if not private.has_any_permission(array['TRANSFER_EMPLOYEES','MANAGE_EMPLOYEES_CONTRACT']) then
          select old_emp ->> 'id' into v_bad_emp_id
            from jsonb_array_elements(v_cur.data -> 'employees') as old_emp
            join jsonb_array_elements(v_data -> 'employees') as new_emp
              on (old_emp ->> 'id') = (new_emp ->> 'id')
           where (old_emp -> 'homeUnitId') is distinct from (new_emp -> 'homeUnitId')
              or (old_emp -> 'authorizedUnitIds') is distinct from (new_emp -> 'authorizedUnitIds')
              or (old_emp -> 'isSharedRateio') is distinct from (new_emp -> 'isSharedRateio')
              or (old_emp -> 'rateioScheduleByDow') is distinct from (new_emp -> 'rateioScheduleByDow')
           limit 1;

          if v_bad_emp_id is not null then
            perform private.write_audit(
              'SEGURANCA', 'ALTERACAO_MOBILIDADE_NEGADA', 'EMPLOYEE', v_bad_emp_id, v_scope,
              'Alteração de unidade/rateio negada sem TRANSFER_EMPLOYEES ou MANAGE_EMPLOYEES_CONTRACT.', 'DENIED'
            );
            return jsonb_build_object('ok', false, 'error', 'FORBIDDEN', 'scope', v_scope, 'kind', v_kind, 'employeeId', v_bad_emp_id);
          end if;
        end if;
      end if;
    end if;

    -- Regras de governança e exclusividade RH da escala mensal
    if v_kind = 'schedule' then
      if v_role not in ('MASTER', 'HR_DIRECTOR', 'HR') then
        perform private.write_audit('ESCALA_MENSAL', 'ESCRITA_ESCALA_PERFIL_BLOQUEADO', 'MONTHLY_SCHEDULE',
                                    v_scope || '_' || v_period, v_scope,
                                    'Alteração de escala bloqueada: atribuição exclusiva do RH / Diretoria de RH.', 'DENIED');
        return jsonb_build_object('ok', false, 'error', 'FORBIDDEN', 'scope', v_scope, 'kind', v_kind);
      end if;

      v_new_status := v_data -> 'monthlySchedule' ->> 'status';
      v_old_status := case when v_cur.scope is null then null else v_cur.data -> 'monthlySchedule' ->> 'status' end;

      if v_cur.scope is not null and v_old_status = 'PUBLISHED' then
        if v_new_status = 'PUBLISHED' then
          if v_data is distinct from v_cur.data then
            perform private.write_audit('ESCALA_MENSAL', 'ESCRITA_NEGADA_ESCALA_PUBLICADA', 'MONTHLY_SCHEDULE',
                                        v_scope || '_' || v_period, v_scope,
                                        'Alteração recusada: escala publicada é imutável até ser reaberta.', 'DENIED');
            return jsonb_build_object('ok', false, 'error', 'SCHEDULE_LOCKED', 'scope', v_scope, 'period', v_period);
          end if;
        elsif v_new_status = 'DRAFT' then
          if not private.has_permission('PUBLISH_REOPEN_SCHEDULE') then
            perform private.write_audit('ESCALA_MENSAL', 'REABERTURA_NEGADA', 'MONTHLY_SCHEDULE',
                                        v_scope || '_' || v_period, v_scope,
                                        'Reabertura negada: exige permissão PUBLISH_REOPEN_SCHEDULE (Diretoria de RH / MASTER).', 'DENIED');
            return jsonb_build_object('ok', false, 'error', 'FORBIDDEN', 'scope', v_scope, 'kind', v_kind);
          end if;
        else
          return jsonb_build_object('ok', false, 'error', 'SCHEDULE_LOCKED', 'scope', v_scope, 'period', v_period);
        end if;
      end if;

      if v_new_status = 'PUBLISHED' and v_new_status is distinct from v_old_status
         and not private.has_permission('PUBLISH_REOPEN_SCHEDULE') then
        perform private.write_audit('ESCALA_MENSAL', 'PUBLICACAO_NEGADA', 'MONTHLY_SCHEDULE',
                                    v_scope || '_' || v_period, v_scope,
                                    'Publicação negada: exige permissão PUBLISH_REOPEN_SCHEDULE.', 'DENIED');
        return jsonb_build_object('ok', false, 'error', 'FORBIDDEN', 'scope', v_scope, 'kind', v_kind);
      end if;

      if v_new_status = 'VALIDATED' and v_new_status is distinct from v_old_status
         and not private.has_permission('VALIDATE_SCHEDULE') then
        perform private.write_audit('ESCALA_MENSAL', 'VALIDACAO_NEGADA', 'MONTHLY_SCHEDULE',
                                    v_scope || '_' || v_period, v_scope,
                                    'Validação negada: exige permissão VALIDATE_SCHEDULE.', 'DENIED');
        return jsonb_build_object('ok', false, 'error', 'FORBIDDEN', 'scope', v_scope, 'kind', v_kind);
      end if;

      v_entries_changed := case
        when v_cur.scope is null then true
        else (v_data -> 'entries') is distinct from (v_cur.data -> 'entries')
      end;
      if v_entries_changed and coalesce(v_new_status, 'DRAFT') not in ('PUBLISHED')
         and not private.has_any_permission(array['EDIT_SCHEDULE','RECALCULATE_PROJECTIONS']) then
        perform private.write_audit('ESCALA_MENSAL', 'EDICAO_ESCALA_NEGADA', 'MONTHLY_SCHEDULE',
                                    v_scope || '_' || v_period, v_scope,
                                    'Edição de lançamentos da escala negada.', 'DENIED');
        return jsonb_build_object('ok', false, 'error', 'FORBIDDEN', 'scope', v_scope, 'kind', v_kind);
      end if;
    end if;
  end loop;

  if jsonb_array_length(v_conflicts) > 0 then
    return jsonb_build_object('ok', false, 'error', 'REVISION_CONFLICT', 'conflicts', v_conflicts);
  end if;

  -- PASSO 2: aplicar
  for w in
    select value from jsonb_array_elements(p_writes) as t(value)
     order by value ->> 'scope', value ->> 'kind', coalesce(value ->> 'period', '')
  loop
    v_scope := w ->> 'scope';
    v_kind := w ->> 'kind';
    v_period := coalesce(w ->> 'period', '');
    v_data := case
      when v_kind = 'employees' then private.strip_employee_pii_from_partition(w -> 'data')
      else w -> 'data'
    end;

    if v_kind = 'schedule' then
      select * into v_cur from public.erp_partitions where scope = v_scope and kind = v_kind and period = v_period;
      if v_cur.scope is not null
         and (v_cur.data -> 'monthlySchedule' ->> 'status') = 'VALIDATED'
         and (v_data -> 'monthlySchedule' ->> 'status') = 'VALIDATED'
         and (v_data -> 'entries') is distinct from (v_cur.data -> 'entries') then
        v_data := jsonb_set(v_data, '{monthlySchedule,status}', '"DRAFT"'::jsonb, true);
      end if;
    end if;

    if v_kind = 'employees' and jsonb_typeof(v_data -> 'employees') = 'array' then
      for v_emp in select value from jsonb_array_elements(v_data -> 'employees') loop
        if nullif(btrim(coalesce(v_emp ->> 'id', '')), '') is not null
           and nullif(btrim(coalesce(v_emp ->> 'registrationCode', '')), '') is not null then
          insert into public.erp_employee_registrations (registration_code, employee_id, unit_id, created_by)
          values (
            btrim(v_emp ->> 'registrationCode'),
            btrim(v_emp ->> 'id'),
            coalesce(nullif(btrim(coalesce(v_emp ->> 'homeUnitId', '')), ''), v_scope),
            auth.uid()
          )
          on conflict do nothing;
        end if;
      end loop;
    end if;

    insert into public.erp_partitions (scope, kind, period, data, revision, updated_by, updated_at)
    values (v_scope, v_kind, v_period, v_data, 1, auth.uid(), now())
    on conflict (scope, kind, period) do update
       set data = excluded.data,
           revision = public.erp_partitions.revision + 1,
           updated_by = auth.uid(),
           updated_at = now()
    returning revision into v_new_rev;
    v_revs := v_revs || jsonb_build_object('scope', v_scope, 'kind', v_kind, 'period', v_period, 'revision', v_new_rev);
  end loop;

  if jsonb_typeof(p_audit) = 'array' then
    for a in select value from jsonb_array_elements(p_audit) as t(value) limit 50 loop
      perform private.write_audit(a ->> 'module', a ->> 'action', a ->> 'entity_type', a ->> 'entity_id',
                                  a ->> 'unit_id', a ->> 'summary', 'SUCCESS',
                                  a -> 'before_state', a -> 'after_state');
      v_audit_written := v_audit_written + 1;
    end loop;
  end if;

  -- Auditoria obrigatória gerada pelo servidor quando o cliente não enviar p_audit
  if v_audit_written = 0 then
    for w in select value from jsonb_array_elements(v_revs) as t(value) loop
      perform private.write_audit(
        'PERSISTENCIA',
        'GRAVAR_PARTICAO_' || upper(coalesce(w ->> 'kind', 'UNKNOWN')),
        'ERP_PARTITION',
        coalesce(w ->> 'scope', '') || '/' || coalesce(w ->> 'kind', '') || '/' || coalesce(w ->> 'period', ''),
        nullif(w ->> 'scope', 'GLOBAL'),
        'Gravação direta de partição auditada automaticamente pelo servidor (revisão ' || coalesce(w ->> 'revision', '1') || ').',
        'SUCCESS',
        null,
        w
      );
    end loop;
  end if;

  return jsonb_build_object('ok', true, 'revisions', v_revs);
end;
$$;

notify pgrst, 'reload schema';
