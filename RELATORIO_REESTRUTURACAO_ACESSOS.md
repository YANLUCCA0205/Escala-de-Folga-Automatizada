# Relatório Técnico de Reestruturação de Acessos, Permissões e Auditoria (RBAC V2)

## 1. Resumo Executivo

A estrutura de controle de acessos do **Workforce ERP — União Supermercados** foi reestruturada dos 5 perfis genéricos legados (`MASTER`, `ADMIN`, `MANAGER`, `OPERATOR`, `VIEWER`) para **8 perfis funcionais independentes** (`MASTER`, `HR_DIRECTOR`, `HR`, `DP`, `DP_ASSISTANT`, `MANAGER`, `SECTOR_LEADER`, `EMPLOYEE`) e **4 escopos efetivos de isolamento** (`GLOBAL`, `UNIT`, `SECTOR`, `SELF`), aplicados conjuntamente no frontend, servidor local/Edge Functions, RPCs PostgreSQL e políticas RLS.

Foi também implementada a funcionalidade opcional **Sugestões de troca de folgas** (desabilitada por padrão e controlada exclusivamente pela Diretoria de RH), preservando a exclusividade absoluta de `HR`, `HR_DIRECTOR` e `MASTER` sobre mutações em escalas.

---

## 2. Principais Arquivos Criados e Alterados

### Banco de Dados e Backend
- `supabase/migrations/20261208000100_rbac_v2_profiles_scopes_and_audit_fixes.sql`: modelo V2 de perfis/escopos, matriz `erp_role_permissions`, restrições obrigatórias (`private.role_forbidden_permissions` + trigger `profiles_guard`), `erp_load_authorized_partitions`, regras de exclusividade em `erp_save_batch`, RPCs atômicas `erp_admit_employee_atomic` e `erp_delete_employee_atomic`, `admin_activate_custom_user`, escopo de auditoria e alinhamento de MFA.
- `supabase/migrations/20261208000200_swap_suggestions_and_notifications.sql`: parâmetro `allow_swap_suggestions` (padrão `false`), tabelas `erp_swap_requests` e `erp_notifications`, RLS, RPCs transacionais de criação, revisão, aprovação, recusa, listagem e leitura de notificações, além de gatilho/regra de encerramento automático na publicação.
- `server/erpBackend.mjs`: execução automática das novas migrations V2, mapeamento das RPCs V2 e `admin_activate_custom_user`, remoção de bloqueio aal2 divergente do SQL e suporte completo a escopos na CLI/API local.
- `supabase/functions/admin-users/handler.mjs`: validação dos 8 perfis e 4 escopos, validação de senha >= 12 caracteres para `custom_password` e ativação via `admin_activate_custom_user`.
- `scripts/set-user-password.mjs`: remoção de credenciais hardcoded (`INC-09`).

### Domínio, Serviços e Interface
- `src/domain/passwordPolicy.js`: mínimo de 12 caracteres (`INC-06`).
- `src/services/partitionCodec.js`: suporte a `deletedIds` por partição de unidade e `deletedRuleEntityIds` em `GLOBAL/rules` (`INC-02`).
- `src/services/erpRepository.js` & `src/services/authService.js`: catálogo V2, restrições não escaláveis (`ROLE_FORBIDDEN_PERMISSIONS`), escopos (`UNIT`/`SECTOR`/`SELF`), admissão/exclusão atômica e métodos de troca/notificação.
- `src/layout/navigation.js`, `src/layout/AppShell.jsx`, `src/App.jsx`: navegação por perfil V2, contador de solicitações/notificações no sino com marcação de leitura independente, escopo `GLOBAL`/`UNIT`/`SECTOR`/`SELF` e `atomicMode` em `handleMutateDb`.
- Módulos operacionais: `OrganizationAndPositionsModule.jsx`, `RulesShiftsAndCalendarModule.jsx`, `EmployeesAndAvailabilityModule.jsx`, `employees/EmployeeCreatePage.jsx`, `employees/EmployeeDetailPage.jsx`, `ScheduleGridModule.jsx`, `AdminAndAuditModule.jsx`, `admin/UsersAccessModule.jsx`, `admin/RolesPermissionsModule.jsx`, `admin/SystemSettingsModule.jsx`, `admin/BackupRecoveryModule.jsx`.
- Novos módulos criados: `src/modules/SwapRequestsCenterModule.jsx`, `src/modules/MySwapRequestsModule.jsx`, `src/modules/EmployeeSelfProfileModule.jsx`.
- Entregáveis documentais: `MATRIZ_PERMISSOES_V2.md`, `RELATORIO_REESTRUTURACAO_ACESSOS.md`.

---

## 3. Resolução dos Achados da Auditoria (`AUDITORIA_PERMISSOES.md`)

| ID | Achado Original | Correção Implementada | Status |
|---|---|---|---|
| **INC-01** | Admissão chamava `MANAGE_RULES_SHIFTS` e gravava PII antes da partição (`PII órfão`). | Permissão `ASSIGN_EMPLOYEE_RULES` + RPC transacional `erp_admit_employee_atomic` gravando PII e partições na mesma transação SQL. | Corrigido e testado |
| **INC-02** | Exclusões em módulos de unidade/regra gravavam tombstones em `GLOBAL/structure`. | `partitionCodec.js` e `App.jsx` direcionam `deletedIds` para a partição de origem e `deletedRuleEntityIds` para `GLOBAL/rules`. | Corrigido e testado |
| **INC-03** | Divergência sobre MFA obrigatório vs opcional e registro `VERIFIED_MFA` em `aal1`. | MFA alinhado explicitamente como `OPTIONAL` em UI/SQL/testes; auditoria registra `VERIFIED_SESSION` em `aal1` e `VERIFIED_MFA` somente com `aal = 'aal2'`. | Corrigido e testado |
| **INC-04** | Botões visíveis/handlers sem `await` emitindo feedback positivo antes da confirmação do servidor. | Guardas explícitos por permissão, `await onMutateDb(...)` e tratamento de erros em `OrganizationAndPositionsModule`, `RulesShiftsAndCalendarModule`, `EmployeesAndAvailabilityModule`, `EmployeeDetailPage` e `ScheduleGridModule`. | Corrigido e verificado |
| **INC-05** | Tab 2 misturava dados básicos com LGPD PII; exclusão de colaborador removia PII antes da partição. | Tab 2 separada em **Dados cadastrais básicos** e **Dados pessoais protegidos (LGPD)**; exclusão atômica em `erp_delete_employee_atomic`. | Corrigido e testado |
| **INC-06** | Divergência 8 vs 12 chars, `custom_password` incompleto no Edge Handler e `banned_until` no GoTrue. | Política unificada em >= 12 caracteres, `custom_password` funcional com `admin_activate_custom_user` / troca forçada e sincronização de `banned_until` em `admin_set_status`. | Corrigido e testado |
| **INC-07** | Escopo de leitura da auditoria (`erp_audit_logs`) restrito e alinhado a unidade. | `audit_logs_read` permite `VIEW_AUDIT` no escopo autorizado (`GLOBAL` ou unidades vinculadas); `AdminAndAuditModule` envia apenas unidades autorizadas ao `AuditTrailModule`. | Corrigido e testado |
| **INC-08** | Escopo amplo de escrita na partição `schedule` e overrides sem bloqueios por perfil. | Exclusividade de `schedule` para `HR`/`HR_DIRECTOR`/`MASTER`, bloqueio de `ROLE_FORBIDDEN_PERMISSIONS` no SQL/JS e suporte a `denied_permissions` no `MASTER`. | Corrigido e testado |
| **INC-09** | Seletor de colaborador em Indisponibilidades ignorava unidade selecionada; script com credenciais fixas. | Disponibilidade filtrada estritamente por `selectedUnitId` (incl. rateio autorizado); `scripts/set-user-password.mjs` exige parâmetros via CLI/env. | Corrigido e testado |
| **INC-10** | Controles de projeto/cloud verificáveis apenas em ambiente Supabase remoto. | Registrados abaixo como `NÃO VERIFICADO` localmente. | Documentado |

---

## 4. Verificações Executadas Localmente e Itens Não Verificados em Nuvem

### Verificações locais executadas após a edição final
- `npm run build` (`vite build`): **PASSOU** (código de saída `0`, 92 módulos transformados).
- `npm run lint` (`eslint .`): **PASSOU** (código de saída `0`, `0 errors`, 13 warnings pré-existentes de dependências `useMemo`/`useEffect` em `OrganizationAndPositionsModule.jsx`).
- `npm test`: **PASSOU** — **124 de 124 testes aprovados**, `0` falhas, executando todas as 9 suítes (`scheduleEngine.test.js`, `authAndPartitions.test.js`, `navigation.test.js`, `uiAndAuthRender.test.js`, `printAndSidebar.test.js`, `localBackendE2E.test.js`, `databaseSecurity.test.js`, `employeeModule.test.js`, `rbacV2AndSwaps.test.js`).

### Itens externos / cloud (`NÃO VERIFICADO` neste ambiente sandbox)
- Aplicação das migrations `20261208000100_rbac_v2_profiles_scopes_and_audit_fixes.sql` e `20261208000200_swap_suggestions_and_notifications.sql` em projeto Supabase Cloud remoto: **NÃO VERIFICADO**.
- Deploy e execução da Edge Function `supabase/functions/admin-users` no runtime Deno da nuvem Supabase: **NÃO VERIFICADO**.
- Configuração no painel Supabase Authentication (`Site URL`, `Redirect URLs`, SMTP institucional, `Prevent use of leaked passwords` / HIBP e política MFA de produção): **NÃO VERIFICADO**.

---

## 5. Procedimento Seguro de Migração em Produção e Atribuição de Perfis

1. **Backup prévio obrigatório**: gerar snapshot via módulo **Backup e recuperação** (ou `pg_dump`) antes de aplicar migrations no banco de produção.
2. **Aplicar migrations em ordem**:
   - `20261208000100_rbac_v2_profiles_scopes_and_audit_fixes.sql`
   - `20261208000200_swap_suggestions_and_notifications.sql`
   - Executar `notify pgrst, 'reload schema';` (já incluído ao final das migrations).
3. **Atualizar a Edge Function `admin-users`** caso utilize Supabase Cloud (`supabase functions deploy admin-users`).
4. **Revisar e reatribuir contas legadas (`PENDING_REVIEW`)**:
   - O `MASTER` acessa **Administração → Usuários e acessos**.
   - As contas legadas (`ADMIN`, `OPERATOR`, `VIEWER`) estarão destacadas com o aviso de revisão pendente em modo restrito.
   - Para cada operador, selecionar o perfil funcional exato (`HR_DIRECTOR`, `HR`, `DP`, `DP_ASSISTANT`, `MANAGER`, `SECTOR_LEADER` ou `EMPLOYEE`), vincular seu escopo (`GLOBAL`, `UNIT`, pares `(Unidade, Setor)` para `SECTOR_LEADER`, ou `linkedEmployeeId` para `EMPLOYEE`) e salvar. A gravação encerra as sessões antigas e confirma `role_migration_status = 'CONFIRMED'`.
5. **Ativação opcional de sugestões de troca**:
   - Por padrão, `allow_swap_suggestions` permanece `false`. Caso a **Diretoria de RH** deseje liberar sugestões para gerentes e líderes, deve acessar **Planejamento operacional → Solicitações de troca** e acionar **Habilitar sugestões**.

---

## 6. Estratégia de Contingência e Rollback

- **Em caso de necessidade de suspensão imediata do módulo de trocas**: a própria **Diretoria de RH** clica em **Desabilitar sugestões** (ou atualiza `erp_settings` `allow_swap_suggestions = false`), bloqueando instantaneamente novas solicitações na interface e no banco sem perda de histórico.
- **Em caso de falha estrutural durante implantação das migrations**: restaurar o snapshot pré-migração realizado no passo 1 ou executar rollback controlado preservando a tabela `public.erp_profiles` (utilizando `legacy_role` salvo em `legacy_role` pela migration `20261208000100` caso seja necessário reverter vínculos para auditoria).
