-- =============================================================================
-- MIGRATION 20261208000200 — SUGESTÕES DE TROCA DE FOLGAS E CENTRAL DE NOTIFICAÇÕES
--
-- Escopo: ADITIVA E IDEMPOTENTE.
--   1. Configuração persistente `allow_swap_suggestions` em `public.erp_settings`,
--      DESABILITADA por padrão (`{"enabled": false}`) e alterável EXCLUSIVAMENTE
--      pela Diretoria de RH (`HR_DIRECTOR` + `TOGGLE_SWAP_SUGGESTIONS`).
--   2. Tabela `public.erp_swap_requests` com ciclo completo e RLS estrito.
--   3. Tabela `public.erp_notifications` com leitura separada de status e
--      unicidade por `(recipient_id, swap_request_id, event_type)`.
--   4. RPCs transacionais de criação, análise, recusa, aprovação atômica (com
--      detecção de concorrência, versão desatualizada e conflitos) e encerramento
--      automático ao publicar oficialmente uma escala em `erp_save_batch`.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. CONFIGURAÇÃO ADMINISTRATIVA PERSISTENTE: "Permitir sugestões de troca de folgas"
-- -----------------------------------------------------------------------------
alter table public.erp_settings drop constraint if exists erp_settings_key_check;
alter table public.erp_settings
  add constraint erp_settings_key_check
  check (key in ('maintenance_mode', 'allow_swap_suggestions'));

insert into public.erp_settings (key, value)
values ('allow_swap_suggestions', '{"enabled": false}'::jsonb)
on conflict (key) do nothing;

create or replace function private.setting_swap_suggestions_enabled()
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((select (value ->> 'enabled')::boolean from public.erp_settings where key = 'allow_swap_suggestions'), false);
$$;

create or replace function public.erp_set_setting(p_key text, p_value jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_old jsonb;
  v_role text;
begin
  if not private.is_active_user() then
    return jsonb_build_object('ok', false, 'error', 'UNAUTHENTICATED');
  end if;
  v_role := private.current_role_code();

  if p_key = 'maintenance_mode' then
    if not private.has_permission('MANAGE_SYSTEM_SETTINGS') then
      perform private.write_audit('SEGURANCA', 'CONFIGURACAO_NEGADA', 'APP_SETTING', p_key, null,
                                  'Alteração de modo de manutenção negada.', 'DENIED');
      return jsonb_build_object('ok', false, 'error', 'FORBIDDEN');
    end if;
    if jsonb_typeof(p_value -> 'enabled') is distinct from 'boolean' then
      return jsonb_build_object('ok', false, 'error', 'INVALID_PAYLOAD');
    end if;
    p_value := jsonb_build_object('enabled', (p_value ->> 'enabled')::boolean,
                                  'message', left(coalesce(p_value ->> 'message', ''), 300));
  elsif p_key = 'allow_swap_suggestions' then
    -- Exclusividade absoluta da Diretoria de RH (HR_DIRECTOR)
    if v_role <> 'HR_DIRECTOR' or not private.has_permission('TOGGLE_SWAP_SUGGESTIONS') then
      perform private.write_audit('SEGURANCA', 'CONFIGURACAO_SUGESTOES_NEGADA', 'APP_SETTING', p_key, null,
                                  'Tentativa não autorizada de alterar "Permitir sugestões de troca de folgas".', 'DENIED');
      return jsonb_build_object('ok', false, 'error', 'FORBIDDEN');
    end if;
    if jsonb_typeof(p_value -> 'enabled') is distinct from 'boolean' then
      return jsonb_build_object('ok', false, 'error', 'INVALID_PAYLOAD');
    end if;
    p_value := jsonb_build_object('enabled', (p_value ->> 'enabled')::boolean);
  else
    return jsonb_build_object('ok', false, 'error', 'UNKNOWN_SETTING');
  end if;

  select value into v_old from public.erp_settings where key = p_key;
  update public.erp_settings set value = p_value, updated_by = auth.uid(), updated_at = now() where key = p_key;
  perform private.write_audit('CONFIGURACOES', 'ALTERAR_CONFIGURACAO', 'APP_SETTING', p_key, null,
                              'Configuração alterada: ' || p_key || ' -> ' || p_value::text, 'SUCCESS', v_old, p_value);
  return jsonb_build_object('ok', true, 'value', p_value);
end;
$$;

-- -----------------------------------------------------------------------------
-- 2. TABELAS DE SOLICITAÇÕES DE TROCA E NOTIFICAÇÕES
-- -----------------------------------------------------------------------------
create table if not exists public.erp_swap_requests (
  id                       uuid primary key default gen_random_uuid(),
  requester_id             uuid not null references public.erp_profiles(id) on delete restrict,
  requester_name           text not null,
  requester_email          text not null,
  requester_role           text not null,
  unit_id                  text not null,
  year_month               text not null check (year_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  schedule_id              text not null,
  schedule_version         integer not null default 1,
  schedule_revision        bigint not null default 1,
  target_employee_id       text not null,
  target_employee_name     text not null,
  target_sector_id         text not null,
  target_sector_name       text not null,
  target_rest_date         date not null,
  candidate_employee_id    text not null,
  candidate_employee_name  text not null,
  candidate_sector_id      text not null,
  candidate_sector_name    text not null,
  candidate_rest_date      date not null,
  involved_sectors         jsonb not null default '[]'::jsonb,
  reason                   text not null,
  preview_snapshot         jsonb not null default '{}'::jsonb,
  status                   text not null default 'PENDING'
                             check (status in ('PENDING','IN_REVIEW','APPROVED','REJECTED','CLOSED_NO_CHANGE')),
  reviewed_by              uuid references public.erp_profiles(id) on delete set null,
  reviewed_by_name         text,
  reviewed_by_role         text,
  decision_notes           text,
  decided_at               timestamptz,
  closed_reason            text,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now()
);

create index if not exists erp_swap_requests_status_idx on public.erp_swap_requests (status, created_at desc);
create index if not exists erp_swap_requests_unit_ym_idx on public.erp_swap_requests (unit_id, year_month, status);
create index if not exists erp_swap_requests_requester_idx on public.erp_swap_requests (requester_id, created_at desc);

create table if not exists public.erp_notifications (
  id              uuid primary key default gen_random_uuid(),
  recipient_id    uuid not null references public.erp_profiles(id) on delete cascade,
  swap_request_id uuid references public.erp_swap_requests(id) on delete cascade,
  event_type      text not null,
  title           text not null,
  body            text not null,
  unit_id         text,
  year_month      text,
  is_read         boolean not null default false,
  read_at         timestamptz,
  created_at      timestamptz not null default now(),
  constraint erp_notifications_unique_event unique (recipient_id, swap_request_id, event_type)
);

create index if not exists erp_notifications_recipient_idx
  on public.erp_notifications (recipient_id, is_read, created_at desc);

alter table public.erp_swap_requests enable row level security;
alter table public.erp_notifications enable row level security;

revoke all on public.erp_swap_requests, public.erp_notifications from public, anon, authenticated;
grant select on public.erp_swap_requests, public.erp_notifications to authenticated;
grant all on public.erp_swap_requests, public.erp_notifications to service_role;

drop policy if exists swap_requests_read on public.erp_swap_requests;
create policy swap_requests_read on public.erp_swap_requests
  for select to authenticated
  using (
    private.is_active_user()
    and (
      (private.has_permission('REVIEW_SCHEDULE_SWAPS') and private.can_access_unit(unit_id))
      or (
        private.has_permission('SUGGEST_SCHEDULE_SWAP')
        and requester_id = auth.uid()
        and private.can_access_unit(unit_id)
      )
    )
  );

drop policy if exists notifications_read_own on public.erp_notifications;
create policy notifications_read_own on public.erp_notifications
  for select to authenticated
  using (private.is_active_user() and recipient_id = auth.uid());

-- -----------------------------------------------------------------------------
-- 3. FUNÇÕES AUXILIARES DE ESCOPO E NOTIFICAÇÃO
-- -----------------------------------------------------------------------------
create or replace function private.get_employee_sector_in_unit(
  p_unit_id text,
  p_employee_id text,
  p_ref_date date
)
returns text language plpgsql stable security definer set search_path = '' as $$
declare
  v_sector_id text;
begin
  select al ->> 'sectorId' into v_sector_id
    from public.erp_partitions ep,
         lateral jsonb_array_elements(coalesce(ep.data -> 'allocations', '[]'::jsonb)) al
   where ep.scope = p_unit_id
     and ep.kind = 'employees'
     and al ->> 'employeeId' = p_employee_id
     and (al ->> 'unitId' = p_unit_id or coalesce(al ->> 'unitId', '') = '')
     and coalesce(al ->> 'startDate', '1900-01-01')::date <= p_ref_date
     and (nullif(al ->> 'endDate', '') is null or (al ->> 'endDate')::date >= p_ref_date)
   order by coalesce(al ->> 'startDate', '1900-01-01') desc
   limit 1;

  if v_sector_id is null then
    select al ->> 'sectorId' into v_sector_id
      from public.erp_partitions ep,
           lateral jsonb_array_elements(coalesce(ep.data -> 'allocations', '[]'::jsonb)) al
     where ep.scope = p_unit_id
       and ep.kind = 'employees'
       and al ->> 'employeeId' = p_employee_id
     order by coalesce(al ->> 'startDate', '1900-01-01') desc
     limit 1;
  end if;

  return v_sector_id;
end;
$$;

create or replace function private.notify_hr_swap_request(
  p_req public.erp_swap_requests,
  p_event_type text,
  p_title text,
  p_body text
)
returns void language plpgsql security definer set search_path = '' as $$
begin
  insert into public.erp_notifications (
    recipient_id, swap_request_id, event_type, title, body, unit_id, year_month
  )
  select p.id, p_req.id, p_event_type, left(p_title, 200), left(p_body, 500), p_req.unit_id, p_req.year_month
    from public.erp_profiles p
   where p.status = 'ACTIVE'
     and p.role in ('HR', 'HR_DIRECTOR')
     and (p.scope_type = 'GLOBAL' or p_req.unit_id = any (p.authorized_units))
  on conflict (recipient_id, swap_request_id, event_type) do nothing;
end;
$$;

create or replace function private.notify_requester_swap_update(
  p_req public.erp_swap_requests,
  p_event_type text,
  p_title text,
  p_body text
)
returns void language plpgsql security definer set search_path = '' as $$
begin
  insert into public.erp_notifications (
    recipient_id, swap_request_id, event_type, title, body, unit_id, year_month
  )
  values (
    p_req.requester_id, p_req.id, p_event_type, left(p_title, 200), left(p_body, 500), p_req.unit_id, p_req.year_month
  )
  on conflict (recipient_id, swap_request_id, event_type) do nothing;
end;
$$;

-- -----------------------------------------------------------------------------
-- 4. RPCs TRANSACIONAIS DE SUGESTÕES DE TROCA DE FOLGAS
-- -----------------------------------------------------------------------------
create or replace function public.erp_create_swap_request(p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_actor public.erp_profiles;
  v_unit_id text;
  v_ym text;
  v_target_emp_id text;
  v_target_emp_name text;
  v_target_date_str text;
  v_target_date date;
  v_cand_emp_id text;
  v_cand_emp_name text;
  v_cand_date_str text;
  v_cand_date date;
  v_reason text;
  v_target_sector_id text;
  v_cand_sector_id text;
  v_target_sector_name text;
  v_cand_sector_name text;
  v_sched public.erp_partitions;
  v_ms jsonb;
  v_sched_status text;
  v_sched_id text;
  v_sched_version integer;
  v_a_target_status text;
  v_a_cand_status text;
  v_b_target_status text;
  v_b_cand_status text;
  v_req public.erp_swap_requests;
  v_involved jsonb;
begin
  if not private.is_active_user() then
    return jsonb_build_object('ok', false, 'error', 'UNAUTHENTICATED');
  end if;

  select * into v_actor from public.erp_profiles where id = auth.uid();
  if v_actor.id is null then
    return jsonb_build_object('ok', false, 'error', 'UNAUTHENTICATED');
  end if;

  if private.setting_maintenance() then
    return jsonb_build_object('ok', false, 'error', 'MAINTENANCE_MODE');
  end if;

  if v_actor.role not in ('MANAGER', 'SECTOR_LEADER') or not private.has_permission('SUGGEST_SCHEDULE_SWAP') then
    perform private.write_audit('SEGURANCA', 'SOLICITACAO_TROCA_NEGADA', 'SWAP_REQUEST', null, null,
                                'Perfil sem permissão para sugerir troca de folgas.', 'DENIED');
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN');
  end if;

  if not private.setting_swap_suggestions_enabled() then
    perform private.write_audit('ESCALA_MENSAL', 'SOLICITACAO_TROCA_DESABILITADA', 'SWAP_REQUEST', null, null,
                                'Tentativa de criar solicitação com funcionalidade desabilitada pela Diretoria de RH.', 'DENIED');
    return jsonb_build_object('ok', false, 'error', 'FEATURE_DISABLED');
  end if;

  if jsonb_typeof(p_payload) is distinct from 'object' then
    return jsonb_build_object('ok', false, 'error', 'INVALID_PAYLOAD');
  end if;

  v_unit_id := btrim(coalesce(p_payload ->> 'unitId', ''));
  v_ym := btrim(coalesce(p_payload ->> 'yearMonth', ''));
  v_target_emp_id := btrim(coalesce(p_payload ->> 'targetEmployeeId', ''));
  v_target_date_str := btrim(coalesce(p_payload ->> 'targetRestDate', ''));
  v_cand_emp_id := btrim(coalesce(p_payload ->> 'candidateEmployeeId', ''));
  v_cand_date_str := btrim(coalesce(p_payload ->> 'candidateRestDate', ''));
  v_reason := btrim(coalesce(p_payload ->> 'reason', ''));

  if v_unit_id = '' or v_ym !~ '^[0-9]{4}-(0[1-9]|1[0-2])$'
     or v_target_emp_id = '' or v_cand_emp_id = ''
     or v_target_emp_id = v_cand_emp_id
     or v_target_date_str !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
     or v_cand_date_str !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
     or v_target_date_str = v_cand_date_str
     or left(v_target_date_str, 7) <> v_ym
     or left(v_cand_date_str, 7) <> v_ym then
    return jsonb_build_object('ok', false, 'error', 'INVALID_PAYLOAD');
  end if;

  if length(v_reason) < 10 then
    return jsonb_build_object('ok', false, 'error', 'REASON_REQUIRED');
  end if;

  if not private.can_access_unit(v_unit_id) then
    perform private.write_audit('SEGURANCA', 'SOLICITACAO_TROCA_NEGADA_UNIDADE', 'SWAP_REQUEST', null, v_unit_id,
                                'Unidade fora do escopo autorizado do solicitante.', 'DENIED');
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN_UNIT');
  end if;

  v_target_date := v_target_date_str::date;
  v_cand_date := v_cand_date_str::date;

  -- Verifica se ambos os colaboradores pertencem à unidade e resolve setores reais no servidor
  if not private.employee_belongs_to_unit(v_target_emp_id, v_unit_id)
     or not private.employee_belongs_to_unit(v_cand_emp_id, v_unit_id) then
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN_UNIT');
  end if;

  v_target_sector_id := coalesce(
    private.get_employee_sector_in_unit(v_unit_id, v_target_emp_id, v_target_date),
    nullif(btrim(coalesce(p_payload ->> 'targetSectorId', '')), '')
  );
  v_cand_sector_id := coalesce(
    private.get_employee_sector_in_unit(v_unit_id, v_cand_emp_id, v_cand_date),
    nullif(btrim(coalesce(p_payload ->> 'candidateSectorId', '')), '')
  );

  if v_target_sector_id is null or v_cand_sector_id is null then
    return jsonb_build_object('ok', false, 'error', 'INVALID_PAYLOAD');
  end if;

  -- Para SECTOR_LEADER, ambos os colaboradores devem pertencer aos setores vinculados do líder
  if v_actor.scope_type = 'SECTOR' then
    if not private.can_access_sector(v_unit_id, v_target_sector_id)
       or not private.can_access_sector(v_unit_id, v_cand_sector_id) then
      perform private.write_audit('SEGURANCA', 'SOLICITACAO_TROCA_NEGADA_SETOR', 'SWAP_REQUEST',
                                  v_target_emp_id || '_' || v_cand_emp_id, v_unit_id,
                                  'Líder tentou solicitar troca envolvendo colaborador fora do seu setor autorizado.', 'DENIED');
      return jsonb_build_object('ok', false, 'error', 'FORBIDDEN_SECTOR');
    end if;
  end if;

  -- Carrega nomes reais do servidor (não confia em texto do cliente)
  select emp ->> 'fullName' into v_target_emp_name
    from public.erp_partitions ep,
         lateral jsonb_array_elements(coalesce(ep.data -> 'employees', '[]'::jsonb)) emp
   where ep.scope = v_unit_id and ep.kind = 'employees' and emp ->> 'id' = v_target_emp_id limit 1;
  select emp ->> 'fullName' into v_cand_emp_name
    from public.erp_partitions ep,
         lateral jsonb_array_elements(coalesce(ep.data -> 'employees', '[]'::jsonb)) emp
   where ep.scope = v_unit_id and ep.kind = 'employees' and emp ->> 'id' = v_cand_emp_id limit 1;

  select sc ->> 'name' into v_target_sector_name
    from public.erp_partitions ep,
         lateral jsonb_array_elements(coalesce(ep.data -> 'sectors', '[]'::jsonb)) sc
   where ep.scope = 'GLOBAL' and ep.kind = 'structure' and sc ->> 'id' = v_target_sector_id limit 1;
  select sc ->> 'name' into v_cand_sector_name
    from public.erp_partitions ep,
         lateral jsonb_array_elements(coalesce(ep.data -> 'sectors', '[]'::jsonb)) sc
   where ep.scope = 'GLOBAL' and ep.kind = 'structure' and sc ->> 'id' = v_cand_sector_id limit 1;

  v_target_emp_name := coalesce(v_target_emp_name, v_target_emp_id);
  v_cand_emp_name := coalesce(v_cand_emp_name, v_cand_emp_id);
  v_target_sector_name := coalesce(v_target_sector_name, v_target_sector_id);
  v_cand_sector_name := coalesce(v_cand_sector_name, v_cand_sector_id);

  -- Valida partição de escala e limite temporal (não permite após publicação)
  select * into v_sched
    from public.erp_partitions
   where scope = v_unit_id and kind = 'schedule' and period = v_ym
   for share;

  if v_sched.scope is null then
    return jsonb_build_object('ok', false, 'error', 'SCHEDULE_NOT_FOUND');
  end if;

  v_ms := coalesce(v_sched.data -> 'monthlySchedule', '{}'::jsonb);
  v_sched_status := coalesce(v_ms ->> 'status', 'DRAFT');
  if v_sched_status = 'PUBLISHED' then
    perform private.write_audit('ESCALA_MENSAL', 'SOLICITACAO_APOS_PUBLICACAO_BLOQUEADA', 'SWAP_REQUEST',
                                v_unit_id || '_' || v_ym, v_unit_id,
                                'Solicitação de troca recusada: escala oficial já publicada.', 'DENIED');
    return jsonb_build_object('ok', false, 'error', 'SCHEDULE_PUBLISHED');
  end if;

  v_sched_id := coalesce(nullif(v_ms ->> 'id', ''), 'MS_' || v_unit_id || '_' || v_ym);
  v_sched_version := coalesce((v_ms ->> 'versionNumber')::integer, 1);

  -- Verifica estado atual das 4 células (target: F no dia A e T no dia B; candidate: T no dia A e F no dia B)
  select e ->> 'status' into v_a_target_status
    from jsonb_array_elements(coalesce(v_sched.data -> 'entries', '[]'::jsonb)) e
   where e ->> 'employeeId' = v_target_emp_id and e ->> 'workDate' = v_target_date_str limit 1;
  select e ->> 'status' into v_a_cand_status
    from jsonb_array_elements(coalesce(v_sched.data -> 'entries', '[]'::jsonb)) e
   where e ->> 'employeeId' = v_target_emp_id and e ->> 'workDate' = v_cand_date_str limit 1;
  select e ->> 'status' into v_b_target_status
    from jsonb_array_elements(coalesce(v_sched.data -> 'entries', '[]'::jsonb)) e
   where e ->> 'employeeId' = v_cand_emp_id and e ->> 'workDate' = v_target_date_str limit 1;
  select e ->> 'status' into v_b_cand_status
    from jsonb_array_elements(coalesce(v_sched.data -> 'entries', '[]'::jsonb)) e
   where e ->> 'employeeId' = v_cand_emp_id and e ->> 'workDate' = v_cand_date_str limit 1;

  if v_a_target_status <> 'F' or v_a_cand_status <> 'T'
     or v_b_target_status <> 'T' or v_b_cand_status <> 'F' then
    return jsonb_build_object('ok', false, 'error', 'INVALID_SWAP_CELLS');
  end if;

  -- Impede duplicidade/conflito ativo envolvendo os mesmos colaboradores e datas
  if exists (
    select 1 from public.erp_swap_requests r
     where r.unit_id = v_unit_id
       and r.year_month = v_ym
       and r.status in ('PENDING', 'IN_REVIEW')
       and (
         (r.target_employee_id in (v_target_emp_id, v_cand_emp_id) and r.target_rest_date in (v_target_date, v_cand_date))
         or (r.candidate_employee_id in (v_target_emp_id, v_cand_emp_id) and r.candidate_rest_date in (v_target_date, v_cand_date))
       )
  ) then
    return jsonb_build_object('ok', false, 'error', 'CONFLICTING_REQUEST');
  end if;

  v_involved := case
    when v_target_sector_id = v_cand_sector_id then
      jsonb_build_array(jsonb_build_object('sectorId', v_target_sector_id, 'sectorName', v_target_sector_name))
    else
      jsonb_build_array(
        jsonb_build_object('sectorId', v_target_sector_id, 'sectorName', v_target_sector_name),
        jsonb_build_object('sectorId', v_cand_sector_id, 'sectorName', v_cand_sector_name)
      )
  end;

  insert into public.erp_swap_requests (
    requester_id, requester_name, requester_email, requester_role,
    unit_id, year_month, schedule_id, schedule_version, schedule_revision,
    target_employee_id, target_employee_name, target_sector_id, target_sector_name, target_rest_date,
    candidate_employee_id, candidate_employee_name, candidate_sector_id, candidate_sector_name, candidate_rest_date,
    involved_sectors, reason, preview_snapshot, status
  )
  values (
    v_actor.id, v_actor.full_name, v_actor.email, v_actor.role,
    v_unit_id, v_ym, v_sched_id, v_sched_version, v_sched.revision,
    v_target_emp_id, v_target_emp_name, v_target_sector_id, v_target_sector_name, v_target_date,
    v_cand_emp_id, v_cand_emp_name, v_cand_sector_id, v_cand_sector_name, v_cand_date,
    v_involved, left(v_reason, 1500), coalesce(p_payload -> 'previewSnapshot', '{}'::jsonb), 'PENDING'
  )
  returning * into v_req;

  perform private.notify_hr_swap_request(
    v_req,
    'SWAP_CREATED',
    'Nova sugestão de troca de folga (' || v_unit_id || ' · ' || v_ym || ')',
    v_actor.full_name || ' sugeriu troca entre ' || v_target_emp_name || ' (' || to_char(v_target_date, 'DD/MM') || ') e ' ||
      v_cand_emp_name || ' (' || to_char(v_cand_date, 'DD/MM') || ').'
  );

  perform private.write_audit(
    'ESCALA_MENSAL', 'CRIAR_SOLICITACAO_TROCA', 'SWAP_REQUEST', v_req.id::text, v_unit_id,
    'Solicitação de troca encaminhada ao RH: ' || v_target_emp_name || ' (' || v_target_date_str || ') <-> ' ||
      v_cand_emp_name || ' (' || v_cand_date_str || ').',
    'SUCCESS', null, jsonb_build_object('requestId', v_req.id, 'scheduleRevision', v_sched.revision)
  );

  return jsonb_build_object('ok', true, 'request', row_to_json(v_req));
end;
$$;

create or replace function public.erp_list_swap_requests(p_filters jsonb default '{}'::jsonb)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_actor public.erp_profiles;
  v_status text := nullif(upper(btrim(coalesce(p_filters ->> 'status', ''))), '');
  v_unit_id text := nullif(btrim(coalesce(p_filters ->> 'unitId', '')), '');
  v_ym text := nullif(btrim(coalesce(p_filters ->> 'yearMonth', '')), '');
  v_rows jsonb;
begin
  if not private.is_active_user() then
    return jsonb_build_object('ok', false, 'error', 'UNAUTHENTICATED');
  end if;
  select * into v_actor from public.erp_profiles where id = auth.uid();

  if not (private.has_permission('REVIEW_SCHEDULE_SWAPS') or private.has_permission('SUGGEST_SCHEDULE_SWAP')) then
    return jsonb_build_object('ok', true, 'requests', '[]'::jsonb);
  end if;

  select coalesce(jsonb_agg(item order by created_at desc), '[]'::jsonb)
    into v_rows
    from (
      select
        r.created_at,
        to_jsonb(r) || jsonb_build_object(
          'current_schedule_revision', coalesce(ep.revision, 0),
          'current_schedule_status', coalesce(ep.data -> 'monthlySchedule' ->> 'status', 'DRAFT'),
          'is_stale', (coalesce(ep.revision, 0) <> r.schedule_revision)
        ) as item
      from public.erp_swap_requests r
      left join public.erp_partitions ep
        on ep.scope = r.unit_id and ep.kind = 'schedule' and ep.period = r.year_month
      where (
        (private.has_permission('REVIEW_SCHEDULE_SWAPS') and private.can_access_unit(r.unit_id))
        or (private.has_permission('SUGGEST_SCHEDULE_SWAP') and r.requester_id = auth.uid() and private.can_access_unit(r.unit_id))
      )
        and (v_status is null or r.status = v_status)
        and (v_unit_id is null or r.unit_id = v_unit_id)
        and (v_ym is null or r.year_month = v_ym)
    ) sub;

  return jsonb_build_object('ok', true, 'requests', v_rows);
end;
$$;

create or replace function public.erp_start_swap_review(p_request_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_actor public.erp_profiles;
  v_req public.erp_swap_requests;
  v_sched public.erp_partitions;
begin
  if not private.is_active_user() then
    return jsonb_build_object('ok', false, 'error', 'UNAUTHENTICATED');
  end if;
  if not private.has_permission('REVIEW_SCHEDULE_SWAPS') then
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN');
  end if;
  select * into v_actor from public.erp_profiles where id = auth.uid();

  select * into v_req from public.erp_swap_requests where id = p_request_id for update;
  if v_req.id is null then
    return jsonb_build_object('ok', false, 'error', 'NOT_FOUND');
  end if;
  if not private.can_access_unit(v_req.unit_id) then
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN_UNIT');
  end if;
  if v_req.status <> 'PENDING' then
    return jsonb_build_object('ok', false, 'error', 'INVALID_STATUS');
  end if;

  select * into v_sched from public.erp_partitions
   where scope = v_req.unit_id and kind = 'schedule' and period = v_req.year_month;
  if coalesce(v_sched.data -> 'monthlySchedule' ->> 'status', 'DRAFT') = 'PUBLISHED' then
    return jsonb_build_object('ok', false, 'error', 'SCHEDULE_PUBLISHED');
  end if;

  update public.erp_swap_requests
     set status = 'IN_REVIEW',
         reviewed_by = v_actor.id,
         reviewed_by_name = v_actor.full_name,
         reviewed_by_role = v_actor.role,
         updated_at = now()
   where id = p_request_id
   returning * into v_req;

  perform private.notify_requester_swap_update(
    v_req,
    'SWAP_IN_REVIEW',
    'Solicitação de troca em análise pelo RH',
    'Sua sugestão entre ' || v_req.target_employee_name || ' e ' || v_req.candidate_employee_name || ' entrou em análise por ' || v_actor.full_name || '.'
  );

  perform private.write_audit(
    'ESCALA_MENSAL', 'INICIAR_ANALISE_TROCA', 'SWAP_REQUEST', v_req.id::text, v_req.unit_id,
    'Análise iniciada para solicitação de troca ' || v_req.id::text || '.', 'SUCCESS'
  );

  return jsonb_build_object('ok', true, 'request', row_to_json(v_req));
end;
$$;

create or replace function public.erp_reject_swap_request(p_request_id uuid, p_notes text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_actor public.erp_profiles;
  v_req public.erp_swap_requests;
  v_notes text := btrim(coalesce(p_notes, ''));
begin
  if not private.is_active_user() then
    return jsonb_build_object('ok', false, 'error', 'UNAUTHENTICATED');
  end if;
  if not private.has_permission('REVIEW_SCHEDULE_SWAPS') then
    perform private.write_audit('SEGURANCA', 'RECUSA_TROCA_NEGADA', 'SWAP_REQUEST', p_request_id::text, null,
                                'Tentativa de recusar solicitação sem permissão REVIEW_SCHEDULE_SWAPS.', 'DENIED');
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN');
  end if;
  if length(v_notes) < 5 then
    return jsonb_build_object('ok', false, 'error', 'REASON_REQUIRED');
  end if;
  select * into v_actor from public.erp_profiles where id = auth.uid();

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

  update public.erp_swap_requests
     set status = 'REJECTED',
         reviewed_by = v_actor.id,
         reviewed_by_name = v_actor.full_name,
         reviewed_by_role = v_actor.role,
         decision_notes = left(v_notes, 1500),
         decided_at = now(),
         updated_at = now()
   where id = p_request_id
   returning * into v_req;

  perform private.notify_requester_swap_update(
    v_req,
    'SWAP_REJECTED',
    'Solicitação de troca recusada pelo RH',
    'Troca entre ' || v_req.target_employee_name || ' e ' || v_req.candidate_employee_name || ' recusada. Motivo: ' || left(v_notes, 250)
  );

  perform private.write_audit(
    'ESCALA_MENSAL', 'RECUSAR_SOLICITACAO_TROCA', 'SWAP_REQUEST', v_req.id::text, v_req.unit_id,
    'Solicitação de troca recusada pelo RH. Justificativa: ' || left(v_notes, 300), 'SUCCESS'
  );

  return jsonb_build_object('ok', true, 'request', row_to_json(v_req));
end;
$$;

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

  if jsonb_typeof(p_updated_schedule_data) is distinct from 'object' then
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

  -- Confirma que o payload proposto efetiva exatamente a troca bilateral (T/F/F/T)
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

  -- Se a escala estava VALIDATED, retorna para DRAFT exigindo nova validação antes da publicação (Seção 4.5)
  v_new_data := p_updated_schedule_data;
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

  -- Somente marca como APPROVED depois da persistência bem-sucedida da escala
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

  -- Encerra solicitações concorrentes conflitantes que perderam validade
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
-- 5. HOOK NA PUBLICAÇÃO DE ESCALAS (`erp_save_batch`): ENCERRA PENDÊNCIAS AO PUBLICAR
-- -----------------------------------------------------------------------------
create or replace function private.close_pending_swaps_on_publish()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_old_status text;
  v_new_status text;
  v_req public.erp_swap_requests;
begin
  if new.kind <> 'schedule' then
    return new;
  end if;
  v_old_status := case when tg_op = 'UPDATE' then coalesce(old.data -> 'monthlySchedule' ->> 'status', '') else '' end;
  v_new_status := coalesce(new.data -> 'monthlySchedule' ->> 'status', '');

  -- Somente quando transita PARA PUBLISHED (reaberturas PUBLISHED->DRAFT não reabrem solicitações encerradas)
  if v_new_status = 'PUBLISHED' and v_old_status is distinct from 'PUBLISHED' then
    for v_req in
      select * from public.erp_swap_requests
       where unit_id = new.scope
         and year_month = new.period
         and status in ('PENDING', 'IN_REVIEW')
       for update
    loop
      update public.erp_swap_requests
         set status = 'CLOSED_NO_CHANGE',
             closed_reason = 'Escala publicada oficialmente antes da conclusão da análise',
             decided_at = now(),
             updated_at = now()
       where id = v_req.id
       returning * into v_req;

      perform private.notify_requester_swap_update(
        v_req,
        'SWAP_CLOSED_PUBLISHED',
        'Solicitação encerrada pela publicação da escala',
        'A escala ' || new.period || ' (' || new.scope || ') foi publicada oficialmente e a solicitação pendente foi encerrada sem alteração.'
      );
    end loop;
  end if;
  return new;
end;
$$;

drop trigger if exists erp_partitions_close_swaps_on_publish on public.erp_partitions;
create trigger erp_partitions_close_swaps_on_publish
  after insert or update on public.erp_partitions
  for each row execute function private.close_pending_swaps_on_publish();

-- -----------------------------------------------------------------------------
-- 6. RPCs DE NOTIFICAÇÕES (ESTADO DE LEITURA SEPARADO DO STATUS DA SOLICITAÇÃO)
-- -----------------------------------------------------------------------------
create or replace function public.erp_list_notifications(p_limit integer default 50)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_actor public.erp_profiles;
  v_items jsonb;
  v_unread integer;
  v_pending_swaps integer := 0;
begin
  if not private.is_active_user() then
    return jsonb_build_object('ok', false, 'error', 'UNAUTHENTICATED');
  end if;
  select * into v_actor from public.erp_profiles where id = auth.uid();

  select coalesce(jsonb_agg(sub.row_obj), '[]'::jsonb)
    into v_items
    from (
      select jsonb_build_object(
        'id', n.id,
        'swapRequestId', n.swap_request_id,
        'eventType', n.event_type,
        'title', n.title,
        'body', n.body,
        'unitId', n.unit_id,
        'yearMonth', n.year_month,
        'isRead', n.is_read,
        'readAt', n.read_at,
        'createdAt', n.created_at,
        'requestStatus', r.status
      ) as row_obj
      from public.erp_notifications n
      left join public.erp_swap_requests r on r.id = n.swap_request_id
      where n.recipient_id = auth.uid()
      order by n.created_at desc
      limit greatest(1, least(coalesce(p_limit, 50), 200))
    ) sub;

  select count(*)::integer into v_unread
    from public.erp_notifications
   where recipient_id = auth.uid() and not is_read;

  if private.has_permission('REVIEW_SCHEDULE_SWAPS') then
    select count(*)::integer into v_pending_swaps
      from public.erp_swap_requests r
     where r.status in ('PENDING', 'IN_REVIEW')
       and private.can_access_unit(r.unit_id);
  end if;

  return jsonb_build_object(
    'ok', true,
    'notifications', v_items,
    'unreadCount', v_unread,
    'pendingSwapCount', v_pending_swaps
  );
end;
$$;

create or replace function public.erp_mark_notification_read(p_notification_id uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if not private.is_active_user() then
    return jsonb_build_object('ok', false, 'error', 'UNAUTHENTICATED');
  end if;

  if p_notification_id is null then
    update public.erp_notifications
       set is_read = true, read_at = coalesce(read_at, now())
     where recipient_id = auth.uid() and not is_read;
  else
    update public.erp_notifications
       set is_read = true, read_at = coalesce(read_at, now())
     where id = p_notification_id and recipient_id = auth.uid();
  end if;

  return jsonb_build_object('ok', true);
end;
$$;

-- -----------------------------------------------------------------------------
-- 7. PRIVILÉGIOS E RELOAD DE SCHEMA
-- -----------------------------------------------------------------------------
revoke execute on function
  public.erp_create_swap_request(jsonb),
  public.erp_list_swap_requests(jsonb),
  public.erp_start_swap_review(uuid),
  public.erp_reject_swap_request(uuid, text),
  public.erp_approve_swap_request(uuid, jsonb, bigint, text, boolean),
  public.erp_list_notifications(integer),
  public.erp_mark_notification_read(uuid)
  from public, anon;

grant execute on function
  public.erp_create_swap_request(jsonb),
  public.erp_list_swap_requests(jsonb),
  public.erp_start_swap_review(uuid),
  public.erp_reject_swap_request(uuid, text),
  public.erp_approve_swap_request(uuid, jsonb, bigint, text, boolean),
  public.erp_list_notifications(integer),
  public.erp_mark_notification_read(uuid)
  to authenticated;

notify pgrst, 'reload schema';
