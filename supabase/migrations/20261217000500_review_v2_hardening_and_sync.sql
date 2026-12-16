-- =============================================================================
-- MIGRATION 20261217000500 — REVISÃO TÉCNICA V2 (REV-02 A REV-08)
--
-- Escopo: 100% ADITIVA, IDEMPOTENTE E NÃO DESTRUTIVA.
--   - REV-01/02: `my_profile()` reflete delegação ativa de `REOPEN_SCHEDULE` para `HR`
--     e `erp_save_batch` devolve `revisions` + `updatedPartitions` de TODAS as
--     partições modificadas direta ou indiretamente (incluindo rebaixamento
--     `VALIDATED -> DRAFT` e `validatedEntriesHash`), eliminando conflitos de
--     revisão artificiais na operação seguinte.
--   - REV-03: Auditoria obrigatória gerada pelo servidor em `erp_save_batch`
--     para TODA escrita direta e indireta, independentemente de `p_audit`.
--   - REV-04: Rejeita chaves duplicadas no mesmo lote (`DUPLICATE_PARTITION_IN_BATCH`)
--     e estende proteção indireta server-side a `employees`, `rule_assignments`,
--     `positions`, `structure` e `rules` com advisory locks determinísticos.
--   - REV-05: Valida existência do colaborador (`EMPLOYEE_NOT_FOUND`), IDs
--     duplicados (`DUPLICATE_EVENT_ID`) e sobreposição entre partições de lojas
--     distintas (rateados/transferidos).
--   - REV-06: Previne alertas duplicados em `erp_schedule_revision_alerts`
--     (índice único parcial) e cria RPCs `erp_list_revision_alerts` e
--     `erp_resolve_revision_alert` (incorporação + encerramento auditado).
--   - REV-07: Hash canônico sobre `(entries + cycleStates + availability + calendar)`
--     da unidade/mês; exige hash explícito na publicação (`VALIDATION_HASH_REQUIRED`
--     para legados); impede conflito silencioso de versão (`VERSION_CONFLICT`);
--     reconcilia `erp_schedule_versions` em `erp_restore_backup`.
--   - REV-08: Bloqueia remoção/edição de `NOTICE_PERIOD` em `availability` sem
--     `MANAGE_EMPLOYEES_CONTRACT`.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. REV-06: PREVENÇÃO DE ALERTAS DUPLICADOS E RPCs DE CONSULTA / RESOLUÇÃO
-- -----------------------------------------------------------------------------
create unique index if not exists idx_erp_sched_rev_alerts_unique_pending
  on public.erp_schedule_revision_alerts (unit_id, year_month, event_id)
  where status = 'PENDING';

create or replace function public.erp_list_revision_alerts(p_filters jsonb default '{}'::jsonb)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_rows jsonb;
begin
  if not private.is_active_user() then
    return jsonb_build_object('ok', false, 'error', 'UNAUTHENTICATED');
  end if;
  select coalesce(jsonb_agg(row_to_json(a) order by a.created_at desc), '[]'::jsonb)
    into v_rows
    from public.erp_schedule_revision_alerts a
   where private.can_access_unit(a.unit_id)
     and (coalesce(p_filters ->> 'unitId', '') = '' or a.unit_id = p_filters ->> 'unitId')
     and (coalesce(p_filters ->> 'yearMonth', '') = '' or a.year_month = p_filters ->> 'yearMonth')
     and (coalesce(p_filters ->> 'status', '') = '' or a.status = p_filters ->> 'status');
  return jsonb_build_object('ok', true, 'alerts', v_rows);
end;
$$;

create or replace function public.erp_resolve_revision_alert(
  p_alert_id uuid,
  p_status text default 'INCORPORATED',
  p_notes text default null
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_actor public.erp_profiles;
  v_alert public.erp_schedule_revision_alerts;
  v_sched public.erp_partitions;
  v_avail public.erp_partitions;
  v_new_events jsonb;
  v_new_avail_rev bigint;
  v_remaining_pending integer := 0;
begin
  if not private.is_active_user() then
    return jsonb_build_object('ok', false, 'error', 'UNAUTHENTICATED');
  end if;
  select * into v_actor from public.erp_profiles where id = auth.uid();
  if v_actor.role not in ('MASTER', 'HR_DIRECTOR', 'HR')
     or not private.has_any_permission(array['EDIT_SCHEDULE', 'RECALCULATE_PROJECTIONS', 'MANAGE_UNAVAILABILITY']) then
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN');
  end if;
  if p_status not in ('INCORPORATED', 'DISMISSED') then
    return jsonb_build_object('ok', false, 'error', 'INVALID_PAYLOAD');
  end if;

  select * into v_alert from public.erp_schedule_revision_alerts where id = p_alert_id for update;
  if v_alert.id is null then
    return jsonb_build_object('ok', false, 'error', 'NOT_FOUND');
  end if;
  if not private.can_access_unit(v_alert.unit_id) then
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN_UNIT');
  end if;
  if v_alert.status <> 'PENDING' then
    return jsonb_build_object('ok', false, 'error', 'ALREADY_RESOLVED');
  end if;

  perform private.lock_schedule_slot(v_alert.unit_id, v_alert.year_month);
  select * into v_sched from public.erp_partitions
   where scope = v_alert.unit_id and kind = 'schedule' and period = v_alert.year_month;

  if p_status = 'INCORPORATED'
     and v_sched.scope is not null
     and coalesce(v_sched.data -> 'monthlySchedule' ->> 'status', '') = 'PUBLISHED' then
    return jsonb_build_object('ok', false, 'error', 'SCHEDULE_STILL_PUBLISHED');
  end if;

  update public.erp_schedule_revision_alerts
     set status = p_status,
         notes = coalesce(nullif(btrim(coalesce(p_notes, '')), ''), notes),
         resolved_by = v_actor.id,
         resolved_at = now()
   where id = p_alert_id
   returning * into v_alert;

  -- Se não restam pendências para este evento na unidade, atualiza scheduleSyncStatus = 'APPLIED' em availability
  select count(*) into v_remaining_pending
    from public.erp_schedule_revision_alerts
   where unit_id = v_alert.unit_id
     and event_id = v_alert.event_id
     and status = 'PENDING';

  if v_remaining_pending = 0 then
    select * into v_avail from public.erp_partitions
     where scope = v_alert.unit_id and kind = 'availability' and period = ''
     for update;
    if v_avail.scope is not null then
      select coalesce(jsonb_agg(
        case
          when (ev ->> 'id') = v_alert.event_id then
            ev || jsonb_build_object('scheduleSyncStatus', 'APPLIED', 'updatedAt', now())
          else ev
        end
      ), '[]'::jsonb)
        into v_new_events
        from jsonb_array_elements(coalesce(v_avail.data -> 'unavailabilityEvents', '[]'::jsonb)) ev;

      update public.erp_partitions
         set data = jsonb_set(v_avail.data, '{unavailabilityEvents}', v_new_events, true),
             revision = revision + 1,
             updated_by = auth.uid(),
             updated_at = now()
       where scope = v_alert.unit_id and kind = 'availability' and period = ''
       returning revision into v_new_avail_rev;
    end if;
  end if;

  perform private.write_audit(
    'DISPONIBILIDADE_FERIAS',
    case when p_status = 'INCORPORATED' then 'INCORPORAR_ALERTA_REVISAO' else 'DISPENSAR_ALERTA_REVISAO' end,
    'SCHEDULE_REVISION_ALERT',
    v_alert.id::text,
    v_alert.unit_id,
    'Pendência de afastamento emergencial (' || v_alert.event_type || ') em ' || v_alert.year_month ||
    ' encerrada como ' || p_status || '.',
    'SUCCESS',
    null,
    jsonb_build_object('alertId', v_alert.id, 'eventId', v_alert.event_id, 'status', p_status, 'availabilityRevision', v_new_avail_rev)
  );

  return jsonb_build_object(
    'ok', true,
    'alert', row_to_json(v_alert),
    'availabilityRevision', v_new_avail_rev
  );
end;
$$;

-- -----------------------------------------------------------------------------
-- 2. REV-01: `my_profile()` REFLETE DELEGAÇÃO ATIVA DE `REOPEN_SCHEDULE` PARA `HR`
-- -----------------------------------------------------------------------------
create or replace function public.my_profile()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_p public.erp_profiles;
  v_perms text[];
  v_deleg_active boolean := false;
begin
  if not private.session_is_valid() then
    return null;
  end if;
  select * into v_p from public.erp_profiles where id = auth.uid();
  if v_p.id is null then
    return jsonb_build_object('status', 'NO_PROFILE');
  end if;

  if v_p.status = 'ACTIVE' and not v_p.must_change_password then
    v_perms := private.effective_permissions(v_p.id);
    if v_p.role = 'HR' then
      select exists (
        select 1
          from public.erp_reopen_delegations d
         where d.enabled = true
           and (d.target_user_id is null or d.target_user_id = v_p.id)
      ) into v_deleg_active;
      if v_deleg_active and not ('REOPEN_SCHEDULE' = any (v_perms)) then
        v_perms := array_append(v_perms, 'REOPEN_SCHEDULE');
      end if;
    end if;
  else
    v_perms := '{}'::text[];
  end if;

  return jsonb_build_object(
    'id', v_p.id,
    'email', v_p.email,
    'fullName', v_p.full_name,
    'role', v_p.role,
    'scopeType', v_p.scope_type,
    'authorizedUnits', case when v_p.status = 'ACTIVE' then to_jsonb(v_p.authorized_units) else '[]'::jsonb end,
    'authorizedSectors', case when v_p.status = 'ACTIVE' then coalesce(v_p.authorized_sectors, '[]'::jsonb) else '[]'::jsonb end,
    'linkedEmployeeId', v_p.linked_employee_id,
    'legacyRole', v_p.legacy_role,
    'roleMigrationStatus', v_p.role_migration_status,
    'status', v_p.status,
    'mustChangePassword', v_p.must_change_password,
    'permissions', to_jsonb(v_perms),
    'reopenDelegationActive', v_deleg_active,
    'aal', coalesce(auth.jwt() ->> 'aal', 'aal1'),
    'mfaPolicyMode', 'OPTIONAL',
    'mfaRequired', false,
    'mfaEnrolled', exists (select 1 from auth.mfa_factors f
                            where f.user_id = v_p.id and f.status = 'verified'),
    'lastSignInAt', (select u.last_sign_in_at from auth.users u where u.id = v_p.id)
  );
end;
$$;

-- -----------------------------------------------------------------------------
-- 3. REV-07: HASH CANÔNICO DE VALIDAÇÃO (entries + cycleStates + availability + calendar)
-- -----------------------------------------------------------------------------
create or replace function private.compute_schedule_validation_hash(
  p_unit text,
  p_period text,
  p_schedule_data jsonb
)
returns text language sql stable security definer set search_path = '' as $$
  with norm_entries as (
    select coalesce(
      jsonb_agg(
        jsonb_build_object(
          'e', x ->> 'employeeId',
          'd', x ->> 'workDate',
          's', x ->> 'status',
          'l', x ->> 'lunchSlot',
          'p', x ->> 'workPositionId',
          'r', x ->> 'ruleId'
        ) order by x ->> 'employeeId', x ->> 'workDate'
      ),
      '[]'::jsonb
    ) as j
    from jsonb_array_elements(coalesce(p_schedule_data -> 'entries', '[]'::jsonb)) x
  ),
  norm_cycles as (
    select coalesce(
      jsonb_agg(
        jsonb_build_object(
          'e', c ->> 'employeeId',
          'lr', c ->> 'lastRestDate',
          'cw', c ->> 'consecutiveWorkDays',
          'sw', c ->> 'sundaysWorkedStreak'
        ) order by c ->> 'employeeId'
      ),
      '[]'::jsonb
    ) as j
    from jsonb_array_elements(coalesce(p_schedule_data -> 'cycleStates', '[]'::jsonb)) c
  ),
  norm_avail as (
    select coalesce(
      jsonb_agg(
        jsonb_build_object(
          'id', ev ->> 'id',
          'e', ev ->> 'employeeId',
          't', ev ->> 'eventType',
          's', ev ->> 'startDate',
          'f', ev ->> 'endDate'
        ) order by ev ->> 'id'
      ),
      '[]'::jsonb
    ) as j
    from public.erp_partitions ep,
         lateral jsonb_array_elements(coalesce(ep.data -> 'unavailabilityEvents', '[]'::jsonb)) ev
    where ep.scope = p_unit
      and ep.kind = 'availability'
      and left(coalesce(ev ->> 'startDate', ''), 7) <= p_period
      and left(coalesce(ev ->> 'endDate', ''), 7) >= p_period
  ),
  norm_cal as (
    select coalesce(
      jsonb_agg(
        jsonb_build_object(
          'd', c ->> 'calendarDate',
          't', c ->> 'dayType',
          'm', c ->> 'openingMode'
        ) order by c ->> 'calendarDate'
      ),
      '[]'::jsonb
    ) as j
    from public.erp_partitions ep,
         lateral jsonb_array_elements(coalesce(ep.data -> 'marketCalendarDays', '[]'::jsonb)) c
    where ep.scope = p_unit
      and ep.kind = 'calendar'
      and left(coalesce(c ->> 'calendarDate', ''), 7) = p_period
  )
  select md5(
    (select j::text from norm_entries) || '|' ||
    (select j::text from norm_cycles) || '|' ||
    (select j::text from norm_avail) || '|' ||
    (select j::text from norm_cal)
  );
$$;

-- -----------------------------------------------------------------------------
-- 4. REV-02..08: `public.erp_save_batch` CONSOLIDADO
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
  v_updated_parts jsonb := '[]'::jsonb;
  v_new_rev bigint;
  v_n integer;
  v_dup_key text;
  v_bad_emp_id text;
  v_emp jsonb;
  v_old_pos_ids text[];
  v_new_pos_ids text[];
  v_old_emp_ids text[];
  v_new_emp_ids text[];
  v_entries_changed boolean;
  -- Variáveis de validação transversal (REV-04, REV-05, REV-06, REV-07, REV-08)
  v_ev jsonb;
  v_old_ev jsonb;
  v_ev_id text;
  v_ev_emp_id text;
  v_ev_type text;
  v_ev_start date;
  v_ev_end date;
  v_emp_exists boolean;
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
  v_ra jsonb;
  v_ra_from date;
  v_ra_to date;
  v_ra_overlap text;
  v_old_ver integer;
  v_new_ver integer;
  v_reopen_reason text;
  v_old_hist_len integer;
  v_new_hist_len integer;
  v_val_hash text;
  v_expected_hash text;
  v_downgraded_row public.erp_partitions;
  v_pub_hit_period text;
  v_pub_hit_scope text;
  v_del_pos_id text;
  v_del_unit_id text;
  v_del_rule_id text;
  v_changed_emp_id text;
  v_changed_date text;
  v_alert_inserted integer := 0;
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

  -- REV-04: Proíbe chaves (scope, kind, period) duplicadas no mesmo lote
  select (value ->> 'scope') || '|' || (value ->> 'kind') || '|' || coalesce(value ->> 'period', '')
    into v_dup_key
    from jsonb_array_elements(p_writes) as t(value)
   group by 1
  having count(*) > 1
   limit 1;
  if v_dup_key is not null then
    return jsonb_build_object('ok', false, 'error', 'DUPLICATE_PARTITION_IN_BATCH', 'key', v_dup_key);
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

    -- REV-04: Proteção estrutural em `structure` (impede excluir unidade vinculada a escala PUBLISHED)
    if v_kind = 'structure' and v_cur.scope is not null then
      for v_del_unit_id in
        select u ->> 'id'
          from jsonb_array_elements(coalesce(v_cur.data -> 'units', '[]'::jsonb)) u
         where not exists (
           select 1 from jsonb_array_elements(coalesce(v_data -> 'units', '[]'::jsonb)) nu
            where nu ->> 'id' = u ->> 'id'
         )
      loop
        select ep.period into v_pub_hit_period
          from public.erp_partitions ep
         where ep.scope = v_del_unit_id and ep.kind = 'schedule'
           and ep.data -> 'monthlySchedule' ->> 'status' = 'PUBLISHED'
         limit 1;
        if v_pub_hit_period is not null then
          perform private.write_audit('ESTRUTURA_ORGANIZACIONAL', 'EXCLUSAO_UNIDADE_BLOQUEADA_PUBLICADA', 'UNIT',
                                      v_del_unit_id, v_del_unit_id,
                                      'Exclusão de unidade bloqueada: existe escala publicada (' || v_pub_hit_period || ').', 'DENIED');
          return jsonb_build_object('ok', false, 'error', 'SCHEDULE_LOCKED_INDIRECT', 'scope', v_del_unit_id, 'period', v_pub_hit_period);
        end if;
      end loop;
    end if;

    -- REV-04: Proteção em `rules` (impede excluir regra usada em escala PUBLISHED; rebaixa VALIDATED se regra usada mudar)
    if v_kind = 'rules' and v_cur.scope is not null then
      for v_del_rule_id in
        select r ->> 'id'
          from jsonb_array_elements(coalesce(v_cur.data -> 'scheduleRules', '[]'::jsonb)) r
         where not exists (
           select 1 from jsonb_array_elements(coalesce(v_data -> 'scheduleRules', '[]'::jsonb)) nr
            where nr ->> 'id' = r ->> 'id'
         )
      loop
        select ep.scope, ep.period into v_pub_hit_scope, v_pub_hit_period
          from public.erp_partitions ep
         where ep.kind = 'schedule'
           and ep.data -> 'monthlySchedule' ->> 'status' = 'PUBLISHED'
           and exists (
             select 1 from jsonb_array_elements(coalesce(ep.data -> 'entries', '[]'::jsonb)) en
              where en ->> 'ruleId' = v_del_rule_id
           )
         limit 1;
        if v_pub_hit_scope is not null then
          return jsonb_build_object('ok', false, 'error', 'SCHEDULE_LOCKED_INDIRECT', 'scope', v_pub_hit_scope, 'period', v_pub_hit_period);
        end if;
      end loop;
    end if;

    -- Restrição granular + REV-04 em `positions`
    if v_kind = 'positions' and v_cur.scope is not null then
      select coalesce(array_agg(x ->> 'id' order by x ->> 'id'), '{}')
        into v_old_pos_ids
        from jsonb_array_elements(coalesce(v_cur.data -> 'workPositions', '[]'::jsonb)) x;
      select coalesce(array_agg(x ->> 'id' order by x ->> 'id'), '{}')
        into v_new_pos_ids
        from jsonb_array_elements(coalesce(v_data -> 'workPositions', '[]'::jsonb)) x;

      if not private.has_any_permission(array['CREATE_POSITIONS','MANAGE_STRUCTURE'])
         and v_old_pos_ids is distinct from v_new_pos_ids then
        perform private.write_audit('SEGURANCA', 'CRIACAO_EXCLUSAO_POSTO_NEGADA', 'ERP_PARTITION',
                                    v_scope || '/positions', v_scope,
                                    'Criação ou exclusão de posto negada sem CREATE_POSITIONS.', 'DENIED');
        return jsonb_build_object('ok', false, 'error', 'FORBIDDEN', 'scope', v_scope, 'kind', v_kind);
      end if;

      -- Impede exclusão física de posto referenciado em escala PUBLISHED
      foreach v_del_pos_id in array v_old_pos_ids loop
        if not (v_del_pos_id = any (v_new_pos_ids)) then
          select ep.period into v_pub_hit_period
            from public.erp_partitions ep
           where ep.scope = v_scope and ep.kind = 'schedule'
             and ep.data -> 'monthlySchedule' ->> 'status' = 'PUBLISHED'
             and exists (
               select 1 from jsonb_array_elements(coalesce(ep.data -> 'entries', '[]'::jsonb)) en
                where en ->> 'workPositionId' = v_del_pos_id
             )
           limit 1;
          if v_pub_hit_period is not null then
            return jsonb_build_object('ok', false, 'error', 'SCHEDULE_LOCKED_INDIRECT', 'scope', v_scope, 'period', v_pub_hit_period, 'workPositionId', v_del_pos_id);
          end if;
        end if;
      end loop;
    end if;

    -- Restrição granular + REV-04 em `employees`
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
          perform private.write_audit('COLABORADORES', 'ALTERACAO_MATRICULA_NEGADA', 'EMPLOYEE', v_bad_emp_id, v_scope,
                                      'Tentativa de alteração manual de matrícula interna bloqueada pelo servidor.', 'DENIED');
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
            perform private.write_audit('SEGURANCA', 'ALTERACAO_CONTRATUAL_NEGADA', 'EMPLOYEE', v_bad_emp_id, v_scope,
                                        'Alteração de dados contratuais negada sem MANAGE_EMPLOYEES_CONTRACT.', 'DENIED');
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
            perform private.write_audit('SEGURANCA', 'ALTERACAO_MOBILIDADE_NEGADA', 'EMPLOYEE', v_bad_emp_id, v_scope,
                                        'Alteração de unidade/rateio negada sem TRANSFER_EMPLOYEES ou MANAGE_EMPLOYEES_CONTRACT.', 'DENIED');
            return jsonb_build_object('ok', false, 'error', 'FORBIDDEN', 'scope', v_scope, 'kind', v_kind, 'employeeId', v_bad_emp_id);
          end if;
        end if;

        -- REV-04: Se datas contratuais (hireDate / terminationDate / noticePeriodEndDate) mudaram,
        -- bloqueia impacto em escala PUBLISHED e rebaixa VALIDATED -> DRAFT na unidade
        for v_changed_emp_id, v_changed_date in
          select new_emp ->> 'id',
                 least(
                   coalesce(nullif(new_emp ->> 'hireDate', ''), '9999-12-31'),
                   coalesce(nullif(new_emp ->> 'terminationDate', ''), '9999-12-31'),
                   coalesce(nullif(old_emp ->> 'terminationDate', ''), '9999-12-31')
                 )
            from jsonb_array_elements(v_cur.data -> 'employees') as old_emp
            join jsonb_array_elements(v_data -> 'employees') as new_emp
              on (old_emp ->> 'id') = (new_emp ->> 'id')
           where (old_emp -> 'hireDate') is distinct from (new_emp -> 'hireDate')
              or (old_emp -> 'terminationDate') is distinct from (new_emp -> 'terminationDate')
              or (old_emp -> 'noticePeriodEndDate') is distinct from (new_emp -> 'noticePeriodEndDate')
        loop
          for v_sched_part in
            select * from public.erp_partitions ep
             where ep.scope = v_scope and ep.kind = 'schedule'
               and (v_changed_date = '9999-12-31' or ep.period >= left(v_changed_date, 7))
               and exists (
                 select 1 from jsonb_array_elements(coalesce(ep.data -> 'entries', '[]'::jsonb)) en
                  where en ->> 'employeeId' = v_changed_emp_id
               )
             order by ep.period
          loop
            perform private.lock_schedule_slot(v_scope, v_sched_part.period);
            v_sched_st := v_sched_part.data -> 'monthlySchedule' ->> 'status';
            if v_sched_st = 'PUBLISHED' then
              return jsonb_build_object('ok', false, 'error', 'SCHEDULE_LOCKED_INDIRECT', 'scope', v_scope, 'period', v_sched_part.period, 'employeeId', v_changed_emp_id);
            elsif v_sched_st = 'VALIDATED' then
              v_downgrade_slots := v_downgrade_slots || jsonb_build_object('scope', v_scope, 'period', v_sched_part.period);
            end if;
          end loop;
        end loop;
      end if;
    end if;

    -- REV-04: Proteção indireta em `rule_assignments` (datas, sobreposição, PUBLISHED/VALIDATED)
    if v_kind = 'rule_assignments' then
      for v_ra in
        select ne
          from jsonb_array_elements(coalesce(v_data -> 'ruleAssignments', '[]'::jsonb)) ne
         where not exists (
           select 1 from jsonb_array_elements(coalesce(v_cur.data -> 'ruleAssignments', '[]'::jsonb)) oe where oe = ne
         )
      loop
        if nullif(btrim(coalesce(v_ra ->> 'effectiveFrom', '')), '') is null then
          continue;
        end if;
        if coalesce(v_ra ->> 'effectiveFrom', '') !~ '^\d{4}-\d{2}-\d{2}$' then
          return jsonb_build_object('ok', false, 'error', 'INVALID_DATE');
        end if;
        v_ra_from := (v_ra ->> 'effectiveFrom')::date;
        v_ra_to := case when nullif(v_ra ->> 'effectiveTo', '') is not null then (v_ra ->> 'effectiveTo')::date else null end;
        if v_ra_to is not null and v_ra_to < v_ra_from then
          return jsonb_build_object('ok', false, 'error', 'INVALID_DATE_RANGE');
        end if;

        select other_ra ->> 'id' into v_ra_overlap
          from jsonb_array_elements(coalesce(v_data -> 'ruleAssignments', '[]'::jsonb)) other_ra
         where other_ra ->> 'employeeId' = v_ra ->> 'employeeId'
           and coalesce(other_ra ->> 'id', '') <> coalesce(v_ra ->> 'id', '')
           and (other_ra ->> 'effectiveFrom') <= coalesce(nullif(v_ra ->> 'effectiveTo', ''), '9999-12-31')
           and (v_ra ->> 'effectiveFrom') <= coalesce(nullif(other_ra ->> 'effectiveTo', ''), '9999-12-31')
         limit 1;
        if v_ra_overlap is not null then
          return jsonb_build_object('ok', false, 'error', 'OVERLAPPING_RULE_ASSIGNMENT');
        end if;

        for v_sched_part in
          select * from public.erp_partitions ep
           where ep.scope = v_scope and ep.kind = 'schedule'
             and ep.period >= left(v_ra ->> 'effectiveFrom', 7)
             and (v_ra_to is null or ep.period <= left(v_ra ->> 'effectiveTo', 7))
           order by ep.period
        loop
          perform private.lock_schedule_slot(v_scope, v_sched_part.period);
          v_sched_st := v_sched_part.data -> 'monthlySchedule' ->> 'status';
          if v_sched_st = 'PUBLISHED' then
            return jsonb_build_object('ok', false, 'error', 'SCHEDULE_LOCKED_INDIRECT', 'scope', v_scope, 'period', v_sched_part.period);
          elsif v_sched_st = 'VALIDATED' then
            v_downgrade_slots := v_downgrade_slots || jsonb_build_object('scope', v_scope, 'period', v_sched_part.period);
          end if;
        end loop;
      end loop;
    end if;

    -- REV-05, REV-06, REV-08: Validação completa de `availability`
    if v_kind = 'availability' then
      -- Proíbe IDs de eventos duplicados dentro da partição
      select ev ->> 'id' into v_ev_id
        from jsonb_array_elements(coalesce(v_data -> 'unavailabilityEvents', '[]'::jsonb)) ev
       where nullif(btrim(coalesce(ev ->> 'id', '')), '') is not null
       group by ev ->> 'id'
      having count(*) > 1
       limit 1;
      if v_ev_id is not null then
        return jsonb_build_object('ok', false, 'error', 'DUPLICATE_EVENT_ID', 'eventId', v_ev_id);
      end if;

      -- 1) Eventos inseridos ou modificados
      for v_ev in
        select ne
          from jsonb_array_elements(coalesce(v_data -> 'unavailabilityEvents', '[]'::jsonb)) ne
         where not exists (
           select 1 from jsonb_array_elements(coalesce(v_cur.data -> 'unavailabilityEvents', '[]'::jsonb)) oe where oe = ne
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

        -- REV-05: Valida existência do colaborador e lê hireDate / terminationDate
        v_emp_exists := false; v_emp_hire := null; v_emp_term := null;
        select true, nullif(e ->> 'hireDate', '')::date, nullif(e ->> 'terminationDate', '')::date
          into v_emp_exists, v_emp_hire, v_emp_term
          from public.erp_partitions ep,
               lateral jsonb_array_elements(coalesce(ep.data -> 'employees', '[]'::jsonb)) e
         where ep.kind = 'employees'
           and e ->> 'id' = v_ev_emp_id
         order by (ep.scope = v_scope) desc
         limit 1;

        if not coalesce(v_emp_exists, false) then
          return jsonb_build_object('ok', false, 'error', 'EMPLOYEE_NOT_FOUND', 'employeeId', v_ev_emp_id);
        end if;

        if v_emp_hire is not null and v_ev_start < v_emp_hire then
          perform private.write_audit('DISPONIBILIDADE_FERIAS', 'FERIAS_PRE_ADMISSAO_NEGADA', 'UNAVAILABILITY_EVENT',
                                      v_ev_id, v_scope, 'Evento anterior à admissão bloqueado pelo servidor.', 'DENIED');
          return jsonb_build_object('ok', false, 'error', 'BEFORE_HIRE_DATE', 'employeeId', v_ev_emp_id, 'hireDate', v_emp_hire);
        end if;
        if v_emp_term is not null and v_ev_type <> 'NOTICE_PERIOD' and v_ev_end > v_emp_term then
          perform private.write_audit('DISPONIBILIDADE_FERIAS', 'FERIAS_POS_DESLIGAMENTO_NEGADA', 'UNAVAILABILITY_EVENT',
                                      v_ev_id, v_scope, 'Evento posterior ao desligamento bloqueado pelo servidor.', 'DENIED');
          return jsonb_build_object('ok', false, 'error', 'AFTER_TERMINATION_DATE', 'employeeId', v_ev_emp_id, 'terminationDate', v_emp_term);
        end if;

        -- REV-05: Sobreposição na própria partição OU em partições `availability` de outras unidades (rateio/transferido)
        select other_ev ->> 'id' into v_overlap_id
          from (
            select oe as other_ev from jsonb_array_elements(coalesce(v_data -> 'unavailabilityEvents', '[]'::jsonb)) oe
            union all
            select oe as other_ev
              from public.erp_partitions ep_av,
                   lateral jsonb_array_elements(coalesce(ep_av.data -> 'unavailabilityEvents', '[]'::jsonb)) oe
             where ep_av.kind = 'availability' and ep_av.scope <> v_scope
          ) all_ev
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

        select oe into v_old_ev
          from jsonb_array_elements(coalesce(v_cur.data -> 'unavailabilityEvents', '[]'::jsonb)) oe
         where oe ->> 'id' = v_ev_id
         limit 1;

        v_is_emergency := v_ev_type in ('MEDICAL_CERTIFICATE', 'SOCIAL_SECURITY_LEAVE', 'MEDICAL_LEAVE', 'MATERNITY_LEAVE');
        v_sync_status := coalesce(v_ev ->> 'scheduleSyncStatus', 'APPLIED');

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
                                          v_ev_id, v_scope, 'Alteração bloqueada: competência ' || v_ym || ' está PUBLICADA.', 'DENIED');
              return jsonb_build_object('ok', false, 'error', 'SCHEDULE_LOCKED_INDIRECT', 'scope', v_scope, 'period', v_ym, 'eventId', v_ev_id);
            end if;
          elsif v_sched_st = 'VALIDATED' then
            v_downgrade_slots := v_downgrade_slots || jsonb_build_object('scope', v_scope, 'period', v_ym);
          end if;
        end loop;
      end loop;

      -- 2) Eventos removidos ou editados (inclui REV-08: remoção de NOTICE_PERIOD exige MANAGE_EMPLOYEES_CONTRACT)
      for v_old_ev in
        select oe
          from jsonb_array_elements(coalesce(v_cur.data -> 'unavailabilityEvents', '[]'::jsonb)) oe
         where not exists (
           select 1 from jsonb_array_elements(coalesce(v_data -> 'unavailabilityEvents', '[]'::jsonb)) ne where ne = oe
         )
      loop
        if coalesce(v_old_ev ->> 'eventType', '') = 'NOTICE_PERIOD'
           and not private.has_permission('MANAGE_EMPLOYEES_CONTRACT') then
          perform private.write_audit('SEGURANCA', 'REMOCAO_AVISO_PREVIO_NEGADA', 'UNAVAILABILITY_EVENT',
                                      coalesce(v_old_ev ->> 'id', ''), v_scope,
                                      'Remoção/alteração de aviso prévio negada sem MANAGE_EMPLOYEES_CONTRACT.', 'DENIED');
          return jsonb_build_object('ok', false, 'error', 'FORBIDDEN', 'scope', v_scope, 'kind', v_kind);
        end if;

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
                                          coalesce(v_old_ev ->> 'id', ''), v_scope, 'Remoção bloqueada: competência ' || v_ym || ' está PUBLICADA.', 'DENIED');
              return jsonb_build_object('ok', false, 'error', 'SCHEDULE_LOCKED_INDIRECT', 'scope', v_scope, 'period', v_ym);
            elsif v_sched_st = 'VALIDATED' then
              v_downgrade_slots := v_downgrade_slots || jsonb_build_object('scope', v_scope, 'period', v_ym);
            end if;
          end loop;
        end if;
      end loop;
    end if;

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

    -- REV-07: Governança estrita de `schedule` (hash canônico obrigatório, versionamento sem conflito silencioso)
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
          if not private.can_reopen_schedule() then
            perform private.write_audit('ESCALA_MENSAL', 'REABERTURA_NEGADA', 'MONTHLY_SCHEDULE',
                                        v_scope || '_' || v_period, v_scope,
                                        'Reabertura negada: exige REOPEN_SCHEDULE ou delegação ativa da Diretoria de RH.', 'DENIED');
            return jsonb_build_object('ok', false, 'error', 'FORBIDDEN', 'scope', v_scope, 'kind', v_kind);
          end if;
          v_reopen_reason := btrim(coalesce(v_data -> 'monthlySchedule' ->> 'reopenReason', ''));
          if length(v_reopen_reason) < 5 then
            perform private.write_audit('ESCALA_MENSAL', 'REABERTURA_SEM_JUSTIFICATIVA', 'MONTHLY_SCHEDULE',
                                        v_scope || '_' || v_period, v_scope,
                                        'Reabertura recusada: justificativa formal obrigatória (>= 5 caracteres).', 'DENIED');
            return jsonb_build_object('ok', false, 'error', 'REOPEN_REASON_REQUIRED', 'scope', v_scope, 'period', v_period);
          end if;
          v_old_ver := coalesce((v_cur.data -> 'monthlySchedule' ->> 'versionNumber')::integer, 1);
          v_new_ver := coalesce((v_data -> 'monthlySchedule' ->> 'versionNumber')::integer, v_old_ver);
          if v_new_ver < v_old_ver + 1 then
            return jsonb_build_object('ok', false, 'error', 'INVALID_VERSION_INCREMENT', 'expectedMinVersion', v_old_ver + 1);
          end if;
          v_old_hist_len := case when jsonb_typeof(v_cur.data -> 'monthlySchedule' -> 'versionHistory') = 'array'
                            then jsonb_array_length(v_cur.data -> 'monthlySchedule' -> 'versionHistory') else 0 end;
          v_new_hist_len := case when jsonb_typeof(v_data -> 'monthlySchedule' -> 'versionHistory') = 'array'
                            then jsonb_array_length(v_data -> 'monthlySchedule' -> 'versionHistory') else 0 end;
          if v_new_hist_len < v_old_hist_len then
            return jsonb_build_object('ok', false, 'error', 'VERSION_HISTORY_IMMUTABLE');
          end if;
        else
          return jsonb_build_object('ok', false, 'error', 'SCHEDULE_LOCKED', 'scope', v_scope, 'period', v_period);
        end if;
      end if;

      if v_new_status = 'PUBLISHED' and v_new_status is distinct from v_old_status then
        if not private.can_publish_schedule() then
          perform private.write_audit('ESCALA_MENSAL', 'PUBLICACAO_NEGADA', 'MONTHLY_SCHEDULE',
                                      v_scope || '_' || v_period, v_scope,
                                      'Publicação negada: exige PUBLISH_SCHEDULE (Diretoria de RH / MASTER).', 'DENIED');
          return jsonb_build_object('ok', false, 'error', 'FORBIDDEN', 'scope', v_scope, 'kind', v_kind);
        end if;

        if coalesce(v_old_status, 'DRAFT') <> 'VALIDATED' then
          perform private.write_audit('ESCALA_MENSAL', 'PUBLICACAO_SEM_VALIDACAO_NEGADA', 'MONTHLY_SCHEDULE',
                                      v_scope || '_' || v_period, v_scope,
                                      'Publicação negada: a escala deve estar VALIDADA antes de ser publicada.', 'DENIED');
          return jsonb_build_object('ok', false, 'error', 'VALIDATION_REQUIRED_BEFORE_PUBLISH', 'scope', v_scope, 'period', v_period);
        end if;

        -- REV-07: Exige hash de validação explícito e correspondência canônica integral (entries+cycles+avail+cal)
        v_val_hash := btrim(coalesce(v_cur.data -> 'monthlySchedule' ->> 'validatedEntriesHash', ''));
        if v_val_hash = '' then
          return jsonb_build_object('ok', false, 'error', 'VALIDATION_HASH_REQUIRED', 'scope', v_scope, 'period', v_period);
        end if;

        v_expected_hash := private.compute_schedule_validation_hash(v_scope, v_period, v_data);
        if v_val_hash <> v_expected_hash then
          perform private.write_audit('ESCALA_MENSAL', 'PUBLICACAO_DIVERGENTE_VALIDACAO_NEGADA', 'MONTHLY_SCHEDULE',
                                      v_scope || '_' || v_period, v_scope,
                                      'Publicação negada: estado operacional ou dados de origem divergem do hash validado.', 'DENIED');
          return jsonb_build_object('ok', false, 'error', 'VALIDATION_HASH_MISMATCH', 'scope', v_scope, 'period', v_period);
        end if;

        -- Impede conflito silencioso de versão já publicada em erp_schedule_versions
        v_new_ver := coalesce((v_data -> 'monthlySchedule' ->> 'versionNumber')::integer, 1);
        if exists (
          select 1 from public.erp_schedule_versions sv
           where sv.unit_id = v_scope and sv.year_month = v_period and sv.version_number = v_new_ver
        ) then
          return jsonb_build_object('ok', false, 'error', 'VERSION_CONFLICT', 'scope', v_scope, 'period', v_period, 'versionNumber', v_new_ver);
        end if;
      end if;

      if v_new_status = 'VALIDATED' and v_new_status is distinct from v_old_status
         and not private.has_permission('VALIDATE_SCHEDULE') then
        perform private.write_audit('ESCALA_MENSAL', 'VALIDACAO_NEGADA', 'MONTHLY_SCHEDULE',
                                    v_scope || '_' || v_period, v_scope,
                                    'Validação negada: exige VALIDATE_SCHEDULE.', 'DENIED');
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
      v_old_status := case when v_cur.scope is null then null else v_cur.data -> 'monthlySchedule' ->> 'status' end;
      v_new_status := v_data -> 'monthlySchedule' ->> 'status';

      if v_cur.scope is not null
         and v_old_status = 'VALIDATED'
         and v_new_status = 'VALIDATED'
         and (v_data -> 'entries') is distinct from (v_cur.data -> 'entries') then
        v_data := jsonb_set(v_data, '{monthlySchedule,status}', '"DRAFT"'::jsonb, true);
        v_data := jsonb_set(v_data, '{monthlySchedule}', (v_data -> 'monthlySchedule') - 'validatedEntriesHash', true);
        v_new_status := 'DRAFT';
      end if;

      -- REV-07: Ao validar, grava hash canônico server-side
      if v_new_status = 'VALIDATED' then
        v_data := jsonb_set(
          v_data,
          '{monthlySchedule,validatedEntriesHash}',
          to_jsonb(private.compute_schedule_validation_hash(v_scope, v_period, v_data)),
          true
        );
      end if;

      -- Ao reabrir PUBLISHED -> DRAFT, preserva snapshot oficial em erp_schedule_versions e remove hash antigo
      if v_cur.scope is not null and v_old_status = 'PUBLISHED' and v_new_status = 'DRAFT' then
        v_old_ver := coalesce((v_cur.data -> 'monthlySchedule' ->> 'versionNumber')::integer, 1);
        v_data := jsonb_set(v_data, '{monthlySchedule}', (v_data -> 'monthlySchedule') - 'validatedEntriesHash', true);
        insert into public.erp_schedule_versions (
          unit_id, year_month, version_number, status, entries_hash, snapshot_data,
          published_by, published_at, reopened_by, reopened_at, reopen_reason
        ) values (
          v_scope, v_period, v_old_ver, 'PUBLISHED',
          private.compute_schedule_validation_hash(v_scope, v_period, v_cur.data),
          v_cur.data, v_cur.updated_by, coalesce(v_cur.updated_at, now()),
          auth.uid(), now(), btrim(coalesce(v_data -> 'monthlySchedule' ->> 'reopenReason', ''))
        )
        on conflict (unit_id, year_month, version_number) do update
           set reopened_by = excluded.reopened_by,
               reopened_at = excluded.reopened_at,
               reopen_reason = excluded.reopen_reason;
      end if;

      -- Ao publicar, carimba metadados oficiais pelo servidor, marca versões anteriores SUPERSEDED e grava snapshot imutável
      if v_new_status = 'PUBLISHED' and v_old_status is distinct from 'PUBLISHED' then
        v_new_ver := coalesce((v_data -> 'monthlySchedule' ->> 'versionNumber')::integer, 1);
        v_data := jsonb_set(
          v_data,
          '{monthlySchedule}',
          (v_data -> 'monthlySchedule') || jsonb_build_object(
            'publishedAt', now(),
            'publishedBy', auth.uid(),
            'versionNumber', v_new_ver
          ),
          true
        );
        update public.erp_schedule_versions
           set status = 'SUPERSEDED'
         where unit_id = v_scope and year_month = v_period and status = 'PUBLISHED' and version_number <> v_new_ver;

        insert into public.erp_schedule_versions (
          unit_id, year_month, version_number, status, entries_hash, snapshot_data,
          published_by, published_at
        ) values (
          v_scope, v_period, v_new_ver, 'PUBLISHED',
          private.compute_schedule_validation_hash(v_scope, v_period, v_data),
          v_data, auth.uid(), now()
        );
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
    -- REV-02: Se servidor enriqueceu dados (ex.: schedule/employees), retorna estado reconciliado
    if v_kind in ('schedule', 'employees') then
      v_updated_parts := v_updated_parts || jsonb_build_object(
        'scope', v_scope, 'kind', v_kind, 'period', v_period, 'revision', v_new_rev, 'data', v_data
      );
    end if;

    -- REV-03: Auditoria obrigatória gerada pelo servidor para TODA partição gravada (independente de p_audit)
    perform private.write_audit(
      'PERSISTENCIA',
      'GRAVAR_PARTICAO_' || upper(v_kind),
      'ERP_PARTITION',
      v_scope || '/' || v_kind || '/' || v_period,
      nullif(v_scope, 'GLOBAL'),
      'Gravação oficial auditada pelo servidor (' || v_scope || '/' || v_kind || coalesce('/' || nullif(v_period, ''), '') || ' rev ' || v_new_rev || ').',
      'SUCCESS',
      jsonb_build_object('previousRevision', coalesce(v_cur.revision, 0)),
      jsonb_build_object('revision', v_new_rev, 'status', case when v_kind = 'schedule' then v_data -> 'monthlySchedule' ->> 'status' else null end)
    );
  end loop;

  -- REV-02 & REV-03: Rebaixamento automático VALIDATED -> DRAFT com inclusão em v_revs, updatedPartitions e auditoria oficial!
  for v_slot in select distinct value from jsonb_array_elements(v_downgrade_slots) as t(value) loop
    update public.erp_partitions
       set data = jsonb_set(
                    jsonb_set(data, '{monthlySchedule,status}', '"DRAFT"'::jsonb, true),
                    '{monthlySchedule}',
                    (jsonb_set(data, '{monthlySchedule,status}', '"DRAFT"'::jsonb, true) -> 'monthlySchedule') - 'validatedEntriesHash',
                    true
                  ),
           revision = revision + 1,
           updated_by = auth.uid(),
           updated_at = now()
     where scope = v_slot ->> 'scope'
       and kind = 'schedule'
       and period = v_slot ->> 'period'
       and data -> 'monthlySchedule' ->> 'status' = 'VALIDATED'
     returning * into v_downgraded_row;

    if v_downgraded_row.scope is not null then
      v_revs := v_revs || jsonb_build_object(
        'scope', v_downgraded_row.scope, 'kind', 'schedule', 'period', v_downgraded_row.period, 'revision', v_downgraded_row.revision
      );
      v_updated_parts := v_updated_parts || jsonb_build_object(
        'scope', v_downgraded_row.scope, 'kind', 'schedule', 'period', v_downgraded_row.period,
        'revision', v_downgraded_row.revision, 'data', v_downgraded_row.data
      );
      perform private.write_audit(
        'ESCALA_MENSAL',
        'INVALIDAR_VALIDACAO_INDIRETA',
        'MONTHLY_SCHEDULE',
        v_downgraded_row.scope || '_' || v_downgraded_row.period,
        v_downgraded_row.scope,
        'Validação da escala ' || v_downgraded_row.period || ' rebaixada automaticamente para DRAFT após alteração de dados de origem (rev ' || v_downgraded_row.revision || ').',
        'SUCCESS',
        jsonb_build_object('status', 'VALIDATED'),
        jsonb_build_object('status', 'DRAFT', 'revision', v_downgraded_row.revision)
      );
    end if;
  end loop;

  -- REV-06: Alertas de revisão sem duplicidade
  for v_slot in select value from jsonb_array_elements(v_pending_alerts) as t(value) loop
    insert into public.erp_schedule_revision_alerts (
      unit_id, year_month, employee_id, event_id, event_type, start_date, end_date, status, created_by
    ) values (
      v_slot ->> 'unit_id', v_slot ->> 'year_month', v_slot ->> 'employee_id',
      v_slot ->> 'event_id', v_slot ->> 'event_type',
      (v_slot ->> 'start_date')::date, (v_slot ->> 'end_date')::date, 'PENDING', auth.uid()
    )
    on conflict (unit_id, year_month, event_id) where status = 'PENDING' do nothing;

    get diagnostics v_alert_inserted = row_count;
    if v_alert_inserted > 0 then
      perform private.notify_hr_revision_alert(
        v_slot ->> 'unit_id', v_slot ->> 'year_month', v_slot ->> 'employee_id',
        v_slot ->> 'event_type', (v_slot ->> 'start_date')::date, (v_slot ->> 'end_date')::date
      );
    end if;
  end loop;

  -- Enriquecimento opcional enviado pelo cliente (complementa, nunca substitui a auditoria oficial do servidor)
  if jsonb_typeof(p_audit) = 'array' then
    for a in select value from jsonb_array_elements(p_audit) as t(value) limit 50 loop
      perform private.write_audit(a ->> 'module', a ->> 'action', a ->> 'entity_type', a ->> 'entity_id',
                                  a ->> 'unit_id', a ->> 'summary', 'SUCCESS',
                                  a -> 'before_state', a -> 'after_state');
    end loop;
  end if;

  return jsonb_build_object(
    'ok', true,
    'revisions', v_revs,
    'updatedPartitions', v_updated_parts,
    'pendingRevisionAlerts', jsonb_array_length(v_pending_alerts)
  );
end;
$$;

-- -----------------------------------------------------------------------------
-- 5. REV-07: RECONCILIAÇÃO DE `erp_schedule_versions` EM `erp_restore_backup`
-- -----------------------------------------------------------------------------
create or replace function public.erp_restore_backup(p_id uuid, p_confirmation text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_b public.erp_backups;
  v_pre uuid;
  v_payload jsonb;
  v_count integer;
  v_old_rev jsonb;
  v_pub_affected jsonb;
begin
  if not private.has_permission('MANAGE_BACKUP') or not private.recent_mfa(600) then
    perform private.write_audit('BACKUP', 'RESTAURACAO_NEGADA', 'ERP_BACKUP', p_id::text, null,
                                'Restauração negada (permissão ou reautenticação MFA ausente).', 'DENIED');
    return jsonb_build_object('ok', false, 'error', 'REAUTH_REQUIRED');
  end if;
  select * into v_b from public.erp_backups where id = p_id;
  if v_b.id is null then return jsonb_build_object('ok', false, 'error', 'NOT_FOUND'); end if;
  if p_confirmation is distinct from ('RESTAURAR ' || left(p_id::text, 8)) then
    return jsonb_build_object('ok', false, 'error', 'CONFIRMATION_MISMATCH');
  end if;

  -- Preserva em erp_schedule_versions qualquer escala PUBLISHED atual antes de restaurar
  insert into public.erp_schedule_versions (
    unit_id, year_month, version_number, status, entries_hash, snapshot_data, published_by, published_at
  )
  select
    ep.scope, ep.period,
    coalesce((ep.data -> 'monthlySchedule' ->> 'versionNumber')::integer, 1),
    'PUBLISHED',
    private.compute_schedule_validation_hash(ep.scope, ep.period, ep.data),
    ep.data, ep.updated_by, coalesce(ep.updated_at, now())
  from public.erp_partitions ep
  where ep.kind = 'schedule' and ep.data -> 'monthlySchedule' ->> 'status' = 'PUBLISHED'
  on conflict (unit_id, year_month, version_number) do nothing;

  select coalesce(jsonb_agg(jsonb_build_object('unit', ep.scope, 'period', ep.period, 'version', coalesce((ep.data -> 'monthlySchedule' ->> 'versionNumber')::integer, 1))), '[]'::jsonb)
    into v_pub_affected
    from public.erp_partitions ep
   where ep.kind = 'schedule' and ep.data -> 'monthlySchedule' ->> 'status' = 'PUBLISHED';

  select coalesce(jsonb_agg(jsonb_build_object('scope', scope, 'kind', kind, 'period', period,
                                               'revision', revision, 'data', data)), '[]'::jsonb), count(*)
    into v_payload, v_count from public.erp_partitions;
  insert into public.erp_backups (created_by, kind, label, partition_count, size_bytes, checksum, payload)
  values (auth.uid(), 'PRE_RESTORE', 'Automático antes de restaurar ' || left(p_id::text, 8), v_count,
          pg_column_size(v_payload), md5(v_payload::text), v_payload)
  returning id into v_pre;

  select coalesce(jsonb_object_agg(scope || '|' || kind || '|' || period, revision), '{}'::jsonb)
    into v_old_rev from public.erp_partitions;
  delete from public.erp_partitions where true;
  insert into public.erp_partitions (scope, kind, period, data, revision, updated_by, updated_at)
  select e ->> 'scope', e ->> 'kind', coalesce(e ->> 'period', ''), e -> 'data',
         coalesce((v_old_rev ->> ((e ->> 'scope') || '|' || (e ->> 'kind') || '|' || coalesce(e ->> 'period', '')))::bigint, 0) + 1,
         auth.uid(), now()
    from jsonb_array_elements(v_b.payload) e;

  -- REV-07: Sincroniza status em erp_schedule_versions após restauração para impedir divergência silenciosa:
  -- versões que estavam PUBLISHED mas cujo snapshot restaurado está em versão inferior ou inexistente
  -- permanecem preservadas porém marcadas como SUPERSEDED, mantendo trilha íntegra.
  update public.erp_schedule_versions sv
     set status = 'SUPERSEDED'
   where sv.status = 'PUBLISHED'
     and not exists (
       select 1 from public.erp_partitions ep
        where ep.scope = sv.unit_id
          and ep.kind = 'schedule'
          and ep.period = sv.year_month
          and ep.data -> 'monthlySchedule' ->> 'status' = 'PUBLISHED'
          and coalesce((ep.data -> 'monthlySchedule' ->> 'versionNumber')::integer, 1) = sv.version_number
     );

  perform private.write_audit(
    'BACKUP', 'RESTAURAR_BACKUP', 'ERP_BACKUP', p_id::text, null,
    'Backup restaurado: ' || v_b.label || '. Ponto de retorno: ' || v_pre::text ||
    '. Versões oficiais preservadas e reconciliadas em erp_schedule_versions.',
    'SUCCESS',
    jsonb_build_object('publishedSchedulesPreserved', v_pub_affected),
    jsonb_build_object('pre_restore_backup', v_pre, 'restoredFromBackupId', p_id)
  );
  return jsonb_build_object('ok', true, 'pre_restore_backup', v_pre, 'publishedSchedulesPreserved', v_pub_affected);
end;
$$;

revoke execute on function
  public.erp_list_revision_alerts(jsonb),
  public.erp_resolve_revision_alert(uuid, text, text)
  from public, anon;

grant execute on function
  public.erp_list_revision_alerts(jsonb),
  public.erp_resolve_revision_alert(uuid, text, text)
  to authenticated;

notify pgrst, 'reload schema';
