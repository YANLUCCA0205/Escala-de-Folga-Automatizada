-- =============================================================================
-- MIGRATION 20261217000300 — FASE 4: GOVERNANÇA DE ESCALAS, SEPARAÇÃO
--                            PUBLISH_SCHEDULE / REOPEN_SCHEDULE, DELEGAÇÃO
--                            CONTROLADA, SOLICITAÇÃO DE REABERTURA E
--                            VERSIONAMENTO IMUTÁVEL (AUD-08)
--
-- Escopo: 100% ADITIVA, IDEMPOTENTE E NÃO DESTRUTIVA.
--   1. Separa `PUBLISH_SCHEDULE` e `REOPEN_SCHEDULE` (preservando
--      `PUBLISH_REOPEN_SCHEDULE` como código legado compatível).
--   2. Delegação controlada de `REOPEN_SCHEDULE` pela `HR_DIRECTOR` ao perfil
--      `HR` via `public.erp_reopen_delegations` (desabilitada por padrão).
--   3. Fluxo formal de Solicitação de Reabertura (`erp_schedule_reopen_requests`).
--   4. Tabela imutável `public.erp_schedule_versions` com backfill automático
--      das escalas atualmente `PUBLISHED`, preservando a versão oficial
--      anterior para consulta (inclusive `EMPLOYEE`) durante reaberturas.
--   5. Imposição server-side em `erp_save_batch`:
--      - Transição obrigatória `VALIDATED -> PUBLISHED` com verificação do hash
--        criptográfico `validatedEntriesHash` (impedindo publicar dados
--        divergentes dos validados);
--      - Reabertura exige justificativa (`reopenReason` >= 5 chars), incremento
--        de `versionNumber`, preservação de `versionHistory` e snapshot imutável.
--   6. Proteção de `erp_restore_backup`: preserva `erp_schedule_versions` e
--      audita explicitamente todas as escalas oficiais impactadas.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. CATÁLOGO DE PERMISSÕES: PUBLISH_SCHEDULE e REOPEN_SCHEDULE
-- -----------------------------------------------------------------------------
insert into public.erp_permissions (code, category, description, is_governance) values
  ('PUBLISH_SCHEDULE', 'Escalas', 'Publicar oficialmente escalas validadas (exclusivo Diretoria de RH / MASTER)', false),
  ('REOPEN_SCHEDULE',  'Escalas', 'Reabrir escalas publicadas com justificativa formal e versionamento', false)
on conflict (code) do update
   set category = excluded.category,
       description = excluded.description,
       is_governance = excluded.is_governance;

insert into public.erp_role_permissions (role, permission) values
  ('MASTER',      'PUBLISH_SCHEDULE'),
  ('MASTER',      'REOPEN_SCHEDULE'),
  ('HR_DIRECTOR', 'PUBLISH_SCHEDULE'),
  ('HR_DIRECTOR', 'REOPEN_SCHEDULE')
on conflict do nothing;

-- Atualiza restrições não escaláveis:
-- - HR permanece PROIBIDO de PUBLISH_SCHEDULE e PUBLISH_REOPEN_SCHEDULE;
--   REOPEN_SCHEDULE para HR só é exercida mediante delegação controlada em erp_reopen_delegations.
-- - Todos os perfis não-RH permanecem PROIBIDOS de PUBLISH_SCHEDULE e REOPEN_SCHEDULE.
create or replace function private.role_forbidden_permissions(p_role text)
returns text[] language sql immutable set search_path = '' as $$
  select case p_role
    when 'MASTER' then array['TOGGLE_SWAP_SUGGESTIONS']
    when 'HR_DIRECTOR' then array['MANAGE_USERS','MANAGE_ACCESS','MANAGE_BACKUP','MANAGE_SYSTEM_SETTINGS']
    when 'HR' then array[
      'MANAGE_USERS','MANAGE_ACCESS','MANAGE_BACKUP','MANAGE_SYSTEM_SETTINGS',
      'TOGGLE_SWAP_SUGGESTIONS','MANAGE_STRUCTURE','MANAGE_RULES_SHIFTS',
      'PUBLISH_REOPEN_SCHEDULE','PUBLISH_SCHEDULE','DELETE_EMPLOYEES'
    ]
    when 'DP' then array[
      'MANAGE_USERS','MANAGE_ACCESS','MANAGE_BACKUP','MANAGE_SYSTEM_SETTINGS',
      'TOGGLE_SWAP_SUGGESTIONS','MANAGE_STRUCTURE','CREATE_POSITIONS','MANAGE_RULES_SHIFTS',
      'MANAGE_MARKET_CALENDAR','EDIT_SCHEDULE','RECALCULATE_PROJECTIONS',
      'VALIDATE_SCHEDULE','PUBLISH_REOPEN_SCHEDULE','PUBLISH_SCHEDULE','REOPEN_SCHEDULE',
      'SUGGEST_SCHEDULE_SWAP','REVIEW_SCHEDULE_SWAPS'
    ]
    when 'DP_ASSISTANT' then array[
      'MANAGE_USERS','MANAGE_ACCESS','MANAGE_BACKUP','MANAGE_SYSTEM_SETTINGS',
      'TOGGLE_SWAP_SUGGESTIONS','MANAGE_STRUCTURE','CREATE_POSITIONS','MANAGE_RULES_SHIFTS',
      'MANAGE_MARKET_CALENDAR','MANAGE_EMPLOYEES_CONTRACT','DELETE_EMPLOYEES','TRANSFER_EMPLOYEES',
      'ASSIGN_EMPLOYEE_RULES','VIEW_EMPLOYEE_PII','EDIT_EMPLOYEE_PII',
      'EDIT_SCHEDULE','RECALCULATE_PROJECTIONS','VALIDATE_SCHEDULE',
      'PUBLISH_REOPEN_SCHEDULE','PUBLISH_SCHEDULE','REOPEN_SCHEDULE',
      'SUGGEST_SCHEDULE_SWAP','REVIEW_SCHEDULE_SWAPS'
    ]
    when 'MANAGER' then array[
      'MANAGE_USERS','MANAGE_ACCESS','MANAGE_BACKUP','MANAGE_SYSTEM_SETTINGS',
      'TOGGLE_SWAP_SUGGESTIONS','MANAGE_STRUCTURE','CREATE_POSITIONS','MANAGE_RULES_SHIFTS',
      'MANAGE_MARKET_CALENDAR','MANAGE_EMPLOYEES_BASIC','MANAGE_EMPLOYEES_CONTRACT',
      'VIEW_EMPLOYEE_PII','EDIT_EMPLOYEE_PII','DELETE_EMPLOYEES','TRANSFER_EMPLOYEES',
      'ASSIGN_EMPLOYEE_RULES','MANAGE_UNAVAILABILITY',
      'EDIT_SCHEDULE','RECALCULATE_PROJECTIONS','VALIDATE_SCHEDULE',
      'PUBLISH_REOPEN_SCHEDULE','PUBLISH_SCHEDULE','REOPEN_SCHEDULE','REVIEW_SCHEDULE_SWAPS'
    ]
    when 'SECTOR_LEADER' then array[
      'MANAGE_USERS','MANAGE_ACCESS','MANAGE_BACKUP','MANAGE_SYSTEM_SETTINGS',
      'TOGGLE_SWAP_SUGGESTIONS','MANAGE_STRUCTURE','CREATE_POSITIONS','MANAGE_RULES_SHIFTS',
      'MANAGE_MARKET_CALENDAR','MANAGE_EMPLOYEES_BASIC','MANAGE_EMPLOYEES_CONTRACT',
      'VIEW_EMPLOYEE_PII','EDIT_EMPLOYEE_PII','DELETE_EMPLOYEES','TRANSFER_EMPLOYEES',
      'ASSIGN_EMPLOYEE_RULES','MANAGE_UNAVAILABILITY',
      'EDIT_SCHEDULE','RECALCULATE_PROJECTIONS','VALIDATE_SCHEDULE',
      'PUBLISH_REOPEN_SCHEDULE','PUBLISH_SCHEDULE','REOPEN_SCHEDULE','REVIEW_SCHEDULE_SWAPS'
    ]
    when 'EMPLOYEE' then array[
      'MANAGE_USERS','MANAGE_ACCESS','MANAGE_BACKUP','MANAGE_SYSTEM_SETTINGS',
      'TOGGLE_SWAP_SUGGESTIONS','VIEW_BI','VIEW_STRUCTURE','MANAGE_STRUCTURE','CREATE_POSITIONS',
      'VIEW_EMPLOYEES','MANAGE_EMPLOYEES_BASIC','MANAGE_EMPLOYEES_CONTRACT',
      'VIEW_EMPLOYEE_PII','EDIT_EMPLOYEE_PII','DELETE_EMPLOYEES','TRANSFER_EMPLOYEES',
      'ASSIGN_EMPLOYEE_RULES','MANAGE_UNAVAILABILITY','VIEW_RULES_SHIFTS','MANAGE_RULES_SHIFTS',
      'MANAGE_MARKET_CALENDAR','VIEW_SCHEDULE','EDIT_SCHEDULE','RECALCULATE_PROJECTIONS',
      'VALIDATE_SCHEDULE','PUBLISH_REOPEN_SCHEDULE','PUBLISH_SCHEDULE','REOPEN_SCHEDULE',
      'SUGGEST_SCHEDULE_SWAP','REVIEW_SCHEDULE_SWAPS','VIEW_AUDIT'
    ]
    else array[
      'MANAGE_USERS','MANAGE_ACCESS','MANAGE_BACKUP','MANAGE_SYSTEM_SETTINGS',
      'TOGGLE_SWAP_SUGGESTIONS','MANAGE_STRUCTURE','MANAGE_RULES_SHIFTS',
      'EDIT_SCHEDULE','RECALCULATE_PROJECTIONS','VALIDATE_SCHEDULE',
      'PUBLISH_REOPEN_SCHEDULE','PUBLISH_SCHEDULE','REOPEN_SCHEDULE',
      'REVIEW_SCHEDULE_SWAPS','DELETE_EMPLOYEES'
    ]
  end;
$$;

create or replace function private.partition_permissions(p_kind text)
returns text[] language sql immutable set search_path = '' as $$
  select case p_kind
    when 'structure'        then array['MANAGE_STRUCTURE']
    when 'rules'            then array['MANAGE_RULES_SHIFTS']
    when 'positions'        then array['CREATE_POSITIONS','MANAGE_STRUCTURE','MANAGE_EMPLOYEES_CONTRACT','TRANSFER_EMPLOYEES']
    when 'employees'        then array['MANAGE_EMPLOYEES_BASIC','MANAGE_EMPLOYEES_CONTRACT','TRANSFER_EMPLOYEES','MANAGE_UNAVAILABILITY','DELETE_EMPLOYEES']
    when 'availability'     then array['MANAGE_UNAVAILABILITY']
    when 'calendar'         then array['MANAGE_MARKET_CALENDAR']
    when 'rule_assignments' then array['ASSIGN_EMPLOYEE_RULES','MANAGE_RULES_SHIFTS','MANAGE_EMPLOYEES_CONTRACT']
    when 'schedule'         then array['EDIT_SCHEDULE','RECALCULATE_PROJECTIONS','VALIDATE_SCHEDULE','PUBLISH_SCHEDULE','REOPEN_SCHEDULE','PUBLISH_REOPEN_SCHEDULE']
    else array[]::text[]
  end;
$$;

-- -----------------------------------------------------------------------------
-- 2. DELEGAÇÃO CONTROLADA DE REABERTURA (EXCLUSIVA HR_DIRECTOR / MASTER — DEFAULT OFF)
-- -----------------------------------------------------------------------------
create table if not exists public.erp_reopen_delegations (
  id uuid primary key default gen_random_uuid(),
  target_user_id uuid references auth.users(id), -- NULL = delegação global para o perfil HR; UUID = analista HR específico
  enabled boolean not null default false,
  reason text,
  granted_by uuid references auth.users(id),
  granted_at timestamptz,
  revoked_by uuid references auth.users(id),
  revoked_at timestamptz,
  updated_at timestamptz not null default now()
);

create unique index if not exists idx_erp_reopen_deleg_unique_target
  on public.erp_reopen_delegations (coalesce(target_user_id, '00000000-0000-0000-0000-000000000000'::uuid));

alter table public.erp_reopen_delegations enable row level security;
revoke all on public.erp_reopen_delegations from public, anon, authenticated;
grant select on public.erp_reopen_delegations to authenticated;
grant all on public.erp_reopen_delegations to service_role;

drop policy if exists reopen_delegations_read on public.erp_reopen_delegations;
create policy reopen_delegations_read on public.erp_reopen_delegations
  for select to authenticated
  using (
    private.is_active_user()
    and (
      private.current_role_code() in ('MASTER', 'HR_DIRECTOR', 'HR')
    )
  );

create or replace function private.can_publish_schedule()
returns boolean language sql stable security definer set search_path = '' as $$
  select private.is_active_user()
     and private.current_role_code() in ('MASTER', 'HR_DIRECTOR')
     and private.has_any_permission(array['PUBLISH_SCHEDULE', 'PUBLISH_REOPEN_SCHEDULE']);
$$;

create or replace function private.can_reopen_schedule()
returns boolean language sql stable security definer set search_path = '' as $$
  select private.is_active_user()
     and (
       (
         private.current_role_code() in ('MASTER', 'HR_DIRECTOR')
         and private.has_any_permission(array['REOPEN_SCHEDULE', 'PUBLISH_REOPEN_SCHEDULE'])
       )
       or (
         private.current_role_code() = 'HR'
         and exists (
           select 1
             from public.erp_reopen_delegations d
            where d.enabled = true
              and (d.target_user_id is null or d.target_user_id = auth.uid())
         )
       )
     );
$$;

create or replace function public.erp_set_hr_reopen_delegation(
  p_enabled boolean,
  p_target_user_id uuid default null,
  p_reason text default null
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_actor_role text;
  v_target_role text;
begin
  if not private.is_active_user() then
    return jsonb_build_object('ok', false, 'error', 'UNAUTHENTICATED');
  end if;
  v_actor_role := private.current_role_code();
  if v_actor_role not in ('HR_DIRECTOR', 'MASTER') then
    perform private.write_audit('SEGURANCA', 'DELEGACAO_REABERTURA_NEGADA', 'REOPEN_DELEGATION',
                                coalesce(p_target_user_id::text, 'ALL_HR'), null,
                                'Somente a Diretoria de RH (ou MASTER) pode delegar reabertura de escalas.', 'DENIED');
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN');
  end if;

  if p_target_user_id is not null then
    select role into v_target_role from public.erp_profiles where id = p_target_user_id;
    if v_target_role is distinct from 'HR' then
      return jsonb_build_object('ok', false, 'error', 'INVALID_TARGET_ROLE');
    end if;
  end if;

  delete from public.erp_reopen_delegations
   where coalesce(target_user_id, '00000000-0000-0000-0000-000000000000'::uuid) =
         coalesce(p_target_user_id, '00000000-0000-0000-0000-000000000000'::uuid);

  insert into public.erp_reopen_delegations (
    target_user_id, enabled, reason, granted_by, granted_at, revoked_by, revoked_at, updated_at
  ) values (
    p_target_user_id,
    coalesce(p_enabled, false),
    nullif(btrim(coalesce(p_reason, '')), ''),
    case when p_enabled then auth.uid() else null end,
    case when p_enabled then now() else null end,
    case when not p_enabled then auth.uid() else null end,
    case when not p_enabled then now() else null end,
    now()
  );

  perform private.write_audit(
    'GOVERNANCA_ESCALA',
    case when p_enabled then 'HABILITAR_DELEGACAO_REABERTURA_HR' else 'REVOGAR_DELEGACAO_REABERTURA_HR' end,
    'REOPEN_DELEGATION',
    coalesce(p_target_user_id::text, 'ALL_HR'),
    null,
    case when p_enabled then 'Delegação controlada de reabertura de escalas habilitada para HR.'
         else 'Delegação controlada de reabertura de escalas revogada.' end,
    'SUCCESS',
    null,
    jsonb_build_object('enabled', p_enabled, 'targetUserId', p_target_user_id, 'reason', p_reason)
  );

  return jsonb_build_object('ok', true, 'enabled', coalesce(p_enabled, false), 'targetUserId', p_target_user_id);
end;
$$;

-- -----------------------------------------------------------------------------
-- 3. VERSIONAMENTO IMUTÁVEL DE ESCALAS PUBLICADAS (`public.erp_schedule_versions`)
-- -----------------------------------------------------------------------------
create table if not exists public.erp_schedule_versions (
  id uuid primary key default gen_random_uuid(),
  unit_id text not null,
  year_month text not null,
  version_number integer not null,
  status text not null default 'PUBLISHED' check (status in ('PUBLISHED', 'SUPERSEDED')),
  entries_hash text not null,
  snapshot_data jsonb not null,
  published_by uuid references auth.users(id),
  published_at timestamptz not null default now(),
  reopened_by uuid references auth.users(id),
  reopened_at timestamptz,
  reopen_reason text,
  unique (unit_id, year_month, version_number)
);

create index if not exists idx_erp_sched_versions_lookup
  on public.erp_schedule_versions (unit_id, year_month, status, version_number desc);

create or replace function private.schedule_versions_immutable()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'erp_schedule_versions é imutável: exclusão proibida.';
  end if;
  if tg_op = 'UPDATE' then
    if new.snapshot_data is distinct from old.snapshot_data
       or new.entries_hash is distinct from old.entries_hash
       or new.version_number is distinct from old.version_number
       or new.unit_id is distinct from old.unit_id
       or new.year_month is distinct from old.year_month then
      raise exception 'erp_schedule_versions é imutável: snapshot publicado não pode ser alterado.';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists erp_schedule_versions_guard on public.erp_schedule_versions;
create trigger erp_schedule_versions_guard
  before update or delete on public.erp_schedule_versions
  for each row execute function private.schedule_versions_immutable();

alter table public.erp_schedule_versions enable row level security;
revoke all on public.erp_schedule_versions from public, anon, authenticated;
grant select on public.erp_schedule_versions to authenticated;
grant all on public.erp_schedule_versions to service_role;

drop policy if exists schedule_versions_read on public.erp_schedule_versions;
create policy schedule_versions_read on public.erp_schedule_versions
  for select to authenticated
  using (private.is_active_user() and private.current_scope_type() in ('GLOBAL', 'UNIT') and private.can_access_unit(unit_id));

-- Backfill não-destrutivo: preserva integralmente todas as escalas já PUBLISHED em erp_partitions
insert into public.erp_schedule_versions (
  unit_id, year_month, version_number, status, entries_hash, snapshot_data, published_by, published_at
)
select
  ep.scope,
  ep.period,
  coalesce((ep.data -> 'monthlySchedule' ->> 'versionNumber')::integer, 1),
  'PUBLISHED',
  md5(coalesce(ep.data -> 'entries', '[]'::jsonb)::text),
  ep.data,
  ep.updated_by,
  coalesce(ep.updated_at, now())
from public.erp_partitions ep
where ep.kind = 'schedule'
  and ep.data -> 'monthlySchedule' ->> 'status' = 'PUBLISHED'
on conflict (unit_id, year_month, version_number) do nothing;

-- -----------------------------------------------------------------------------
-- 4. FLUXO FORMAL DE SOLICITAÇÃO DE REABERTURA (`erp_schedule_reopen_requests`)
-- -----------------------------------------------------------------------------
create table if not exists public.erp_schedule_reopen_requests (
  id uuid primary key default gen_random_uuid(),
  unit_id text not null,
  year_month text not null,
  version_number integer not null default 1,
  requested_by uuid not null references auth.users(id),
  requested_by_name text not null,
  reason text not null,
  status text not null default 'PENDING' check (status in ('PENDING', 'APPROVED', 'REJECTED')),
  reviewed_by uuid references auth.users(id),
  reviewed_by_name text,
  decision_notes text,
  created_at timestamptz not null default now(),
  decided_at timestamptz
);

create index if not exists idx_reopen_requests_unit_ym
  on public.erp_schedule_reopen_requests (unit_id, year_month, status);

alter table public.erp_schedule_reopen_requests enable row level security;
revoke all on public.erp_schedule_reopen_requests from public, anon, authenticated;
grant select on public.erp_schedule_reopen_requests to authenticated;
grant all on public.erp_schedule_reopen_requests to service_role;

drop policy if exists reopen_requests_read on public.erp_schedule_reopen_requests;
create policy reopen_requests_read on public.erp_schedule_reopen_requests
  for select to authenticated
  using (
    private.is_active_user()
    and private.current_role_code() in ('MASTER', 'HR_DIRECTOR', 'HR')
    and private.can_access_unit(unit_id)
  );

create or replace function public.erp_create_reopen_request(
  p_unit_id text,
  p_year_month text,
  p_reason text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_actor public.erp_profiles;
  v_sched public.erp_partitions;
  v_clean_reason text := btrim(coalesce(p_reason, ''));
  v_req public.erp_schedule_reopen_requests;
  v_dir uuid;
begin
  if not private.is_active_user() then
    return jsonb_build_object('ok', false, 'error', 'UNAUTHENTICATED');
  end if;
  select * into v_actor from public.erp_profiles where id = auth.uid();
  if v_actor.role not in ('HR', 'HR_DIRECTOR', 'MASTER') then
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN');
  end if;
  if not private.can_access_unit(p_unit_id) then
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN_UNIT');
  end if;
  if length(v_clean_reason) < 10 then
    return jsonb_build_object('ok', false, 'error', 'REASON_REQUIRED');
  end if;

  perform private.lock_schedule_slot(p_unit_id, p_year_month);
  select * into v_sched from public.erp_partitions
   where scope = p_unit_id and kind = 'schedule' and period = p_year_month;
  if v_sched.scope is null or coalesce(v_sched.data -> 'monthlySchedule' ->> 'status', '') <> 'PUBLISHED' then
    return jsonb_build_object('ok', false, 'error', 'SCHEDULE_NOT_PUBLISHED');
  end if;

  insert into public.erp_schedule_reopen_requests (
    unit_id, year_month, version_number, requested_by, requested_by_name, reason, status
  ) values (
    p_unit_id,
    p_year_month,
    coalesce((v_sched.data -> 'monthlySchedule' ->> 'versionNumber')::integer, 1),
    v_actor.id,
    v_actor.full_name,
    v_clean_reason,
    'PENDING'
  )
  returning * into v_req;

  for v_dir in
    select p.id from public.erp_profiles p
     where p.status = 'ACTIVE' and p.role in ('HR_DIRECTOR', 'MASTER')
  loop
    insert into public.erp_notifications (
      recipient_id, event_type, title, body, unit_id, year_month
    ) values (
      v_dir,
      'REOPEN_REQUEST_CREATED',
      'Solicitação de reabertura de escala (' || p_unit_id || ' / ' || p_year_month || ')',
      v_actor.full_name || ' solicitou reabertura da escala publicada. Motivo: ' || v_clean_reason,
      p_unit_id,
      p_year_month
    );
  end loop;

  perform private.write_audit(
    'ESCALA_MENSAL', 'SOLICITAR_REABERTURA_ESCALA', 'REOPEN_REQUEST', v_req.id::text, p_unit_id,
    'Solicitação de reabertura aberta para ' || p_year_month || ' (' || p_unit_id || ').', 'SUCCESS'
  );

  return jsonb_build_object('ok', true, 'request', row_to_json(v_req));
end;
$$;

create or replace function public.erp_list_reopen_requests(p_filters jsonb default '{}'::jsonb)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_role text;
  v_rows jsonb;
begin
  if not private.is_active_user() then
    return jsonb_build_object('ok', false, 'error', 'UNAUTHENTICATED');
  end if;
  v_role := private.current_role_code();
  if v_role not in ('MASTER', 'HR_DIRECTOR', 'HR') then
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN');
  end if;

  select coalesce(jsonb_agg(row_to_json(r) order by r.created_at desc), '[]'::jsonb)
    into v_rows
    from public.erp_schedule_reopen_requests r
   where private.can_access_unit(r.unit_id)
     and (coalesce(p_filters ->> 'status', '') = '' or r.status = p_filters ->> 'status')
     and (coalesce(p_filters ->> 'unitId', '') = '' or r.unit_id = p_filters ->> 'unitId');

  return jsonb_build_object('ok', true, 'requests', v_rows);
end;
$$;

create or replace function public.erp_review_reopen_request(
  p_request_id uuid,
  p_approve boolean,
  p_decision_notes text default null
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_actor public.erp_profiles;
  v_req public.erp_schedule_reopen_requests;
  v_sched public.erp_partitions;
  v_old_ver integer;
  v_new_ver integer;
  v_hist jsonb;
  v_new_ms jsonb;
  v_new_data jsonb;
  v_new_rev bigint;
begin
  if not private.is_active_user() then
    return jsonb_build_object('ok', false, 'error', 'UNAUTHENTICATED');
  end if;
  select * into v_actor from public.erp_profiles where id = auth.uid();
  if not private.can_reopen_schedule() then
    perform private.write_audit('SEGURANCA', 'DECISAO_REABERTURA_NEGADA', 'REOPEN_REQUEST', p_request_id::text, null,
                                'Decisão sobre solicitação de reabertura negada.', 'DENIED');
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN');
  end if;

  select * into v_req from public.erp_schedule_reopen_requests where id = p_request_id for update;
  if v_req.id is null then
    return jsonb_build_object('ok', false, 'error', 'NOT_FOUND');
  end if;
  if v_req.status <> 'PENDING' then
    return jsonb_build_object('ok', false, 'error', 'ALREADY_DECIDED');
  end if;

  if not coalesce(p_approve, false) then
    update public.erp_schedule_reopen_requests
       set status = 'REJECTED',
           reviewed_by = v_actor.id,
           reviewed_by_name = v_actor.full_name,
           decision_notes = nullif(btrim(coalesce(p_decision_notes, '')), ''),
           decided_at = now()
     where id = p_request_id
     returning * into v_req;

    perform private.write_audit('ESCALA_MENSAL', 'RECUSAR_REABERTURA_ESCALA', 'REOPEN_REQUEST', v_req.id::text, v_req.unit_id,
                                'Solicitação de reabertura recusada para ' || v_req.year_month || '.', 'SUCCESS');
    return jsonb_build_object('ok', true, 'request', row_to_json(v_req));
  end if;

  perform private.lock_schedule_slot(v_req.unit_id, v_req.year_month);
  select * into v_sched from public.erp_partitions
   where scope = v_req.unit_id and kind = 'schedule' and period = v_req.year_month
   for update;

  if v_sched.scope is null or coalesce(v_sched.data -> 'monthlySchedule' ->> 'status', '') <> 'PUBLISHED' then
    return jsonb_build_object('ok', false, 'error', 'SCHEDULE_NOT_PUBLISHED');
  end if;

  v_old_ver := coalesce((v_sched.data -> 'monthlySchedule' ->> 'versionNumber')::integer, 1);
  v_new_ver := v_old_ver + 1;

  -- Garante preservação integral da versão oficial anterior em erp_schedule_versions
  insert into public.erp_schedule_versions (
    unit_id, year_month, version_number, status, entries_hash, snapshot_data,
    published_by, published_at, reopened_by, reopened_at, reopen_reason
  ) values (
    v_req.unit_id, v_req.year_month, v_old_ver, 'PUBLISHED',
    md5(coalesce(v_sched.data -> 'entries', '[]'::jsonb)::text),
    v_sched.data, v_sched.updated_by, coalesce(v_sched.updated_at, now()),
    v_actor.id, now(), v_req.reason
  )
  on conflict (unit_id, year_month, version_number) do update
     set reopened_by = excluded.reopened_by,
         reopened_at = excluded.reopened_at,
         reopen_reason = excluded.reopen_reason;

  v_hist := coalesce(v_sched.data -> 'monthlySchedule' -> 'versionHistory', '[]'::jsonb) ||
            jsonb_build_object(
              'versionNumber', v_old_ver,
              'previousStatus', 'PUBLISHED',
              'reopenedAt', now(),
              'reopenedBy', v_actor.email,
              'reopenedByRole', v_actor.role,
              'reason', v_req.reason,
              'requestId', v_req.id
            );

  v_new_ms := (v_sched.data -> 'monthlySchedule') || jsonb_build_object(
    'status', 'DRAFT',
    'versionNumber', v_new_ver,
    'reopenedAt', now(),
    'reopenedBy', v_actor.email,
    'reopenReason', v_req.reason,
    'versionHistory', v_hist
  ) - 'validatedEntriesHash';

  v_new_data := jsonb_set(v_sched.data, '{monthlySchedule}', v_new_ms, true);

  update public.erp_partitions
     set data = v_new_data,
         revision = revision + 1,
         updated_by = auth.uid(),
         updated_at = now()
   where scope = v_req.unit_id and kind = 'schedule' and period = v_req.year_month
   returning revision into v_new_rev;

  update public.erp_schedule_reopen_requests
     set status = 'APPROVED',
         reviewed_by = v_actor.id,
         reviewed_by_name = v_actor.full_name,
         decision_notes = nullif(btrim(coalesce(p_decision_notes, '')), ''),
         decided_at = now()
   where id = p_request_id
   returning * into v_req;

  insert into public.erp_notifications (
    recipient_id, event_type, title, body, unit_id, year_month
  ) values (
    v_req.requested_by,
    'REOPEN_REQUEST_APPROVED',
    'Reabertura aprovada (' || v_req.unit_id || ' / ' || v_req.year_month || ')',
    v_actor.full_name || ' aprovou a reabertura para Versão #' || v_new_ver || '. A versão oficial anterior permanece preservada.',
    v_req.unit_id,
    v_req.year_month
  );

  perform private.write_audit(
    'ESCALA_MENSAL', 'APROVAR_REABERTURA_ESCALA', 'MONTHLY_SCHEDULE',
    v_req.unit_id || '_' || v_req.year_month, v_req.unit_id,
    'Escala reaberta para Versão #' || v_new_ver || ' via solicitação aprovada. Motivo: ' || v_req.reason,
    'SUCCESS',
    jsonb_build_object('versionNumber', v_old_ver, 'status', 'PUBLISHED'),
    jsonb_build_object('versionNumber', v_new_ver, 'status', 'DRAFT', 'requestId', v_req.id)
  );

  return jsonb_build_object('ok', true, 'request', row_to_json(v_req), 'newRevision', v_new_rev, 'newVersion', v_new_ver);
end;
$$;

-- -----------------------------------------------------------------------------
-- 5. ATUALIZA `erp_load_authorized_partitions` (EMPLOYEE vê snapshot preservado durante reabertura)
-- -----------------------------------------------------------------------------
create or replace function public.erp_load_authorized_partitions()
returns table (
  scope text,
  kind text,
  period text,
  data jsonb,
  revision bigint,
  updated_at timestamptz
)
language plpgsql stable security definer set search_path = '' as $$
declare
  v_p public.erp_profiles;
  v_row public.erp_partitions;
  v_unit_ids text[];
  v_sector_ids text[];
  v_emp_ids text[];
  v_pos_ids text[];
  v_allocs jsonb;
  v_emps jsonb;
  v_positions jsonb;
  v_unit_sectors jsonb;
  v_avail jsonb;
  v_ra jsonb;
  v_entries jsonb;
  v_cycles jsonb;
  v_ms jsonb;
  v_pub_snap jsonb;
begin
  if not private.is_active_user() then
    return;
  end if;
  select * into v_p from public.erp_profiles where id = auth.uid();
  if v_p.id is null then
    return;
  end if;

  if v_p.scope_type = 'GLOBAL' then
    return query
      select ep.scope, ep.kind, ep.period, ep.data, ep.revision, ep.updated_at
        from public.erp_partitions ep
       order by ep.scope, ep.kind, ep.period;
    return;
  end if;

  if v_p.scope_type = 'UNIT' then
    return query
      select ep.scope, ep.kind, ep.period, ep.data, ep.revision, ep.updated_at
        from public.erp_partitions ep
       where ep.scope = 'GLOBAL' or ep.scope = any (v_p.authorized_units)
       order by ep.scope, ep.kind, ep.period;
    return;
  end if;

  if v_p.scope_type = 'SECTOR' then
    select coalesce(array_agg(distinct s ->> 'unitId'), '{}'),
           coalesce(array_agg(distinct s ->> 'sectorId'), '{}')
      into v_unit_ids, v_sector_ids
      from jsonb_array_elements(coalesce(v_p.authorized_sectors, '[]'::jsonb)) as s;

    for v_row in
      select * from public.erp_partitions ep
       where ep.scope = 'GLOBAL' or ep.scope = any (v_unit_ids)
       order by ep.scope, ep.kind, ep.period
    loop
      if v_row.scope = 'GLOBAL' and v_row.kind = 'structure' then
        scope := v_row.scope; kind := v_row.kind; period := v_row.period;
        revision := v_row.revision; updated_at := v_row.updated_at;
        data := jsonb_build_object(
          'version', coalesce(v_row.data -> 'version', '"9.0.0-ERP"'::jsonb),
          'companies', coalesce(v_row.data -> 'companies', '[]'::jsonb),
          'units', coalesce((select jsonb_agg(u) from jsonb_array_elements(coalesce(v_row.data -> 'units', '[]'::jsonb)) u where (u ->> 'id') = any (v_unit_ids)), '[]'::jsonb),
          'sectors', coalesce((select jsonb_agg(sc) from jsonb_array_elements(coalesce(v_row.data -> 'sectors', '[]'::jsonb)) sc where (sc ->> 'id') = any (v_sector_ids)), '[]'::jsonb),
          'functionalCategories', coalesce(v_row.data -> 'functionalCategories', '[]'::jsonb),
          'roles', coalesce(v_row.data -> 'roles', '[]'::jsonb),
          'deletedEntityIds', coalesce(v_row.data -> 'deletedEntityIds', '[]'::jsonb)
        );
        return next;

      elsif v_row.scope = 'GLOBAL' and v_row.kind = 'rules' then
        scope := v_row.scope; kind := v_row.kind; period := v_row.period;
        revision := v_row.revision; updated_at := v_row.updated_at; data := v_row.data;
        return next;

      else
        select coalesce(array_agg(distinct s ->> 'sectorId'), '{}')
          into v_sector_ids
          from jsonb_array_elements(coalesce(v_p.authorized_sectors, '[]'::jsonb)) s
         where s ->> 'unitId' = v_row.scope;

        select coalesce(array_agg(distinct al ->> 'employeeId'), '{}')
          into v_emp_ids
          from public.erp_partitions ep_emp,
               lateral jsonb_array_elements(coalesce(ep_emp.data -> 'allocations', '[]'::jsonb)) al
         where ep_emp.scope = v_row.scope
           and ep_emp.kind = 'employees'
           and (al ->> 'unitId' = v_row.scope or coalesce(al ->> 'unitId', '') = '')
           and (al ->> 'sectorId') = any (v_sector_ids);

        if v_row.kind = 'positions' then
          select coalesce(jsonb_agg(pos), '[]'::jsonb)
            into v_positions
            from jsonb_array_elements(coalesce(v_row.data -> 'workPositions', '[]'::jsonb)) pos
           where (pos ->> 'sectorId') = any (v_sector_ids)
             and (
               pos ->> 'unitId' = v_row.scope
               or (
                 coalesce((pos ->> 'isSharedRateio')::boolean, false)
                 and (
                   jsonb_typeof(pos -> 'authorizedUnitIds') is distinct from 'array'
                   or jsonb_array_length(pos -> 'authorizedUnitIds') = 0
                   or exists (
                     select 1 from jsonb_array_elements_text(pos -> 'authorizedUnitIds') au where au = v_row.scope
                   )
                 )
               )
             );
          select coalesce(jsonb_agg(us), '[]'::jsonb)
            into v_unit_sectors
            from jsonb_array_elements(coalesce(v_row.data -> 'unitSectors', '[]'::jsonb)) us
           where (us ->> 'sectorId') = any (v_sector_ids);
          scope := v_row.scope; kind := v_row.kind; period := v_row.period;
          revision := v_row.revision; updated_at := v_row.updated_at;
          data := jsonb_build_object('workPositions', v_positions, 'unitSectors', v_unit_sectors);
          return next;

        elsif v_row.kind = 'employees' then
          select coalesce(jsonb_agg(emp), '[]'::jsonb)
            into v_emps
            from jsonb_array_elements(coalesce(v_row.data -> 'employees', '[]'::jsonb)) emp
           where (emp ->> 'id') = any (v_emp_ids);
          select coalesce(jsonb_agg(al), '[]'::jsonb)
            into v_allocs
            from jsonb_array_elements(coalesce(v_row.data -> 'allocations', '[]'::jsonb)) al
           where (al ->> 'employeeId') = any (v_emp_ids)
             and (al ->> 'sectorId') = any (v_sector_ids);
          scope := v_row.scope; kind := v_row.kind; period := v_row.period;
          revision := v_row.revision; updated_at := v_row.updated_at;
          data := jsonb_build_object('employees', v_emps, 'allocations', v_allocs);
          return next;

        elsif v_row.kind = 'availability' then
          select coalesce(jsonb_agg(av), '[]'::jsonb)
            into v_avail
            from jsonb_array_elements(coalesce(v_row.data -> 'unavailabilityEvents', '[]'::jsonb)) av
           where (av ->> 'employeeId') = any (v_emp_ids);
          scope := v_row.scope; kind := v_row.kind; period := v_row.period;
          revision := v_row.revision; updated_at := v_row.updated_at;
          data := jsonb_build_object('unavailabilityEvents', v_avail);
          return next;

        elsif v_row.kind = 'rule_assignments' then
          select coalesce(jsonb_agg(ra), '[]'::jsonb)
            into v_ra
            from jsonb_array_elements(coalesce(v_row.data -> 'ruleAssignments', '[]'::jsonb)) ra
           where (ra ->> 'employeeId') = any (v_emp_ids);
          scope := v_row.scope; kind := v_row.kind; period := v_row.period;
          revision := v_row.revision; updated_at := v_row.updated_at;
          data := jsonb_build_object('ruleAssignments', v_ra);
          return next;

        elsif v_row.kind = 'calendar' then
          scope := v_row.scope; kind := v_row.kind; period := v_row.period;
          revision := v_row.revision; updated_at := v_row.updated_at; data := v_row.data;
          return next;

        elsif v_row.kind = 'schedule' then
          select coalesce(jsonb_agg(en), '[]'::jsonb)
            into v_entries
            from jsonb_array_elements(coalesce(v_row.data -> 'entries', '[]'::jsonb)) en
           where (en ->> 'employeeId') = any (v_emp_ids);
          select coalesce(jsonb_agg(cs), '[]'::jsonb)
            into v_cycles
            from jsonb_array_elements(coalesce(v_row.data -> 'cycleStates', '[]'::jsonb)) cs
           where (cs ->> 'employeeId') = any (v_emp_ids);
          scope := v_row.scope; kind := v_row.kind; period := v_row.period;
          revision := v_row.revision; updated_at := v_row.updated_at;
          data := jsonb_build_object(
            'monthlySchedule', v_row.data -> 'monthlySchedule',
            'entries', v_entries,
            'cycleStates', v_cycles
          );
          return next;
        end if;
      end if;
    end loop;
    return;
  end if;

  if v_p.scope_type = 'SELF' then
    if nullif(btrim(coalesce(v_p.linked_employee_id, '')), '') is null then
      return;
    end if;

    select coalesce(array_agg(distinct ep.scope), '{}')
      into v_unit_ids
      from public.erp_partitions ep
     where ep.kind = 'employees'
       and exists (
         select 1 from jsonb_array_elements(coalesce(ep.data -> 'employees', '[]'::jsonb)) e
          where e ->> 'id' = v_p.linked_employee_id
       );

    select coalesce(array_agg(distinct al ->> 'sectorId'), '{}'),
           coalesce(array_agg(distinct al ->> 'workPositionId'), '{}')
      into v_sector_ids, v_pos_ids
      from public.erp_partitions ep,
           lateral jsonb_array_elements(coalesce(ep.data -> 'allocations', '[]'::jsonb)) al
     where ep.scope = any (v_unit_ids)
       and ep.kind = 'employees'
       and al ->> 'employeeId' = v_p.linked_employee_id;

    for v_row in
      select * from public.erp_partitions ep
       where ep.scope = 'GLOBAL' or ep.scope = any (v_unit_ids)
       order by ep.scope, ep.kind, ep.period
    loop
      if v_row.scope = 'GLOBAL' and v_row.kind = 'structure' then
        scope := v_row.scope; kind := v_row.kind; period := v_row.period;
        revision := v_row.revision; updated_at := v_row.updated_at;
        data := jsonb_build_object(
          'version', coalesce(v_row.data -> 'version', '"9.0.0-ERP"'::jsonb),
          'companies', coalesce(v_row.data -> 'companies', '[]'::jsonb),
          'units', coalesce((select jsonb_agg(u) from jsonb_array_elements(coalesce(v_row.data -> 'units', '[]'::jsonb)) u where (u ->> 'id') = any (v_unit_ids)), '[]'::jsonb),
          'sectors', coalesce((select jsonb_agg(sc) from jsonb_array_elements(coalesce(v_row.data -> 'sectors', '[]'::jsonb)) sc where (sc ->> 'id') = any (v_sector_ids)), '[]'::jsonb),
          'functionalCategories', coalesce(v_row.data -> 'functionalCategories', '[]'::jsonb),
          'roles', coalesce(v_row.data -> 'roles', '[]'::jsonb),
          'deletedEntityIds', '[]'::jsonb
        );
        return next;

      elsif v_row.scope = 'GLOBAL' and v_row.kind = 'rules' then
        scope := v_row.scope; kind := v_row.kind; period := v_row.period;
        revision := v_row.revision; updated_at := v_row.updated_at; data := v_row.data;
        return next;

      elsif v_row.kind = 'positions' then
        select coalesce(jsonb_agg(pos), '[]'::jsonb)
          into v_positions
          from jsonb_array_elements(coalesce(v_row.data -> 'workPositions', '[]'::jsonb)) pos
         where (pos ->> 'id') = any (v_pos_ids);
        scope := v_row.scope; kind := v_row.kind; period := v_row.period;
        revision := v_row.revision; updated_at := v_row.updated_at;
        data := jsonb_build_object('workPositions', v_positions, 'unitSectors', '[]'::jsonb);
        return next;

      elsif v_row.kind = 'employees' then
        select coalesce(jsonb_agg(emp), '[]'::jsonb)
          into v_emps
          from jsonb_array_elements(coalesce(v_row.data -> 'employees', '[]'::jsonb)) emp
         where (emp ->> 'id') = v_p.linked_employee_id;
        select coalesce(jsonb_agg(al), '[]'::jsonb)
          into v_allocs
          from jsonb_array_elements(coalesce(v_row.data -> 'allocations', '[]'::jsonb)) al
         where (al ->> 'employeeId') = v_p.linked_employee_id;
        scope := v_row.scope; kind := v_row.kind; period := v_row.period;
        revision := v_row.revision; updated_at := v_row.updated_at;
        data := jsonb_build_object('employees', v_emps, 'allocations', v_allocs);
        return next;

      elsif v_row.kind = 'availability' then
        select coalesce(jsonb_agg(av), '[]'::jsonb)
          into v_avail
          from jsonb_array_elements(coalesce(v_row.data -> 'unavailabilityEvents', '[]'::jsonb)) av
         where (av ->> 'employeeId') = v_p.linked_employee_id;
        scope := v_row.scope; kind := v_row.kind; period := v_row.period;
        revision := v_row.revision; updated_at := v_row.updated_at;
        data := jsonb_build_object('unavailabilityEvents', v_avail);
        return next;

      elsif v_row.kind = 'rule_assignments' then
        select coalesce(jsonb_agg(ra), '[]'::jsonb)
          into v_ra
          from jsonb_array_elements(coalesce(v_row.data -> 'ruleAssignments', '[]'::jsonb)) ra
         where (ra ->> 'employeeId') = v_p.linked_employee_id;
        scope := v_row.scope; kind := v_row.kind; period := v_row.period;
        revision := v_row.revision; updated_at := v_row.updated_at;
        data := jsonb_build_object('ruleAssignments', v_ra);
        return next;

      elsif v_row.kind = 'calendar' then
        scope := v_row.scope; kind := v_row.kind; period := v_row.period;
        revision := v_row.revision; updated_at := v_row.updated_at; data := v_row.data;
        return next;

      elsif v_row.kind = 'schedule' then
        -- EMPLOYEE visualiza a escala PUBLISHED vigente OU o último snapshot PUBLISHED preservado durante reabertura
        v_pub_snap := null;
        if coalesce(v_row.data -> 'monthlySchedule' ->> 'status', '') = 'PUBLISHED' then
          v_pub_snap := v_row.data;
        else
          select sv.snapshot_data into v_pub_snap
            from public.erp_schedule_versions sv
           where sv.unit_id = v_row.scope
             and sv.year_month = v_row.period
             and sv.status = 'PUBLISHED'
           order by sv.version_number desc
           limit 1;
        end if;

        if v_pub_snap is not null then
          v_ms := v_pub_snap -> 'monthlySchedule';
          select coalesce(jsonb_agg(en), '[]'::jsonb)
            into v_entries
            from jsonb_array_elements(coalesce(v_pub_snap -> 'entries', '[]'::jsonb)) en
           where (en ->> 'employeeId') = v_p.linked_employee_id;
          select coalesce(jsonb_agg(cs), '[]'::jsonb)
            into v_cycles
            from jsonb_array_elements(coalesce(v_pub_snap -> 'cycleStates', '[]'::jsonb)) cs
           where (cs ->> 'employeeId') = v_p.linked_employee_id;
          scope := v_row.scope; kind := v_row.kind; period := v_row.period;
          revision := v_row.revision; updated_at := v_row.updated_at;
          data := jsonb_build_object(
            'monthlySchedule', v_ms,
            'entries', v_entries,
            'cycleStates', v_cycles
          );
          return next;
        end if;
      end if;
    end loop;
  end if;
end;
$$;

-- -----------------------------------------------------------------------------
-- 6. ATUALIZA `erp_save_batch` COM CICLO DE VIDA ESTRITO, HASH DE VALIDAÇÃO E VERSIONAMENTO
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
  -- Variáveis da Fase 4 (governança, hash validado e versionamento)
  v_old_ver integer;
  v_new_ver integer;
  v_reopen_reason text;
  v_old_hist_len integer;
  v_new_hist_len integer;
  v_cur_hash text;
  v_new_hash text;
  v_val_hash text;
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

  -- PASSO 1: validar tudo em ordem determinística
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
      end if;
    end if;

    if v_kind = 'availability' then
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
                                      v_ev_id, v_scope, 'Evento anterior à admissão bloqueado pelo servidor.', 'DENIED');
          return jsonb_build_object('ok', false, 'error', 'BEFORE_HIRE_DATE', 'employeeId', v_ev_emp_id, 'hireDate', v_emp_hire);
        end if;
        if v_emp_term is not null and v_ev_type <> 'NOTICE_PERIOD' and v_ev_end > v_emp_term then
          perform private.write_audit('DISPONIBILIDADE_FERIAS', 'FERIAS_POS_DESLIGAMENTO_NEGADA', 'UNAVAILABILITY_EVENT',
                                      v_ev_id, v_scope, 'Evento posterior ao desligamento bloqueado pelo servidor.', 'DENIED');
          return jsonb_build_object('ok', false, 'error', 'AFTER_TERMINATION_DATE', 'employeeId', v_ev_emp_id, 'terminationDate', v_emp_term);
        end if;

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

      for v_old_ev in
        select oe
          from jsonb_array_elements(coalesce(v_cur.data -> 'unavailabilityEvents', '[]'::jsonb)) oe
         where not exists (
           select 1 from jsonb_array_elements(coalesce(v_data -> 'unavailabilityEvents', '[]'::jsonb)) ne where ne = oe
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

    -- AUD-08: Regras estritas de governança, transição e hash validado em `schedule`
    if v_kind = 'schedule' then
      if v_role not in ('MASTER', 'HR_DIRECTOR', 'HR') then
        perform private.write_audit('ESCALA_MENSAL', 'ESCRITA_ESCALA_PERFIL_BLOQUEADO', 'MONTHLY_SCHEDULE',
                                    v_scope || '_' || v_period, v_scope,
                                    'Alteração de escala bloqueada: atribuição exclusiva do RH / Diretoria de RH.', 'DENIED');
        return jsonb_build_object('ok', false, 'error', 'FORBIDDEN', 'scope', v_scope, 'kind', v_kind);
      end if;

      v_new_status := v_data -> 'monthlySchedule' ->> 'status';
      v_old_status := case when v_cur.scope is null then null else v_cur.data -> 'monthlySchedule' ->> 'status' end;

      -- 1) Escala atualmente PUBLISHED: somente reabertura autorizada com justificativa e versionamento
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
                                        'Reabertura negada: exige permissão REOPEN_SCHEDULE ou delegação ativa da Diretoria de RH.', 'DENIED');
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

      -- 2) Transição PARA PUBLISHED: exige PUBLISH_SCHEDULE + validação prévia + correspondência exata do hash validado
      if v_new_status = 'PUBLISHED' and v_new_status is distinct from v_old_status then
        if not private.can_publish_schedule() then
          perform private.write_audit('ESCALA_MENSAL', 'PUBLICACAO_NEGADA', 'MONTHLY_SCHEDULE',
                                      v_scope || '_' || v_period, v_scope,
                                      'Publicação negada: exige permissão PUBLISH_SCHEDULE (Diretoria de RH / MASTER).', 'DENIED');
          return jsonb_build_object('ok', false, 'error', 'FORBIDDEN', 'scope', v_scope, 'kind', v_kind);
        end if;

        if coalesce(v_old_status, 'DRAFT') <> 'VALIDATED' then
          perform private.write_audit('ESCALA_MENSAL', 'PUBLICACAO_SEM_VALIDACAO_NEGADA', 'MONTHLY_SCHEDULE',
                                      v_scope || '_' || v_period, v_scope,
                                      'Publicação negada: a escala deve estar VALIDADA antes de ser publicada.', 'DENIED');
          return jsonb_build_object('ok', false, 'error', 'VALIDATION_REQUIRED_BEFORE_PUBLISH', 'scope', v_scope, 'period', v_period);
        end if;

        v_val_hash := coalesce(v_cur.data -> 'monthlySchedule' ->> 'validatedEntriesHash', '');
        v_cur_hash := md5(coalesce(v_cur.data -> 'entries', '[]'::jsonb)::text);
        v_new_hash := md5(coalesce(v_data -> 'entries', '[]'::jsonb)::text);
        -- Permite apenas mudança de origin AUTO_GENERATED -> PUBLISHED; se conteúdo operacional divergente da validação, bloqueia
        if v_val_hash <> '' and v_val_hash <> v_cur_hash then
          return jsonb_build_object('ok', false, 'error', 'VALIDATION_HASH_MISMATCH', 'scope', v_scope, 'period', v_period);
        end if;
        if (
          select coalesce(jsonb_agg(jsonb_build_object('e', x ->> 'employeeId', 'd', x ->> 'workDate', 's', x ->> 'status', 'l', x ->> 'lunchSlot') order by x ->> 'employeeId', x ->> 'workDate'), '[]'::jsonb)
            from jsonb_array_elements(coalesce(v_cur.data -> 'entries', '[]'::jsonb)) x
        ) is distinct from (
          select coalesce(jsonb_agg(jsonb_build_object('e', x ->> 'employeeId', 'd', x ->> 'workDate', 's', x ->> 'status', 'l', x ->> 'lunchSlot') order by x ->> 'employeeId', x ->> 'workDate'), '[]'::jsonb)
            from jsonb_array_elements(coalesce(v_data -> 'entries', '[]'::jsonb)) x
        ) then
          perform private.write_audit('ESCALA_MENSAL', 'PUBLICACAO_DIVERGENTE_VALIDACAO_NEGADA', 'MONTHLY_SCHEDULE',
                                      v_scope || '_' || v_period, v_scope,
                                      'Publicação negada: os lançamentos enviados divergem da versão validada.', 'DENIED');
          return jsonb_build_object('ok', false, 'error', 'VALIDATION_HASH_MISMATCH', 'scope', v_scope, 'period', v_period);
        end if;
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
      v_old_status := case when v_cur.scope is null then null else v_cur.data -> 'monthlySchedule' ->> 'status' end;
      v_new_status := v_data -> 'monthlySchedule' ->> 'status';

      if v_cur.scope is not null
         and v_old_status = 'VALIDATED'
         and v_new_status = 'VALIDATED'
         and (v_data -> 'entries') is distinct from (v_cur.data -> 'entries') then
        v_data := jsonb_set(v_data, '{monthlySchedule,status}', '"DRAFT"'::jsonb, true);
        v_new_status := 'DRAFT';
      end if;

      -- Ao validar, grava hash criptográfico dos lançamentos efetivamente validados
      if v_new_status = 'VALIDATED' then
        v_data := jsonb_set(
          v_data,
          '{monthlySchedule,validatedEntriesHash}',
          to_jsonb(md5(coalesce(v_data -> 'entries', '[]'::jsonb)::text)),
          true
        );
      end if;

      -- Ao reabrir PUBLISHED -> DRAFT, preserva snapshot da versão oficial em erp_schedule_versions
      if v_cur.scope is not null and v_old_status = 'PUBLISHED' and v_new_status = 'DRAFT' then
        v_old_ver := coalesce((v_cur.data -> 'monthlySchedule' ->> 'versionNumber')::integer, 1);
        insert into public.erp_schedule_versions (
          unit_id, year_month, version_number, status, entries_hash, snapshot_data,
          published_by, published_at, reopened_by, reopened_at, reopen_reason
        ) values (
          v_scope, v_period, v_old_ver, 'PUBLISHED',
          md5(coalesce(v_cur.data -> 'entries', '[]'::jsonb)::text),
          v_cur.data, v_cur.updated_by, coalesce(v_cur.updated_at, now()),
          auth.uid(), now(), btrim(coalesce(v_data -> 'monthlySchedule' ->> 'reopenReason', ''))
        )
        on conflict (unit_id, year_month, version_number) do update
           set reopened_by = excluded.reopened_by,
               reopened_at = excluded.reopened_at,
               reopen_reason = excluded.reopen_reason;
      end if;

      -- Ao publicar, marca versões anteriores como SUPERSEDED e grava novo snapshot oficial imutável
      if v_new_status = 'PUBLISHED' and v_old_status is distinct from 'PUBLISHED' then
        v_new_ver := coalesce((v_data -> 'monthlySchedule' ->> 'versionNumber')::integer, 1);
        update public.erp_schedule_versions
           set status = 'SUPERSEDED'
         where unit_id = v_scope and year_month = v_period and status = 'PUBLISHED' and version_number <> v_new_ver;

        insert into public.erp_schedule_versions (
          unit_id, year_month, version_number, status, entries_hash, snapshot_data,
          published_by, published_at
        ) values (
          v_scope, v_period, v_new_ver, 'PUBLISHED',
          md5(coalesce(v_data -> 'entries', '[]'::jsonb)::text),
          v_data, auth.uid(), now()
        )
        on conflict (unit_id, year_month, version_number) do nothing;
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

  for v_slot in select value from jsonb_array_elements(v_pending_alerts) as t(value) loop
    insert into public.erp_schedule_revision_alerts (
      unit_id, year_month, employee_id, event_id, event_type, start_date, end_date, status, created_by
    ) values (
      v_slot ->> 'unit_id', v_slot ->> 'year_month', v_slot ->> 'employee_id',
      v_slot ->> 'event_id', v_slot ->> 'event_type',
      (v_slot ->> 'start_date')::date, (v_slot ->> 'end_date')::date, 'PENDING', auth.uid()
    );
    perform private.notify_hr_revision_alert(
      v_slot ->> 'unit_id', v_slot ->> 'year_month', v_slot ->> 'employee_id',
      v_slot ->> 'event_type', (v_slot ->> 'start_date')::date, (v_slot ->> 'end_date')::date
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
        'SUCCESS', null, w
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

-- -----------------------------------------------------------------------------
-- 7. PROTEÇÃO DE `erp_restore_backup`: PRESERVA VERSÕES OFICIAIS E AUDITA IMPACTO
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
    md5(coalesce(ep.data -> 'entries', '[]'::jsonb)::text),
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

  perform private.write_audit(
    'BACKUP', 'RESTAURAR_BACKUP', 'ERP_BACKUP', p_id::text, null,
    'Backup restaurado: ' || v_b.label || '. Ponto de retorno: ' || v_pre::text ||
    '. Versões oficiais preservadas em erp_schedule_versions.',
    'SUCCESS',
    jsonb_build_object('publishedSchedulesPreserved', v_pub_affected),
    jsonb_build_object('pre_restore_backup', v_pre)
  );
  return jsonb_build_object('ok', true, 'pre_restore_backup', v_pre, 'publishedSchedulesPreserved', v_pub_affected);
end;
$$;

-- Grants das novas RPCs
revoke execute on function
  public.erp_set_hr_reopen_delegation(boolean, uuid, text),
  public.erp_create_reopen_request(text, text, text),
  public.erp_list_reopen_requests(jsonb),
  public.erp_review_reopen_request(uuid, boolean, text)
  from public, anon;

grant execute on function
  public.erp_set_hr_reopen_delegation(boolean, uuid, text),
  public.erp_create_reopen_request(text, text, text),
  public.erp_list_reopen_requests(jsonb),
  public.erp_review_reopen_request(uuid, boolean, text)
  to authenticated;

notify pgrst, 'reload schema';
