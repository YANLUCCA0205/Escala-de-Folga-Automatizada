# Auditoria Completa de Níveis de Acesso, Escopo e Permissões (Diagnóstico)

> **Natureza deste documento:** Diagnóstico técnico estritamente somente leitura (**nenhuma permissão, política RLS, função RPC ou guarda de UI foi alterada nesta etapa**). Todas as conclusões abaixo refletem exclusivamente o código-fonte, migrações SQL, Edge Functions e backend local presentes no repositório. Itens dependentes do ambiente remoto ou de runtime que não puderam ser verificados estaticamente estão explicitamente marcados como **`NÃO VERIFICADO`**.

---

## 1. Relação Completa dos Níveis de Acesso

### 1.1 Perfis Funcionais da Aplicação (RBAC)

Não existe no código-fonte JavaScript/TypeScript nem no banco PostgreSQL/Supabase nenhum identificador técnico chamado `RH` ou `HR`. Na prática operacional do sistema, usuários descritos como **"RH"** são alocados conforme a atribuição abaixo:

- **RH Regional / Gerente de Loja:** perfil técnico **`MANAGER`** (referenciado explicitamente em `docs/ai-tutorials/USER_JOURNEYS.md` L83 como *"Gerente de Loja / RH Regional"*).
- **RH Operacional / Apoio de Unidade:** perfil técnico **`OPERATOR`**.
- **RH Corporativo / TI / Governança:** perfil técnico **`MASTER`** (referenciado em `AuthPages.jsx` L254 como *"TI / RH Corporativo"*) ou **`ADMIN`** (quando restrito a unidades específicas e sem acesso a módulos de governança).

| Identificador Técnico | Nome / Rótulo (UI) | Hierarquia (`rank`) | Finalidade Principal | Permissões RBAC Concedidas por Padrão (`17` totais) | Escopo Geográfico Padrão |
| :--- | :--- | :---: | :--- | :--- | :--- |
| **`MASTER`** | Master / Governança Global | **100** | Governança corporativa, administração de usuários, perfis/permissões, backups, parâmetros do sistema e operação irrestrita | Todas as **17** permissões (inclui as 4 permissões exclusivas de governança: `MANAGE_USERS`, `MANAGE_ACCESS`, `MANAGE_BACKUP`, `MANAGE_SYSTEM_SETTINGS`) + simulação RBAC (`canSimulateRbacRole`) | **Global** (`authorized_units = '{}'` e acesso a partições `GLOBAL` + todas as unidades) |
| **`ADMIN`** | Administrador / Administração Operacional | **80** | Administração operacional multi-módulo sem governança de acessos/infraestrutura | **13** permissões (`VIEW_BI`, `MANAGE_STRUCTURE`, `CREATE_POSITIONS`, `MANAGE_EMPLOYEES`, `VIEW_EMPLOYEE_PII`, `TRANSFER_EMPLOYEES`, `MANAGE_UNAVAILABILITY`, `MANAGE_RULES_SHIFTS`, `MANAGE_MARKET_CALENDAR`, `EDIT_SCHEDULE`, `RECALCULATE_PROJECTIONS`, `VALIDATE_PUBLISH_SCHEDULE`, `VIEW_AUDIT`) | **Por unidade** (`authorized_units`), **exceto** catálogos globais (`GLOBAL/structure`, `GLOBAL/rules`) onde atua globalmente |
| **`MANAGER`** | Gestor / Gestão Operacional *(mapeamento típico de RH Regional)* | **60** | Gestão diária da unidade: colaboradores (incl. PII e transferências), postos, indisponibilidades, calendário e escalas (incluindo publicação) | **10** permissões (`VIEW_BI`, `CREATE_POSITIONS`, `MANAGE_EMPLOYEES`, `VIEW_EMPLOYEE_PII`, `TRANSFER_EMPLOYEES`, `MANAGE_UNAVAILABILITY`, `MANAGE_MARKET_CALENDAR`, `EDIT_SCHEDULE`, `RECALCULATE_PROJECTIONS`, `VALIDATE_PUBLISH_SCHEDULE`) | **Por unidade** (`authorized_units`) — sem `MANAGE_STRUCTURE`, `MANAGE_RULES_SHIFTS`, `VIEW_AUDIT` ou governança |
| **`OPERATOR`** | Operador / Operação *(mapeamento eventual de RH operacional)* | **40** | Operação rotineira de escala, lançamento de afastamentos/férias e cadastros básicos operacionais | **5** permissões (`VIEW_BI`, `MANAGE_EMPLOYEES`, `MANAGE_UNAVAILABILITY`, `EDIT_SCHEDULE`, `RECALCULATE_PROJECTIONS`) | **Por unidade** (`authorized_units`) — sem PII para visualização/edição pós-cadastro, sem criação oficial de posto (`CREATE_POSITIONS`), sem transferência, sem publicação |
| **`VIEWER`** | Consulta | **20** | Leitura de dashboards e consulta somente leitura das telas visíveis | **1** permissão (`VIEW_BI`) | **Por unidade** (`authorized_units`) |

### 1.2 Perfis Técnicos do Banco / API e Estados de Conta

| Camada / Tipo | Identificador | Papel e Restrição |
| :--- | :--- | :--- |
| **PostgreSQL Role** | `anon` | Sem `GRANT` nas tabelas, schemas `private` ou RPCs operacionais do ERP (`20261201000100_security_foundation.sql`). |
| **PostgreSQL Role** | `authenticated` | Sujeito a RLS (`SELECT` em 6 tabelas) e execução de 16 RPCs com checagem `private.has_permission` / `private.has_unit_access` / `private.session_is_valid`. |
| **PostgreSQL Role** | `service_role` | `BYPASSRLS`; acesso exclusivo às 8 RPCs `admin_*` e usado pela Edge Function `admin-users` e pelo backend local (`server/erpBackend.mjs`). |
| **Status de Conta** (`erp_profiles.status`) | `ACTIVE` | Único status que satisfaz `private.session_is_valid()` (`20261201000100_security_foundation.sql` L171-180). |
| **Status de Conta** (`erp_profiles.status`) | `PENDING` | Aguardando conclusão de ativação / primeiro acesso; bloqueado para mutações e leitura via `authenticated`. |
| **Status de Conta** (`erp_profiles.status`) | `SUSPENDED` / `DEACTIVATED` | Conta suspensa ou inativada; bloqueada em `private.session_is_valid()`. |
| **Estado Sintético** | `NO_PROFILE` | Usuário autenticado no Auth sem registro correspondente em `erp_profiles`. |
| **Compatibilidade Legada** | `role` / `roleProfile` (v7/v8) | `20261028_erp_complete_schema.sql` (L273-274) definia apenas `ADMIN`, `MANAGER`, `OPERATOR`, `VIEWER`; `erpRepository.js` mantém normalização dos aliases `role` e `roleProfile`. |

### 1.3 Catálogo Técnico das 17 Permissões Base (`erp_permissions`)

Definidas em `src/services/erpRepository.js` (L43-86), `supabase/migrations/20261201000100_security_foundation.sql` (L37-92) e `supabase/migrations/20261202000100_employee_registry_and_pii_security.sql` (L16):

- **Operacionais / Visão / Auditoria (13):** `VIEW_BI`, `MANAGE_STRUCTURE`, `CREATE_POSITIONS`, `MANAGE_EMPLOYEES`, `VIEW_EMPLOYEE_PII`, `TRANSFER_EMPLOYEES`, `MANAGE_UNAVAILABILITY`, `MANAGE_RULES_SHIFTS`, `MANAGE_MARKET_CALENDAR`, `EDIT_SCHEDULE`, `RECALCULATE_PROJECTIONS`, `VALIDATE_PUBLISH_SCHEDULE`, `VIEW_AUDIT`.
- **Governança (`is_governance = true`, exclusivas de `MASTER`, 4):** `MANAGE_USERS`, `MANAGE_ACCESS`, `MANAGE_BACKUP`, `MANAGE_SYSTEM_SETTINGS`.
- **Overrides por usuário (`erp_profiles`):** `extra_permissions` (adiciona permissões ao perfil base) e `denied_permissions` (revoga permissões; **`denied` prevalece** sobre papel base e `extra`). O trigger `private.profiles_guard` impede que permissões `is_governance = true` sejam atribuídas a perfis não-`MASTER`.

---

## 2. Matriz de Permissões Efetivas (Individualizadas por Operação)

> **Convenção da matriz:**
> - **UI (Visível / Habilitado):** o que o usuário enxerga e consegue acionar na interface sem bloqueio visual.
> - **Cliente / Repo:** guarda em `App.jsx` (`handleMutateDb`) ou `erpRepository.js` / `authService.js`.
> - **Servidor / DB:** validação efetiva em PostgreSQL (`RLS` / `RPC` / `private.partition_permissions` / Edge Function `admin-users` / `server/erpBackend.mjs`).
> - **Efetivo:** resultado real fim-a-fim no ambiente Supabase com perfil padrão (sem `extra_permissions`/`denied_permissions`). Legenda: **`SIM`** = permitido; **`NÃO`** = bloqueado; **`PARCIAL`** = permitido sob condição ou falha em subetapa/gravação acoplada; **`NÃO VERIFICADO`** = depende de estado/configuração externa.

### 2.1 Autenticação, Sessão, Navegação e Painel BI

| ID Permissão | Módulo / Tela | Operação Individualizada | `MASTER` | `ADMIN` | `MANAGER` (RH Reg.) | `OPERATOR` (RH Op.) | `VIEWER` | Notas UI vs Efetivo |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| `PERM-AUTH-001` | Login / Auth | Autenticar com e-mail e senha | SIM | SIM | SIM | SIM | SIM | Bloqueado pós-login se `status != ACTIVE` (`session_is_valid`). |
| `PERM-AUTH-002` | Login / Auth | Solicitar recuperação de senha por e-mail | SIM | SIM | SIM | SIM | SIM | Fluxo Auth padrão; política do Auth remoto: **`NÃO VERIFICADO`**. |
| `PERM-AUTH-003` | Auth / Primeiro Acesso | Concluir cadastro de senha no primeiro acesso (`PENDING` -> `ACTIVE`) | SIM | SIM | SIM | SIM | SIM | Sem exigência real de MFA no SQL (`recent_mfa` retorna `session_is_valid()`). |
| `PERM-AUTH-004` | Header / Sessão | Visualizar perfil e trocar unidade operacional selecionada | SIM | SIM | SIM | SIM | SIM | Restrito às unidades de `authorized_units` (exceto `MASTER` = todas). |
| `PERM-AUTH-005` | Header / Governança | Simular visualização de outro perfil RBAC (`previewRole`) | SIM | NÃO | NÃO | NÃO | NÃO | Exclusivo `MASTER` (`canSimulateRbacRole`). Em preview `ADMIN`, `canAdminDelete` falha (`INC-05`). |
| `PERM-BI-001` | BI / Indicadores | Visualizar indicadores, cobertura e metas (`VIEW_BI`) | SIM | SIM | SIM | SIM | SIM | UI exige `VIEW_BI`; leitura de dados vem do snapshot autorizado por RLS. |
| `PERM-BI-002` | BI / Indicadores | Exportar ou consultar dados detalhados da unidade selecionada | SIM | SIM | SIM | SIM | SIM | Leitura restrita às partições das unidades em `authorized_units`. |

### 2.2 Estrutura Organizacional e Postos (`OrganizationAndPositionsModule.jsx`)

| ID Permissão | Módulo / Tela | Operação Individualizada | `MASTER` | `ADMIN` | `MANAGER` (RH Reg.) | `OPERATOR` (RH Op.) | `VIEWER` | Notas UI vs Efetivo |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| `PERM-ORG-001` | Estrutura & Postos | Visualizar módulo no menu lateral e abrir tela | SIM | SIM | SIM | SIM | NÃO | `navigation.js`: exige `VIEW_BI` ou gestão; na prática exige `MANAGE_STRUCTURE`, `CREATE_POSITIONS`, `MANAGE_EMPLOYEES` ou `TRANSFER_EMPLOYEES`. |
| `PERM-ORG-002` | Estrutura (Empresas) | Cadastrar empresa (`CRIAR_EMPRESA` -> `GLOBAL/structure`) | SIM | SIM | NÃO | NÃO | NÃO | **UI exibe botões/formulários para `MANAGER` e `OPERATOR`** (sem guardas no componente). Servidor exige `MANAGE_STRUCTURE`. |
| `PERM-ORG-003` | Estrutura (Empresas) | Editar empresa (`EDITAR_EMPRESA` -> `GLOBAL/structure`) | SIM | SIM | NÃO | NÃO | NÃO | Idem `PERM-ORG-002`: `ADMIN` edita globalmente apesar de perfil de unidade (`INC-07`). |
| `PERM-ORG-004` | Estrutura (Empresas) | Excluir empresa (`EXCLUIR_EMPRESA` -> `GLOBAL/structure`) | SIM | SIM | NÃO | NÃO | NÃO | UI aberta; servidor exige `MANAGE_STRUCTURE`. |
| `PERM-ORG-005` | Estrutura (Unidades) | Cadastrar unidade (`CRIAR_UNIDADE` -> `GLOBAL/structure`) | SIM | SIM | NÃO | NÃO | NÃO | Idem `PERM-ORG-002`. |
| `PERM-ORG-006` | Estrutura (Unidades) | Editar unidade (`EDITAR_UNIDADE` -> `GLOBAL/structure`) | SIM | SIM | NÃO | NÃO | NÃO | Idem `PERM-ORG-002`. |
| `PERM-ORG-007` | Estrutura (Unidades) | Excluir unidade (`EXCLUIR_UNIDADE` -> `GLOBAL/structure`) | SIM | SIM | NÃO | NÃO | NÃO | Idem `PERM-ORG-002`. |
| `PERM-ORG-008` | Estrutura (Setores) | Cadastrar setor (`CRIAR_SETOR` -> `GLOBAL/structure`) | SIM | SIM | NÃO | NÃO | NÃO | UI exibe para `MANAGER`/`OPERATOR` com falso alerta verde antes da rejeição (`INC-04`). |
| `PERM-ORG-009` | Estrutura (Setores) | Editar setor (`EDITAR_SETOR` -> `GLOBAL/structure`) | SIM | SIM | NÃO | NÃO | NÃO | Idem `PERM-ORG-008`. |
| `PERM-ORG-010` | Estrutura (Setores) | Excluir setor (`EXCLUIR_SETOR` -> `GLOBAL/structure`) | SIM | SIM | NÃO | NÃO | NÃO | Idem `PERM-ORG-008`. |
| `PERM-POS-001` | Postos de Trabalho | Visualizar postos de trabalho da unidade | SIM | SIM | SIM | SIM | NÃO | Oculto para `VIEWER` no menu, visível para os demais. |
| `PERM-POS-002` | Postos de Trabalho | Cadastrar posto oficial (`CRIAR_POSTO_TRABALHO` -> `<unitId>/positions`) | SIM | SIM | SIM | NÃO | NÃO | **UI visível para `OPERATOR`**, mas bloqueado no cliente/servidor (exige `CREATE_POSITIONS`). |
| `PERM-POS-003` | Postos de Trabalho | Editar posto de trabalho (`EDITAR_POSTO_TRABALHO` -> `<unitId>/positions`) | SIM | SIM | SIM | NÃO | NÃO | No servidor aceita `CREATE_POSITIONS`, `MANAGE_STRUCTURE`, `MANAGE_EMPLOYEES` ou `TRANSFER_EMPLOYEES`; no cliente `App.jsx` exige `CREATE_POSITIONS`. |
| `PERM-POS-004` | Postos de Trabalho | Excluir posto de trabalho (`EXCLUIR_POSTO_TRABALHO`) | SIM | SIM | **NÃO** *(diverge)* | NÃO | NÃO | **`INC-02` (RH/MANAGER):** UI e `App.jsx` (`CREATE_POSITIONS`) liberam, porém `App.jsx` grava em `deletedEntityIds` -> partição `GLOBAL/structure`, que exige `MANAGE_STRUCTURE`. Servidor rejeita com `FORBIDDEN`. |
| `PERM-POS-005` | Postos (Admissão) | Criar posto automaticamente durante admissão (`NEW_POSITION`) | SIM | SIM | SIM | **PARCIAL** *(diverge)* | NÃO | `EmployeeCreatePage` permite e servidor aceita em `<unitId>/positions` via `MANAGE_EMPLOYEES`, embora `OPERATOR` **não** possua `CREATE_POSITIONS` (`INC-05`). |

### 2.3 Colaboradores, Dados Pessoais (PII), Alocações e Férias/Afastamentos

| ID Permissão | Módulo / Tela | Operação Individualizada | `MASTER` | `ADMIN` | `MANAGER` (RH Reg.) | `OPERATOR` (RH Op.) | `VIEWER` | Notas UI vs Efetivo |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| `PERM-EMP-001` | Colaboradores | Visualizar lista básica (nome, matrícula, função, status, posto) | SIM | SIM | SIM | SIM | NÃO | Exige `MANAGE_EMPLOYEES`, `TRANSFER_EMPLOYEES`, `VIEW_EMPLOYEE_PII` ou `MANAGE_UNAVAILABILITY`. |
| `PERM-EMP-002` | Colaboradores (PII) | Visualizar dados pessoais completos (`erp_get_employee_personal_data`) | SIM | SIM | SIM | NÃO | NÃO | Servidor exige `VIEW_EMPLOYEE_PII` + acesso à unidade. |
| `PERM-EMP-003` | Colaboradores (PII) | Listar registros PII da unidade (`erp_list_unit_employee_personal_data`) | SIM | SIM | SIM | NÃO | NÃO | Servidor exige `VIEW_EMPLOYEE_PII` + acesso à unidade. |
| `PERM-EMP-004` | Colaboradores (Admissão) | Abrir wizard e cadastrar colaborador completo (PII + alocação + regra) | SIM | SIM | **NÃO** *(falha na regra)* | **NÃO** *(falha na regra)* | NÃO | **`INC-01` (CRÍTICO para RH):** `EmployeeCreatePage` grava sempre em `rule_assignments`, que exige `MANAGE_RULES_SHIFTS` no servidor. Grava PII antes e deixa registro órfão ao falhar o batch! |
| `PERM-EMP-005` | Colaboradores (Admissão) | Cadastrar dados pessoais iniciais via RPC (`erp_upsert_employee_personal_data` com `is_new=true`) | SIM | SIM | SIM | **SIM** *(diverge)* | NÃO | RPC aceita `MANAGE_EMPLOYEES` quando `is_new = true`, dispensando `VIEW_EMPLOYEE_PII` (`INC-05`). |
| `PERM-EMP-006` | Colaboradores (Edição) | Editar campos cadastrais não-PII (`fullName`, `hireDate`, `status`, etc.) na aba Dados Pessoais | SIM | SIM | SIM | **NÃO** *(bloqueado na UI)* | NÃO | `EmployeeDetailPage` Tab 2 oculta todo o formulário quando `!VIEW_EMPLOYEE_PII`, bloqueando `OPERATOR` apesar de ter `MANAGE_EMPLOYEES` (`INC-05`). |
| `PERM-EMP-007` | Colaboradores (PII) | Editar dados pessoais PII (`CPF`, `RG`, telefone, e-mail, endereço) | SIM | SIM | SIM | NÃO | NÃO | RPC (`is_new=false`) exige `MANAGE_EMPLOYEES` **e** `VIEW_EMPLOYEE_PII`. |
| `PERM-EMP-008` | Colaboradores (Matrícula) | Alterar matrícula (`registrationCode`) após criação | NÃO | NÃO | NÃO | NÃO | NÃO | Bloqueado para **todos** no trigger `strip_employee_pii_from_partition` / `employees` (`20261202000100`). |
| `PERM-EMP-009` | Colaboradores (Movimentação) | Transferir unidade / alterar alocação **sem** mudar regra ou jornada | SIM | SIM | SIM | NÃO | NÃO | Exige `TRANSFER_EMPLOYEES` (`MANAGER` consegue apenas se `ruleAssignments` não for alterado). |
| `PERM-EMP-010` | Colaboradores (Movimentação) | Transferir / movimentar colaborador **alterando** jornada ou regra | SIM | SIM | **NÃO** *(diverge)* | NÃO | NÃO | **`INC-01` (RH/MANAGER):** UI exibe opção, cliente permite, mas grava em `rule_assignments` -> servidor exige `MANAGE_RULES_SHIFTS` e rejeita com `FORBIDDEN`. |
| `PERM-EMP-011` | Colaboradores (Jornada) | Alterar jornada ou regra de colaborador (Aba 4 de `EmployeeDetailPage`) | SIM | SIM | **NÃO** *(diverge)* | NÃO | NÃO | **`INC-01` (RH/MANAGER):** Aba 4 fica habilitada para quem tem `MANAGE_EMPLOYEES`/`TRANSFER_EMPLOYEES`, mas grava em `<unitId>/rule_assignments`, que exige `MANAGE_RULES_SHIFTS`. |
| `PERM-EMP-012` | Colaboradores (Exclusão) | Excluir colaborador e dados PII (`erp_delete_employee_personal_data` + batch) | SIM | **PARCIAL** *(bug preview)* | NÃO | NÃO | NÃO | RPC restrita a `MASTER`/`ADMIN` (`20261202000100:470`). Execução não atômica (PII deletado antes do batch). Em `previewRole='ADMIN'` de `MASTER`, botão some (`INC-05`). |
| `PERM-AVB-001` | Férias & Afastamentos | Visualizar indisponibilidades cadastradas | SIM | SIM | SIM | SIM | NÃO | Aba exibe colaboradores de todas as unidades autorizadas, não filtrando pela `selectedUnitId` (`INC-09`). |
| `PERM-AVB-002` | Férias & Afastamentos | Cadastrar indisponibilidade (`CRIAR_INDISPONIBILIDADE` -> `<unitId>/availability`) | SIM | SIM | SIM | SIM | NÃO | Exige `MANAGE_UNAVAILABILITY`; servidor aceita em `availability`. |
| `PERM-AVB-003` | Férias & Afastamentos | Editar indisponibilidade (`EDITAR_INDISPONIBILIDADE` -> `<unitId>/availability`) | SIM | SIM | SIM | SIM | NÃO | Idem `PERM-AVB-002`. |
| `PERM-AVB-004` | Férias & Afastamentos | Excluir indisponibilidade (`EXCLUIR_INDISPONIBILIDADE`) | SIM | SIM | **NÃO** *(diverge)* | **NÃO** *(diverge)* | NÃO | **`INC-02` (RH `MANAGER`/`OPERATOR`):** Botão visível e permitido no cliente, mas `App.jsx` grava `deletedEntityIds` em `GLOBAL/structure` (`MANAGE_STRUCTURE`), causando `FORBIDDEN` no DB. |

### 2.4 Regras, Turnos e Calendário de Funcionamento (`RulesShiftsAndCalendarModule.jsx`)

| ID Permissão | Módulo / Tela | Operação Individualizada | `MASTER` | `ADMIN` | `MANAGER` (RH Reg.) | `OPERATOR` (RH Op.) | `VIEWER` | Notas UI vs Efetivo |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| `PERM-RUL-001` | Regras & Turnos | Visualizar módulo, turnos, regras e calendário | SIM | SIM | SIM | **SIM** *(UI sem guarda)* | **NÃO** *(menu)* | Menu oculta para `OPERATOR` e `VIEWER`, porém componente interno não recebe permissões; se acessado, exibe tudo (`INC-04`). |
| `PERM-RUL-002` | Turnos de Trabalho | Cadastrar turno de trabalho (`CRIAR_TURNO` -> `GLOBAL/rules`) | SIM | SIM | NÃO | NÃO | NÃO | **UI visível para `MANAGER`**, que recebe rejeição ao tentar salvar (`INC-04`). |
| `PERM-RUL-003` | Turnos de Trabalho | Editar turno de trabalho (`EDITAR_TURNO` -> `GLOBAL/rules`) | SIM | SIM | NÃO | NÃO | NÃO | Idem `PERM-RUL-002`. |
| `PERM-RUL-004` | Turnos de Trabalho | Excluir turno de trabalho (`EXCLUIR_TURNO` -> `GLOBAL/rules` + `GLOBAL/structure`) | SIM | SIM | NÃO | NÃO | NÃO | Idem `PERM-RUL-002`. |
| `PERM-RUL-005` | Regras de Escala | Cadastrar regra de escala (`CRIAR_REGRA` -> `GLOBAL/rules`) | SIM | SIM | NÃO | NÃO | NÃO | Idem `PERM-RUL-002`. |
| `PERM-RUL-006` | Regras de Escala | Editar regra de escala (`EDITAR_REGRA` -> `GLOBAL/rules`) | SIM | SIM | NÃO | NÃO | NÃO | Idem `PERM-RUL-002`. |
| `PERM-RUL-007` | Regras de Escala | Excluir regra de escala (`EXCLUIR_REGRA` -> `GLOBAL/rules` + `GLOBAL/structure`) | SIM | SIM | NÃO | NÃO | NÃO | Idem `PERM-RUL-002`. |
| `PERM-CAL-001` | Calendário Operacional | Cadastrar exceção / feriado / fechamento (`SALVAR_DIA_CALENDARIO` -> `<unitId>/calendar`) | SIM | SIM | SIM | NÃO | NÃO | UI visível sem guarda para `OPERATOR`, servidor exige `MANAGE_MARKET_CALENDAR`. |
| `PERM-CAL-002` | Calendário Operacional | Editar dia de calendário (`SALVAR_DIA_CALENDARIO` -> `<unitId>/calendar`) | SIM | SIM | SIM | NÃO | NÃO | Idem `PERM-CAL-001`. |
| `PERM-CAL-003` | Calendário Operacional | Remover exceção de calendário (`REMOVER_DIA_CALENDARIO`) | SIM | SIM | **NÃO** *(diverge)* | NÃO | NÃO | **`INC-02` (RH/MANAGER):** UI e `App.jsx` (`MANAGE_MARKET_CALENDAR`) autorizam, porém `App.jsx` grava `deletedEntityIds` em `GLOBAL/structure` (`MANAGE_STRUCTURE`), rejeitado pelo servidor! |

### 2.5 Escala Mensal (`ScheduleGridModule.jsx`, Impressão e Exportação)

| ID Permissão | Módulo / Tela | Operação Individualizada | `MASTER` | `ADMIN` | `MANAGER` (RH Reg.) | `OPERATOR` (RH Op.) | `VIEWER` | Notas UI vs Efetivo |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| `PERM-SCH-001` | Grade da Escala | Visualizar grade mensal da unidade autorizada | SIM | SIM | SIM | SIM | SIM | Disponível no menu; `ScheduleGridModule` não recebe prop `currentUser` (`INC-04`). |
| `PERM-SCH-002` | Grade da Escala | Gerar escala mensal automática (`GERAR_ESCALA_MES` -> `<unitId>/schedule/<ym>`) | SIM | SIM | SIM | SIM | NÃO | UI exibe botão até para `VIEWER`; servidor exige `EDIT_SCHEDULE` (+ recusa mês `PUBLISHED`). |
| `PERM-SCH-003` | Grade da Escala | Editar célula manualmente / aplicar pincel (`EDITAR_CELULA_ESCALA`) | SIM | SIM | SIM | SIM | NÃO | UI não bloqueia `VIEWER`; cliques rejeitados poluem `undoStack` (`INC-04`). |
| `PERM-SCH-004` | Grade da Escala | Executar troca bilateral de folgas (`TROCA_BILATERAL_ESCALA`) | SIM | SIM | SIM | SIM | NÃO | UI aberta para todos; cliente exige `EDIT_SCHEDULE`. |
| `PERM-SCH-005` | Grade da Escala | Limpar escala do mês (`LIMPAR_ESCALA_MES`) | SIM | SIM | SIM | SIM | NÃO | UI aberta para todos; bloqueado em mês `PUBLISHED`. |
| `PERM-SCH-006` | Grade da Escala | Validar checklist operacional (`VALIDAR_ESCALA` / transição para `VALIDATED`) | SIM | SIM | SIM | NÃO | NÃO | Exige `VALIDATE_PUBLISH_SCHEDULE` no cliente e servidor. **UI exibe botão para `OPERATOR` e `VIEWER` (`INC-04`).** |
| `PERM-SCH-007` | Grade da Escala | Publicar escala mensal (`PUBLICAR_ESCALA` / transição para `PUBLISHED`) | SIM | SIM | SIM | NÃO | NÃO | Exige `VALIDATE_PUBLISH_SCHEDULE`. **UI exibe botão para `OPERATOR` e `VIEWER` (`INC-04`).** |
| `PERM-SCH-008` | Grade da Escala | Reabrir escala publicada (`REABRIR_ESCALA` / `PUBLISHED` -> `DRAFT`) | SIM | SIM | SIM | NÃO | NÃO | Exige `VALIDATE_PUBLISH_SCHEDULE` no cliente e servidor (`20261201000200` L237-255). **UI exibe botão para `OPERATOR` e `VIEWER`.** |
| `PERM-SCH-009` | Grade da Escala | Recalcular impacto em escalas futuras (`RECALCULAR_ESCALAS_FUTURAS`) | SIM | SIM | SIM | SIM | NÃO | Exige `RECALCULATE_PROJECTIONS` (concedida a `OPERATOR`+). |
| `PERM-SCH-010` | Grade da Escala | Visualizar prévia de impressão da escala | SIM | SIM | SIM | SIM | SIM | Operação local somente leitura sobre dados já carregados para a unidade. |
| `PERM-SCH-011` | Grade da Escala | Imprimir escala física (`window.print`) | SIM | SIM | SIM | SIM | SIM | Operação local somente leitura via modal de impressão. |
| `PERM-SCH-012` | Grade da Escala | Exportar escala em PDF (`schedulePdfExporter`) | SIM | SIM | SIM | SIM | SIM | Geração client-side de PDF-1.4 sobre os dados já carregados. |
| `PERM-SCH-013` | Grade da Escala | Exportar escala em CSV | SIM | SIM | SIM | SIM | SIM | Exportação client-side dos registros visíveis da unidade/mês. |

### 2.6 Auditoria, Usuários, Perfis/Permissões, Backup e Configurações do Sistema

| ID Permissão | Módulo / Tela | Operação Individualizada | `MASTER` | `ADMIN` | `MANAGER` (RH Reg.) | `OPERATOR` (RH Op.) | `VIEWER` | Notas UI vs Efetivo |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| `PERM-AUD-001` | Auditoria Operacional | Visualizar registros de auditoria (`VIEW_AUDIT`) | SIM | **PARCIAL** *(escopo)* | NÃO | NÃO | NÃO | `ADMIN` não enxerga eventos com `unit_id IS NULL` (incl. `GLOBAL/structure` e `GLOBAL/rules` que ele próprio grava), embora receba todas as unidades no filtro UI (`INC-07`). |
| `PERM-USR-001` | Usuários & Acessos | Listar todos os usuários (`admin_list_users`) | SIM | NÃO | NÃO | NÃO | NÃO | Exclusivo `MASTER` + `MANAGE_USERS` (`admin-users` / RPC). |
| `PERM-USR-002` | Usuários & Acessos | Convidar / criar usuário com senha ou convite (`admin-users` / `master_create_user`) | SIM | NÃO | NÃO | NÃO | NÃO | Modo `custom_password` é ignorado na Edge Function (`INC-06`); política de senha diverge (`12` vs `8`). |
| `PERM-USR-003` | Usuários & Acessos | Editar perfil base e unidades autorizadas (`role`, `authorized_units`) | SIM | NÃO | NÃO | NÃO | NÃO | `private.profiles_guard` proíbe escalonamento para `MASTER` por não-`MASTER`. |
| `PERM-USR-006` | Usuários & Acessos | Editar overrides granulares (`extra_permissions` / `denied_permissions`) | SIM | NÃO | NÃO | NÃO | NÃO | `private.profiles_guard` proíbe concessão de permissões `is_governance = true` a não-`MASTER`. |
| `PERM-USR-004` | Usuários & Acessos | Suspender usuário (`SUSPENDED`) | SIM | NÃO | NÃO | NÃO | NÃO | **`master_manage_user` não define `banned_until` no Auth (`INC-06`)**, diferentemente da Edge Function. |
| `PERM-USR-007` | Usuários & Acessos | Reativar usuário (`ACTIVE`) | SIM | NÃO | NÃO | NÃO | NÃO | Exclusivo `MASTER` (`MANAGE_USERS`). |
| `PERM-USR-008` | Usuários & Acessos | Inativar usuário (`DEACTIVATED`) | SIM | NÃO | NÃO | NÃO | NÃO | **`master_manage_user` não define `banned_until` no Auth (`INC-06`)**, diferentemente da Edge Function. |
| `PERM-USR-005` | Usuários & Acessos | Redefinir credenciais / exigir troca de senha | SIM | NÃO | NÃO | NÃO | NÃO | `master_manage_user` com `reset_credentials` e `mustChangePassword=false` muda para `ACTIVE` sem auditar (`INC-06`). |
| `PERM-ACC-001` | Perfis & Permissões | Visualizar catálogo de perfis e permissões (`MANAGE_ACCESS`) | SIM | NÃO | NÃO | NÃO | NÃO | Exclusivo `MASTER`; matriz exibida é somente informativa/consulta ao catálogo estático. |
| `PERM-SYS-001` | Backup & Restauração | Exportar snapshot JSON / gerar backup (`MANAGE_BACKUP`) | SIM | NÃO | NÃO | NÃO | NÃO | Exclusivo `MASTER`; exige `MANAGE_BACKUP` (verificado por `ADMIN` não ter acesso). |
| `PERM-SYS-002` | Backup & Restauração | Restaurar snapshot completo no sistema (`MANAGE_BACKUP`) | SIM | NÃO | NÃO | NÃO | NÃO | Exclusivo `MASTER`; sobrescreve partições com auditoria. |
| `PERM-SYS-003` | Configurações do Sistema | Visualizar configurações operacionais globais | SIM | NÃO | NÃO | NÃO | NÃO | Exclusivo `MASTER` (`MANAGE_SYSTEM_SETTINGS`). |
| `PERM-SYS-004` | Configurações do Sistema | Editar parâmetros operacionais / regras globais do sistema (`MANAGE_SYSTEM_SETTINGS`) | SIM | NÃO | NÃO | NÃO | NÃO | Nota: UI declara exigência de MFA recente, porém servidor não valida `aal2` (`INC-03`). |

---

## 3. Escopo de Atuação de Cada Permissão

### 3.1 Escopo por Nível Organizacional (Empresa, Unidade, Setor e Global)

| Dimensão | Mecanismo Implementado | Comportamento Efetivo Atual |
| :--- | :--- | :--- |
| **Empresa (`companyId`)** | Sem isolamento em RLS ou RPC | **Inexistente.** Não há `authorized_companies` em `erp_profiles`; qualquer permissão global ou multiunidade cruza empresas se as unidades pertencerem ao escopo. |
| **Unidade (`unitId` / `authorized_units`)** | `private.has_unit_access(unit_id)` (`20261201000100` L207-222) | **Ativo para perfis não-`MASTER`.** Usuários `ADMIN`, `MANAGER`, `OPERATOR` e `VIEWER` só leem/gravam partições cujo `scope_key` esteja em `authorized_units` (ou dados PII cujo `unit_id` da alocação esteja em `authorized_units`). `MASTER` tem acesso global mesmo com `authorized_units = '{}'`. |
| **Setor (`sectorId`)** | Sem isolamento em RLS, RPC ou `App.jsx` | **Inexistente.** Qualquer usuário com acesso à unidade (`MANAGER`, `OPERATOR`, etc.) visualiza e edita todos os setores daquela unidade. |
| **Catálogos Globais (`GLOBAL/structure`, `GLOBAL/rules`)** | `private.partition_permissions` (`20261201000200` L62-63) | **Global por definição.** Exigem apenas `MANAGE_STRUCTURE` ou `MANAGE_RULES_SHIFTS`, permitindo ao **`ADMIN`** alterar empresas, unidades, setores, turnos e regras de **todas** as unidades, mesmo estando restrito a uma única unidade em `authorized_units`. |

### 3.2 Mapeamento de Escopo das Partições (`private.partition_permissions`)

Definido em `supabase/migrations/20261201000200_partitioned_storage.sql` (L59-74):

- **`GLOBAL` / `structure`**: `MANAGE_STRUCTURE` (empresas, unidades, setores e array `deletedEntityIds` — vide `INC-02`).
- **`GLOBAL` / `rules`**: `MANAGE_RULES_SHIFTS` (turnos e regras globais de escala).
- **`<unitId>` / `positions`**: `CREATE_POSITIONS`, `MANAGE_STRUCTURE`, `MANAGE_EMPLOYEES`, `TRANSFER_EMPLOYEES`.
- **`<unitId>` / `employees`**: `MANAGE_EMPLOYEES`, `TRANSFER_EMPLOYEES`, `MANAGE_STRUCTURE` (+ remoção automática de campos PII pelo trigger `strip_employee_pii_from_partition` e bloqueio de alteração de `registrationCode`).
- **`<unitId>` / `availability`**: `MANAGE_UNAVAILABILITY`.
- **`<unitId>` / `calendar`**: `MANAGE_MARKET_CALENDAR`.
- **`<unitId>` / `rule_assignments`**: **`MANAGE_RULES_SHIFTS` exclusivamente** (causa raiz de `INC-01`).
- **`<unitId>` / `schedule` (`YYYY-MM`)**: `EDIT_SCHEDULE`, `RECALCULATE_PROJECTIONS`, `MANAGE_UNAVAILABILITY`, `MANAGE_EMPLOYEES`, `TRANSFER_EMPLOYEES`, `MANAGE_MARKET_CALENDAR`, `VALIDATE_PUBLISH_SCHEDULE`, `CREATE_POSITIONS`.

---

## 4. Condições e Restrições Existentes

1. **Bloqueio de conta inativa (`session_is_valid`):** Qualquer sessão cujo perfil em `erp_profiles` esteja como `PENDING`, `SUSPENDED` ou `DEACTIVATED` falha em todas as políticas RLS e RPCs `authenticated`.
2. **Imutabilidade de escala publicada (`PUBLISHED`):** Em `20261201000200_partitioned_storage.sql` (L237-255), qualquer gravação em partição `schedule` cujo status atual seja `PUBLISHED` é rejeitada, **exceto** quando a gravação altera o status para `DRAFT` (reabertura), exigindo explicitamente `VALIDATE_PUBLISH_SCHEDULE`. Transições para `VALIDATED` ou `PUBLISHED` também exigem `VALIDATE_PUBLISH_SCHEDULE`.
3. **Imutabilidade de matrícula (`registrationCode`):** O trigger/validação da partição `employees` e da tabela `erp_employee_personal_data` (`20261202000100_employee_registry_and_pii_security.sql`) impede modificação da matrícula após o cadastro inicial.
4. **Proteção LGPD de PII em partição e RPC:** O trigger `strip_employee_pii_from_partition` (`20261202000100` L580-670) sanitiza campos PII antes de persistir a partição `employees`, exigindo que leitura e alteração pós-admissão passem pelas RPCs dedicadas com checagem de `VIEW_EMPLOYEE_PII`.
5. **Prevalência de `denied_permissions` e bloqueio de governança:** `denied_permissions` anula qualquer permissão concedida pelo cargo base ou `extra_permissions`; `private.profiles_guard` impede que qualquer perfil diferente de `MASTER` receba `is_governance = true`.
6. **Bypass exclusivo do `service_role`:** Edge Function `admin-users` e o backend local (`server/erpBackend.mjs`) operam com `service_role` (`BYPASSRLS`) e validam manualmente o chamador antes de executar mutações administrativas.
7. **Simulação de perfil (`previewRole`):** Restrita a `MASTER` apenas na camada de UI/estado do cliente; não reduz privilégios de sessão no banco caso chamadas diretas ocorram.

---

## 5. Referências aos Arquivos, Funções e Políticas Responsáveis

| Camada | Arquivo / Objeto | Símbolos / Políticas / Linhas Relevantes |
| :--- | :--- | :--- |
| **Catálogo RBAC (Front/Repo)** | `src/services/erpRepository.js` | Matriz de papéis e permissões (L43-86); helpers `hasPermission`, `canSimulateRbacRole`, normalização de aliases `role`/`roleProfile` |
| **Autenticação & Guards (Front)** | `src/services/authService.js` | Resolução de perfil ativo, verificação de status, chamadas à Edge Function e RPCs administrativas |
| **Política de Senha (Front/Supa)** | `src/services/passwordPolicy.js`, `supabase/config.toml` | Comprimento mínimo 8 (`passwordPolicy.js:120`) vs `minimum_password_length = 12` (`supabase/config.toml:23`) |
| **Orquestração & Mutação (Front)** | `src/App.jsx` | `handleMutateDb` (L299-334 — checagem de unidade, mapeamento de ações e inserção em `deletedEntityIds`), props enviadas a `AuditTrailModule` (L802) e omissão de props em módulos sem guarda |
| **Navegação & Menus** | `src/layout/navigation.js` | Filtragem de rotas visíveis no sidebar por grupo de permissões (L1-203) |
| **Codec de Partições** | `src/services/partitionCodec.js` | Serialização de `deletedEntityIds` em `GLOBAL/structure` (L87) e partições por unidade/mês (L1-458) |
| **Módulos UI** | `src/modules/OrganizationAndPositionsModule.jsx` | L835-865 (`EXCLUIR_POSTO_TRABALHO` e ausência de prop de usuário/permissão) |
| **Módulos UI** | `src/modules/EmployeesAndAvailabilityModule.jsx`, `EmployeeCreatePage.jsx`, `EmployeeDetailPage.jsx` | `EmployeesAndAvailabilityModule.jsx` (L93-96 `canAdminDelete`, L495-535 `EXCLUIR_INDISPONIBILIDADE`); `EmployeeCreatePage.jsx` (L727-752 escrita em `ruleAssignments` e catch); `EmployeeDetailPage.jsx` (L551-566, L743-756) |
| **Módulos UI** | `src/modules/RulesShiftsAndCalendarModule.jsx` | L355-385 (`REMOVER_DIA_CALENDARIO` e ausência de guardas de UI no módulo) |
| **Módulos UI** | `src/modules/ScheduleGridModule.jsx` | Ausência de `currentUser` / guardas em `"Publicar"`, `"Reabrir"`, `"Planejamento"`, `"Pincel"`, edição e `"Limpar mês"` |
| **Módulos UI (Admin/Audit)** | `src/modules/AdminAndAuditModule.jsx`, `UsersAccessModule.jsx`, `RolesPermissionsModule.jsx`, `SystemSettingsModule.jsx`, `BackupRecoveryModule.jsx` | `SystemSettingsModule.jsx:114` e `BackupRecoveryModule.jsx:192` (declaração visual de MFA) |
| **Fundação de Segurança (SQL)** | `supabase/migrations/20261201000100_security_foundation.sql` | `erp_permissions` / papéis (L37-92); `recent_mfa` (L133-142); `session_is_valid` (L171-180); `has_unit_access` (L207-222); `my_profile` (`mfaRequired: false` L383); `profiles_guard`; RLS `erp_audit_logs` (L699) |
| **Armazenamento Particionado (SQL)** | `supabase/migrations/20261201000200_partitioned_storage.sql` | `private.partition_permissions` (L59-74); `erp_save_batch` e proteção de mês `PUBLISHED` (L237-255) |
| **PII de Colaboradores (SQL)** | `supabase/migrations/20261202000100_employee_registry_and_pii_security.sql` | `erp_upsert_employee_personal_data` (L351 — dispensa `VIEW_EMPLOYEE_PII` se `is_new=true`); `erp_delete_employee_personal_data` (L470 — apenas `MASTER`/`ADMIN`); `strip_employee_pii_from_partition` (L580-670) |
| **Administração Direta Master (SQL)** | `supabase/migrations/20261201000400_master_direct_user_admin.sql` | `master_create_user`, `master_manage_user` (L137-185) |
| **Schema Legado (SQL)** | `supabase/migrations/20261028_erp_complete_schema.sql`, `20261201000300_lockdown_legacy_tables.sql` | Schema legado v7/v8 (L273-274) e lockdown de tabelas legadas |
| **Edge Function** | `supabase/functions/admin-users/handler.mjs` | Ausência de checagem de `aal2` (L6, L45-64, L100-112); fallback que ignora `deliveryMode: "custom_password"` (L148-189) |
| **Backend Local Dev** | `server/erpBackend.mjs`, `server/viteBackendPlugin.js` | `server/erpBackend.mjs` (L161-208 — sobrescreve MFA para desativado no servidor local) |

---

## 6. Inconsistências Identificadas (Visível vs Efetivo e Conflitos)

### `INC-01` [CRÍTICA] — `rule_assignments` bloqueia Admissão, Alteração de Jornada/Regra e Movimentação de RH (`MANAGER` e `OPERATOR`)

- **Sintoma reportado:** Usuário com perfil RH (`MANAGER`) consegue abrir e preencher normalmente o cadastro de novo colaborador (`EmployeeCreatePage`), a aba de alteração de jornada/regra (`EmployeeDetailPage` Aba 4) e a movimentação com troca de jornada/regra, passa pela validação de frontend, mas recebe erro de permissão ao persistir no banco.
- **Causa raiz técnica:**
  1. `EmployeeCreatePage.jsx` (L727-735) sempre adiciona entrada em `draft.ruleAssignments`. `EmployeeDetailPage.jsx` (L551-566 e L743-756) também altera `draft.ruleAssignments`.
  2. O frontend exige apenas `MANAGE_EMPLOYEES` ou `TRANSFER_EMPLOYEES` (presentes em `MANAGER`).
  3. Ao enviar o lote para `erp_save_batch`, a partição `<unitId>/rule_assignments` exige **`MANAGE_RULES_SHIFTS` exclusivamente** (`20261201000200_partitioned_storage.sql` L68) — permissão que **só `MASTER` e `ADMIN` possuem**.
- **Efeito colateral crítico (dados órfãos):** No fluxo de `EmployeeCreatePage` (L743-752), `erp_upsert_employee_personal_data(isNew: true)` já confirmou o CPF/PII no banco antes de `erp_save_batch` falhar. O bloco `catch` não consegue reverter o PII porque `erp_delete_employee_personal_data` (`20261202000100` L470) é restrita a `MASTER`/`ADMIN`, deixando um **registro PII órfão no banco** que bloqueia reutilização do CPF.

### `INC-02` [CRÍTICA] — `deletedEntityIds` grava em `GLOBAL/structure` e bloqueia todas as exclusões operacionais de RH (`MANAGER` e `OPERATOR`)

- **Sintoma:** `MANAGER` e `OPERATOR` veem os botões de exclusão habilitados e têm permissão operacional de domínio para criar/editar, mas **todas as exclusões falham no banco com `FORBIDDEN`**.
- **Causa raiz técnica:** Em `src/App.jsx` (L327-334), qualquer mutação cujo nome de ação contenha `"EXCLUIR"` ou `"REMOVER"` adiciona o `entityId` em `nextDb.deletedEntityIds`. Em `src/services/partitionCodec.js` (L87), `deletedEntityIds` é serializado dentro da partição `GLOBAL/structure`. No PostgreSQL (`20261201000200` L62), `GLOBAL/structure` aceita **exclusivamente `MANAGE_STRUCTURE`**.
- **Operações afetadas diretamente:**
  - `EXCLUIR_POSTO_TRABALHO` (`OrganizationAndPositionsModule.jsx:841` — `MANAGER` tem `CREATE_POSITIONS`, mas não `MANAGE_STRUCTURE`).
  - `EXCLUIR_INDISPONIBILIDADE` (`EmployeesAndAvailabilityModule.jsx:508` — `MANAGER` e `OPERATOR` têm `MANAGE_UNAVAILABILITY`, mas não `MANAGE_STRUCTURE`).
  - `REMOVER_DIA_CALENDARIO` (`RulesShiftsAndCalendarModule.jsx:368` — `MANAGER` tem `MANAGE_MARKET_CALENDAR`, mas não `MANAGE_STRUCTURE`).

### `INC-03` [CRÍTICA] — MFA (`aal2`) e `recent_mfa` desativados em SQL/Edge Function/Backend contradizendo UI, documentação e testes

- **Divergência:** A UI (`SystemSettingsModule.jsx:114`, `BackupRecoveryModule.jsx:192`), `erpRepository.js:52` e os testes (`DB-15`, `DB-21`, `localBackendE2E`) tratam MFA (`aal2`) como requisito ativo de governança/segurança. Contudo:
  - `20261201000100_security_foundation.sql` (L133-142, L174-178, L383): `private.recent_mfa()` retorna apenas `private.session_is_valid()` e `erp_my_profile()` retorna `mfaRequired: false`.
  - `supabase/functions/admin-users/handler.mjs` (L6, L45-64, L100-112): nunca exige `aal2`.
  - `server/erpBackend.mjs` (L161-208): força MFA desativado em ambiente local.

### `INC-04` [ALTA] — Ausência completa de guardas de UI em três módulos inteiros

- **`ScheduleGridModule.jsx`:** Não recebe `currentUser` nem verifica permissões. Todos os perfis (inclusive **`VIEWER`** e **`OPERATOR`**) veem e conseguem clicar em `"Publicar"`, `"Reabrir"`, `"Planejamento"`, `"Pincel"`, edição de células e `"Limpar mês"`. Cliques negados na camada pai poluem o `undoStack` local sem efeito persistido.
- **`OrganizationAndPositionsModule.jsx`:** Não recebe props de usuário ou permissão. Emite alertas visuais verdes (`"success"`) de forma síncrona **antes** de `onMutateDb` rejeitar a mutação com `Acesso negado`.
- **`RulesShiftsAndCalendarModule.jsx`:** Não recebe props de usuário ou permissão. Exibe todas as abas, formulários de criação/edição e botões de exclusão para `OPERATOR` e `MANAGER` (mesmo sem `MANAGE_RULES_SHIFTS`).

### `INC-05` [ALTA] — Inconsistências de PII, criação de posto e exclusão em Colaboradores

1. **`OPERATOR` escreve PII e cria posto na admissão, mas não edita dados cadastrais simples depois:** `20261202000100` (L351) dispensa `VIEW_EMPLOYEE_PII` quando `isNew = true` e `EmployeeCreatePage` permite `NEW_POSITION` via `MANAGE_EMPLOYEES` (sem `CREATE_POSITIONS`). Porém, após criado, `EmployeeDetailPage` Aba 2 substitui todo o formulário por aviso LGPD se `!canViewPii`, impedindo que `OPERATOR` edite `fullName`, `hireDate` ou status não-PII.
2. **Exclusão de colaborador não atômica:** `erp_delete_employee_personal_data` efetiva a remoção de PII no banco antes do `erp_save_batch` atualizar as partições da unidade; falha na segunda etapa deixa colaborador sem PII.
3. **Bug em `canAdminDelete` sob simulação:** `EmployeesAndAvailabilityModule.jsx` (L93-96) avalia `false` quando `MASTER` simula `previewRole === 'ADMIN'`.

### `INC-06` [ALTA] — Divergências de provisionamento de usuários e política de senhas

- `UsersAccessModule` oferece `deliveryMode: "custom_password"`, mas `supabase/functions/admin-users/handler.mjs` (L148-189) ignora o campo e executa fluxo de convite por e-mail.
- `supabase/config.toml` (L23) exige `minimum_password_length = 12`, enquanto `src/services/passwordPolicy.js` (L120) e `UsersAccessModule` validam mínimo de `8` caracteres.
- Fallback via RPC quando Edge Function não responde depende de `signUp`, incompatível com projetos Supabase onde `enable_signup = false`.
- `master_manage_user` (`20261201000400_master_direct_user_admin.sql` L137-185) não preenche `banned_until` no `auth.users` ao suspender/desativar, e em `reset_credentials` com `mustChangePassword=false` altera `status = 'ACTIVE'` silenciosamente sem registro em log de auditoria.

### `INC-07` [MÉDIA] — Assimetria entre escopo de unidade e acesso global (`ADMIN` e Auditoria)

- `ADMIN` vinculado a apenas uma unidade consegue editar empresas, unidades, setores, turnos e regras de **todas** as unidades porque `GLOBAL/structure` e `GLOBAL/rules` ignoram filtro de unidade (`App.jsx` L299 e RLS).
- Simultaneamente, `20261201000100` (L699) oculta de `ADMIN` logs de auditoria com `unit_id IS NULL` (inclusive os logs das alterações globais que o próprio `ADMIN` efetuou), enquanto `App.jsx` (L802) envia todas as `db.units` no filtro de `AuditTrailModule`.

### `INC-08` [MÉDIA] — Permissões excessivamente amplas em `schedule` e inconsistência de overrides (`extra`/`denied`)

- A partição `<unitId>/schedule` aceita 8 permissões diferentes para qualquer alteração de rascunho; assim, um usuário com apenas `MANAGE_MARKET_CALENDAR` ou `CREATE_POSITIONS` possui permissão técnica de escrita em escala no nível SQL.
- Overrides isolados via `extra_permissions`/`denied_permissions` quebram fluxos acoplados (ex.: `MANAGE_UNAVAILABILITY` sem `MANAGE_EMPLOYEES` falha em ações que tocam partição/escala; `VIEW_EMPLOYEE_PII` em `denied_permissions` bloqueia `erp_save_batch` para `MASTER` via `denied`, mas 3 RPCs de PII não verificam `denied_permissions` para `MASTER`).

### `INC-09` [MÉDIA] — Filtro de unidade na aba Férias/Afastamentos e script local com credencial padrão

- A aba de Férias e Afastamentos exibe colaboradores de todas as unidades autorizadas ao usuário em vez de restringir pela `selectedUnitId`.
- `scripts/set-user-password.mjs` (L13-17) contém credenciais padrão hardcoded para uso em desenvolvimento local.

### `INC-10` [NÃO VERIFICADO] — Itens externos / de runtime não confirmáveis estaticamente

Os itens abaixo **não puderam ser confirmados** apenas pelos arquivos do repositório e permanecem classificados como **`NÃO VERIFICADO`**:

1. **`PERM-EXT-001` (`NÃO VERIFICADO`):** Estado real dos toggles no Supabase Cloud Dashboard (`enable_signup`, proteção contra senhas vazadas HIBP, templates SMTP e exigência de confirmação de e-mail).
2. **`PERM-EXT-002` (`NÃO VERIFICADO`):** Quais migrações SQL (`20261201000100` a `20261202000100`, especialmente `20261201000300_lockdown_legacy_tables.sql`) estão efetivamente aplicadas no banco PostgreSQL de produção/homologação.
3. **`PERM-EXT-003` (`NÃO VERIFICADO`):** Versão atualmente implantada da Edge Function `admin-users` e variável de ambiente `APP_PUBLIC_URL` (CORS efetivo em produção).
4. **`PERM-EXT-004` (`NÃO VERIFICADO`):** Conteúdo real das linhas de `erp_profiles` (`role`, `authorized_units`, `extra_permissions`, `denied_permissions`, `status`) em produção para os usuários reais do RH.
5. **`PERM-EXT-005` (`NÃO VERIFICADO`):** Presença em produção das variáveis `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` (que define se o frontend opera contra Supabase real ou backend local/memória).

---

## 7. Recomendações de Segurança e Correção (Separadas das Permissões Atuais)

> As propostas abaixo **não estão implementadas**. Servem exclusivamente como insumo para revisão posterior do modelo de acessos.

1. **Corrigir partições acopladas ao fluxo de RH (`INC-01` e `INC-02`):**
   - Avaliar permitir que `MANAGE_EMPLOYEES` e `TRANSFER_EMPLOYEES` escrevam em `<unitId>/rule_assignments` (ou separar atribuição individual de regra da definição global de turnos/regras) para destravar admissão, alteração de jornada e transferência por `MANAGER`/RH, **sem** conceder `MANAGE_RULES_SHIFTS` global.
   - Remover a gravação indiscriminada de `deletedEntityIds` em `GLOBAL/structure` (gravando tombstones na própria partição de domínio: `<unitId>/positions`, `<unitId>/availability`, `<unitId>/calendar`) para que `MANAGER`/`OPERATOR` possam excluir postos, indisponibilidades e exceções de calendário sem precisar de `MANAGE_STRUCTURE`.
   - Tornar transacional (ou com rollback garantido via RPC composta) a criação/exclusão de PII + partição de colaborador para eliminar registros órfãos.
2. **Alinhar guardas de UI com permissões efetivas (`INC-04`):**
   - Passar `currentUser` e helpers de permissão para `ScheduleGridModule.jsx`, `OrganizationAndPositionsModule.jsx` e `RulesShiftsAndCalendarModule.jsx`, ocultando/desabilitando botões sem permissão e nunca exibindo alerta de sucesso antes da confirmação do servidor.
3. **Alinhar política de MFA (`aal2`) e credenciais (`INC-03` e `INC-06`):**
   - Decidir explicitamente se operações `MASTER` exigem `aal2` em produção; em caso afirmativo, implementar checagem real em `private.recent_mfa()` e em `admin-users/handler.mjs`, removendo o bypass em `server/erpBackend.mjs`.
   - Unificar `minimum_password_length` (`12` vs `8`), implementar suporte real ou remover opção visual de `custom_password` na Edge Function e sincronizar `banned_until` + auditoria em `master_manage_user`.
4. **Refinar escopo de `ADMIN`, `OPERATOR` e partição `schedule` (`INC-05`, `INC-07`, `INC-08`):**
   - Definir se `ADMIN` de unidade única deve continuar editando catálogos `GLOBAL/structure` e `GLOBAL/rules`; se não, restringir catálogos globais a `MASTER` ou adicionar escopo por empresa/unidade.
   - Permitir que `OPERATOR` edite atributos cadastrais não-PII na Aba 2 de `EmployeeDetailPage` mantendo o bloqueio de leitura/escrita de campos PII.
   - Restringir as permissões aceitas em `<unitId>/schedule` para `EDIT_SCHEDULE`, `RECALCULATE_PROJECTIONS` e `VALIDATE_PUBLISH_SCHEDULE` (evitando escalonamento lateral via `CREATE_POSITIONS` ou `MANAGE_MARKET_CALENDAR`).
5. **Higiene operacional e verificação de ambiente (`INC-09` e `INC-10`):**
   - Aplicar filtro de `selectedUnitId` na listagem da aba Férias/Afastamentos, remover credenciais hardcoded de `scripts/set-user-password.mjs` e confirmar em ambiente alvo os itens marcados como `NÃO VERIFICADO`.
