-- =============================================================================
-- MIGRATION 20261202000100 — REGISTRO AUTOMÁTICO DE MATRÍCULA E PROTEÇÃO DE PII
--
-- Escopo: ADITIVA E RETROCOMPATÍVEL.
--   1. Permissão granular `VIEW_EMPLOYEE_PII` (concedida por padrão a MASTER/ADMIN/MANAGER).
--   2. Sequência e registro permanente de matrículas internas (`erp_employee_registrations`),
--      com geração atômica no servidor protegida por advisory lock e sem reutilização.
--   3. Tabela isolada `employee_personal_data` (CPF, RG, nascimento, contato, endereço),
--      acessível exclusivamente por RPCs `SECURITY DEFINER` com validação de permissão,
--      unidade e auditoria sem registro de dados sensíveis em log.
--   4. Proteção em `erp_save_batch` contra alteração manual de `registrationCode` de
--      colaboradores já cadastrados e sanitização defensiva de PII em `erp_partitions`.
-- =============================================================================

-- 1. Permissão granular de dados pessoais protegidos (LGPD)
insert into public.erp_permissions (code, category, description, is_governance)
values (
  'VIEW_EMPLOYEE_PII',
  'Pessoas',
  'Consultar e editar dados pessoais protegidos (CPF, RG, nascimento, contato e endereço) de colaboradores',
  false
)
on conflict (code) do update
   set description = excluded.description;

insert into public.erp_role_permissions (role, permission)
values
  ('MASTER', 'VIEW_EMPLOYEE_PII'),
  ('ADMIN', 'VIEW_EMPLOYEE_PII'),
  ('MANAGER', 'VIEW_EMPLOYEE_PII')
on conflict (role, permission) do nothing;

-- 2. Sequência e tabela permanente de matrículas internas (nunca reutilizadas)
create sequence if not exists public.erp_employee_registration_seq
  start with 10001
  increment by 1;

create table if not exists public.erp_employee_registrations (
  registration_code text primary key,
  employee_id       text not null unique,
  unit_id           text not null,
  created_at        timestamptz not null default now(),
  created_by        uuid
);

alter table public.erp_employee_registrations enable row level security;
revoke all on public.erp_employee_registrations from public, anon, authenticated;
grant all on public.erp_employee_registrations to service_role;

-- 3. Tabela isolada de dados pessoais sensíveis (fora de erp_partitions)
create table if not exists public.employee_personal_data (
  employee_id       text primary key,
  unit_id           text not null,
  cpf               text,
  cpf_digits        text,
  rg                text,
  birth_date        date,
  phone             text,
  personal_email    text,
  corporate_email   text,
  emergency_contact jsonb not null default '{}'::jsonb,
  address           jsonb not null default '{}'::jsonb,
  updated_by        uuid,
  updated_at        timestamptz not null default now()
);

create unique index if not exists employee_personal_data_cpf_digits_unique
  on public.employee_personal_data (cpf_digits)
  where cpf_digits is not null and cpf_digits <> '';

create index if not exists employee_personal_data_unit_idx
  on public.employee_personal_data (unit_id);

alter table public.employee_personal_data enable row level security;
revoke all on public.employee_personal_data from public, anon, authenticated;
grant all on public.employee_personal_data to service_role;

-- 4. Validação determinística de CPF brasileiro (módulo 11)
create or replace function private.is_valid_br_cpf(p_digits text)
returns boolean language plpgsql immutable set search_path = '' as $$
declare
  v_d text;
  v_sum integer;
  v_rem integer;
  v_d1 integer;
  v_d2 integer;
  i integer;
begin
  v_d := regexp_replace(coalesce(p_digits, ''), '[^0-9]', '', 'g');
  if length(v_d) <> 11 then
    return false;
  end if;
  if v_d ~ '^(\d)\1{10}$' then
    return false;
  end if;

  v_sum := 0;
  for i in 1..9 loop
    v_sum := v_sum + (substr(v_d, i, 1)::integer * (11 - i));
  end loop;
  v_rem := (v_sum * 10) % 11;
  if v_rem = 10 then v_rem := 0; end if;
  v_d1 := substr(v_d, 10, 1)::integer;
  if v_rem <> v_d1 then
    return false;
  end if;

  v_sum := 0;
  for i in 1..10 loop
    v_sum := v_sum + (substr(v_d, i, 1)::integer * (12 - i));
  end loop;
  v_rem := (v_sum * 10) % 11;
  if v_rem = 10 then v_rem := 0; end if;
  v_d2 := substr(v_d, 11, 1)::integer;
  return v_rem = v_d2;
end;
$$;

-- 5. Higienização defensiva de chaves sensíveis em registros de colaboradores dentro de erp_partitions
create or replace function private.strip_employee_pii_from_partition(p_data jsonb)
returns jsonb language sql immutable set search_path = '' as $$
  select case
    when jsonb_typeof(p_data -> 'employees') = 'array' then
      jsonb_set(
        p_data,
        '{employees}',
        coalesce(
          (
            select jsonb_agg(
              elem - 'cpf' - 'cpfDigits' - 'rg' - 'birthDate' - 'phone'
                   - 'personalEmail' - 'corporateEmail' - 'emergencyContact' - 'address'
            )
            from jsonb_array_elements(p_data -> 'employees') as elem
          ),
          '[]'::jsonb
        )
      )
    else p_data
  end;
$$;

-- 6. RPC: Geração atômica de matrícula interna única e permanente
create or replace function public.erp_allocate_employee_registration(
  p_employee_id text,
  p_unit_id text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_emp_id text := btrim(coalesce(p_employee_id, ''));
  v_unit_id text := btrim(coalesce(p_unit_id, ''));
  v_role text;
  v_existing text;
  v_candidate text;
  v_in_partitions boolean;
  v_tries integer := 0;
begin
  if not private.is_active_user() then
    return jsonb_build_object('ok', false, 'error', 'UNAUTHENTICATED');
  end if;
  v_role := private.current_role_code();
  if private.setting_maintenance() and v_role <> 'MASTER' then
    return jsonb_build_object('ok', false, 'error', 'MAINTENANCE_MODE');
  end if;

  if v_emp_id = '' or v_unit_id = '' then
    return jsonb_build_object('ok', false, 'error', 'INVALID_PAYLOAD');
  end if;

  if not (private.current_role_code() = 'MASTER' or private.has_permission('MANAGE_EMPLOYEES')) then
    perform private.write_audit(
      'SEGURANCA', 'MATRICULA_NEGADA_PERMISSAO', 'EMPLOYEE', v_emp_id, v_unit_id,
      'Solicitação de matrícula negada por ausência da permissão MANAGE_EMPLOYEES.', 'DENIED'
    );
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN');
  end if;

  if not private.can_access_unit(v_unit_id) then
    perform private.write_audit(
      'SEGURANCA', 'MATRICULA_NEGADA_UNIDADE', 'EMPLOYEE', v_emp_id, v_unit_id,
      'Solicitação de matrícula negada para unidade não autorizada.', 'DENIED'
    );
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN_UNIT');
  end if;

  perform pg_advisory_xact_lock(hashtext('erp_employee_registration_alloc'));

  -- Idempotência: se já existe matrícula para este employee_id, retorna a mesma
  select registration_code into v_existing
    from public.erp_employee_registrations
   where employee_id = v_emp_id;
  if v_existing is not null then
    return jsonb_build_object('ok', true, 'registrationCode', v_existing);
  end if;

  -- Se o colaborador já existe em alguma partição com matrícula, registra e preserva
  select nullif(btrim(emp ->> 'registrationCode'), '') into v_existing
    from public.erp_partitions p,
         lateral jsonb_array_elements(coalesce(p.data -> 'employees', '[]'::jsonb)) as emp
   where p.kind = 'employees'
     and emp ->> 'id' = v_emp_id
   limit 1;

  if v_existing is not null then
    insert into public.erp_employee_registrations (registration_code, employee_id, unit_id, created_by)
    values (v_existing, v_emp_id, v_unit_id, auth.uid())
    on conflict (employee_id) do nothing;
    return jsonb_build_object('ok', true, 'registrationCode', v_existing);
  end if;

  loop
    v_tries := v_tries + 1;
    if v_tries > 200 then
      return jsonb_build_object('ok', false, 'error', 'REGISTRATION_ALLOCATION_FAILED');
    end if;

    v_candidate := 'MAT-' || lpad(nextval('public.erp_employee_registration_seq')::text, 5, '0');

    continue when exists (
      select 1 from public.erp_employee_registrations r where r.registration_code = v_candidate
    );

    select exists (
      select 1
        from public.erp_partitions p,
             lateral jsonb_array_elements(coalesce(p.data -> 'employees', '[]'::jsonb)) as emp
       where p.kind = 'employees'
         and upper(btrim(coalesce(emp ->> 'registrationCode', ''))) = upper(v_candidate)
    ) into v_in_partitions;

    exit when not v_in_partitions;
  end loop;

  insert into public.erp_employee_registrations (registration_code, employee_id, unit_id, created_by)
  values (v_candidate, v_emp_id, v_unit_id, auth.uid());

  return jsonb_build_object('ok', true, 'registrationCode', v_candidate);
end;
$$;

-- 7. RPC: Consulta de dados pessoais sensíveis (exige VIEW_EMPLOYEE_PII + acesso à unidade)
create or replace function public.erp_get_employee_personal_data(
  p_employee_id text,
  p_unit_id text default null
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_emp_id text := btrim(coalesce(p_employee_id, ''));
  v_row public.employee_personal_data;
  v_target_unit text;
begin
  if not private.is_active_user() then
    return jsonb_build_object('ok', false, 'error', 'UNAUTHENTICATED');
  end if;

  if v_emp_id = '' then
    return jsonb_build_object('ok', false, 'error', 'INVALID_PAYLOAD');
  end if;

  select * into v_row from public.employee_personal_data where employee_id = v_emp_id;
  v_target_unit := coalesce(v_row.unit_id, nullif(btrim(coalesce(p_unit_id, '')), ''));

  if not (private.current_role_code() = 'MASTER' or private.has_permission('VIEW_EMPLOYEE_PII')) then
    perform private.write_audit(
      'SEGURANCA', 'ACESSO_DADOS_PESSOAIS_NEGADO', 'EMPLOYEE', v_emp_id, v_target_unit,
      'Consulta de dados pessoais protegidos negada por ausência da permissão VIEW_EMPLOYEE_PII.', 'DENIED'
    );
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN');
  end if;

  if v_target_unit is not null and not private.can_access_unit(v_target_unit) then
    perform private.write_audit(
      'SEGURANCA', 'ACESSO_DADOS_PESSOAIS_NEGADO_UNIDADE', 'EMPLOYEE', v_emp_id, v_target_unit,
      'Consulta de dados pessoais negada para unidade não autorizada.', 'DENIED'
    );
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN_UNIT');
  end if;

  if v_row.employee_id is null then
    return jsonb_build_object('ok', true, 'data', null);
  end if;

  return jsonb_build_object(
    'ok', true,
    'data', jsonb_build_object(
      'employeeId', v_row.employee_id,
      'unitId', v_row.unit_id,
      'cpf', coalesce(v_row.cpf, ''),
      'rg', coalesce(v_row.rg, ''),
      'birthDate', case when v_row.birth_date is not null then to_char(v_row.birth_date, 'YYYY-MM-DD') else '' end,
      'phone', coalesce(v_row.phone, ''),
      'personalEmail', coalesce(v_row.personal_email, ''),
      'corporateEmail', coalesce(v_row.corporate_email, ''),
      'emergencyContact', coalesce(v_row.emergency_contact, '{}'::jsonb),
      'address', coalesce(v_row.address, '{}'::jsonb),
      'updatedAt', v_row.updated_at
    )
  );
end;
$$;

-- 8. RPC: Gravação/atualização de dados pessoais sensíveis (validação CPF + RBAC + auditoria sem PII)
create or replace function public.erp_upsert_employee_personal_data(p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_role text;
  v_emp_id text;
  v_unit_id text;
  v_is_new boolean;
  v_cpf text;
  v_cpf_digits text;
  v_rg text;
  v_birth_str text;
  v_birth_date date;
  v_phone text;
  v_personal_email text;
  v_corporate_email text;
  v_emergency jsonb;
  v_address jsonb;
  v_existing_row public.employee_personal_data;
begin
  if not private.is_active_user() then
    return jsonb_build_object('ok', false, 'error', 'UNAUTHENTICATED');
  end if;
  v_role := private.current_role_code();
  if private.setting_maintenance() and v_role <> 'MASTER' then
    return jsonb_build_object('ok', false, 'error', 'MAINTENANCE_MODE');
  end if;

  if jsonb_typeof(p_payload) is distinct from 'object' then
    return jsonb_build_object('ok', false, 'error', 'INVALID_PAYLOAD');
  end if;

  v_emp_id := btrim(coalesce(p_payload ->> 'employeeId', ''));
  v_unit_id := btrim(coalesce(p_payload ->> 'unitId', ''));
  v_is_new := coalesce((p_payload ->> 'isNew')::boolean, false);

  if v_emp_id = '' or v_unit_id = '' then
    return jsonb_build_object('ok', false, 'error', 'INVALID_PAYLOAD');
  end if;

  if not (private.current_role_code() = 'MASTER' or private.has_permission('MANAGE_EMPLOYEES')) then
    perform private.write_audit(
      'SEGURANCA', 'EDICAO_DADOS_PESSOAIS_NEGADA', 'EMPLOYEE', v_emp_id, v_unit_id,
      'Gravação de dados pessoais protegidos negada por ausência de MANAGE_EMPLOYEES.', 'DENIED'
    );
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN');
  end if;

  select * into v_existing_row from public.employee_personal_data where employee_id = v_emp_id;

  if (not v_is_new or v_existing_row.employee_id is not null)
     and not (private.current_role_code() = 'MASTER' or private.has_permission('VIEW_EMPLOYEE_PII')) then
    perform private.write_audit(
      'SEGURANCA', 'EDICAO_DADOS_PESSOAIS_NEGADA', 'EMPLOYEE', v_emp_id, v_unit_id,
      'Atualização de dados pessoais protegidos negada por ausência de VIEW_EMPLOYEE_PII.', 'DENIED'
    );
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN');
  end if;

  if not private.can_access_unit(v_unit_id)
     or (v_existing_row.unit_id is not null and not private.can_access_unit(v_existing_row.unit_id)) then
    perform private.write_audit(
      'SEGURANCA', 'EDICAO_DADOS_PESSOAIS_NEGADA_UNIDADE', 'EMPLOYEE', v_emp_id, v_unit_id,
      'Gravação de dados pessoais negada para unidade não autorizada.', 'DENIED'
    );
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN_UNIT');
  end if;

  v_cpf := nullif(btrim(coalesce(p_payload ->> 'cpf', '')), '');
  v_cpf_digits := nullif(regexp_replace(coalesce(v_cpf, ''), '[^0-9]', '', 'g'), '');

  if v_cpf_digits is not null then
    if not private.is_valid_br_cpf(v_cpf_digits) then
      return jsonb_build_object('ok', false, 'error', 'INVALID_CPF');
    end if;
    if exists (
      select 1 from public.employee_personal_data d
       where d.cpf_digits = v_cpf_digits and d.employee_id <> v_emp_id
    ) then
      return jsonb_build_object('ok', false, 'error', 'DUPLICATE_CPF');
    end if;
    v_cpf := substr(v_cpf_digits, 1, 3) || '.' || substr(v_cpf_digits, 4, 3) || '.' ||
             substr(v_cpf_digits, 7, 3) || '-' || substr(v_cpf_digits, 10, 2);
  end if;

  v_birth_str := nullif(btrim(coalesce(p_payload ->> 'birthDate', '')), '');
  if v_birth_str is not null then
    if v_birth_str !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
      return jsonb_build_object('ok', false, 'error', 'INVALID_BIRTH_DATE');
    end if;
    v_birth_date := v_birth_str::date;
    if v_birth_date > current_date or v_birth_date < date '1920-01-01' then
      return jsonb_build_object('ok', false, 'error', 'INVALID_BIRTH_DATE');
    end if;
  else
    v_birth_date := null;
  end if;

  v_rg := nullif(left(btrim(coalesce(p_payload ->> 'rg', '')), 40), '');
  v_phone := nullif(left(btrim(coalesce(p_payload ->> 'phone', '')), 40), '');
  v_personal_email := nullif(left(lower(btrim(coalesce(p_payload ->> 'personalEmail', ''))), 160), '');
  v_corporate_email := nullif(left(lower(btrim(coalesce(p_payload ->> 'corporateEmail', ''))), 160), '');

  v_emergency := case
    when jsonb_typeof(p_payload -> 'emergencyContact') = 'object' then p_payload -> 'emergencyContact'
    else '{}'::jsonb
  end;
  v_address := case
    when jsonb_typeof(p_payload -> 'address') = 'object' then p_payload -> 'address'
    else '{}'::jsonb
  end;

  insert into public.employee_personal_data (
    employee_id, unit_id, cpf, cpf_digits, rg, birth_date, phone,
    personal_email, corporate_email, emergency_contact, address, updated_by, updated_at
  )
  values (
    v_emp_id, v_unit_id, v_cpf, v_cpf_digits, v_rg, v_birth_date, v_phone,
    v_personal_email, v_corporate_email, v_emergency, v_address, auth.uid(), now()
  )
  on conflict (employee_id) do update
     set unit_id = excluded.unit_id,
         cpf = excluded.cpf,
         cpf_digits = excluded.cpf_digits,
         rg = excluded.rg,
         birth_date = excluded.birth_date,
         phone = excluded.phone,
         personal_email = excluded.personal_email,
         corporate_email = excluded.corporate_email,
         emergency_contact = excluded.emergency_contact,
         address = excluded.address,
         updated_by = auth.uid(),
         updated_at = now();

  -- Auditoria sem incluir CPF, RG, telefone, e-mail ou endereço
  perform private.write_audit(
    'COLABORADORES', 'ATUALIZAR_DADOS_PESSOAIS', 'EMPLOYEE', v_emp_id, v_unit_id,
    'Dados pessoais e de contato atualizados para o colaborador ' || v_emp_id || '.',
    'SUCCESS', null, null
  );

  return jsonb_build_object('ok', true);
end;
$$;

-- 9. RPC: Exclusão administrativa de dados pessoais (mantém matrícula bloqueada para não reutilização)
create or replace function public.erp_delete_employee_personal_data(
  p_employee_id text,
  p_unit_id text default null
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_role text;
  v_emp_id text := btrim(coalesce(p_employee_id, ''));
  v_row public.employee_personal_data;
  v_target_unit text;
begin
  if not private.is_active_user() then
    return jsonb_build_object('ok', false, 'error', 'UNAUTHENTICATED');
  end if;
  v_role := private.current_role_code();
  if private.setting_maintenance() and v_role <> 'MASTER' then
    return jsonb_build_object('ok', false, 'error', 'MAINTENANCE_MODE');
  end if;

  if v_emp_id = '' then
    return jsonb_build_object('ok', false, 'error', 'INVALID_PAYLOAD');
  end if;

  if v_role not in ('MASTER', 'ADMIN') or not private.has_permission('MANAGE_EMPLOYEES') then
    perform private.write_audit(
      'SEGURANCA', 'EXCLUSAO_DADOS_PESSOAIS_NEGADA', 'EMPLOYEE', v_emp_id, p_unit_id,
      'Exclusão administrativa de dados pessoais restrita a MASTER/ADMIN.', 'DENIED'
    );
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN');
  end if;

  select * into v_row from public.employee_personal_data where employee_id = v_emp_id;
  v_target_unit := coalesce(v_row.unit_id, nullif(btrim(coalesce(p_unit_id, '')), ''));

  if v_target_unit is not null and not private.can_access_unit(v_target_unit) then
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN_UNIT');
  end if;

  delete from public.employee_personal_data where employee_id = v_emp_id;

  perform private.write_audit(
    'COLABORADORES', 'EXCLUIR_DADOS_PESSOAIS', 'EMPLOYEE', v_emp_id, v_target_unit,
    'Dados pessoais removidos administrativamente (matrícula mantida bloqueada para não reutilização).',
    'SUCCESS', null, null
  );

  return jsonb_build_object('ok', true);
end;
$$;

-- 10. Atualização retrocompatível de `erp_save_batch` para:
--     a) impedir alteração manual da matrícula interna de colaboradores existentes;
--     b) registrar matrículas novas em `erp_employee_registrations` para evitar reutilização;
--     c) higienizar campos PII caso enviados por engano em partições `employees`.
create or replace function public.erp_save_batch(p_writes jsonb, p_audit jsonb default '[]'::jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_role text;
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
begin
  if not private.is_active_user() then
    return jsonb_build_object('ok', false, 'error', 'UNAUTHENTICATED');
  end if;
  v_role := private.current_role_code();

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

    -- Imutabilidade de matrícula interna para colaboradores existentes
    if v_kind = 'employees' and v_cur.scope is not null
       and jsonb_typeof(v_cur.data -> 'employees') = 'array'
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
    end if;

    -- Regras de governança da escala mensal (aplicadas no servidor)
    if v_kind = 'schedule' and v_cur.scope is not null then
      v_old_status := v_cur.data -> 'monthlySchedule' ->> 'status';
      v_new_status := v_data -> 'monthlySchedule' ->> 'status';
      if v_old_status = 'PUBLISHED' then
        if v_new_status = 'PUBLISHED' then
          if v_data is distinct from v_cur.data then
            perform private.write_audit('ESCALA_MENSAL', 'ESCRITA_NEGADA_ESCALA_PUBLICADA', 'MONTHLY_SCHEDULE',
                                        v_scope || '_' || v_period, v_scope,
                                        'Alteração recusada: escala publicada é imutável até ser reaberta.', 'DENIED');
            return jsonb_build_object('ok', false, 'error', 'SCHEDULE_LOCKED', 'scope', v_scope, 'period', v_period);
          end if;
        elsif v_new_status = 'DRAFT' then
          if not private.has_permission('VALIDATE_PUBLISH_SCHEDULE') then
            perform private.write_audit('ESCALA_MENSAL', 'REABERTURA_NEGADA', 'MONTHLY_SCHEDULE',
                                        v_scope || '_' || v_period, v_scope,
                                        'Reabertura negada: exige permissão de publicação.', 'DENIED');
            return jsonb_build_object('ok', false, 'error', 'FORBIDDEN', 'scope', v_scope, 'kind', v_kind);
          end if;
        else
          return jsonb_build_object('ok', false, 'error', 'SCHEDULE_LOCKED', 'scope', v_scope, 'period', v_period);
        end if;
      end if;
    end if;
    if v_kind = 'schedule' then
      v_new_status := v_data -> 'monthlySchedule' ->> 'status';
      v_old_status := case when v_cur.scope is null then null else v_cur.data -> 'monthlySchedule' ->> 'status' end;
      if v_new_status in ('VALIDATED','PUBLISHED') and v_new_status is distinct from v_old_status
         and not private.has_permission('VALIDATE_PUBLISH_SCHEDULE') then
        perform private.write_audit('ESCALA_MENSAL', 'PUBLICACAO_NEGADA', 'MONTHLY_SCHEDULE',
                                    v_scope || '_' || v_period, v_scope,
                                    'Validação/publicação negada: exige permissão específica.', 'DENIED');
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

    -- Registra matrículas de partições `employees` para garantir não reutilização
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

  -- Auditoria na mesma transação; autor/papel/horário derivados do servidor.
  if jsonb_typeof(p_audit) = 'array' then
    for a in select value from jsonb_array_elements(p_audit) as t(value) limit 50 loop
      perform private.write_audit(a ->> 'module', a ->> 'action', a ->> 'entity_type', a ->> 'entity_id',
                                  a ->> 'unit_id', a ->> 'summary', 'SUCCESS',
                                  a -> 'before_state', a -> 'after_state');
    end loop;
  end if;

  return jsonb_build_object('ok', true, 'revisions', v_revs);
end;
$$;

-- 11. Privilégios das novas RPCs
revoke execute on function
  public.erp_allocate_employee_registration(text,text),
  public.erp_get_employee_personal_data(text,text),
  public.erp_upsert_employee_personal_data(jsonb),
  public.erp_delete_employee_personal_data(text,text)
  from public, anon;

grant execute on function
  public.erp_allocate_employee_registration(text,text),
  public.erp_get_employee_personal_data(text,text),
  public.erp_upsert_employee_personal_data(jsonb),
  public.erp_delete_employee_personal_data(text,text)
  to authenticated;

notify pgrst, 'reload schema';
