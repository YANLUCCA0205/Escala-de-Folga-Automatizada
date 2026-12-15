-- =============================================================================
-- MIGRATION 20261208000100 — RBAC V2 (8 PERFIS), 4 ESCOPOS, ISOLAMENTO DE DADOS
--                            E CORREÇÕES DE AUDITORIA (INC-01 A INC-09)
--
-- Escopo: ADITIVA, IDEMPOTENTE E RETROCOMPATÍVEL (sem exclusão de registros).
--   1. Substitui progressivamente os 5 perfis genéricos por 8 perfis funcionais:
--      MASTER, HR_DIRECTOR, HR, DP, DP_ASSISTANT, MANAGER, SECTOR_LEADER, EMPLOYEE
--      mantendo compatibilidade temporária controlada para perfis legados
--      (ADMIN, OPERATOR, VIEWER) marcados como PENDING_REVIEW para confirmação
--      pelo MASTER sem escalonamento automático de privilégios.
--   2. Implementa os 4 escopos reais: GLOBAL, UNIT, SECTOR, SELF.
--   3. Garante exclusividade de escrita em escalas para HR_DIRECTOR, HR e MASTER.
--   4. Corrige INC-01 (ASSIGN_EMPLOYEE_RULES + admissão/exclusão atômica sem PII órfão),
--      INC-02 (exclusões por partição), INC-03 (alinhamento real de MFA),
--      INC-05 (separação dados básicos vs PII), INC-06 (banned_until + auditoria),
--      INC-07 (auditoria por escopo), INC-08 (restrições não escaláveis e denied).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. CATÁLOGO DE PERMISSÕES V2
-- -----------------------------------------------------------------------------
insert into public.erp_permissions (code, category, description, is_governance) values
  ('VIEW_BI',                    'Consulta',                 'Consultar painel, indicadores e cobertura das unidades autorizadas', false),
  ('VIEW_STRUCTURE',             'Estrutura',                'Consultar empresas, unidades, setores, funções e postos autorizados', false),
  ('MANAGE_STRUCTURE',           'Estrutura',                'Gerenciar empresas, unidades, setores, categorias e funções', false),
  ('CREATE_POSITIONS',           'Estrutura',                'Criar, editar e excluir postos de trabalho e vagas', false),
  ('VIEW_EMPLOYEES',             'Pessoas',                  'Consultar listagem funcional e histórico dos colaboradores no escopo autorizado', false),
  ('MANAGE_EMPLOYEES_BASIC',     'Pessoas',                  'Cadastrar e editar informações cadastrais básicas de colaboradores', false),
  ('MANAGE_EMPLOYEES_CONTRACT',  'Pessoas',                  'Realizar admissões, desligamentos e gestão contratual de colaboradores', false),
  ('VIEW_EMPLOYEE_PII',          'Pessoas',                  'Consultar dados pessoais protegidos (CPF, RG, nascimento, contato e endereço)', false),
  ('EDIT_EMPLOYEE_PII',          'Pessoas',                  'Inserir e editar dados pessoais protegidos (LGPD) de colaboradores', false),
  ('DELETE_EMPLOYEES',           'Pessoas',                  'Excluir definitivamente registros de colaboradores no escopo autorizado', false),
  ('TRANSFER_EMPLOYEES',         'Pessoas',                  'Movimentar e transferir colaboradores entre setores e unidades', false),
  ('ASSIGN_EMPLOYEE_RULES',      'Pessoas',                  'Atribuir jornadas contratuais e regras de escala existentes a colaboradores', false),
  ('MANAGE_UNAVAILABILITY',      'Pessoas',                  'Registrar, editar e excluir férias, licenças e afastamentos', false),
  ('VIEW_RULES_SHIFTS',          'Planejamento',             'Consultar catálogo de jornadas contratuais, regras e calendário operacional', false),
  ('MANAGE_RULES_SHIFTS',        'Planejamento',             'Criar, editar e excluir regras globais de escala e jornadas contratuais', false),
  ('MANAGE_MARKET_CALENDAR',     'Planejamento',             'Gerenciar feriados, fechamentos e exceções do calendário operacional', false),
  ('VIEW_SCHEDULE',              'Escalas',                  'Consultar escalas mensais, imprimir e acompanhar cobertura operacional', false),
  ('VIEW_OWN_SCHEDULE',          'Escalas',                  'Consultar exclusivamente a própria escala publicada e próprios dados', false),
  ('EXPORT_SCHEDULE',            'Escalas',                  'Imprimir e exportar escalas autorizadas em PDF e CSV', false),
  ('EDIT_SCHEDULE',              'Escalas',                  'Gerar, editar células, aplicar pincel, limpar mês e executar trocas bilaterais', false),
  ('RECALCULATE_PROJECTIONS',    'Escalas',                  'Recalcular continuidade e projeções em escalas futuras', false),
  ('VALIDATE_SCHEDULE',          'Escalas',                  'Executar checklist trabalhista e validar escalas mensais', false),
  ('PUBLISH_REOPEN_SCHEDULE',    'Escalas',                  'Publicar oficialmente escalas validadas e reabrir escalas publicadas', false),
  ('SUGGEST_SCHEDULE_SWAP',      'Escalas',                  'Encaminhar sugestões de troca de folgas para análise do RH (quando habilitado)', false),
  ('REVIEW_SCHEDULE_SWAPS',      'Escalas',                  'Analisar, aprovar e recusar sugestões de troca de folgas', false),
  ('TOGGLE_SWAP_SUGGESTIONS',    'Planejamento',             'Habilitar ou desabilitar sugestões de troca de folgas (exclusivo Diretoria de RH)', false),
  ('VIEW_AUDIT',                 'Auditoria',                'Consultar trilha de auditoria operacional', false),
  ('MANAGE_USERS',               'Governança',               'Provisionar contas, revisar perfis, definir escopos e encerrar sessões', true),
  ('MANAGE_ACCESS',              'Governança',               'Administrar perfis, permissões e matriz de controle de acesso', true),
  ('MANAGE_BACKUP',              'Governança',               'Criar, exportar e restaurar snapshots de backup do sistema', true),
  ('MANAGE_SYSTEM_SETTINGS',     'Governança',               'Alterar configurações estruturais e modo de manutenção do sistema', true),
  -- Códigos legados mantidos no catálogo para compatibilidade de migração (fora dos perfis V2)
  ('MANAGE_EMPLOYEES',           'Pessoas (Legado)',         'Permissão legada consolidada de colaboradores (migrada para permissões granulares)', false),
  ('VALIDATE_PUBLISH_SCHEDULE',  'Escalas (Legado)',         'Permissão legada consolidada de publicação (migrada para VALIDATE_SCHEDULE / PUBLISH_REOPEN_SCHEDULE)', false)
on conflict (code) do update
   set category = excluded.category,
       description = excluded.description,
       is_governance = excluded.is_governance;

-- -----------------------------------------------------------------------------
-- 2. EXTENSÃO NÃO DESTRUTIVA DE `erp_profiles` E CONSTRAINTS V2
-- -----------------------------------------------------------------------------
alter table public.erp_profiles drop constraint if exists erp_profiles_role_check;
alter table public.erp_profiles drop constraint if exists profiles_units_required;
alter table public.erp_profiles drop constraint if exists profiles_scope_requirements;

alter table public.erp_profiles
  add column if not exists scope_type text not null default 'UNIT',
  add column if not exists authorized_sectors jsonb not null default '[]'::jsonb,
  add column if not exists linked_employee_id text,
  add column if not exists legacy_role text,
  add column if not exists role_migration_status text not null default 'CONFIRMED';

alter table public.erp_profiles drop constraint if exists erp_profiles_scope_type_check;
alter table public.erp_profiles
  add constraint erp_profiles_scope_type_check
  check (scope_type in ('GLOBAL', 'UNIT', 'SECTOR', 'SELF'));

alter table public.erp_profiles drop constraint if exists erp_profiles_role_migration_status_check;
alter table public.erp_profiles
  add constraint erp_profiles_role_migration_status_check
  check (role_migration_status in ('CONFIRMED', 'PENDING_REVIEW'));

alter table public.erp_profiles
  add constraint erp_profiles_role_check
  check (role in (
    'MASTER', 'HR_DIRECTOR', 'HR', 'DP', 'DP_ASSISTANT', 'MANAGER', 'SECTOR_LEADER', 'EMPLOYEE',
    'ADMIN', 'OPERATOR', 'VIEWER'
  ));

-- Migração não destrutiva das contas existentes:
-- - MASTER permanece MASTER com escopo GLOBAL e confirmado.
-- - Perfis antigos (ADMIN, MANAGER, OPERATOR, VIEWER) preservam legacy_role e
--   ficam em PENDING_REVIEW para confirmação explícita pelo MASTER (sem inferir
--   nem elevar privilégios automaticamente).
update public.erp_profiles
   set scope_type = 'GLOBAL',
       role_migration_status = 'CONFIRMED'
 where role = 'MASTER';

update public.erp_profiles
   set legacy_role = coalesce(legacy_role, role),
       role_migration_status = 'PENDING_REVIEW',
       scope_type = case when scope_type in ('GLOBAL','UNIT','SECTOR','SELF') then scope_type else 'UNIT' end
 where role in ('ADMIN', 'MANAGER', 'OPERATOR', 'VIEWER')
   and legacy_role is null;

alter table public.erp_profiles
  add constraint profiles_scope_requirements
  check (
    status <> 'ACTIVE'
    or (
      (scope_type = 'GLOBAL' and role in ('MASTER', 'HR_DIRECTOR', 'HR', 'DP', 'DP_ASSISTANT'))
      or (scope_type = 'UNIT' and role not in ('SECTOR_LEADER', 'EMPLOYEE') and cardinality(authorized_units) > 0)
      or (scope_type = 'SECTOR' and role = 'SECTOR_LEADER'
          and jsonb_typeof(authorized_sectors) = 'array'
          and jsonb_array_length(authorized_sectors) > 0)
      or (scope_type = 'SELF' and role = 'EMPLOYEE'
          and nullif(btrim(coalesce(linked_employee_id, '')), '') is not null)
    )
  );

-- -----------------------------------------------------------------------------
-- 3. MATRIZ `erp_role_permissions` PARA OS 8 PERFIS V2 (+ COMPATIBILIDADE LEGADA)
-- -----------------------------------------------------------------------------
alter table public.erp_role_permissions drop constraint if exists erp_role_permissions_role_check;
alter table public.erp_role_permissions
  add constraint erp_role_permissions_role_check
  check (role in (
    'MASTER', 'HR_DIRECTOR', 'HR', 'DP', 'DP_ASSISTANT', 'MANAGER', 'SECTOR_LEADER', 'EMPLOYEE',
    'ADMIN', 'OPERATOR', 'VIEWER'
  ));

delete from public.erp_role_permissions;

-- MASTER: administração técnica integral e intervenções excepcionais,
-- exceto exclusividades de outros fluxos (TOGGLE_SWAP_SUGGESTIONS, VIEW_OWN_SCHEDULE, SUGGEST_SCHEDULE_SWAP)
insert into public.erp_role_permissions (role, permission)
select 'MASTER', code
  from public.erp_permissions
 where code not in (
   'TOGGLE_SWAP_SUGGESTIONS',
   'VIEW_OWN_SCHEDULE',
   'SUGGEST_SCHEDULE_SWAP',
   'MANAGE_EMPLOYEES',
   'VALIDATE_PUBLISH_SCHEDULE'
 );

-- HR_DIRECTOR — Diretoria de RH (todas as lojas; sem ferramentas técnicas/governança do MASTER)
insert into public.erp_role_permissions (role, permission) values
  ('HR_DIRECTOR','VIEW_BI'),
  ('HR_DIRECTOR','VIEW_STRUCTURE'),
  ('HR_DIRECTOR','MANAGE_STRUCTURE'),
  ('HR_DIRECTOR','CREATE_POSITIONS'),
  ('HR_DIRECTOR','VIEW_EMPLOYEES'),
  ('HR_DIRECTOR','MANAGE_EMPLOYEES_BASIC'),
  ('HR_DIRECTOR','MANAGE_EMPLOYEES_CONTRACT'),
  ('HR_DIRECTOR','VIEW_EMPLOYEE_PII'),
  ('HR_DIRECTOR','EDIT_EMPLOYEE_PII'),
  ('HR_DIRECTOR','DELETE_EMPLOYEES'),
  ('HR_DIRECTOR','TRANSFER_EMPLOYEES'),
  ('HR_DIRECTOR','ASSIGN_EMPLOYEE_RULES'),
  ('HR_DIRECTOR','MANAGE_UNAVAILABILITY'),
  ('HR_DIRECTOR','VIEW_RULES_SHIFTS'),
  ('HR_DIRECTOR','MANAGE_RULES_SHIFTS'),
  ('HR_DIRECTOR','MANAGE_MARKET_CALENDAR'),
  ('HR_DIRECTOR','VIEW_SCHEDULE'),
  ('HR_DIRECTOR','EXPORT_SCHEDULE'),
  ('HR_DIRECTOR','EDIT_SCHEDULE'),
  ('HR_DIRECTOR','RECALCULATE_PROJECTIONS'),
  ('HR_DIRECTOR','VALIDATE_SCHEDULE'),
  ('HR_DIRECTOR','PUBLISH_REOPEN_SCHEDULE'),
  ('HR_DIRECTOR','REVIEW_SCHEDULE_SWAPS'),
  ('HR_DIRECTOR','TOGGLE_SWAP_SUGGESTIONS'),
  ('HR_DIRECTOR','VIEW_AUDIT');

-- HR — Recursos Humanos (todas as lojas; sem criação/edição global de regras, sem publicação/reabertura oficial, sem exclusão definitiva, sem toggle)
insert into public.erp_role_permissions (role, permission) values
  ('HR','VIEW_BI'),
  ('HR','VIEW_STRUCTURE'),
  ('HR','CREATE_POSITIONS'),
  ('HR','VIEW_EMPLOYEES'),
  ('HR','MANAGE_EMPLOYEES_BASIC'),
  ('HR','MANAGE_EMPLOYEES_CONTRACT'),
  ('HR','VIEW_EMPLOYEE_PII'),
  ('HR','EDIT_EMPLOYEE_PII'),
  ('HR','TRANSFER_EMPLOYEES'),
  ('HR','ASSIGN_EMPLOYEE_RULES'),
  ('HR','MANAGE_UNAVAILABILITY'),
  ('HR','VIEW_RULES_SHIFTS'),
  ('HR','MANAGE_MARKET_CALENDAR'),
  ('HR','VIEW_SCHEDULE'),
  ('HR','EXPORT_SCHEDULE'),
  ('HR','EDIT_SCHEDULE'),
  ('HR','RECALCULATE_PROJECTIONS'),
  ('HR','VALIDATE_SCHEDULE'),
  ('HR','REVIEW_SCHEDULE_SWAPS');

-- DP — Departamento Pessoal (todas as lojas; ZERO escrita/validação/publicação/troca em escalas)
insert into public.erp_role_permissions (role, permission) values
  ('DP','VIEW_BI'),
  ('DP','VIEW_STRUCTURE'),
  ('DP','VIEW_EMPLOYEES'),
  ('DP','MANAGE_EMPLOYEES_BASIC'),
  ('DP','MANAGE_EMPLOYEES_CONTRACT'),
  ('DP','VIEW_EMPLOYEE_PII'),
  ('DP','EDIT_EMPLOYEE_PII'),
  ('DP','MANAGE_UNAVAILABILITY'),
  ('DP','VIEW_RULES_SHIFTS'),
  ('DP','VIEW_SCHEDULE'),
  ('DP','EXPORT_SCHEDULE');

-- DP_ASSISTANT — Auxiliar de DP (conforme vínculo; sem PII, sem exclusões, sem movimentações, sem contratos, sem escalas)
insert into public.erp_role_permissions (role, permission) values
  ('DP_ASSISTANT','VIEW_BI'),
  ('DP_ASSISTANT','VIEW_STRUCTURE'),
  ('DP_ASSISTANT','VIEW_EMPLOYEES'),
  ('DP_ASSISTANT','MANAGE_EMPLOYEES_BASIC'),
  ('DP_ASSISTANT','MANAGE_UNAVAILABILITY'),
  ('DP_ASSISTANT','VIEW_RULES_SHIFTS'),
  ('DP_ASSISTANT','VIEW_SCHEDULE'),
  ('DP_ASSISTANT','EXPORT_SCHEDULE');

-- MANAGER — Gerente de Loja (unidades vinculadas; consulta operacional + sugestão condicional de troca)
insert into public.erp_role_permissions (role, permission) values
  ('MANAGER','VIEW_BI'),
  ('MANAGER','VIEW_STRUCTURE'),
  ('MANAGER','VIEW_EMPLOYEES'),
  ('MANAGER','VIEW_RULES_SHIFTS'),
  ('MANAGER','VIEW_SCHEDULE'),
  ('MANAGER','EXPORT_SCHEDULE'),
  ('MANAGER','SUGGEST_SCHEDULE_SWAP');

-- SECTOR_LEADER — Líder de Setor (setores vinculados; mesmas permissões funcionais do MANAGER)
insert into public.erp_role_permissions (role, permission) values
  ('SECTOR_LEADER','VIEW_BI'),
  ('SECTOR_LEADER','VIEW_STRUCTURE'),
  ('SECTOR_LEADER','VIEW_EMPLOYEES'),
  ('SECTOR_LEADER','VIEW_RULES_SHIFTS'),
  ('SECTOR_LEADER','VIEW_SCHEDULE'),
  ('SECTOR_LEADER','EXPORT_SCHEDULE'),
  ('SECTOR_LEADER','SUGGEST_SCHEDULE_SWAP');

-- EMPLOYEE — Colaborador (individual; somente própria escala publicada e próprios dados)
insert into public.erp_role_permissions (role, permission) values
  ('EMPLOYEE','VIEW_OWN_SCHEDULE'),
  ('EMPLOYEE','EXPORT_SCHEDULE');

-- Compatibilidade temporária restrita (perfis antigos não-migrados: somente leitura + indisponibilidade para OPERATOR, sem escrita em escalas)
insert into public.erp_role_permissions (role, permission) values
  ('ADMIN','VIEW_BI'),('ADMIN','VIEW_STRUCTURE'),('ADMIN','VIEW_EMPLOYEES'),
  ('ADMIN','VIEW_RULES_SHIFTS'),('ADMIN','VIEW_SCHEDULE'),('ADMIN','EXPORT_SCHEDULE'),('ADMIN','VIEW_AUDIT'),
  ('OPERATOR','VIEW_BI'),('OPERATOR','VIEW_EMPLOYEES'),('OPERATOR','MANAGE_UNAVAILABILITY'),
  ('OPERATOR','VIEW_SCHEDULE'),('OPERATOR','EXPORT_SCHEDULE'),
  ('VIEWER','VIEW_BI'),('VIEWER','VIEW_SCHEDULE');

-- -----------------------------------------------------------------------------
-- 4. RESTRIÇÕES OBRIGATÓRIAS POR PERFIL (NÃO ESCALÁVEIS POR OVERRIDE)
-- -----------------------------------------------------------------------------
create or replace function private.role_forbidden_permissions(p_role text)
returns text[] language sql immutable set search_path = '' as $$
  select case p_role
    when 'MASTER' then array['TOGGLE_SWAP_SUGGESTIONS']
    when 'HR_DIRECTOR' then array['MANAGE_USERS','MANAGE_ACCESS','MANAGE_BACKUP','MANAGE_SYSTEM_SETTINGS']
    when 'HR' then array[
      'MANAGE_USERS','MANAGE_ACCESS','MANAGE_BACKUP','MANAGE_SYSTEM_SETTINGS',
      'TOGGLE_SWAP_SUGGESTIONS','MANAGE_STRUCTURE','MANAGE_RULES_SHIFTS',
      'PUBLISH_REOPEN_SCHEDULE','DELETE_EMPLOYEES'
    ]
    when 'DP' then array[
      'MANAGE_USERS','MANAGE_ACCESS','MANAGE_BACKUP','MANAGE_SYSTEM_SETTINGS',
      'TOGGLE_SWAP_SUGGESTIONS','MANAGE_STRUCTURE','CREATE_POSITIONS','MANAGE_RULES_SHIFTS',
      'MANAGE_MARKET_CALENDAR','EDIT_SCHEDULE','RECALCULATE_PROJECTIONS',
      'VALIDATE_SCHEDULE','PUBLISH_REOPEN_SCHEDULE','SUGGEST_SCHEDULE_SWAP','REVIEW_SCHEDULE_SWAPS'
    ]
    when 'DP_ASSISTANT' then array[
      'MANAGE_USERS','MANAGE_ACCESS','MANAGE_BACKUP','MANAGE_SYSTEM_SETTINGS',
      'TOGGLE_SWAP_SUGGESTIONS','MANAGE_STRUCTURE','CREATE_POSITIONS','MANAGE_RULES_SHIFTS',
      'MANAGE_MARKET_CALENDAR','MANAGE_EMPLOYEES_CONTRACT','DELETE_EMPLOYEES','TRANSFER_EMPLOYEES',
      'ASSIGN_EMPLOYEE_RULES','VIEW_EMPLOYEE_PII','EDIT_EMPLOYEE_PII',
      'EDIT_SCHEDULE','RECALCULATE_PROJECTIONS','VALIDATE_SCHEDULE','PUBLISH_REOPEN_SCHEDULE',
      'SUGGEST_SCHEDULE_SWAP','REVIEW_SCHEDULE_SWAPS'
    ]
    when 'MANAGER' then array[
      'MANAGE_USERS','MANAGE_ACCESS','MANAGE_BACKUP','MANAGE_SYSTEM_SETTINGS',
      'TOGGLE_SWAP_SUGGESTIONS','MANAGE_STRUCTURE','CREATE_POSITIONS','MANAGE_RULES_SHIFTS',
      'MANAGE_MARKET_CALENDAR','MANAGE_EMPLOYEES_BASIC','MANAGE_EMPLOYEES_CONTRACT',
      'VIEW_EMPLOYEE_PII','EDIT_EMPLOYEE_PII','DELETE_EMPLOYEES','TRANSFER_EMPLOYEES',
      'ASSIGN_EMPLOYEE_RULES','MANAGE_UNAVAILABILITY',
      'EDIT_SCHEDULE','RECALCULATE_PROJECTIONS','VALIDATE_SCHEDULE','PUBLISH_REOPEN_SCHEDULE',
      'REVIEW_SCHEDULE_SWAPS'
    ]
    when 'SECTOR_LEADER' then array[
      'MANAGE_USERS','MANAGE_ACCESS','MANAGE_BACKUP','MANAGE_SYSTEM_SETTINGS',
      'TOGGLE_SWAP_SUGGESTIONS','MANAGE_STRUCTURE','CREATE_POSITIONS','MANAGE_RULES_SHIFTS',
      'MANAGE_MARKET_CALENDAR','MANAGE_EMPLOYEES_BASIC','MANAGE_EMPLOYEES_CONTRACT',
      'VIEW_EMPLOYEE_PII','EDIT_EMPLOYEE_PII','DELETE_EMPLOYEES','TRANSFER_EMPLOYEES',
      'ASSIGN_EMPLOYEE_RULES','MANAGE_UNAVAILABILITY',
      'EDIT_SCHEDULE','RECALCULATE_PROJECTIONS','VALIDATE_SCHEDULE','PUBLISH_REOPEN_SCHEDULE',
      'REVIEW_SCHEDULE_SWAPS'
    ]
    when 'EMPLOYEE' then array[
      'MANAGE_USERS','MANAGE_ACCESS','MANAGE_BACKUP','MANAGE_SYSTEM_SETTINGS',
      'TOGGLE_SWAP_SUGGESTIONS','VIEW_BI','VIEW_STRUCTURE','MANAGE_STRUCTURE','CREATE_POSITIONS',
      'VIEW_EMPLOYEES','MANAGE_EMPLOYEES_BASIC','MANAGE_EMPLOYEES_CONTRACT',
      'VIEW_EMPLOYEE_PII','EDIT_EMPLOYEE_PII','DELETE_EMPLOYEES','TRANSFER_EMPLOYEES',
      'ASSIGN_EMPLOYEE_RULES','MANAGE_UNAVAILABILITY','VIEW_RULES_SHIFTS','MANAGE_RULES_SHIFTS',
      'MANAGE_MARKET_CALENDAR','VIEW_SCHEDULE','EDIT_SCHEDULE','RECALCULATE_PROJECTIONS',
      'VALIDATE_SCHEDULE','PUBLISH_REOPEN_SCHEDULE','SUGGEST_SCHEDULE_SWAP','REVIEW_SCHEDULE_SWAPS',
      'VIEW_AUDIT'
    ]
    else array[
      'MANAGE_USERS','MANAGE_ACCESS','MANAGE_BACKUP','MANAGE_SYSTEM_SETTINGS',
      'TOGGLE_SWAP_SUGGESTIONS','MANAGE_STRUCTURE','MANAGE_RULES_SHIFTS',
      'EDIT_SCHEDULE','RECALCULATE_PROJECTIONS','VALIDATE_SCHEDULE','PUBLISH_REOPEN_SCHEDULE',
      'REVIEW_SCHEDULE_SWAPS','DELETE_EMPLOYEES'
    ]
  end;
$$;

-- -----------------------------------------------------------------------------
-- 5. FUNÇÕES DE ESCOPO, PERMISSÃO E PERFIL ATUALIZADAS
-- -----------------------------------------------------------------------------
create or replace function private.current_scope_type()
returns text language sql stable security definer set search_path = '' as $$
  select p.scope_type
    from public.erp_profiles p
   where p.id = auth.uid()
     and private.is_active_user();
$$;

create or replace function private.effective_permissions(p_user uuid)
returns text[] language sql stable security definer set search_path = '' as $$
  select coalesce(array_agg(distinct x order by x), '{}')
    from (
      select rp.permission as x
        from public.erp_profiles p
        join public.erp_role_permissions rp on rp.role = p.role
       where p.id = p_user
      union
      select unnest(p.extra_permissions) as x
        from public.erp_profiles p
       where p.id = p_user
    ) s
   where x <> all (coalesce((select denied_permissions from public.erp_profiles where id = p_user), '{}'))
     and x <> all (coalesce((select private.role_forbidden_permissions(p2.role) from public.erp_profiles p2 where p2.id = p_user), '{}'));
$$;

create or replace function private.has_permission(p_permission text)
returns boolean language sql stable security definer set search_path = '' as $$
  select private.is_active_user()
     and exists (
       select 1 from public.erp_profiles p
        where p.id = auth.uid()
          and not (p_permission = any (p.denied_permissions))
          and not (p_permission = any (private.role_forbidden_permissions(p.role)))
          and (
            (p.role = 'MASTER' and not (p_permission = any (private.role_forbidden_permissions('MASTER'))))
            or p_permission = any (p.extra_permissions)
            or exists (
              select 1 from public.erp_role_permissions rp
               where rp.role = p.role and rp.permission = p_permission
            )
          )
     );
$$;

create or replace function private.employee_belongs_to_unit(p_emp_id text, p_unit text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
      from public.erp_partitions part
     where part.scope = p_unit
       and part.kind = 'employees'
       and exists (
         select 1
           from jsonb_array_elements(coalesce(part.data -> 'employees', '[]'::jsonb)) e
          where e ->> 'id' = p_emp_id
       )
  );
$$;

create or replace function private.can_access_unit(p_unit text)
returns boolean language sql stable security definer set search_path = '' as $$
  select private.is_active_user()
     and exists (
       select 1 from public.erp_profiles p
        where p.id = auth.uid()
          and (
            p.scope_type = 'GLOBAL'
            or (p.scope_type = 'UNIT' and p_unit = any (p.authorized_units))
            or (p.scope_type = 'SECTOR' and exists (
              select 1
                from jsonb_array_elements(coalesce(p.authorized_sectors, '[]'::jsonb)) s
               where s ->> 'unitId' = p_unit
            ))
            or (p.scope_type = 'SELF' and nullif(btrim(coalesce(p.linked_employee_id, '')), '') is not null
                and private.employee_belongs_to_unit(p.linked_employee_id, p_unit))
          )
     );
$$;

create or replace function private.can_access_sector(p_unit text, p_sector text)
returns boolean language sql stable security definer set search_path = '' as $$
  select private.is_active_user()
     and exists (
       select 1 from public.erp_profiles p
        where p.id = auth.uid()
          and (
            p.scope_type = 'GLOBAL'
            or (p.scope_type = 'UNIT' and p_unit = any (p.authorized_units))
            or (p.scope_type = 'SECTOR' and exists (
              select 1
                from jsonb_array_elements(coalesce(p.authorized_sectors, '[]'::jsonb)) s
               where s ->> 'unitId' = p_unit
                 and s ->> 'sectorId' = p_sector
            ))
          )
     );
$$;

-- Trigger de proteção de perfis atualizado para V2 + restrições obrigatórias
create or replace function private.profiles_guard()
returns trigger language plpgsql set search_path = '' as $$
declare
  v_bad text[];
  v_forbidden text[];
begin
  if current_user in ('anon', 'authenticated') then
    raise exception 'PRIVILEGE_ESCALATION_BLOCKED: perfis só podem ser alterados por funções administrativas'
      using errcode = '42501';
  end if;

  if tg_op = 'DELETE' then
    if old.role = 'MASTER' and old.status = 'ACTIVE' then
      perform pg_advisory_xact_lock(hashtext('private.last_master'));
      if not exists (select 1 from public.erp_profiles
                      where role = 'MASTER' and status = 'ACTIVE' and id <> old.id) then
        raise exception 'LAST_MASTER_PROTECTED: não é permitido excluir o último MASTER ativo';
      end if;
    end if;
    return old;
  end if;

  new.email := lower(btrim(new.email));
  new.updated_at := now();

  if new.role = 'MASTER' then
    new.scope_type := 'GLOBAL';
    new.authorized_units := '{}';
    new.authorized_sectors := '[]'::jsonb;
  elsif new.role = 'SECTOR_LEADER' then
    new.scope_type := 'SECTOR';
  elsif new.role = 'EMPLOYEE' then
    new.scope_type := 'SELF';
  end if;

  select array_agg(x) into v_bad
    from unnest(new.extra_permissions || new.denied_permissions) x
   where x not in (select code from public.erp_permissions);
  if v_bad is not null then
    raise exception 'UNKNOWN_PERMISSION: %', v_bad;
  end if;

  if new.role <> 'MASTER' and exists (
       select 1 from public.erp_permissions g
        where g.is_governance and g.code = any (new.extra_permissions)) then
    raise exception 'GOVERNANCE_PERMISSION_RESERVED: permissões de governança são exclusivas do perfil MASTER';
  end if;

  select array_agg(x) into v_forbidden
    from unnest(new.extra_permissions) x
   where x = any (private.role_forbidden_permissions(new.role));
  if v_forbidden is not null then
    raise exception 'ROLE_RESTRICTION_VIOLATION: permissões proibidas para o perfil %: %', new.role, v_forbidden;
  end if;

  if tg_op = 'UPDATE' then
    if old.role = 'MASTER' and old.status = 'ACTIVE'
       and (new.role <> 'MASTER' or new.status <> 'ACTIVE') then
      perform pg_advisory_xact_lock(hashtext('private.last_master'));
      if not exists (select 1 from public.erp_profiles
                      where role = 'MASTER' and status = 'ACTIVE' and id <> old.id) then
        raise exception 'LAST_MASTER_PROTECTED: não é permitido rebaixar ou desativar o último MASTER ativo';
      end if;
    end if;
  end if;
  return new;
end;
$$;

-- -----------------------------------------------------------------------------
-- 6. ATUALIZAÇÃO DE RLS EM `erp_partitions` E `erp_audit_logs`
-- -----------------------------------------------------------------------------
drop policy if exists partitions_read on public.erp_partitions;
create policy partitions_read on public.erp_partitions
  for select to authenticated
  using (
    private.is_active_user()
    and private.current_scope_type() in ('GLOBAL', 'UNIT')
    and (scope = 'GLOBAL' or private.can_access_unit(scope))
  );

drop policy if exists audit_read on public.erp_audit_logs;
create policy audit_read on public.erp_audit_logs
  for select to authenticated
  using (
    private.has_permission('VIEW_AUDIT')
    and (
      private.current_role_code() = 'MASTER'
      or (
        private.current_scope_type() = 'GLOBAL'
        and module not in ('BACKUP', 'ADMIN_RBAC')
      )
      or (
        private.current_scope_type() = 'UNIT'
        and unit_id is not null
        and private.can_access_unit(unit_id)
        and module not in ('BACKUP', 'ADMIN_RBAC')
      )
    )
  );

-- -----------------------------------------------------------------------------
-- 7. RPC SEGURA DE LEITURA COM ISOLAMENTO POR ESCOPO (GLOBAL / UNIT / SECTOR / SELF)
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
        -- Setores autorizados especificamente para esta unidade
        select coalesce(array_agg(distinct s ->> 'sectorId'), '{}')
          into v_sector_ids
          from jsonb_array_elements(coalesce(v_p.authorized_sectors, '[]'::jsonb)) s
         where s ->> 'unitId' = v_row.scope;

        -- Identifica colaboradores vinculados a esses setores na unidade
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
        -- EMPLOYEE só visualiza escalas OFICIALMENTE PUBLICADAS (PUBLISHED) e exclusivamente suas próprias linhas
        v_ms := v_row.data -> 'monthlySchedule';
        if coalesce(v_ms ->> 'status', '') = 'PUBLISHED' then
          select coalesce(jsonb_agg(en), '[]'::jsonb)
            into v_entries
            from jsonb_array_elements(coalesce(v_row.data -> 'entries', '[]'::jsonb)) en
           where (en ->> 'employeeId') = v_p.linked_employee_id;
          select coalesce(jsonb_agg(cs), '[]'::jsonb)
            into v_cycles
            from jsonb_array_elements(coalesce(v_row.data -> 'cycleStates', '[]'::jsonb)) cs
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
-- 8. PERMISSÕES POR PARTIÇÃO E `erp_save_batch` ENRIQUECIDO (EXCLUSIVIDADE RH + INC-01..08)
-- -----------------------------------------------------------------------------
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
    when 'schedule'         then array['EDIT_SCHEDULE','RECALCULATE_PROJECTIONS','VALIDATE_SCHEDULE','PUBLISH_REOPEN_SCHEDULE']
    else array[]::text[]
  end;
$$;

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

    -- Restrição granular em `positions`: sem CREATE_POSITIONS/MANAGE_STRUCTURE não pode criar ou remover postos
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

    -- Restrição granular em `employees`: exclusão exige DELETE_EMPLOYEES; alteração de allocations exige contrato/transferência
    if v_kind = 'employees' and v_cur.scope is not null then
      select coalesce(array_agg(x ->> 'id' order by x ->> 'id'), '{}')
        into v_old_emp_ids
        from jsonb_array_elements(coalesce(v_cur.data -> 'employees', '[]'::jsonb)) x;
      select coalesce(array_agg(x ->> 'id' order by x ->> 'id'), '{}')
        into v_new_emp_ids
        from jsonb_array_elements(coalesce(v_data -> 'employees', '[]'::jsonb)) x;

      -- Se algum colaborador existente sumiu da lista, exige DELETE_EMPLOYEES
      if exists (
        select 1 from unnest(v_old_emp_ids) oid where not (oid = any (v_new_emp_ids))
      ) and not private.has_permission('DELETE_EMPLOYEES') then
        perform private.write_audit('SEGURANCA', 'EXCLUSAO_COLABORADOR_NEGADA', 'ERP_PARTITION',
                                    v_scope || '/employees', v_scope,
                                    'Exclusão de colaborador negada sem permissão DELETE_EMPLOYEES.', 'DENIED');
        return jsonb_build_object('ok', false, 'error', 'FORBIDDEN', 'scope', v_scope, 'kind', v_kind);
      end if;

      -- Alteração de allocations exige contrato/transferência
      if (v_data -> 'allocations') is distinct from (v_cur.data -> 'allocations')
         and not private.has_any_permission(array['MANAGE_EMPLOYEES_CONTRACT','TRANSFER_EMPLOYEES','ASSIGN_EMPLOYEE_RULES']) then
        perform private.write_audit('SEGURANCA', 'ALTERACAO_ALOCACAO_NEGADA', 'ERP_PARTITION',
                                    v_scope || '/employees', v_scope,
                                    'Alteração de vínculo/alocação negada sem permissão contratual.', 'DENIED');
        return jsonb_build_object('ok', false, 'error', 'FORBIDDEN', 'scope', v_scope, 'kind', v_kind);
      end if;

      -- Imutabilidade de matrícula interna para colaboradores existentes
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
      end if;
    end if;

    -- Regras de governança e exclusividade RH da escala mensal (Seção 3)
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

      -- Se alterou entries sem transição para VALIDATED/PUBLISHED, exige EDIT_SCHEDULE ou RECALCULATE_PROJECTIONS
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

    -- Se escala estava VALIDATED e entries mudaram mantendo status VALIDATED por engano, rebaixa para DRAFT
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
    end loop;
  end if;

  return jsonb_build_object('ok', true, 'revisions', v_revs);
end;
$$;

-- -----------------------------------------------------------------------------
-- 9. CORREÇÃO DAS RPCs DE PII + OPERAÇÕES TRANSACIONAIS ATÔMICAS (INC-01, INC-05, INC-08)
-- -----------------------------------------------------------------------------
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

  if not private.has_any_permission(array['MANAGE_EMPLOYEES_BASIC','MANAGE_EMPLOYEES_CONTRACT']) then
    perform private.write_audit(
      'SEGURANCA', 'MATRICULA_NEGADA_PERMISSAO', 'EMPLOYEE', v_emp_id, v_unit_id,
      'Solicitação de matrícula negada por ausência de permissão cadastral.', 'DENIED'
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

  select registration_code into v_existing
    from public.erp_employee_registrations
   where employee_id = v_emp_id;
  if v_existing is not null then
    return jsonb_build_object('ok', true, 'registrationCode', v_existing);
  end if;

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

create or replace function public.erp_get_employee_personal_data(
  p_employee_id text,
  p_unit_id text default null
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_emp_id text := btrim(coalesce(p_employee_id, ''));
  v_row public.employee_personal_data;
  v_target_unit text;
  v_p public.erp_profiles;
begin
  if not private.is_active_user() then
    return jsonb_build_object('ok', false, 'error', 'UNAUTHENTICATED');
  end if;

  if v_emp_id = '' then
    return jsonb_build_object('ok', false, 'error', 'INVALID_PAYLOAD');
  end if;

  select * into v_p from public.erp_profiles where id = auth.uid();
  select * into v_row from public.employee_personal_data where employee_id = v_emp_id;
  v_target_unit := coalesce(v_row.unit_id, nullif(btrim(coalesce(p_unit_id, '')), ''));

  if v_p.role = 'EMPLOYEE' then
    if nullif(btrim(coalesce(v_p.linked_employee_id, '')), '') is distinct from v_emp_id then
      perform private.write_audit(
        'SEGURANCA', 'ACESSO_DADOS_PESSOAIS_NEGADO', 'EMPLOYEE', v_emp_id, v_target_unit,
        'Colaborador tentou acessar dados pessoais de outro colaborador.', 'DENIED'
      );
      return jsonb_build_object('ok', false, 'error', 'FORBIDDEN');
    end if;
  else
    if not private.has_permission('VIEW_EMPLOYEE_PII') then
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

create or replace function public.erp_upsert_employee_personal_data(p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_role text;
  v_emp_id text;
  v_unit_id text;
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

  if v_emp_id = '' or v_unit_id = '' then
    return jsonb_build_object('ok', false, 'error', 'INVALID_PAYLOAD');
  end if;

  -- Exige sempre EDIT_EMPLOYEE_PII + permissão cadastral (sem exceção para isNew, corrigindo INC-05 e INC-08)
  if not private.has_permission('EDIT_EMPLOYEE_PII')
     or not private.has_any_permission(array['MANAGE_EMPLOYEES_BASIC','MANAGE_EMPLOYEES_CONTRACT']) then
    perform private.write_audit(
      'SEGURANCA', 'EDICAO_DADOS_PESSOAIS_NEGADA', 'EMPLOYEE', v_emp_id, v_unit_id,
      'Gravação de dados pessoais protegidos negada por ausência de EDIT_EMPLOYEE_PII.', 'DENIED'
    );
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN');
  end if;

  select * into v_existing_row from public.employee_personal_data where employee_id = v_emp_id;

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

  perform private.write_audit(
    'COLABORADORES', 'ATUALIZAR_DADOS_PESSOAIS', 'EMPLOYEE', v_emp_id, v_unit_id,
    'Dados pessoais e de contato atualizados para o colaborador ' || v_emp_id || '.',
    'SUCCESS', null, null
  );

  return jsonb_build_object('ok', true);
end;
$$;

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

  if not private.has_permission('DELETE_EMPLOYEES') then
    perform private.write_audit(
      'SEGURANCA', 'EXCLUSAO_DADOS_PESSOAIS_NEGADA', 'EMPLOYEE', v_emp_id, p_unit_id,
      'Exclusão administrativa de colaborador/PII exige DELETE_EMPLOYEES.', 'DENIED'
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

-- Admissão transacional atômica (PII + partições na mesma transação — elimina PII órfão de INC-01)
create or replace function public.erp_admit_employee_atomic(
  p_personal_data jsonb,
  p_writes jsonb,
  p_audit jsonb default '[]'::jsonb
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_pii_res jsonb;
  v_batch_res jsonb;
  v_emp_id text;
  v_unit_id text;
begin
  if not private.is_active_user() then
    return jsonb_build_object('ok', false, 'error', 'UNAUTHENTICATED');
  end if;
  if not private.has_permission('MANAGE_EMPLOYEES_CONTRACT') then
    perform private.write_audit('SEGURANCA', 'ADMISSAO_NEGADA', 'EMPLOYEE', null, null,
                                'Admissão recusada: requer MANAGE_EMPLOYEES_CONTRACT.', 'DENIED');
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN');
  end if;

  if p_personal_data is not null and jsonb_typeof(p_personal_data) = 'object' then
    v_emp_id := btrim(coalesce(p_personal_data ->> 'employeeId', ''));
    v_unit_id := btrim(coalesce(p_personal_data ->> 'unitId', ''));
    v_pii_res := public.erp_upsert_employee_personal_data(p_personal_data);
    if not coalesce((v_pii_res ->> 'ok')::boolean, false) then
      return v_pii_res;
    end if;
  end if;

  v_batch_res := public.erp_save_batch(p_writes, p_audit);
  if not coalesce((v_batch_res ->> 'ok')::boolean, false) then
    if v_emp_id is not null and v_emp_id <> '' then
      delete from public.employee_personal_data where employee_id = v_emp_id;
    end if;
    return v_batch_res;
  end if;

  return v_batch_res;
end;
$$;

-- Exclusão transacional atômica (partições + PII na mesma transação — INC-05)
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

-- -----------------------------------------------------------------------------
-- 10. ATUALIZAÇÃO DE `my_profile`, `admin_list_users`, `admin_*` E `master_manage_user` (INC-03, INC-06, Seção 6)
-- -----------------------------------------------------------------------------
create or replace function public.my_profile()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_p public.erp_profiles;
begin
  if not private.session_is_valid() then
    return null;
  end if;
  select * into v_p from public.erp_profiles where id = auth.uid();
  if v_p.id is null then
    return jsonb_build_object('status', 'NO_PROFILE');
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
    'permissions', case when v_p.status = 'ACTIVE' and not v_p.must_change_password
                        then to_jsonb(private.effective_permissions(v_p.id)) else '[]'::jsonb end,
    'aal', coalesce(auth.jwt() ->> 'aal', 'aal1'),
    'mfaPolicyMode', 'OPTIONAL',
    'mfaRequired', false,
    'mfaEnrolled', exists (select 1 from auth.mfa_factors f
                            where f.user_id = v_p.id and f.status = 'verified'),
    'lastSignInAt', (select u.last_sign_in_at from auth.users u where u.id = v_p.id)
  );
end;
$$;

drop function if exists public.admin_list_users();
create or replace function public.admin_list_users()
returns table (
  id uuid, email text, full_name text, role text,
  scope_type text, authorized_units text[], authorized_sectors jsonb, linked_employee_id text,
  legacy_role text, role_migration_status text,
  extra_permissions text[], denied_permissions text[], status text,
  must_change_password boolean, invited_at timestamptz, activated_at timestamptz,
  last_sign_in_at timestamptz, mfa_enrolled boolean
) language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.has_permission('MANAGE_USERS') then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  return query
    select p.id, p.email, p.full_name, p.role,
           p.scope_type, p.authorized_units, p.authorized_sectors, p.linked_employee_id,
           p.legacy_role, p.role_migration_status,
           p.extra_permissions, p.denied_permissions, p.status, p.must_change_password,
           p.invited_at, p.activated_at, u.last_sign_in_at,
           exists (select 1 from auth.mfa_factors f where f.user_id = p.id and f.status = 'verified')
      from public.erp_profiles p
      left join auth.users u on u.id = p.id
     order by p.full_name;
end;
$$;

-- INC-03: admin_write_audit não registra VERIFIED_MFA quando sessão não está em aal2
create or replace function public.admin_write_audit(
  p_actor uuid, p_origin text, p_module text, p_action text, p_entity_type text,
  p_entity_id text, p_unit text, p_summary text, p_result text default 'SUCCESS',
  p_before jsonb default null, p_after jsonb default null
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
  v_p public.erp_profiles;
  v_verif text;
begin
  if p_actor is not null then select * into v_p from public.erp_profiles where id = p_actor; end if;
  v_verif := case
    when p_actor is null then 'SERVICE_ROLE'
    when coalesce(auth.jwt() ->> 'aal', 'aal1') = 'aal2' then 'VERIFIED_MFA'
    else 'VERIFIED_SESSION'
  end;
  insert into public.erp_audit_logs (actor_id, actor_email, actor_name, actor_role, origin_type,
                                 auth_verification, unit_id, module, action, entity_type,
                                 entity_id, result, summary, before_state, after_state)
  values (p_actor, v_p.email, v_p.full_name, v_p.role, p_origin,
          v_verif,
          left(p_unit, 60), left(p_module, 60), left(p_action, 80),
          left(p_entity_type, 60), left(p_entity_id, 120), p_result, left(p_summary, 1000),
          p_before, p_after)
  returning id into v_id;
  return v_id;
end;
$$;

create or replace function private.resolve_scope_type_for_role(p_role text, p_requested text, p_units text[])
returns text language sql immutable set search_path = '' as $$
  select case
    when p_role = 'MASTER' then 'GLOBAL'
    when p_role = 'SECTOR_LEADER' then 'SECTOR'
    when p_role = 'EMPLOYEE' then 'SELF'
    when p_role in ('HR_DIRECTOR', 'HR', 'DP') then
      case when p_requested = 'UNIT' and coalesce(cardinality(p_units), 0) > 0 then 'UNIT' else 'GLOBAL' end
    when p_role = 'DP_ASSISTANT' then
      case when p_requested = 'GLOBAL' then 'GLOBAL' else 'UNIT' end
    else 'UNIT'
  end;
$$;

-- Atualiza complete_activation para respeitar escopos V2
create or replace function public.complete_activation()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_p public.erp_profiles;
  v_has_password boolean;
begin
  if not private.session_is_valid() then raise exception 'UNAUTHENTICATED'; end if;
  select * into v_p from public.erp_profiles where id = auth.uid();
  if v_p.id is null then raise exception 'NO_PROFILE'; end if;
  if v_p.status = 'PENDING' then
    select coalesce(u.encrypted_password, '') <> '' into v_has_password from auth.users u where u.id = v_p.id;
    if not coalesce(v_has_password, false) then
      raise exception 'PASSWORD_NOT_SET: defina a senha definitiva antes de ativar a conta';
    end if;
    if v_p.scope_type = 'UNIT' and cardinality(v_p.authorized_units) = 0 then
      raise exception 'UNITS_REQUIRED: conta sem unidade autorizada não pode ser ativada';
    end if;
    if v_p.scope_type = 'SECTOR' and (jsonb_typeof(v_p.authorized_sectors) <> 'array' or jsonb_array_length(v_p.authorized_sectors) = 0) then
      raise exception 'SECTORS_REQUIRED: conta de líder sem setor autorizado não pode ser ativada';
    end if;
    if v_p.scope_type = 'SELF' and nullif(btrim(coalesce(v_p.linked_employee_id, '')), '') is null then
      raise exception 'EMPLOYEE_LINK_REQUIRED: conta de colaborador exige vínculo individual';
    end if;
    update public.erp_profiles set status = 'ACTIVE', activated_at = now() where id = v_p.id;
    perform private.write_audit('ADMIN_RBAC', 'ATIVAR_CONTA', 'USER_PROFILE', v_p.id::text, null,
                                'Conta ativada após definição da senha definitiva: ' || v_p.email,
                                'SUCCESS', null, null, 'AUTH_EVENT');
  end if;
  return public.my_profile();
end;
$$;

drop function if exists public.admin_create_profile(uuid,uuid,text,text,text,text[],text[],text[]);
create or replace function public.admin_create_profile(
  p_actor uuid, p_user_id uuid, p_email text, p_full_name text, p_role text,
  p_units text[], p_extra text[] default '{}', p_denied text[] default '{}',
  p_scope_type text default null, p_authorized_sectors jsonb default '[]'::jsonb,
  p_linked_employee_id text default null
) returns public.erp_profiles language plpgsql security definer set search_path = '' as $$
declare
  v_row public.erp_profiles;
  v_scope text;
  v_units text[];
  v_sectors jsonb;
  v_emp_id text;
begin
  perform private.assert_actor_master(p_actor);
  if p_role not in (
    'MASTER','HR_DIRECTOR','HR','DP','DP_ASSISTANT','MANAGER','SECTOR_LEADER','EMPLOYEE',
    'ADMIN','OPERATOR','VIEWER'
  ) then
    raise exception 'INVALID_ROLE';
  end if;

  v_units := coalesce(p_units, '{}');
  v_scope := private.resolve_scope_type_for_role(p_role, p_scope_type, v_units);
  v_sectors := case when v_scope = 'SECTOR' then coalesce(p_authorized_sectors, '[]'::jsonb) else '[]'::jsonb end;
  v_emp_id := case when v_scope = 'SELF' then nullif(btrim(coalesce(p_linked_employee_id, '')), '') else null end;

  if v_scope = 'UNIT' and coalesce(cardinality(v_units), 0) = 0 then
    raise exception 'UNITS_REQUIRED: informe ao menos uma unidade autorizada';
  end if;
  if v_scope = 'SECTOR' and (jsonb_typeof(v_sectors) <> 'array' or jsonb_array_length(v_sectors) = 0) then
    raise exception 'SECTORS_REQUIRED: informe ao menos um setor autorizado';
  end if;
  if v_scope = 'SELF' and v_emp_id is null then
    raise exception 'EMPLOYEE_LINK_REQUIRED: vincule o colaborador à conta';
  end if;

  if v_scope = 'SECTOR' then
    select coalesce(array_agg(distinct s ->> 'unitId'), '{}') into v_units
      from jsonb_array_elements(v_sectors) s;
  elsif v_scope in ('GLOBAL', 'SELF') then
    v_units := '{}';
  end if;

  insert into public.erp_profiles (
    id, email, full_name, role, scope_type, authorized_units, authorized_sectors,
    linked_employee_id, legacy_role, role_migration_status,
    extra_permissions, denied_permissions, status, created_by
  )
  values (
    p_user_id, p_email, btrim(p_full_name), p_role, v_scope, v_units, v_sectors,
    v_emp_id, null,
    case when p_role in ('ADMIN','OPERATOR','VIEWER') then 'PENDING_REVIEW' else 'CONFIRMED' end,
    coalesce(p_extra, '{}'), coalesce(p_denied, '{}'), 'PENDING', p_actor
  )
  returning * into v_row;

  perform public.admin_write_audit(p_actor, 'ADMIN_FUNCTION', 'ADMIN_RBAC', 'CRIAR_CONTA_PENDENTE',
    'USER_PROFILE', p_user_id::text, null,
    'Conta criada para ' || v_row.email || ' com perfil ' || p_role || ' (escopo ' || v_scope || ').',
    'SUCCESS', null,
    jsonb_build_object('role', p_role, 'scopeType', v_scope, 'units', v_row.authorized_units, 'sectors', v_sectors, 'linkedEmployeeId', v_emp_id));
  return v_row;
end;
$$;

drop function if exists public.admin_update_profile(uuid,uuid,text,text,text[],text[],text[]);
create or replace function public.admin_update_profile(
  p_actor uuid, p_user_id uuid, p_full_name text, p_role text, p_units text[],
  p_extra text[] default '{}', p_denied text[] default '{}',
  p_scope_type text default null, p_authorized_sectors jsonb default '[]'::jsonb,
  p_linked_employee_id text default null, p_confirm_migration boolean default true
) returns public.erp_profiles language plpgsql security definer set search_path = '' as $$
declare
  v_old public.erp_profiles;
  v_new public.erp_profiles;
  v_scope text;
  v_units text[];
  v_sectors jsonb;
  v_emp_id text;
  v_mig_status text;
begin
  perform private.assert_actor_master(p_actor);
  select * into v_old from public.erp_profiles where id = p_user_id for update;
  if v_old.id is null then raise exception 'USER_NOT_FOUND'; end if;

  if p_role not in (
    'MASTER','HR_DIRECTOR','HR','DP','DP_ASSISTANT','MANAGER','SECTOR_LEADER','EMPLOYEE',
    'ADMIN','OPERATOR','VIEWER'
  ) then
    raise exception 'INVALID_ROLE';
  end if;

  v_units := coalesce(p_units, '{}');
  v_scope := private.resolve_scope_type_for_role(p_role, p_scope_type, v_units);
  v_sectors := case when v_scope = 'SECTOR' then coalesce(p_authorized_sectors, '[]'::jsonb) else '[]'::jsonb end;
  v_emp_id := case when v_scope = 'SELF' then nullif(btrim(coalesce(p_linked_employee_id, '')), '') else null end;

  if v_scope = 'SECTOR' then
    select coalesce(array_agg(distinct s ->> 'unitId'), '{}') into v_units
      from jsonb_array_elements(v_sectors) s;
  elsif v_scope in ('GLOBAL', 'SELF') then
    v_units := '{}';
  end if;

  if p_actor = p_user_id and (
       p_role <> v_old.role
       or v_scope <> v_old.scope_type
       or v_units is distinct from v_old.authorized_units
       or v_sectors is distinct from v_old.authorized_sectors
       or v_emp_id is distinct from v_old.linked_employee_id
       or coalesce(p_extra,'{}') is distinct from v_old.extra_permissions
       or coalesce(p_denied,'{}') is distinct from v_old.denied_permissions
     ) then
    raise exception 'SELF_PRIVILEGE_CHANGE_BLOCKED: ninguém altera o próprio perfil, escopo ou permissões';
  end if;

  if v_old.status = 'ACTIVE' then
    if v_scope = 'UNIT' and coalesce(cardinality(v_units), 0) = 0 then
      raise exception 'UNITS_REQUIRED: informe ao menos uma unidade autorizada';
    end if;
    if v_scope = 'SECTOR' and (jsonb_typeof(v_sectors) <> 'array' or jsonb_array_length(v_sectors) = 0) then
      raise exception 'SECTORS_REQUIRED: informe ao menos um setor autorizado';
    end if;
    if v_scope = 'SELF' and v_emp_id is null then
      raise exception 'EMPLOYEE_LINK_REQUIRED: vincule o colaborador à conta';
    end if;
  end if;

  v_mig_status := case
    when p_role in ('MASTER','HR_DIRECTOR','HR','DP','DP_ASSISTANT','MANAGER','SECTOR_LEADER','EMPLOYEE') and p_confirm_migration then 'CONFIRMED'
    else v_old.role_migration_status
  end;

  update public.erp_profiles
     set full_name = btrim(p_full_name),
         role = p_role,
         scope_type = v_scope,
         authorized_units = v_units,
         authorized_sectors = v_sectors,
         linked_employee_id = v_emp_id,
         role_migration_status = v_mig_status,
         extra_permissions = coalesce(p_extra, '{}'),
         denied_permissions = coalesce(p_denied, '{}')
   where id = p_user_id returning * into v_new;

  perform public.admin_write_audit(p_actor, 'ADMIN_FUNCTION', 'ADMIN_RBAC', 'ATUALIZAR_ACESSO',
    'USER_PROFILE', p_user_id::text, null,
    'Acesso atualizado de ' || v_new.email || ': perfil ' || v_old.role || ' → ' || v_new.role || ' (escopo ' || v_scope || ').',
    'SUCCESS',
    jsonb_build_object('role', v_old.role, 'scopeType', v_old.scope_type, 'units', v_old.authorized_units, 'sectors', v_old.authorized_sectors, 'linkedEmployeeId', v_old.linked_employee_id, 'extra', v_old.extra_permissions, 'denied', v_old.denied_permissions),
    jsonb_build_object('role', v_new.role, 'scopeType', v_new.scope_type, 'units', v_new.authorized_units, 'sectors', v_new.authorized_sectors, 'linkedEmployeeId', v_new.linked_employee_id, 'extra', v_new.extra_permissions, 'denied', v_new.denied_permissions));

  delete from auth.sessions where user_id = p_user_id;
  return v_new;
end;
$$;

-- INC-06: sincroniza banned_until em set_status e audita reset_credentials com mustChangePassword=false
create or replace function public.admin_set_status(
  p_actor uuid, p_user_id uuid, p_status text, p_reason text default null
) returns public.erp_profiles language plpgsql security definer set search_path = '' as $$
declare
  v_old public.erp_profiles;
  v_new public.erp_profiles;
begin
  perform private.assert_actor_master(p_actor);
  if p_status not in ('ACTIVE','SUSPENDED','DEACTIVATED') then raise exception 'INVALID_STATUS'; end if;
  select * into v_old from public.erp_profiles where id = p_user_id for update;
  if v_old.id is null then raise exception 'USER_NOT_FOUND'; end if;
  if p_actor = p_user_id and p_status <> 'ACTIVE' then
    raise exception 'SELF_DEACTIVATION_BLOCKED: não é permitido desativar a própria conta';
  end if;
  if v_old.status = 'PENDING' and p_status = 'ACTIVE' then
    raise exception 'PENDING_MUST_SET_PASSWORD: a ativação ocorre quando o operador define a senha';
  end if;
  update public.erp_profiles
     set status = p_status,
         deactivated_at = case when p_status = 'ACTIVE' then null else now() end
   where id = p_user_id returning * into v_new;

  update auth.users
     set banned_until = case when p_status = 'ACTIVE' then null else now() + interval '100 years' end
   where id = p_user_id;

  if p_status <> 'ACTIVE' then
    delete from auth.sessions where user_id = p_user_id;
  end if;
  perform public.admin_write_audit(p_actor, 'ADMIN_FUNCTION', 'ADMIN_RBAC',
    case p_status when 'ACTIVE' then 'REATIVAR_CONTA' when 'SUSPENDED' then 'SUSPENDER_CONTA' else 'DESATIVAR_CONTA' end,
    'USER_PROFILE', p_user_id::text, null,
    'Situação da conta ' || v_new.email || ': ' || v_old.status || ' → ' || p_status ||
      coalesce(' (' || p_reason || ')', ''),
    'SUCCESS', jsonb_build_object('status', v_old.status), jsonb_build_object('status', v_new.status));
  return v_new;
end;
$$;

create or replace function public.master_manage_user(p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := auth.uid();
  v_action text := coalesce(p_payload ->> 'action', '');
  v_user_id uuid;
  v_email text;
  v_full_name text;
  v_role text;
  v_scope_type text;
  v_sectors jsonb;
  v_linked_emp text;
  v_status text;
  v_reason text;
  v_password text;
  v_units text[];
  v_extra text[];
  v_denied text[];
  v_must_change boolean;
  v_row public.erp_profiles;
  v_revoked integer;
begin
  if not private.is_active_user() then
    return jsonb_build_object('ok', false, 'error', 'UNAUTHENTICATED', 'message', 'Sessão inválida ou expirada.');
  end if;

  perform private.assert_actor_master(v_actor);

  if v_action = 'invite' or v_action = 'create_profile' then
    v_user_id := nullif(btrim(coalesce(p_payload ->> 'userId', '')), '')::uuid;
    v_email := lower(btrim(coalesce(p_payload ->> 'email', '')));
    v_full_name := btrim(coalesce(p_payload ->> 'fullName', ''));
    v_role := upper(btrim(coalesce(p_payload ->> 'role', 'EMPLOYEE')));
    v_scope_type := nullif(upper(btrim(coalesce(p_payload ->> 'scopeType', ''))), '');
    v_sectors := coalesce(p_payload -> 'authorizedSectors', '[]'::jsonb);
    v_linked_emp := nullif(btrim(coalesce(p_payload ->> 'linkedEmployeeId', '')), '');
    v_password := nullif(coalesce(p_payload ->> 'password', ''), '');
    v_must_change := coalesce((p_payload ->> 'mustChangePassword')::boolean, true);

    if v_user_id is null and v_email <> '' then
      select id into v_user_id from auth.users where lower(email) = v_email limit 1;
    end if;

    if v_user_id is null then
      return jsonb_build_object('ok', false, 'error', 'AUTH_USER_NOT_FOUND', 'message', 'Identidade não localizada em auth.users.');
    end if;

    update auth.users
       set email_confirmed_at = coalesce(email_confirmed_at, now())
     where id = v_user_id;

    if v_password is not null then
      begin
        update auth.users
           set encrypted_password = extensions.crypt(v_password, extensions.gen_salt('bf', 10))
         where id = v_user_id;
      exception
        when others then
          null;
      end;
    end if;

    select coalesce(array_agg(x), '{}') into v_units
      from jsonb_array_elements_text(coalesce(p_payload -> 'authorizedUnits', '[]'::jsonb)) as t(x);
    select coalesce(array_agg(x), '{}') into v_extra
      from jsonb_array_elements_text(coalesce(p_payload -> 'extraPermissions', '[]'::jsonb)) as t(x);
    select coalesce(array_agg(x), '{}') into v_denied
      from jsonb_array_elements_text(coalesce(p_payload -> 'deniedPermissions', '[]'::jsonb)) as t(x);

    if exists (select 1 from public.erp_profiles where id = v_user_id) then
      v_row := public.admin_update_profile(
        v_actor, v_user_id, v_full_name, v_role, v_units, v_extra, v_denied,
        v_scope_type, v_sectors, v_linked_emp, true
      );
    else
      v_row := public.admin_create_profile(
        v_actor, v_user_id, v_email, v_full_name, v_role, v_units, v_extra, v_denied,
        v_scope_type, v_sectors, v_linked_emp
      );
    end if;

    if v_must_change then
      perform public.admin_flag_credential_reset(v_actor, v_user_id);
    else
      update public.erp_profiles
         set status = 'ACTIVE',
             must_change_password = false,
             activated_at = coalesce(activated_at, now())
       where id = v_user_id;
      delete from private.credential_resets where user_id = v_user_id;
    end if;

    select * into v_row from public.erp_profiles where id = v_user_id;
    return jsonb_build_object('ok', true, 'profile', row_to_json(v_row));
  end if;

  if v_action = 'update_profile' then
    v_user_id := (p_payload ->> 'userId')::uuid;
    v_full_name := btrim(coalesce(p_payload ->> 'fullName', ''));
    v_role := upper(btrim(coalesce(p_payload ->> 'role', 'EMPLOYEE')));
    v_scope_type := nullif(upper(btrim(coalesce(p_payload ->> 'scopeType', ''))), '');
    v_sectors := coalesce(p_payload -> 'authorizedSectors', '[]'::jsonb);
    v_linked_emp := nullif(btrim(coalesce(p_payload ->> 'linkedEmployeeId', '')), '');

    select coalesce(array_agg(x), '{}') into v_units
      from jsonb_array_elements_text(coalesce(p_payload -> 'authorizedUnits', '[]'::jsonb)) as t(x);
    select coalesce(array_agg(x), '{}') into v_extra
      from jsonb_array_elements_text(coalesce(p_payload -> 'extraPermissions', '[]'::jsonb)) as t(x);
    select coalesce(array_agg(x), '{}') into v_denied
      from jsonb_array_elements_text(coalesce(p_payload -> 'deniedPermissions', '[]'::jsonb)) as t(x);

    v_row := public.admin_update_profile(
      v_actor, v_user_id, v_full_name, v_role, v_units, v_extra, v_denied,
      v_scope_type, v_sectors, v_linked_emp, coalesce((p_payload ->> 'confirmMigration')::boolean, true)
    );

    return jsonb_build_object('ok', true, 'profile', row_to_json(v_row));
  end if;

  if v_action = 'set_status' then
    v_user_id := (p_payload ->> 'userId')::uuid;
    v_status := upper(btrim(coalesce(p_payload ->> 'status', '')));
    v_reason := nullif(btrim(coalesce(p_payload ->> 'reason', '')), '');

    v_row := public.admin_set_status(v_actor, v_user_id, v_status, v_reason);
    return jsonb_build_object('ok', true, 'profile', row_to_json(v_row));
  end if;

  if v_action = 'revoke_sessions' then
    v_user_id := (p_payload ->> 'userId')::uuid;
    v_revoked := public.admin_revoke_sessions(v_actor, v_user_id);
    return jsonb_build_object('ok', true, 'revokedSessions', coalesce(v_revoked, 0));
  end if;

  if v_action = 'reset_credentials' then
    v_user_id := (p_payload ->> 'userId')::uuid;
    v_password := nullif(coalesce(p_payload ->> 'password', ''), '');
    v_must_change := coalesce((p_payload ->> 'mustChangePassword')::boolean, true);

    select email into v_email from public.erp_profiles where id = v_user_id;
    if v_email is null then
      return jsonb_build_object('ok', false, 'error', 'USER_NOT_FOUND', 'message', 'Operador não localizado.');
    end if;

    update auth.users
       set email_confirmed_at = coalesce(email_confirmed_at, now())
     where id = v_user_id;

    if v_password is not null then
      begin
        update auth.users
           set encrypted_password = extensions.crypt(v_password, extensions.gen_salt('bf', 10))
         where id = v_user_id;
      exception
        when others then
          null;
      end;
    end if;

    if v_must_change then
      perform public.admin_flag_credential_reset(v_actor, v_user_id);
    else
      update public.erp_profiles
         set status = 'ACTIVE',
             must_change_password = false,
             activated_at = coalesce(activated_at, now())
       where id = v_user_id;
      delete from private.credential_resets where user_id = v_user_id;
      delete from auth.sessions where user_id = v_user_id;
      perform public.admin_write_audit(
        v_actor, 'ADMIN_FUNCTION', 'ADMIN_RBAC', 'REDEFINIR_CREDENCIAIS',
        'USER_PROFILE', v_user_id::text, null,
        'Credenciais de ' || v_email || ' redefinidas pelo MASTER (ativação imediata).'
      );
    end if;

    return jsonb_build_object('ok', true);
  end if;

  return jsonb_build_object('ok', false, 'error', 'UNKNOWN_ACTION', 'message', 'Ação administrativa desconhecida.');
exception
  when others then
    return jsonb_build_object('ok', false, 'error', 'ADMIN_RPC_ERROR', 'message', sqlerrm);
end;
$$;

create or replace function public.admin_activate_custom_user(
  p_actor uuid,
  p_user_id uuid
) returns public.erp_profiles language plpgsql security definer set search_path = '' as $$
declare
  v_row public.erp_profiles;
begin
  perform private.assert_actor_master(p_actor);

  update auth.users
     set email_confirmed_at = coalesce(email_confirmed_at, now()),
         banned_until = null
   where id = p_user_id;

  update public.erp_profiles
     set status = 'ACTIVE',
         must_change_password = false,
         activated_at = coalesce(activated_at, now()),
         deactivated_at = null
   where id = p_user_id
   returning * into v_row;

  if v_row.id is null then
    raise exception 'USER_NOT_FOUND';
  end if;

  delete from private.credential_resets where user_id = p_user_id;

  perform public.admin_write_audit(
    p_actor,
    'ADMIN_FUNCTION',
    'ADMIN_RBAC',
    'ATIVAR_CONTA_SENHA_MANUAL',
    'USER_PROFILE',
    p_user_id::text,
    null,
    'Conta ' || v_row.email || ' ativada com senha definida manualmente pelo MASTER.'
  );

  return v_row;
end;
$$;

-- -----------------------------------------------------------------------------
-- 11. PRIVILÉGIOS DE EXECUÇÃO E RELOAD DE SCHEMA
-- -----------------------------------------------------------------------------
revoke execute on all functions in schema private from public, anon, authenticated;
grant execute on function
  private.session_is_valid(),
  private.is_active_user(),
  private.current_role_code(),
  private.current_scope_type(),
  private.has_permission(text),
  private.has_any_permission(text[]),
  private.can_access_unit(text),
  private.can_access_sector(text, text),
  private.role_forbidden_permissions(text),
  private.resolve_scope_type_for_role(text, text, text[])
  to authenticated, service_role;

revoke execute on function
  public.admin_create_profile(uuid,uuid,text,text,text,text[],text[],text[],text,jsonb,text),
  public.admin_update_profile(uuid,uuid,text,text,text[],text[],text[],text,jsonb,text,boolean),
  public.admin_activate_custom_user(uuid,uuid)
  from public, anon, authenticated;
grant execute on function
  public.admin_create_profile(uuid,uuid,text,text,text,text[],text[],text[],text,jsonb,text),
  public.admin_update_profile(uuid,uuid,text,text,text[],text[],text[],text,jsonb,text,boolean),
  public.admin_activate_custom_user(uuid,uuid)
  to service_role;

revoke execute on function
  public.erp_load_authorized_partitions(),
  public.erp_admit_employee_atomic(jsonb,jsonb,jsonb),
  public.erp_delete_employee_atomic(text,text,jsonb,jsonb)
  from public, anon;
grant execute on function
  public.erp_load_authorized_partitions(),
  public.erp_admit_employee_atomic(jsonb,jsonb,jsonb),
  public.erp_delete_employee_atomic(text,text,jsonb,jsonb)
  to authenticated;

notify pgrst, 'reload schema';
