-- =============================================================================
-- MIGRATION 20261217000200 — FASE 3: INTEGRIDADE DE FÉRIAS/AFASTAMENTOS,
--                            LOCKS ANTI-CORRIDA E PENDING_SCHEDULE_REVISION
--
-- Escopo: 100% ADITIVA, IDEMPOTENTE E NÃO DESTRUTIVA.
--   1. Tabela `public.erp_schedule_revision_alerts` para rastrear ocorrências
--      emergenciais (`PENDING_SCHEDULE_REVISION`) que afetam escalas publicadas
--      sem violar a imutabilidade da partição `schedule`.
--   2. Locks transacionais determinísticos (`pg_advisory_xact_lock`) sobre
--      `(unit_id, year_month)` em `erp_save_batch`, protegendo contra corridas
--      entre publicação e lançamento de férias/calendário MESMO quando a
--      partição `schedule` ainda não existir.
--   3. Validações server-side em `availability`:
--      - Datas ISO válidas e `startDate <= endDate`;
--      - `startDate >= hireDate` e `endDate <= terminationDate` (exceto NOTICE_PERIOD);
--      - Proibição de duplicidade e sobreposição incompatível;
--      - Bloqueio `SCHEDULE_LOCKED_INDIRECT` quando férias/edição/exclusão
--        atingir competência `PUBLISHED`;
--      - Suporte controlado a `PENDING_SCHEDULE_REVISION` EXCLUSIVAMENTE para
--        ocorrências emergenciais (`MEDICAL_CERTIFICATE`, `SOCIAL_SECURITY_LEAVE`,
--        `MEDICAL_LEAVE`, `MATERNITY_LEAVE`), registrando alerta e notificação;
--      - Rebaixamento automático `VALIDATED -> DRAFT` quando dados de origem
--        (`availability` ou `calendar`) mudarem em competência validada.
-- =============================================================================

create table if not exists public.erp_schedule_revision_alerts (
  id uuid primary key default gen_random_uuid(),
  unit_id text not null,
  year_month text not null,
  employee_id text not null,
  event_id text not null,
  event_type text not null,
  start_date date not null,
  end_date date not null,
  status text not null default 'PENDING'
    check (status in ('PENDING', 'INCORPORATED', 'DISMISSED')),
  notes text,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  resolved_by uuid references auth.users(id),
  resolved_at timestamptz
);

create index if not exists idx_erp_sched_rev_alerts_unit_ym
  on public.erp_schedule_revision_alerts (unit_id, year_month, status);

alter table public.erp_schedule_revision_alerts enable row level security;
revoke all on public.erp_schedule_revision_alerts from public, anon, authenticated;
grant select on public.erp_schedule_revision_alerts to authenticated;
grant all on public.erp_schedule_revision_alerts to service_role;

drop policy if exists revision_alerts_read on public.erp_schedule_revision_alerts;
create policy revision_alerts_read on public.erp_schedule_revision_alerts
  for select to authenticated
  using (private.is_active_user() and private.can_access_unit(unit_id));

-- Helper puro: retorna todos os YYYY-MM cobertos por [p_start, p_end]
create or replace function private.year_months_in_range(p_start date, p_end date)
returns text[] language sql immutable set search_path = '' as $$
  select coalesce(
    array_agg(to_char(d, 'YYYY-MM') order by d),
    '{}'::text[]
  )
  from generate_series(date_trunc('month', p_start), date_trunc('month', p_end), interval '1 month') as d;
$$;

-- Helper: adquire advisory lock transacional determinístico para (unit, period)
create or replace function private.lock_schedule_slot(p_unit text, p_period text)
returns void language plpgsql set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(hashtext('erp_sched|' || coalesce(p_unit, '') || '|' || coalesce(p_period, '')));
end;
$$;

-- Helper: notifica RH e Diretoria de RH sobre pendência de revisão em escala publicada
create or replace function private.notify_hr_revision_alert(
  p_unit_id text,
  p_year_month text,
  p_employee_id text,
  p_event_type text,
  p_start date,
  p_end date
)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_hr uuid;
begin
  for v_hr in
    select p.id
      from public.erp_profiles p
     where p.status = 'ACTIVE'
       and p.role in ('HR', 'HR_DIRECTOR')
       and (p.scope_type = 'GLOBAL' or (p.scope_type = 'UNIT' and p_unit_id = any (p.authorized_units)))
  loop
    insert into public.erp_notifications (
      recipient_id, event_type, title, body, unit_id, year_month
    ) values (
      v_hr,
      'SCHEDULE_REVISION_PENDING',
      'Afastamento emergencial em escala publicada (' || p_unit_id || ' / ' || p_year_month || ')',
      'Registrada ocorrência emergencial (' || p_event_type || ') de ' || to_char(p_start, 'DD/MM/YYYY') ||
      ' até ' || to_char(p_end, 'DD/MM/YYYY') || ' para colaborador ' || p_employee_id ||
      '. A escala oficial permanece preservada e requer reabertura autorizada para incorporação.',
      p_unit_id,
      p_year_month
    );
  end loop;
end;
$$;

-- Atualiza `erp_save_batch` com locks determinísticos + validação completa de `availability` e `calendar`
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
  -- Variáveis da Fase 3 (integridade de availability e locks cruzados)
  v_ev jsonb;
  v_old_ev jsonb;
  v_ev_id text;
  v_ev_emp_id text;
  v_ev_type text;
  v_ev_start date;
  v_ev_end date;
  v_emp_hire date;
  v_emp_term date;
  v_ym text;
  v_sched_part public.erp_partitions;
  v_sched_st text;
  v_is_emergency boolean;
  v_sync_status text;
  v_overlap_id text;
  v_pending_alerts jsonb := '[]'::jsonb;
  v_downgrade_slots jsonb := '[]'::jsonb;
  v_slot jsonb;
  v_cal jsonb;
  v_cal_ym text;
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

  -- PASSO 1: validar tudo em ordem determinística (evita deadlocks)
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

    -- Lock transacional anti-corrida mesmo antes de a partição schedule existir
    if v_kind = 'schedule' then
      perform private.lock_schedule_slot(v_scope, v_period);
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

    -- Restrição granular em `employees` (AUD-04)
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
              'Alteração de dados contratuais negada sem MANAGE_EMPLOYEES_CONTRACT.', 'DENIED'
            );
            return jsonb_build_object('ok', false, 'error', 'FORBIDDEN', 'scope', v_scope, 'kind', v_kind, 'employeeId', v_bad_emp_id);
          end if;
        end if;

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

    -- AUD-02 & AUD-06: Validação server-side de `availability` (férias e afastamentos)
    if v_kind = 'availability' then
      -- 1) Eventos inseridos ou modificados
      for v_ev in
        select ne
          from jsonb_array_elements(coalesce(v_data -> 'unavailabilityEvents', '[]'::jsonb)) ne
         where not exists (
           select 1
             from jsonb_array_elements(coalesce(v_cur.data -> 'unavailabilityEvents', '[]'::jsonb)) oe
            where oe = ne
         )
      loop
        v_ev_id := coalesce(v_ev ->> 'id', '');
        v_ev_emp_id := coalesce(v_ev ->> 'employeeId', '');
        v_ev_type := coalesce(v_ev ->> 'eventType', '');
        if v_ev_emp_id = '' or coalesce(v_ev ->> 'startDate', '') !~ '^\d{4}-\d{2}-\d{2}$'
           or coalesce(v_ev ->> 'endDate', '') !~ '^\d{4}-\d{2}-\d{2}$' then
          return jsonb_build_object('ok', false, 'error', 'INVALID_DATE', 'eventId', v_ev_id);
        end if;
        begin
          v_ev_start := (v_ev ->> 'startDate')::date;
          v_ev_end := (v_ev ->> 'endDate')::date;
        exception when others then
          return jsonb_build_object('ok', false, 'error', 'INVALID_DATE', 'eventId', v_ev_id);
        end;
        if v_ev_start > v_ev_end then
          return jsonb_build_object('ok', false, 'error', 'INVALID_DATE_RANGE', 'eventId', v_ev_id);
        end if;

        if v_ev_type = 'NOTICE_PERIOD' and not private.has_permission('MANAGE_EMPLOYEES_CONTRACT') then
          perform private.write_audit('SEGURANCA', 'AVISO_PREVIO_NEGADO', 'UNAVAILABILITY_EVENT', v_ev_id, v_scope,
                                      'Aviso prévio exige MANAGE_EMPLOYEES_CONTRACT.', 'DENIED');
          return jsonb_build_object('ok', false, 'error', 'FORBIDDEN', 'scope', v_scope, 'kind', v_kind);
        end if;

        -- Busca hireDate / terminationDate do colaborador na partição employees da unidade
        v_emp_hire := null; v_emp_term := null;
        select nullif(e ->> 'hireDate', '')::date, nullif(e ->> 'terminationDate', '')::date
          into v_emp_hire, v_emp_term
          from public.erp_partitions ep,
               lateral jsonb_array_elements(coalesce(ep.data -> 'employees', '[]'::jsonb)) e
         where ep.scope = v_scope and ep.kind = 'employees'
           and e ->> 'id' = v_ev_emp_id
         limit 1;

        if v_emp_hire is not null and v_ev_start < v_emp_hire then
          perform private.write_audit('DISPONIBILIDADE_FERIAS', 'FERIAS_PRE_ADMISSAO_NEGADA', 'UNAVAILABILITY_EVENT',
                                      v_ev_id, v_scope,
                                      'Evento anterior à data de admissão bloqueado pelo servidor.', 'DENIED');
          return jsonb_build_object('ok', false, 'error', 'BEFORE_HIRE_DATE', 'employeeId', v_ev_emp_id, 'hireDate', v_emp_hire);
        end if;

        if v_emp_term is not null and v_ev_type <> 'NOTICE_PERIOD' and v_ev_end > v_emp_term then
          perform private.write_audit('DISPONIBILIDADE_FERIAS', 'FERIAS_POS_DESLIGAMENTO_NEGADA', 'UNAVAILABILITY_EVENT',
                                      v_ev_id, v_scope,
                                      'Evento posterior ao desligamento bloqueado pelo servidor.', 'DENIED');
          return jsonb_build_object('ok', false, 'error', 'AFTER_TERMINATION_DATE', 'employeeId', v_ev_emp_id, 'terminationDate', v_emp_term);
        end if;

        -- Sobreposição / duplicidade incompatível no mesmo colaborador
        select other_ev ->> 'id' into v_overlap_id
          from jsonb_array_elements(coalesce(v_data -> 'unavailabilityEvents', '[]'::jsonb)) other_ev
         where other_ev ->> 'employeeId' = v_ev_emp_id
           and coalesce(other_ev ->> 'id', '') <> v_ev_id
           and (other_ev ->> 'startDate') <= (v_ev ->> 'endDate')
           and (v_ev ->> 'startDate') <= (other_ev ->> 'endDate')
           and not (
             ((other_ev ->> 'eventType') = 'NOTICE_PERIOD' and v_ev_type = 'MEDICAL_CERTIFICATE')
             or (v_ev_type = 'NOTICE_PERIOD' and (other_ev ->> 'eventType') = 'MEDICAL_CERTIFICATE')
           )
         limit 1;

        if v_overlap_id is not null then
          return jsonb_build_object('ok', false, 'error', 'OVERLAPPING_UNAVAILABILITY', 'employeeId', v_ev_emp_id, 'conflictEventId', v_overlap_id);
        end if;

        -- Verifica se o evento já existia (edição) ou é criação
        select oe into v_old_ev
          from jsonb_array_elements(coalesce(v_cur.data -> 'unavailabilityEvents', '[]'::jsonb)) oe
         where oe ->> 'id' = v_ev_id
         limit 1;

        v_is_emergency := v_ev_type in ('MEDICAL_CERTIFICATE', 'SOCIAL_SECURITY_LEAVE', 'MEDICAL_LEAVE', 'MATERNITY_LEAVE');
        v_sync_status := coalesce(v_ev ->> 'scheduleSyncStatus', 'APPLIED');

        -- Checa todos os meses atingidos com advisory lock determinístico
        foreach v_ym in array private.year_months_in_range(v_ev_start, v_ev_end) loop
          perform private.lock_schedule_slot(v_scope, v_ym);
          select * into v_sched_part from public.erp_partitions
           where scope = v_scope and kind = 'schedule' and period = v_ym
           for update;
          v_sched_st := case when v_sched_part.scope is null then null else v_sched_part.data -> 'monthlySchedule' ->> 'status' end;

          if v_sched_st = 'PUBLISHED' then
            if v_old_ev is null and v_is_emergency and v_sync_status = 'PENDING_SCHEDULE_REVISION' then
              v_pending_alerts := v_pending_alerts || jsonb_build_object(
                'unit_id', v_scope, 'year_month', v_ym, 'employee_id', v_ev_emp_id,
                'event_id', v_ev_id, 'event_type', v_ev_type,
                'start_date', v_ev_start, 'end_date', v_ev_end
              );
            else
              perform private.write_audit('DISPONIBILIDADE_FERIAS', 'ALTERACAO_BLOQUEADA_ESCALA_PUBLICADA', 'UNAVAILABILITY_EVENT',
                                          v_ev_id, v_scope,
                                          'Alteração de indisponibilidade bloqueada: competência ' || v_ym || ' está PUBLICADA.', 'DENIED');
              return jsonb_build_object('ok', false, 'error', 'SCHEDULE_LOCKED_INDIRECT', 'scope', v_scope, 'period', v_ym, 'eventId', v_ev_id);
            end if;
          elsif v_sched_st = 'VALIDATED' then
            v_downgrade_slots := v_downgrade_slots || jsonb_build_object('scope', v_scope, 'period', v_ym);
          end if;
        end loop;
      end loop;

      -- 2) Eventos removidos ou editados (checa meses do período anterior)
      for v_old_ev in
        select oe
          from jsonb_array_elements(coalesce(v_cur.data -> 'unavailabilityEvents', '[]'::jsonb)) oe
         where not exists (
           select 1
             from jsonb_array_elements(coalesce(v_data -> 'unavailabilityEvents', '[]'::jsonb)) ne
            where ne = oe
         )
      loop
        if coalesce(v_old_ev ->> 'startDate', '') ~ '^\d{4}-\d{2}-\d{2}$'
           and coalesce(v_old_ev ->> 'endDate', '') ~ '^\d{4}-\d{2}-\d{2}$' then
          foreach v_ym in array private.year_months_in_range((v_old_ev ->> 'startDate')::date, (v_old_ev ->> 'endDate')::date) loop
            perform private.lock_schedule_slot(v_scope, v_ym);
            select * into v_sched_part from public.erp_partitions
             where scope = v_scope and kind = 'schedule' and period = v_ym
             for update;
            v_sched_st := case when v_sched_part.scope is null then null else v_sched_part.data -> 'monthlySchedule' ->> 'status' end;
            if v_sched_st = 'PUBLISHED' then
              perform private.write_audit('DISPONIBILIDADE_FERIAS', 'REMOCAO_BLOQUEADA_ESCALA_PUBLICADA', 'UNAVAILABILITY_EVENT',
                                          coalesce(v_old_ev ->> 'id', ''), v_scope,
                                          'Edição/exclusão de indisponibilidade bloqueada: competência ' || v_ym || ' está PUBLICADA.', 'DENIED');
              return jsonb_build_object('ok', false, 'error', 'SCHEDULE_LOCKED_INDIRECT', 'scope', v_scope, 'period', v_ym);
            elsif v_sched_st = 'VALIDATED' then
              v_downgrade_slots := v_downgrade_slots || jsonb_build_object('scope', v_scope, 'period', v_ym);
            end if;
          end loop;
        end if;
      end loop;
    end if;

    -- Proteção indireta em `calendar` contra competências `PUBLISHED` e invalidação de `VALIDATED`
    if v_kind = 'calendar' then
      for v_cal in
        select x from (
          select ne as x from jsonb_array_elements(coalesce(v_data -> 'marketCalendarDays', '[]'::jsonb)) ne
          where not exists (select 1 from jsonb_array_elements(coalesce(v_cur.data -> 'marketCalendarDays', '[]'::jsonb)) oe where oe = ne)
          union all
          select oe as x from jsonb_array_elements(coalesce(v_cur.data -> 'marketCalendarDays', '[]'::jsonb)) oe
          where not exists (select 1 from jsonb_array_elements(coalesce(v_data -> 'marketCalendarDays', '[]'::jsonb)) ne where ne = oe)
        ) diff_cal
      loop
        v_cal_ym := left(coalesce(v_cal ->> 'calendarDate', ''), 7);
        if v_cal_ym ~ '^\d{4}-\d{2}$' then
          perform private.lock_schedule_slot(v_scope, v_cal_ym);
          select * into v_sched_part from public.erp_partitions
           where scope = v_scope and kind = 'schedule' and period = v_cal_ym
           for update;
          v_sched_st := case when v_sched_part.scope is null then null else v_sched_part.data -> 'monthlySchedule' ->> 'status' end;
          if v_sched_st = 'PUBLISHED' then
            perform private.write_audit('CALENDARIO_MERCADO', 'CALENDARIO_BLOQUEADO_ESCALA_PUBLICADA', 'MARKET_CALENDAR_DAY',
                                        coalesce(v_cal ->> 'id', v_cal_ym), v_scope,
                                        'Alteração de calendário bloqueada: escala ' || v_cal_ym || ' está PUBLICADA.', 'DENIED');
            return jsonb_build_object('ok', false, 'error', 'SCHEDULE_LOCKED_INDIRECT', 'scope', v_scope, 'period', v_cal_ym);
          elsif v_sched_st = 'VALIDATED' then
            v_downgrade_slots := v_downgrade_slots || jsonb_build_object('scope', v_scope, 'period', v_cal_ym);
          end if;
        end if;
      end loop;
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
                                        'Reabertura negada: exige permissão de reabertura.', 'DENIED');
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
                                    'Publicação negada: exige permissão de publicação.', 'DENIED');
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

  -- PASSO 2: aplicar partições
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

  -- Rebaixamento automático VALIDATED -> DRAFT para competências impactadas indiretamente
  for v_slot in select distinct value from jsonb_array_elements(v_downgrade_slots) as t(value) loop
    update public.erp_partitions
       set data = jsonb_set(data, '{monthlySchedule,status}', '"DRAFT"'::jsonb, true),
           revision = revision + 1,
           updated_by = auth.uid(),
           updated_at = now()
     where scope = v_slot ->> 'scope'
       and kind = 'schedule'
       and period = v_slot ->> 'period'
       and data -> 'monthlySchedule' ->> 'status' = 'VALIDATED';
  end loop;

  -- Grava alertas e notificações de afastamento emergencial em escala publicada
  for v_slot in select value from jsonb_array_elements(v_pending_alerts) as t(value) loop
    insert into public.erp_schedule_revision_alerts (
      unit_id, year_month, employee_id, event_id, event_type, start_date, end_date, status, created_by
    ) values (
      v_slot ->> 'unit_id',
      v_slot ->> 'year_month',
      v_slot ->> 'employee_id',
      v_slot ->> 'event_id',
      v_slot ->> 'event_type',
      (v_slot ->> 'start_date')::date,
      (v_slot ->> 'end_date')::date,
      'PENDING',
      auth.uid()
    );
    perform private.notify_hr_revision_alert(
      v_slot ->> 'unit_id',
      v_slot ->> 'year_month',
      v_slot ->> 'employee_id',
      v_slot ->> 'event_type',
      (v_slot ->> 'start_date')::date,
      (v_slot ->> 'end_date')::date
    );
  end loop;

  if jsonb_typeof(p_audit) = 'array' then
    for a in select value from jsonb_array_elements(p_audit) as t(value) limit 50 loop
      perform private.write_audit(a ->> 'module', a ->> 'action', a ->> 'entity_type', a ->> 'entity_id',
                                  a ->> 'unit_id', a ->> 'summary', 'SUCCESS',
                                  a -> 'before_state', a -> 'after_state');
      v_audit_written := v_audit_written + 1;
    end loop;
  end if;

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

  return jsonb_build_object(
    'ok', true,
    'revisions', v_revs,
    'pendingRevisionAlerts', jsonb_array_length(v_pending_alerts)
  );
end;
$$;

notify pgrst, 'reload schema';
