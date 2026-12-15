# Matriz de Permissões e Governança V2 — União Supermercados

## 1. Perfis Funcionais e Abrangência Padrão

Os 8 perfis funcionais representam responsabilidades operacionais distintas no União Supermercados (não são níveis numéricos hierárquicos acumulativos).

| Identificador | Nome | Escopo padrão (`scope_type`) | Escopos aceitos |
|---|---|---|---|
| `MASTER` | Administração do Sistema | `GLOBAL` | `GLOBAL` |
| `HR_DIRECTOR` | Diretoria de RH | `GLOBAL` | `GLOBAL`, `UNIT` |
| `HR` | Recursos Humanos | `GLOBAL` | `GLOBAL`, `UNIT` |
| `DP` | Departamento Pessoal | `GLOBAL` | `GLOBAL`, `UNIT` |
| `DP_ASSISTANT` | Auxiliar de Departamento Pessoal | `UNIT` | `UNIT`, `GLOBAL` |
| `MANAGER` | Gerente de Loja | `UNIT` | `UNIT` |
| `SECTOR_LEADER` | Líder de Setor | `SECTOR` | `SECTOR` |
| `EMPLOYEE` | Colaborador | `SELF` | `SELF` |

> **Compatibilidade temporária legada:** Contas antigas (`ADMIN`, `OPERATOR`, `VIEWER`) migram automaticamente com `role_migration_status = 'PENDING_REVIEW'` em modo restrito (somente leitura/consulta ou lançamento de indisponibilidade para `OPERATOR`), sem escrita na partição `schedule`, até confirmação explícita do `MASTER`.

---

## 2. Escopos e Isolamento de Dados

| Escopo | Regra de aplicação (Frontend + Backend + RLS + RPCs) |
|---|---|
| `GLOBAL` | Acesso a todas as unidades operacionais e dados autorizados pelo perfil. |
| `UNIT` | Restrito às unidades listadas em `authorized_units`; lista vazia nega acesso a qualquer unidade. |
| `SECTOR` | Restrito aos pares `(unitId, sectorId)` em `authorized_sectors`. A função `public.erp_load_authorized_partitions()` filtra colaboradores, postos, alocações, indisponibilidades, vigências e células de escala exclusivamente pelos setores vinculados (sem leitura direta sem filtro em `erp_partitions` e isolando postos/colaboradores de rateio de outros setores). |
| `SELF` | Restrito ao colaborador vinculado em `linked_employee_id`. Só visualiza a própria escala quando o status da competência é `PUBLISHED`, além dos próprios dados disponibilizados em `employee_personal_data`. |

---

## 3. Matriz Completa: Perfis × Capacidades (`PERMISSIONS_CATALOG`)

Legenda:
- **Sim**: permissão concedida por padrão ao perfil.
- **Vedado**: restrição obrigatória não escalável (bloqueada no frontend, em `admin_create_profile` / `admin_update_profile`, no trigger `profiles_guard` e em `private.has_permission`).
- **—**: não incluída por padrão (pode ser concedida ou revogada via override individual, desde que não seja de governança ou vedada ao perfil).

| Código | Descrição | MASTER | HR_DIRECTOR | HR | DP | DP_ASSISTANT | MANAGER | SECTOR_LEADER | EMPLOYEE |
|---|---|---|---|---|---|---|---|---|---|
| `VIEW_BI` | Consultar painel e indicadores operacionais | Sim | Sim | Sim | Sim | Sim | Sim | Sim | Vedado |
| `VIEW_STRUCTURE` | Consultar estrutura organizacional e postos | Sim | Sim | Sim | Sim | Sim | Sim | Sim | Vedado |
| `MANAGE_STRUCTURE` | Gerenciar empresas, unidades, setores e cargos | Sim | Sim | Vedado | Vedado | Vedado | Vedado | Vedado | Vedado |
| `CREATE_POSITIONS` | Gerenciar quadro de postos e vagas | Sim | Sim | Sim | Vedado | Vedado | Vedado | Vedado | Vedado |
| `VIEW_EMPLOYEES` | Consultar colaboradores e histórico funcional | Sim | Sim | Sim | Sim | Sim | Sim | Sim | Vedado |
| `MANAGE_EMPLOYEES_BASIC` | Cadastrar/editar dados cadastrais básicos | Sim | Sim | Sim | Sim | Sim | Vedado | Vedado | Vedado |
| `MANAGE_EMPLOYEES_CONTRACT` | Admissões, desligamentos, contrato e rateio | Sim | Sim | Sim | Sim | Vedado | Vedado | Vedado | Vedado |
| `VIEW_EMPLOYEE_PII` | Consultar dados pessoais protegidos (LGPD) | Sim | Sim | Sim | Sim | Vedado | Vedado | Vedado | Vedado* |
| `EDIT_EMPLOYEE_PII` | Inserir/editar dados pessoais protegidos (LGPD) | Sim | Sim | Sim | Sim | Vedado | Vedado | Vedado | Vedado |
| `DELETE_EMPLOYEES` | Excluir definitivamente colaboradores | Sim | Sim | Vedado | Vedado | Vedado | Vedado | Vedado | Vedado |
| `TRANSFER_EMPLOYEES` | Movimentar e transferir colaboradores | Sim | Sim | Sim | — | Vedado | Vedado | Vedado | Vedado |
| `ASSIGN_EMPLOYEE_RULES` | Atribuir jornadas e regras existentes | Sim | Sim | Sim | — | Vedado | Vedado | Vedado | Vedado |
| `MANAGE_UNAVAILABILITY` | Gerenciar férias e afastamentos | Sim | Sim | Sim | Sim | Sim | Vedado | Vedado | Vedado |
| `VIEW_RULES_SHIFTS` | Consultar jornadas, regras e calendário | Sim | Sim | Sim | Sim | Sim | Sim | Sim | Vedado |
| `MANAGE_RULES_SHIFTS` | Administrar regras globais e jornadas | Sim | Sim | Vedado | Vedado | Vedado | Vedado | Vedado | Vedado |
| `MANAGE_MARKET_CALENDAR` | Configurar calendário operacional da loja | Sim | Sim | Sim | Vedado | Vedado | Vedado | Vedado | Vedado |
| `VIEW_SCHEDULE` | Consultar escalas mensais do escopo | Sim | Sim | Sim | Sim | Sim | Sim | Sim | Vedado |
| `VIEW_OWN_SCHEDULE` | Consultar própria escala publicada | — | — | — | — | — | — | — | Sim |
| `EXPORT_SCHEDULE` | Imprimir e exportar escalas autorizadas | Sim | Sim | Sim | Sim | Sim | Sim | Sim | Sim (própria) |
| `EDIT_SCHEDULE` | Gerar, editar células, pincel, limpar e trocar folga | Sim | Sim | Sim | Vedado | Vedado | Vedado | Vedado | Vedado |
| `RECALCULATE_PROJECTIONS` | Recalcular escalas futuras | Sim | Sim | Sim | Vedado | Vedado | Vedado | Vedado | Vedado |
| `VALIDATE_SCHEDULE` | Validar escalas mensais | Sim | Sim | Sim | Vedado | Vedado | Vedado | Vedado | Vedado |
| `PUBLISH_REOPEN_SCHEDULE` | Publicar e reabrir escalas oficiais | Sim | Sim | Vedado | Vedado | Vedado | Vedado | Vedado | Vedado |
| `SUGGEST_SCHEDULE_SWAP` | Sugerir trocas de folgas (quando habilitado) | — | — | — | Vedado | Vedado | Sim | Sim | Vedado |
| `REVIEW_SCHEDULE_SWAPS` | Analisar, aprovar e recusar sugestões de troca | Sim | Sim | Sim | Vedado | Vedado | Vedado | Vedado | Vedado |
| `TOGGLE_SWAP_SUGGESTIONS` | Habilitar/desabilitar sugestões de troca | Vedado | Sim | Vedado | Vedado | Vedado | Vedado | Vedado | Vedado |
| `VIEW_AUDIT` | Consultar trilha de auditoria no escopo | Sim | Sim | — | — | — | — | — | Vedado |
| `MANAGE_USERS` | Administrar contas, escopos e sessões | Sim | Vedado | Vedado | Vedado | Vedado | Vedado | Vedado | Vedado |
| `MANAGE_ACCESS` | Administrar matriz de perfis e permissões | Sim | Vedado | Vedado | Vedado | Vedado | Vedado | Vedado | Vedado |
| `MANAGE_BACKUP` | Executar backups e restaurações | Sim | Vedado | Vedado | Vedado | Vedado | Vedado | Vedado | Vedado |
| `MANAGE_SYSTEM_SETTINGS` | Alterar manutenção e parâmetros do sistema | Sim | Vedado | Vedado | Vedado | Vedado | Vedado | Vedado | Vedado |

*\* Nota sobre `EMPLOYEE`: embora `VIEW_EMPLOYEE_PII` geral seja vedada, `public.erp_get_employee_personal_data` permite ao próprio colaborador autenticado ler exclusivamente o registro vinculado a `linked_employee_id`.*

---

## 4. Exclusividade do RH sobre Escalas

- A escrita na partição `schedule` em `public.erp_save_batch` é restrita exclusivamente aos perfis `HR`, `HR_DIRECTOR` e `MASTER`.
- `DP`, `DP_ASSISTANT`, `MANAGER`, `SECTOR_LEADER` e `EMPLOYEE` não possuem acesso de escrita em escalas nem podem adquiri-lo via `extra_permissions` ou via permissões indiretas (cadastro de colaboradores, postos, calendário, indisponibilidades ou sugestões de troca).
- `HR` elabora, edita, recalcula e valida (`VALIDATED`), porém não publica (`PUBLISHED`) nem reabre escalas publicadas (`PUBLISH_REOPEN_SCHEDULE` vedado).
- `HR_DIRECTOR` (e `MASTER` em intervenções técnicas auditadas) detêm `PUBLISH_REOPEN_SCHEDULE`.

---

## 5. Governança das Sugestões de Troca de Folgas

1. **Configuração administrativa (`allow_swap_suggestions` em `public.erp_settings`)**: inicia `false` (desabilitada por padrão). Somente `HR_DIRECTOR` pode alterá-la via interface (`SwapRequestsCenterModule`) ou RPC `erp_set_setting`.
2. **Quando desabilitada**: gerentes e líderes não visualizam o botão/ferramenta de sugestão na grade nem a seção `Minhas Solicitações`, e `public.erp_create_swap_request` retorna `FEATURE_DISABLED`. O histórico anterior permanece preservado.
3. **Criação (`MANAGER` / `SECTOR_LEADER`)**: seleciona 1º e 2º colaboradores e datas dentro do escopo autorizado, exibe prévia (`evaluateBilateralRestSwap`) e exige **Motivo da solicitação** (>= 10 caracteres). Não altera a escala antes da aprovação e bloqueia competências já `PUBLISHED`.
4. **Análise e decisão (`HR` / `HR_DIRECTOR`)**: notificação deduplicada com sino e contador de pendentes independente da leitura (`erp_notifications`), análise comparativa original vs proposta, `Iniciar análise`, `Recusar` (justificativa obrigatória) e `Aprovar` (transação em `public.erp_approve_swap_request` que revalida versão, revisão, estado da escala e células, aplica a troca e retorna escala `VALIDATED` para `DRAFT`).
5. **Encerramento automático (`CLOSED_NO_CHANGE`)**: solicitações pendentes ou em análise são encerradas automaticamente quando a escala é publicada oficialmente ou quando outra aprovação conflitante é efetivada.
