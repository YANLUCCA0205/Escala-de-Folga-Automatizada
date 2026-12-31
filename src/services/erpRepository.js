// =============================================================================
// CAMADA DE REPOSITÓRIO, RBAC E PERSISTÊNCIA PARTICIONADA — WORKFORCE ERP v9.0
//
// Segurança corporativa:
//   - Nenhuma URL ou chave de API fixada em código (exige variáveis de ambiente).
//   - Nenhum armazenamento de senhas, sessões forjáveis ou cache de PII em localStorage.
//   - Nenhum import de planilha ou base nominal real no bundle do navegador.
//   - Autorização real imposta no PostgreSQL via RLS + RPC `public.erp_save_batch`;
//     as checagens abaixo atuam como defesa em profundidade e feedback imediato na UI.
// =============================================================================

import {
  splitDatabaseIntoPartitions,
  assembleDatabaseFromPartitions,
  diffChangedPartitions,
  partitionKey,
} from "./partitionCodec.js";
import { ensureStandardScheduleRules } from "../domain/scheduleEngine.js";

// Chaves legadas inseguras que são ativamente expurgadas do navegador
const LEGACY_INSECURE_KEYS = [
  "erp_v8_auth_accounts",
  "erp_relational_db_v8_cache",
  "erp_relational_db_v7_cache",
  "erp_v8_verified_operator_session",
];

export function purgeLegacyInsecureStorage() {
  if (typeof window === "undefined") return;
  for (const storage of [window.localStorage, window.sessionStorage]) {
    if (!storage) continue;
    for (const key of LEGACY_INSECURE_KEYS) {
      try {
        storage.removeItem(key);
      } catch {
        // Ignora bloqueio de storage em modo restrito
      }
    }
  }
}

// =============================================================================
// CATÁLOGO RBAC V2 — 8 PERFIS FUNCIONAIS E 4 ESCOPOS (GLOBAL / UNIT / SECTOR / SELF)
// Não utiliza hierarquia numérica como critério único de autorização:
// cada perfil representa responsabilidades distintas e restrições obrigatórias.
// =============================================================================
export const ROLE_CODES = [
  "MASTER",
  "HR_DIRECTOR",
  "HR",
  "DP",
  "DP_ASSISTANT",
  "MANAGER",
  "SECTOR_LEADER",
  "EMPLOYEE",
];

// Mantido com nome legado apenas para compatibilidade de imports existentes
export const ROLE_HIERARCHY = ROLE_CODES;

export const LEGACY_ROLE_CODES = ["ADMIN", "OPERATOR", "VIEWER"];
export const LEGACY_ROLES = LEGACY_ROLE_CODES;

export function resolveDefaultScopeForRole(role) {
  return ROLE_METADATA[role]?.defaultScopeType || "UNIT";
}

export const ROLE_METADATA = {
  MASTER: {
    code: "MASTER",
    label: "Administração do Sistema",
    shortLabel: "Master",
    defaultScopeType: "GLOBAL",
    allowedScopeTypes: ["GLOBAL"],
    scopeLabel: "Global",
    description:
      "Administração técnica integral do sistema, usuários, permissões, configurações estruturais, backups, auditoria completa e intervenções técnicas excepcionais.",
  },
  HR_DIRECTOR: {
    code: "HR_DIRECTOR",
    label: "Diretoria de RH",
    shortLabel: "Diretoria RH",
    defaultScopeType: "GLOBAL",
    allowedScopeTypes: ["GLOBAL", "UNIT"],
    scopeLabel: "Todas as lojas",
    description:
      "Controle integral das operações de RH, regras globais de escala, validação, publicação e reabertura de escalas e autoridade exclusiva para habilitar sugestões de troca de folgas.",
  },
  HR: {
    code: "HR",
    label: "Recursos Humanos",
    shortLabel: "RH",
    defaultScopeType: "GLOBAL",
    allowedScopeTypes: ["GLOBAL", "UNIT"],
    scopeLabel: "Todas as lojas",
    description:
      "Gestão de colaboradores, postos, movimentações, atribuição de jornadas/regras existentes, férias/afastamentos, elaboração/validação de escalas, trocas bilaterais e análise de sugestões.",
  },
  DP: {
    code: "DP",
    label: "Departamento Pessoal",
    shortLabel: "DP",
    defaultScopeType: "GLOBAL",
    allowedScopeTypes: ["GLOBAL", "UNIT"],
    scopeLabel: "Todas as lojas",
    description:
      "Admissões, desligamentos, dados pessoais, gestão cadastral/contratual, férias/afastamentos e consulta/exportação de escalas sem alteração direta de escalas.",
  },
  DP_ASSISTANT: {
    code: "DP_ASSISTANT",
    label: "Auxiliar de Departamento Pessoal",
    shortLabel: "Auxiliar DP",
    defaultScopeType: "UNIT",
    allowedScopeTypes: ["UNIT", "GLOBAL"],
    scopeLabel: "Conforme vínculo",
    description:
      "Consultas operacionais, informações cadastrais básicas e lançamentos delegados (férias/afastamentos e consulta de escalas), sem PII sensível, exclusões ou movimentações contratuais.",
  },
  MANAGER: {
    code: "MANAGER",
    label: "Gerente de Loja",
    shortLabel: "Gerente",
    defaultScopeType: "UNIT",
    allowedScopeTypes: ["UNIT"],
    scopeLabel: "Unidades vinculadas",
    description:
      "Consulta de colaboradores, postos, setores, cobertura operacional e escalas das unidades vinculadas, além de sugestões de troca de folgas quando habilitado pela Diretoria de RH.",
  },
  SECTOR_LEADER: {
    code: "SECTOR_LEADER",
    label: "Líder de Setor",
    shortLabel: "Líder de Setor",
    defaultScopeType: "SECTOR",
    allowedScopeTypes: ["SECTOR"],
    scopeLabel: "Setores vinculados",
    description:
      "Consulta operacional restrita aos setores vinculados (em uma ou mais unidades) e sugestões de troca de folgas quando habilitado pela Diretoria de RH.",
  },
  EMPLOYEE: {
    code: "EMPLOYEE",
    label: "Colaborador",
    shortLabel: "Colaborador",
    defaultScopeType: "SELF",
    allowedScopeTypes: ["SELF"],
    scopeLabel: "Individual",
    description:
      "Consulta e exportação exclusiva da própria escala oficialmente publicada, horários e próximas folgas, além dos próprios dados disponibilizados.",
  },
  // Compatibilidade temporária para contas legadas aguardando revisão pelo MASTER
  ADMIN: {
    code: "ADMIN",
    isLegacy: true,
    label: "Administrador (Legado)",
    shortLabel: "Admin (Legado)",
    defaultScopeType: "UNIT",
    allowedScopeTypes: ["UNIT", "GLOBAL"],
    scopeLabel: "Legado — revisar",
    description: "Perfil legado somente leitura operacional aguardando revisão e atribuição pelo MASTER.",
  },
  OPERATOR: {
    code: "OPERATOR",
    isLegacy: true,
    label: "Operador (Legado)",
    shortLabel: "Operador (Legado)",
    defaultScopeType: "UNIT",
    allowedScopeTypes: ["UNIT"],
    scopeLabel: "Legado — revisar",
    description: "Perfil legado operacional restrito aguardando revisão e atribuição pelo MASTER.",
  },
  VIEWER: {
    code: "VIEWER",
    isLegacy: true,
    label: "Consulta (Legado)",
    shortLabel: "Consulta (Legado)",
    defaultScopeType: "UNIT",
    allowedScopeTypes: ["UNIT"],
    scopeLabel: "Legado — revisar",
    description: "Perfil legado de consulta aguardando revisão e atribuição pelo MASTER.",
  },
};

export const PERMISSIONS_CATALOG = [
  {
    code: "VIEW_BI",
    category: "Consulta",
    label: "Consultar painel e indicadores operacionais",
    description: "Visualiza painéis analíticos, metas e cobertura no escopo autorizado.",
    isGovernance: false,
  },
  {
    code: "VIEW_STRUCTURE",
    category: "Estrutura Organizacional",
    label: "Consultar estrutura organizacional e postos",
    description: "Visualiza empresas, unidades, setores, funções e quadro de vagas no escopo autorizado.",
    isGovernance: false,
  },
  {
    code: "MANAGE_STRUCTURE",
    category: "Estrutura Organizacional",
    label: "Gerenciar estrutura corporativa",
    description: "Cadastra, edita e exclui empresas, unidades, setores, categorias e funções.",
    isGovernance: false,
  },
  {
    code: "CREATE_POSITIONS",
    category: "Estrutura Organizacional",
    label: "Gerenciar quadro de postos e vagas",
    description: "Cria, edita e exclui postos de trabalho e vagas de rateio.",
    isGovernance: false,
  },
  {
    code: "VIEW_EMPLOYEES",
    category: "Gestão de Pessoas",
    label: "Consultar colaboradores e histórico funcional",
    description: "Visualiza listagem, alocação e status funcional dos colaboradores no escopo autorizado.",
    isGovernance: false,
  },
  {
    code: "MANAGE_EMPLOYEES_BASIC",
    category: "Gestão de Pessoas",
    label: "Editar informações básicas de colaboradores",
    description: "Cadastra e atualiza nome completo, nome social, observações e dados cadastrais não sensíveis.",
    isGovernance: false,
  },
  {
    code: "MANAGE_EMPLOYEES_CONTRACT",
    category: "Gestão de Pessoas",
    label: "Gerir admissões, desligamentos e contratos",
    description: "Realiza admissões, desligamentos, regime contratual e alterações de vínculo.",
    isGovernance: false,
  },
  {
    code: "VIEW_EMPLOYEE_PII",
    category: "Gestão de Pessoas",
    label: "Consultar dados pessoais protegidos (LGPD)",
    description: "Acessa CPF, RG, data de nascimento, contato e endereço dos colaboradores autorizados.",
    isGovernance: false,
  },
  {
    code: "EDIT_EMPLOYEE_PII",
    category: "Gestão de Pessoas",
    label: "Inserir e editar dados pessoais protegidos (LGPD)",
    description: "Grava e atualiza CPF, RG, data de nascimento, contato e endereço.",
    isGovernance: false,
  },
  {
    code: "DELETE_EMPLOYEES",
    category: "Gestão de Pessoas",
    label: "Excluir definitivamente colaboradores",
    description: "Remove registros funcionais e dados pessoais preservando a reserva da matrícula.",
    isGovernance: false,
  },
  {
    code: "TRANSFER_EMPLOYEES",
    category: "Gestão de Pessoas",
    label: "Movimentar e transferir colaboradores",
    description: "Realiza promoções, mudanças de setor e transferências entre unidades.",
    isGovernance: false,
  },
  {
    code: "ASSIGN_EMPLOYEE_RULES",
    category: "Gestão de Pessoas",
    label: "Atribuir jornadas e regras existentes",
    description: "Vincula jornadas contratuais e regras de escala já cadastradas a um colaborador.",
    isGovernance: false,
  },
  {
    code: "MANAGE_UNAVAILABILITY",
    category: "Gestão de Pessoas",
    label: "Gerenciar férias e afastamentos",
    description: "Registra, edita e exclui férias, licenças médicas e afastamentos.",
    isGovernance: false,
  },
  {
    code: "VIEW_RULES_SHIFTS",
    category: "Planejamento Operacional",
    label: "Consultar jornadas, regras e calendário",
    description: "Visualiza catálogo de horários contratuais, regras de escala e calendário operacional.",
    isGovernance: false,
  },
  {
    code: "MANAGE_RULES_SHIFTS",
    category: "Planejamento Operacional",
    label: "Administrar regras globais e jornadas",
    description: "Cria, edita e exclui regras globais de escala e horários contratuais.",
    isGovernance: false,
  },
  {
    code: "MANAGE_MARKET_CALENDAR",
    category: "Planejamento Operacional",
    label: "Configurar calendário operacional",
    description: "Define e remove feriados, fechamentos e regimes especiais da loja.",
    isGovernance: false,
  },
  {
    code: "VIEW_SCHEDULE",
    category: "Escalas Mensais",
    label: "Consultar escalas mensais do escopo",
    description: "Visualiza escalas mensais e cobertura operacional das unidades/setores autorizados.",
    isGovernance: false,
  },
  {
    code: "VIEW_OWN_SCHEDULE",
    category: "Escalas Mensais",
    label: "Consultar própria escala publicada",
    description: "Visualiza exclusivamente a própria escala publicada e os próprios dados cadastrais.",
    isGovernance: false,
  },
  {
    code: "EXPORT_SCHEDULE",
    category: "Escalas Mensais",
    label: "Imprimir e exportar escalas autorizadas",
    description: "Gera prévia de impressão, PDF e CSV dentro do escopo autorizado.",
    isGovernance: false,
  },
  {
    code: "EDIT_SCHEDULE",
    category: "Escalas Mensais",
    label: "Elaborar e editar escalas mensais",
    description: "Gera escalas, edita células, usa o pincel, limpa rascunho e realiza trocas bilaterais.",
    isGovernance: false,
  },
  {
    code: "RECALCULATE_PROJECTIONS",
    category: "Escalas Mensais",
    label: "Recalcular escalas futuras",
    description: "Propaga continuidade e ajustes de ciclo para competências seguintes.",
    isGovernance: false,
  },
  {
    code: "VALIDATE_SCHEDULE",
    category: "Escalas Mensais",
    label: "Validar escalas mensais",
    description: "Homologa o checklist trabalhista e operacional antes da publicação.",
    isGovernance: false,
  },
  {
    code: "PUBLISH_SCHEDULE",
    category: "Escalas Mensais",
    label: "Publicar escalas oficiais",
    description: "Publica oficialmente escalas previamente validadas (exclusivo Diretoria de RH / MASTER).",
    isGovernance: false,
  },
  {
    code: "REOPEN_SCHEDULE",
    category: "Escalas Mensais",
    label: "Reabrir escalas publicadas",
    description: "Reabre escalas publicadas mediante justificativa formal e versionamento (delegável pela Diretoria de RH ao perfil HR).",
    isGovernance: false,
  },
  {
    code: "PUBLISH_REOPEN_SCHEDULE",
    category: "Escalas Mensais",
    label: "Publicar e reabrir escalas oficiais (Consolidado)",
    description: "Permissão consolidada legada de publicação e reabertura (substituída por PUBLISH_SCHEDULE e REOPEN_SCHEDULE).",
    isGovernance: false,
  },
  {
    code: "SUGGEST_SCHEDULE_SWAP",
    category: "Escalas Mensais",
    label: "Sugerir trocas de folgas",
    description: "Encaminha solicitações de troca de folgas para análise do RH quando habilitado.",
    isGovernance: false,
  },
  {
    code: "REVIEW_SCHEDULE_SWAPS",
    category: "Escalas Mensais",
    label: "Analisar, aprovar e recusar sugestões de troca",
    description: "Opera a central de análise de solicitações encaminhadas por gerentes e líderes.",
    isGovernance: false,
  },
  {
    code: "TOGGLE_SWAP_SUGGESTIONS",
    category: "Planejamento Operacional",
    label: "Habilitar sugestões de troca de folgas",
    description: "Controla a configuração 'Permitir sugestões de troca de folgas' (exclusivo Diretoria de RH).",
    isGovernance: false,
  },
  {
    code: "VIEW_AUDIT",
    category: "Auditoria",
    label: "Consultar trilha de auditoria",
    description: "Inspeciona o histórico imutável de eventos operacionais autorizados.",
    isGovernance: false,
  },
  {
    code: "MANAGE_USERS",
    category: "Governança Técnica (MASTER)",
    label: "Administrar usuários, vínculos e sessões",
    description: "Provisiona contas, confirma migrações, vincula escopos e revoga sessões.",
    isGovernance: true,
  },
  {
    code: "MANAGE_ACCESS",
    category: "Governança Técnica (MASTER)",
    label: "Administrar perfis e matriz de permissões",
    description: "Define perfis RBAC e overrides granulares respeitando restrições obrigatórias.",
    isGovernance: true,
  },
  {
    code: "MANAGE_BACKUP",
    category: "Governança Técnica (MASTER)",
    label: "Executar backups e restaurações",
    description: "Cria, exporta e restaura snapshots do sistema.",
    isGovernance: true,
  },
  {
    code: "MANAGE_SYSTEM_SETTINGS",
    category: "Governança Técnica (MASTER)",
    label: "Alterar configurações sistêmicas",
    description: "Controla modo de manutenção e parâmetros estruturais do sistema.",
    isGovernance: true,
  },
];

export const PERMISSIONS_BY_ROLE = {
  MASTER: PERMISSIONS_CATALOG.filter(
    (p) => !["TOGGLE_SWAP_SUGGESTIONS", "VIEW_OWN_SCHEDULE", "SUGGEST_SCHEDULE_SWAP"].includes(p.code)
  ).map((p) => p.code),
  HR_DIRECTOR: [
    "VIEW_BI",
    "VIEW_STRUCTURE",
    "MANAGE_STRUCTURE",
    "CREATE_POSITIONS",
    "VIEW_EMPLOYEES",
    "MANAGE_EMPLOYEES_BASIC",
    "MANAGE_EMPLOYEES_CONTRACT",
    "VIEW_EMPLOYEE_PII",
    "EDIT_EMPLOYEE_PII",
    "DELETE_EMPLOYEES",
    "TRANSFER_EMPLOYEES",
    "ASSIGN_EMPLOYEE_RULES",
    "MANAGE_UNAVAILABILITY",
    "VIEW_RULES_SHIFTS",
    "MANAGE_RULES_SHIFTS",
    "MANAGE_MARKET_CALENDAR",
    "VIEW_SCHEDULE",
    "EXPORT_SCHEDULE",
    "EDIT_SCHEDULE",
    "RECALCULATE_PROJECTIONS",
    "VALIDATE_SCHEDULE",
    "PUBLISH_SCHEDULE",
    "REOPEN_SCHEDULE",
    "PUBLISH_REOPEN_SCHEDULE",
    "REVIEW_SCHEDULE_SWAPS",
    "TOGGLE_SWAP_SUGGESTIONS",
    "VIEW_AUDIT",
  ],
  HR: [
    "VIEW_BI",
    "VIEW_STRUCTURE",
    "CREATE_POSITIONS",
    "VIEW_EMPLOYEES",
    "MANAGE_EMPLOYEES_BASIC",
    "MANAGE_EMPLOYEES_CONTRACT",
    "VIEW_EMPLOYEE_PII",
    "EDIT_EMPLOYEE_PII",
    "TRANSFER_EMPLOYEES",
    "ASSIGN_EMPLOYEE_RULES",
    "MANAGE_UNAVAILABILITY",
    "VIEW_RULES_SHIFTS",
    "MANAGE_MARKET_CALENDAR",
    "VIEW_SCHEDULE",
    "EXPORT_SCHEDULE",
    "EDIT_SCHEDULE",
    "RECALCULATE_PROJECTIONS",
    "VALIDATE_SCHEDULE",
    "REVIEW_SCHEDULE_SWAPS",
  ],
  DP: [
    "VIEW_BI",
    "VIEW_STRUCTURE",
    "VIEW_EMPLOYEES",
    "MANAGE_EMPLOYEES_BASIC",
    "MANAGE_EMPLOYEES_CONTRACT",
    "VIEW_EMPLOYEE_PII",
    "EDIT_EMPLOYEE_PII",
    "MANAGE_UNAVAILABILITY",
    "VIEW_RULES_SHIFTS",
    "VIEW_SCHEDULE",
    "EXPORT_SCHEDULE",
  ],
  DP_ASSISTANT: [
    "VIEW_BI",
    "VIEW_STRUCTURE",
    "VIEW_EMPLOYEES",
    "MANAGE_EMPLOYEES_BASIC",
    "MANAGE_UNAVAILABILITY",
    "VIEW_RULES_SHIFTS",
    "VIEW_SCHEDULE",
    "EXPORT_SCHEDULE",
  ],
  MANAGER: [
    "VIEW_BI",
    "VIEW_STRUCTURE",
    "VIEW_EMPLOYEES",
    "VIEW_RULES_SHIFTS",
    "VIEW_SCHEDULE",
    "EXPORT_SCHEDULE",
    "SUGGEST_SCHEDULE_SWAP",
  ],
  SECTOR_LEADER: [
    "VIEW_BI",
    "VIEW_STRUCTURE",
    "VIEW_EMPLOYEES",
    "VIEW_RULES_SHIFTS",
    "VIEW_SCHEDULE",
    "EXPORT_SCHEDULE",
    "SUGGEST_SCHEDULE_SWAP",
  ],
  EMPLOYEE: ["VIEW_OWN_SCHEDULE", "EXPORT_SCHEDULE"],
  // Compatibilidade temporária legada (restrita)
  ADMIN: [
    "VIEW_BI",
    "VIEW_STRUCTURE",
    "VIEW_EMPLOYEES",
    "VIEW_RULES_SHIFTS",
    "VIEW_SCHEDULE",
    "EXPORT_SCHEDULE",
    "VIEW_AUDIT",
  ],
  OPERATOR: ["VIEW_BI", "VIEW_EMPLOYEES", "MANAGE_UNAVAILABILITY", "VIEW_SCHEDULE", "EXPORT_SCHEDULE"],
  VIEWER: ["VIEW_BI", "VIEW_SCHEDULE"],
};

const GOVERNANCE_CODES = new Set(
  PERMISSIONS_CATALOG.filter((p) => p.isGovernance).map((p) => p.code)
);

export const ROLE_FORBIDDEN_PERMISSIONS = {
  MASTER: new Set(["TOGGLE_SWAP_SUGGESTIONS"]),
  HR_DIRECTOR: new Set(GOVERNANCE_CODES),
  HR: new Set([
    ...GOVERNANCE_CODES,
    "TOGGLE_SWAP_SUGGESTIONS",
    "MANAGE_STRUCTURE",
    "MANAGE_RULES_SHIFTS",
    "PUBLISH_REOPEN_SCHEDULE",
    "PUBLISH_SCHEDULE",
    "DELETE_EMPLOYEES",
  ]),
  DP: new Set([
    ...GOVERNANCE_CODES,
    "TOGGLE_SWAP_SUGGESTIONS",
    "MANAGE_STRUCTURE",
    "CREATE_POSITIONS",
    "MANAGE_RULES_SHIFTS",
    "MANAGE_MARKET_CALENDAR",
    "EDIT_SCHEDULE",
    "RECALCULATE_PROJECTIONS",
    "VALIDATE_SCHEDULE",
    "PUBLISH_REOPEN_SCHEDULE",
    "PUBLISH_SCHEDULE",
    "REOPEN_SCHEDULE",
    "SUGGEST_SCHEDULE_SWAP",
    "REVIEW_SCHEDULE_SWAPS",
  ]),
  DP_ASSISTANT: new Set([
    ...GOVERNANCE_CODES,
    "TOGGLE_SWAP_SUGGESTIONS",
    "MANAGE_STRUCTURE",
    "CREATE_POSITIONS",
    "MANAGE_RULES_SHIFTS",
    "MANAGE_MARKET_CALENDAR",
    "MANAGE_EMPLOYEES_CONTRACT",
    "DELETE_EMPLOYEES",
    "TRANSFER_EMPLOYEES",
    "ASSIGN_EMPLOYEE_RULES",
    "VIEW_EMPLOYEE_PII",
    "EDIT_EMPLOYEE_PII",
    "EDIT_SCHEDULE",
    "RECALCULATE_PROJECTIONS",
    "VALIDATE_SCHEDULE",
    "PUBLISH_REOPEN_SCHEDULE",
    "PUBLISH_SCHEDULE",
    "REOPEN_SCHEDULE",
    "SUGGEST_SCHEDULE_SWAP",
    "REVIEW_SCHEDULE_SWAPS",
  ]),
  MANAGER: new Set([
    ...GOVERNANCE_CODES,
    "TOGGLE_SWAP_SUGGESTIONS",
    "MANAGE_STRUCTURE",
    "CREATE_POSITIONS",
    "MANAGE_RULES_SHIFTS",
    "MANAGE_MARKET_CALENDAR",
    "MANAGE_EMPLOYEES_BASIC",
    "MANAGE_EMPLOYEES_CONTRACT",
    "VIEW_EMPLOYEE_PII",
    "EDIT_EMPLOYEE_PII",
    "DELETE_EMPLOYEES",
    "TRANSFER_EMPLOYEES",
    "ASSIGN_EMPLOYEE_RULES",
    "MANAGE_UNAVAILABILITY",
    "EDIT_SCHEDULE",
    "RECALCULATE_PROJECTIONS",
    "VALIDATE_SCHEDULE",
    "PUBLISH_REOPEN_SCHEDULE",
    "PUBLISH_SCHEDULE",
    "REOPEN_SCHEDULE",
    "REVIEW_SCHEDULE_SWAPS",
  ]),
  SECTOR_LEADER: new Set([
    ...GOVERNANCE_CODES,
    "TOGGLE_SWAP_SUGGESTIONS",
    "MANAGE_STRUCTURE",
    "CREATE_POSITIONS",
    "MANAGE_RULES_SHIFTS",
    "MANAGE_MARKET_CALENDAR",
    "MANAGE_EMPLOYEES_BASIC",
    "MANAGE_EMPLOYEES_CONTRACT",
    "VIEW_EMPLOYEE_PII",
    "EDIT_EMPLOYEE_PII",
    "DELETE_EMPLOYEES",
    "TRANSFER_EMPLOYEES",
    "ASSIGN_EMPLOYEE_RULES",
    "MANAGE_UNAVAILABILITY",
    "EDIT_SCHEDULE",
    "RECALCULATE_PROJECTIONS",
    "VALIDATE_SCHEDULE",
    "PUBLISH_REOPEN_SCHEDULE",
    "PUBLISH_SCHEDULE",
    "REOPEN_SCHEDULE",
    "REVIEW_SCHEDULE_SWAPS",
  ]),
  EMPLOYEE: new Set(
    PERMISSIONS_CATALOG.map((p) => p.code).filter(
      (c) => c !== "VIEW_OWN_SCHEDULE" && c !== "EXPORT_SCHEDULE"
    )
  ),
};

export function isPermissionForbiddenForRole(role, permissionCode) {
  const set = ROLE_FORBIDDEN_PERMISSIONS[role];
  if (set) return set.has(permissionCode);
  return (
    GOVERNANCE_CODES.has(permissionCode) ||
    [
      "TOGGLE_SWAP_SUGGESTIONS",
      "MANAGE_STRUCTURE",
      "MANAGE_RULES_SHIFTS",
      "EDIT_SCHEDULE",
      "RECALCULATE_PROJECTIONS",
      "VALIDATE_SCHEDULE",
      "PUBLISH_REOPEN_SCHEDULE",
      "REVIEW_SCHEDULE_SWAPS",
      "DELETE_EMPLOYEES",
    ].includes(permissionCode)
  );
}

export function computeEffectivePermissions(
  role = "EMPLOYEE",
  extraPermissions = [],
  deniedPermissions = []
) {
  const base = new Set(PERMISSIONS_BY_ROLE[role] || []);
  for (const extra of extraPermissions || []) {
    if (isPermissionForbiddenForRole(role, extra)) continue;
    base.add(extra);
  }
  for (const denied of deniedPermissions || []) {
    base.delete(denied);
  }
  return Array.from(base);
}

/**
 * Verifica permissão aceitando tanto uma lista efetiva de permissões (sessão v9)
 * quanto o código do perfil (compatibilidade com chamadas diretas).
 */
export function hasPermission(roleOrPermissions, permission) {
  if (!permission) return true;
  if (Array.isArray(roleOrPermissions)) {
    return roleOrPermissions.includes(permission);
  }
  if (roleOrPermissions && typeof roleOrPermissions === "object") {
    const perms =
      roleOrPermissions.permissions ||
      computeEffectivePermissions(
        roleOrPermissions.role || roleOrPermissions.roleProfile,
        roleOrPermissions.extraPermissions,
        roleOrPermissions.deniedPermissions
      );
    return perms.includes(permission);
  }
  const allowed = PERMISSIONS_BY_ROLE[roleOrPermissions] || [];
  return allowed.includes(permission);
}

export function assertPermission(roleOrPermissions, permission) {
  if (!hasPermission(roleOrPermissions, permission)) {
    const label =
      typeof roleOrPermissions === "string"
        ? roleOrPermissions
        : roleOrPermissions?.role || roleOrPermissions?.roleProfile || "ATUAL";
    const meta = PERMISSIONS_CATALOG.find((p) => p.code === permission);
    throw new Error(
      `Acesso negado: o perfil "${label}" não possui permissão para "${meta?.label || permission}".`
    );
  }
}

export function resolveUserScopeType(userProfile) {
  if (!userProfile) return "UNIT";
  if (userProfile.scopeType) return userProfile.scopeType;
  const role = userProfile.role || userProfile.roleProfile;
  return ROLE_METADATA[role]?.defaultScopeType || "UNIT";
}

export function getAuthorizedUnitIdsForProfile(userProfile) {
  if (!userProfile) return [];
  const scopeType = resolveUserScopeType(userProfile);
  if (scopeType === "GLOBAL") return null; // null significa todas as unidades
  if (scopeType === "SECTOR") {
    const sectors = Array.isArray(userProfile.authorizedSectors) ? userProfile.authorizedSectors : [];
    const fromSectors = sectors.map((s) => s?.unitId).filter(Boolean);
    const fromUnits = Array.isArray(userProfile.authorizedUnits) ? userProfile.authorizedUnits.filter(Boolean) : [];
    return Array.from(new Set([...fromSectors, ...fromUnits]));
  }
  return Array.isArray(userProfile.authorizedUnits) ? userProfile.authorizedUnits.filter(Boolean) : [];
}

/**
 * Impõe isolamento estrito por escopo (GLOBAL / UNIT / SECTOR / SELF).
 * Lista vazia de unidades/setores autorizados NUNCA concede acesso a todas as lojas.
 */
export function assertUnitAccess(userProfile, unitId) {
  if (!unitId) return true;
  if (!userProfile) {
    throw new Error("Acesso negado: sessão de operador não verificada.");
  }
  const scopeType = resolveUserScopeType(userProfile);
  if (scopeType === "GLOBAL") return true;

  const allowedUnits = getAuthorizedUnitIdsForProfile(userProfile) || [];
  if (allowedUnits.length === 0 || !allowedUnits.includes(unitId)) {
    throw new Error(
      `Acesso negado à unidade "${unitId}": o operador ${userProfile.email || ""} não possui autorização para esta filial.`
    );
  }
  return true;
}

export function assertSectorAccess(userProfile, unitId, sectorId) {
  assertUnitAccess(userProfile, unitId);
  const scopeType = resolveUserScopeType(userProfile);
  if (scopeType !== "SECTOR") return true;
  const sectors = Array.isArray(userProfile?.authorizedSectors) ? userProfile.authorizedSectors : [];
  const ok = sectors.some((s) => s?.unitId === unitId && s?.sectorId === sectorId);
  if (!ok) {
    throw new Error("Acesso negado: setor fora do escopo autorizado.");
  }
  return true;
}

/**
 * Pré-visualização estritamente visual de perfil (exclusiva para MASTER, incapaz de elevar privilégios).
 */
export function canSimulateRbacRole(sessao) {
  const role = sessao?.role || sessao?.roleProfile;
  return role === "MASTER";
}

/**
 * Resolve sessão exclusivamente para perfis previamente provisionados e ativos.
 * Recusa contas não cadastradas, contas desativadas, escopo vazio e ignora `requestedRole`.
 */
export function resolveAuthenticatedOperatorSession({
  email,
  userProfiles = [],
  authVerificationStatus = "VERIFIED_SUPABASE_AUTH",
}) {
  const cleanEmail = String(email || "").trim().toLowerCase();
  if (!cleanEmail || !cleanEmail.includes("@")) {
    throw new Error("Identidade inválida.");
  }
  if (authVerificationStatus !== "VERIFIED_SUPABASE_AUTH" && authVerificationStatus !== "VERIFIED_MFA") {
    throw new Error("Sessão recusada: exigida autenticação criptográfica verificada pelo servidor.");
  }

  const registered = (userProfiles || []).find(
    (u) => String(u.email || "").trim().toLowerCase() === cleanEmail
  );
  if (!registered) {
    throw new Error("Acesso não autorizado: conta não provisionada pelo administrador do sistema.");
  }

  const status = registered.status || (registered.active === false ? "DEACTIVATED" : "ACTIVE");
  if (status !== "ACTIVE") {
    throw new Error("Conta inativa ou pendente de ativação.");
  }

  const role = registered.role || registered.roleProfile;
  if (!ROLE_METADATA[role]) {
    throw new Error("Perfil de acesso inválido.");
  }

  const scopeType =
    registered.scopeType || ROLE_METADATA[role].defaultScopeType || "UNIT";
  const authorizedUnits = Array.isArray(registered.authorizedUnits)
    ? registered.authorizedUnits.filter(Boolean)
    : [];
  const authorizedSectors = Array.isArray(registered.authorizedSectors)
    ? registered.authorizedSectors.filter((s) => s && s.unitId && s.sectorId)
    : [];
  const linkedEmployeeId = registered.linkedEmployeeId || null;

  if (scopeType === "UNIT" && authorizedUnits.length === 0) {
    throw new Error("Conta sem unidades operacionais autorizadas.");
  }
  if (scopeType === "SECTOR" && authorizedSectors.length === 0) {
    throw new Error("Conta de líder sem setores autorizados.");
  }
  if (scopeType === "SELF" && !linkedEmployeeId) {
    throw new Error("Conta de colaborador sem vínculo individual.");
  }

  return {
    user: {
      id: registered.id,
      email: cleanEmail,
      fullName: registered.fullName || cleanEmail,
    },
    role,
    roleProfile: role,
    scopeType,
    status,
    authVerificationStatus,
    authorizedUnits,
    authorizedSectors,
    linkedEmployeeId,
    permissions: computeEffectivePermissions(
      role,
      registered.extraPermissions,
      registered.deniedPermissions
    ),
  };
}

// -----------------------------------------------------------------------------
// BLOQUEIOS EXPLÍCITOS DAS FUNÇÕES LEGADAS INSEGURAS
// Mantidos com assinatura nominal para que qualquer chamada residual falhe fechada.
// -----------------------------------------------------------------------------
export function getLocalAuthAccounts() {
  return [];
}

export function removeLocalAuthAccount() {
  purgeLegacyInsecureStorage();
}

export async function registerOperatorAccount() {
  throw new Error(
    "PUBLIC_SIGNUP_DISABLED: O cadastro público e o armazenamento local de contas foram desativados. O provisionamento é exclusivo do perfil MASTER."
  );
}

export async function authenticateOperatorWithPassword() {
  throw new Error(
    "LOCAL_AUTH_REMOVED: A autenticação ocorre exclusivamente via Supabase Auth sem fallback local."
  );
}

// -----------------------------------------------------------------------------
// UTILITÁRIOS PUROS DE MIGRAÇÃO E MESCLAGEM (preservados para migração v7->v8->v9)
// -----------------------------------------------------------------------------
export function upgradeDatabaseToV8(rawDb) {
  if (!rawDb) return null;
  const db = structuredClone(rawDb);

  db.version = "8.0.0-ERP";
  db.schemaRevision = Number(db.schemaRevision || 1);

  if (!Array.isArray(db.companies) && db.company) {
    db.companies = [db.company];
  }

  db.employees = (db.employees || []).map((emp) => {
    const alloc = (db.allocations || []).find((a) => a.employeeId === emp.id);
    const pos = (db.workPositions || []).find((p) => p.id === alloc?.workPositionId);
    const isRateio = Boolean(emp.isSharedRateio ?? pos?.isSharedRateio);
    return {
      ...emp,
      homeUnitId: emp.homeUnitId || alloc?.unitId || "LOJA_03",
      isSharedRateio: isRateio,
      authorizedUnitIds:
        emp.authorizedUnitIds?.length > 0
          ? emp.authorizedUnitIds
          : isRateio
            ? ["LOJA_03", "LOJA_01", "LOJA_02"]
            : [alloc?.unitId || "LOJA_03"],
      rateioScheduleByDow: emp.rateioScheduleByDow || null,
    };
  });

  db.monthlySchedules = (db.monthlySchedules || []).map((ms) => ({
    ...ms,
    versionNumber: ms.versionNumber || 1,
    versionHistory: ms.versionHistory || [],
  }));

  db.auditLogs = (db.auditLogs || []).map((log) => {
    if (log.authVerificationStatus) return log;
    if (log.actorEmail === "arquitetura@uniaosupermercados.com.br") {
      return {
        ...log,
        originType: "SYSTEM_MIGRATION",
        authVerificationStatus: "SYSTEM_SEED",
      };
    }
    if (log.actorEmail === "gestao.loja03@uniaosupermercados.com.br") {
      return {
        ...log,
        originType: "LEGACY_AUTO_SESSION",
        authVerificationStatus: "AUTORIA_NAO_VERIFICADA_LEGADO",
      };
    }
    return {
      ...log,
      originType: log.originType || "LEGACY_IMPORT",
      authVerificationStatus: "UNVERIFIED_LEGACY",
    };
  });

  return db;
}

export function mergeConcurrentDatabaseStates({
  localDb,
  remoteDb,
  mutationMeta = {},
}) {
  if (!remoteDb) return { mergedDb: localDb, hasConflict: false };

  const localRev = Number(localDb.schemaRevision || 1);
  const remoteRev = Number(remoteDb.schemaRevision || 1);

  if (remoteRev <= localRev) {
    return { mergedDb: localDb, hasConflict: false };
  }

  const lastRemoteAudit = (remoteDb.auditLogs || [])[0];
  const sameEntityConflict =
    lastRemoteAudit &&
    mutationMeta.entityType &&
    mutationMeta.entityId &&
    lastRemoteAudit.entityType === mutationMeta.entityType &&
    String(lastRemoteAudit.entityId) === String(mutationMeta.entityId) &&
    lastRemoteAudit.id !== (localDb.auditLogs || [])[0]?.id;

  const merged = structuredClone(remoteDb);
  merged.schemaRevision = Math.max(localRev, remoteRev) + 1;

  merged.dailyEntriesByMonth = {
    ...(localDb.dailyEntriesByMonth || {}),
    ...(remoteDb.dailyEntriesByMonth || {}),
  };

  if (mutationMeta.yearMonth && localDb.dailyEntriesByMonth?.[mutationMeta.yearMonth]) {
    if (
      mutationMeta.unitId &&
      Array.isArray(remoteDb.dailyEntriesByMonth?.[mutationMeta.yearMonth])
    ) {
      const remoteOtherUnits = remoteDb.dailyEntriesByMonth[mutationMeta.yearMonth].filter(
        (e) => e.unitId && e.unitId !== mutationMeta.unitId
      );
      const localTargetUnit = localDb.dailyEntriesByMonth[mutationMeta.yearMonth].filter(
        (e) => !e.unitId || e.unitId === mutationMeta.unitId
      );
      merged.dailyEntriesByMonth[mutationMeta.yearMonth] = [
        ...remoteOtherUnits,
        ...localTargetUnit,
      ];
    } else {
      merged.dailyEntriesByMonth[mutationMeta.yearMonth] =
        localDb.dailyEntriesByMonth[mutationMeta.yearMonth];
    }
  }

  const collections = [
    "companies",
    "units",
    "sectors",
    "unitSectors",
    "functionalCategories",
    "roles",
    "workShifts",
    "scheduleRules",
    "ruleAssignments",
    "workPositions",
    "employees",
    "allocations",
    "unavailabilityEvents",
    "marketCalendarDays",
    "monthlySchedules",
    "cycleStates",
  ];

  const getItemKey = (item) =>
    item?.id ||
    (item?.employeeId && item?.yearMonth ? `${item.employeeId}_${item.yearMonth}` : null) ||
    (item?.unitId && item?.sectorId ? `${item.unitId}_${item.sectorId}` : null) ||
    JSON.stringify(item);

  const combinedTombstones = new Set([
    ...(localDb.deletedEntityIds || []),
    ...(remoteDb.deletedEntityIds || []),
  ]);
  merged.deletedEntityIds = Array.from(combinedTombstones);

  for (const col of collections) {
    const remoteList = Array.isArray(remoteDb[col]) ? remoteDb[col] : [];
    const localList = Array.isArray(localDb[col]) ? localDb[col] : [];
    const localKeys = new Set(localList.map(getItemKey));
    const byKey = new Map();

    for (const rItem of remoteList) {
      const rk = getItemKey(rItem);
      const deletedLocally =
        combinedTombstones.has(String(rItem?.id || rk)) ||
        (mutationMeta.entityId &&
          String(mutationMeta.entityId) === String(rItem?.id || rk) &&
          !localKeys.has(rk));
      if (!deletedLocally) {
        byKey.set(rk, rItem);
      }
    }

    for (const lItem of localList) {
      const k = getItemKey(lItem);
      if (combinedTombstones.has(String(lItem?.id || k))) continue;
      if (!byKey.has(k)) {
        const removedRemotely =
          lastRemoteAudit &&
          (String(lastRemoteAudit.action || "").includes("REMOVER") ||
            String(lastRemoteAudit.action || "").includes("EXCLUIR")) &&
          String(lastRemoteAudit.entityId) === String(lItem?.id || k);
        if (!removedRemotely) {
          byKey.set(k, lItem);
        }
      } else if (
        mutationMeta.entityId &&
        String(mutationMeta.entityId) === String(lItem?.id || k)
      ) {
        byKey.set(k, lItem);
      } else if (
        !lastRemoteAudit ||
        String(lastRemoteAudit.entityId) !== String(lItem?.id || k)
      ) {
        byKey.set(k, lItem);
      }
    }

    merged[col] = Array.from(byKey.values());
  }

  return {
    mergedDb: merged,
    hasConflict: Boolean(sameEntityConflict),
    conflictingAudit: sameEntityConflict ? lastRemoteAudit : null,
  };
}

// -----------------------------------------------------------------------------
// REPOSITÓRIO SEGURO v9 — OPERA EXCLUSIVAMENTE SOBRE SUPABASE RLS + RPC
// -----------------------------------------------------------------------------
function buildFriendlyEmployeeRpcError(rawError, fallbackMessage) {
  const msg = String(rawError?.message || rawError || "");
  const code = String(rawError?.code || "");
  const lower = msg.toLowerCase();
  if (
    lower.includes("schema cache") ||
    lower.includes("does not exist") ||
    lower.includes("could not find the function") ||
    code === "PGRST202" ||
    code === "42883"
  ) {
    if (typeof console !== "undefined" && console.error) {
      console.error("[ERP][RPC_MIGRATION_PENDING]", { code, message: msg });
    }
    const err = new Error(
      "O serviço de colaboradores ainda não está atualizado no banco de dados. Solicite ao administrador a aplicação da migration '20261202000100_employee_registry_and_pii_security.sql' e a atualização do cache da API."
    );
    err.code = "RPC_SCHEMA_OUTDATED";
    return err;
  }
  const err = new Error(msg || fallbackMessage);
  if (code) err.code = code;
  return err;
}

export class ErpRepository {
  /**
   * Carrega apenas as partições permitidas pelo RLS para o usuário autenticado.
   * Sem sessão válida ou com serviço indisponível, lança erro (fail-closed).
   */
  static async loadAuthorizedDatabase(client) {
    if (!client) {
      throw new Error("Serviço de dados não configurado.");
    }
    purgeLegacyInsecureStorage();

    let partRows = null;
    let partErr = null;
    if (typeof client.rpc === "function") {
      const rpcRes = await client.rpc("erp_load_authorized_partitions");
      if (!rpcRes.error && Array.isArray(rpcRes.data)) {
        partRows = rpcRes.data;
      } else if (
        rpcRes.error &&
        !String(rpcRes.error.message || "").includes("erp_load_authorized_partitions")
      ) {
        partErr = rpcRes.error;
      }
    }

    if (partRows === null && !partErr) {
      const directRes = await client
        .from("erp_partitions")
        .select("scope, kind, period, data, revision, updated_at");
      partRows = directRes.data;
      partErr = directRes.error;
    }

    const { data: settingRows, error: setErr } = await client
      .from("erp_settings")
      .select("key, value, updated_at");

    if (partErr) {
      throw new Error(`Falha ao carregar dados operacionais: ${partErr.message}`);
    }
    if (setErr) {
      throw new Error(`Falha ao carregar configurações do sistema: ${setErr.message}`);
    }

    const { db, revisionsByKey } = assembleDatabaseFromPartitions(partRows || []);
    if (Array.isArray(db.scheduleRules) && db.scheduleRules.length > 0) {
      db.scheduleRules = ensureStandardScheduleRules(
        db.scheduleRules,
        db.deletedRuleEntityIds?.length ? db.deletedRuleEntityIds : db.deletedEntityIds
      );
    }
    const baselinePartitionsMap = splitDatabaseIntoPartitions(db);

    const settings = {};
    for (const s of settingRows || []) {
      settings[s.key] = s.value;
    }

    return {
      db,
      partitionsMap: baselinePartitionsMap,
      revisionsByKey,
      settings,
    };
  }

  /**
   * Persiste atomicamente apenas as partições alteradas via RPC `erp_save_batch`.
   * O autor e o carimbo de auditoria são determinados no PostgreSQL por `auth.uid()`.
   */
  static async saveMutation({
    client,
    prevPartitionsMap,
    nextDb,
    revisionsByKey,
    auditPayload = null,
  }) {
    if (!client) {
      throw new Error("Serviço de dados indisponível.");
    }

    const nextPartitionsMap = splitDatabaseIntoPartitions(nextDb);
    const writes = diffChangedPartitions(prevPartitionsMap, nextPartitionsMap, revisionsByKey);

    if (writes.length === 0) {
      return {
        ok: true,
        noOp: true,
        partitionsMap: prevPartitionsMap,
        revisionsByKey,
      };
    }

    const auditArray = auditPayload
      ? [
          {
            module: auditPayload.module || "OPERACAO",
            action: auditPayload.action || "ATUALIZAR",
            entity_type: auditPayload.entityType || null,
            entity_id: auditPayload.entityId ? String(auditPayload.entityId) : null,
            unit_id: auditPayload.unitId || null,
            summary: auditPayload.summary || "",
            before_state: auditPayload.beforeState || null,
            after_state: auditPayload.afterState || null,
          },
        ]
      : [];

    const { data: res, error: rpcErr } = await client.rpc("erp_save_batch", {
      p_writes: writes,
      p_audit: auditArray,
    });

    if (rpcErr) {
      throw new Error(rpcErr.message || "Erro ao gravar alterações no servidor.");
    }
    if (!res?.ok) {
      const code = res?.error || "SAVE_REJECTED";
      const messages = {
        UNAUTHENTICATED: "Sua sessão expirou ou foi encerrada. Faça login novamente.",
        FORBIDDEN: "Operação recusada pelo servidor: seu perfil não possui permissão para esta alteração.",
        FORBIDDEN_UNIT: `Operação recusada pelo servidor: acesso não autorizado à unidade ${res?.scope || ""}.`,
        SCHEDULE_LOCKED:
          `Operação recusada: a escala mensal${res?.period ? ` ${res.period}` : ""}${res?.scope ? ` (${res.scope})` : ""} encontra-se PUBLICADA e bloqueada contra alterações diretas.`,
        SCHEDULE_LOCKED_INDIRECT:
          `Operação recusada: os dados alterados impactam uma escala já PUBLICADA${res?.period ? ` (${res.period}` : ""}${res?.scope ? ` / ${res.scope})` : res?.period ? ")" : ""}. Solicite ou execute a reabertura formal antes de alterar.`,
        REVISION_CONFLICT:
          `Outro operador atualizou estes registros simultaneamente${res?.conflicts?.[0]?.scope ? ` (${res.conflicts[0].scope}/${res.conflicts[0].kind})` : ""}. Os dados serão recarregados para evitar perda de informações.`,
        VALIDATION_REQUIRED_BEFORE_PUBLISH:
          "Operação recusada: a escala precisa estar VALIDADA antes de ser publicada oficialmente.",
        VALIDATION_HASH_MISMATCH:
          "Operação recusada: os lançamentos enviados divergem da versão previamente validada. Revalide antes de publicar.",
        REOPEN_REASON_REQUIRED:
          "Operação recusada: é obrigatório informar justificativa formal (>= 5 caracteres) para reabrir a escala.",
        INVALID_VERSION_INCREMENT:
          "Operação recusada: o número da versão deve ser incrementado ao reabrir uma escala publicada.",
        BEFORE_HIRE_DATE:
          "Operação recusada pelo servidor: não é permitido registrar evento anterior à data de admissão.",
        AFTER_TERMINATION_DATE:
          "Operação recusada pelo servidor: não é permitido registrar evento posterior ao desligamento.",
        OVERLAPPING_UNAVAILABILITY:
          "Operação recusada pelo servidor: o período informado sobrepõe outro evento já registrado.",
        INVALID_DATE:
          "Operação recusada pelo servidor: uma ou mais datas informadas são inválidas.",
        INVALID_DATE_RANGE:
          "Operação recusada pelo servidor: a data final de vigência não pode ser anterior à data inicial.",
        OVERLAPPING_RULE_ASSIGNMENT:
          "Operação recusada pelo servidor: a vigência informada sobrepõe outra atribuição de regra já registrada.",
        DUPLICATE_EVENT_ID:
          "Operação recusada pelo servidor: identificador de evento duplicado.",
        EMPLOYEE_NOT_FOUND:
          "Operação recusada pelo servidor: colaborador não encontrado na base.",
        DUPLICATE_PARTITION_IN_BATCH:
          "Operação recusada pelo servidor: partição duplicada no mesmo lote transacional.",
        VALIDATION_HASH_REQUIRED:
          "Operação recusada: escala validada sem hash criptográfico de integridade. Revalide antes de publicar.",
        VERSION_CONFLICT:
          "Operação recusada: conflito de versão oficial detectado no servidor.",
        SCHEDULE_STILL_PUBLISHED:
          "A escala ainda encontra-se PUBLICADA. Reabra a competência antes de incorporar a pendência.",
        MAINTENANCE_MODE:
          "O sistema encontra-se temporariamente em modo de manutenção administrativa.",
        REGISTRATION_CODE_IMMUTABLE:
          "A matrícula interna do colaborador é permanente e não pode ser alterada manualmente.",
      };
      const err = new Error(messages[code] || `Operação recusada pelo servidor (${code}).`);
      err.code = code;
      err.details = res;
      throw err;
    }

    const nextRevisions = new Map(revisionsByKey);
    for (const r of res.revisions || []) {
      nextRevisions.set(partitionKey(r.scope, r.kind, r.period), Number(r.revision));
    }

    // REV-02: Reconcilia todas as partições alteradas/enriquecidas pelo servidor (incl. rebaixamento indireto e validatedEntriesHash)
    const reconciledPartitionsMap = new Map(nextPartitionsMap);
    let hasServerSideMutation = false;
    for (const up of res.updatedPartitions || []) {
      const k = partitionKey(up.scope, up.kind, up.period);
      reconciledPartitionsMap.set(k, {
        scope: up.scope,
        kind: up.kind,
        period: up.period || "",
        data: up.data,
      });
      if (up.revision !== undefined && up.revision !== null) {
        nextRevisions.set(k, Number(up.revision));
      }
      hasServerSideMutation = true;
    }

    let reconciledDb = null;
    if (hasServerSideMutation) {
      const rows = Array.from(reconciledPartitionsMap.entries()).map(([k, p]) => ({
        ...p,
        revision: nextRevisions.get(k) ?? 1,
      }));
      reconciledDb = assembleDatabaseFromPartitions(rows).db;
    }

    return {
      ok: true,
      noOp: false,
      partitionsMap: reconciledPartitionsMap,
      revisionsByKey: nextRevisions,
      reconciledDb,
      pendingRevisionAlerts: Number(res.pendingRevisionAlerts || 0),
    };
  }

  /**
   * Consulta a trilha de auditoria protegida (`public.erp_audit_logs`) aplicando filtros no servidor.
   */
  static async queryAuditLogs(client, filters = {}) {
    if (!client) throw new Error("Cliente não configurado.");
    let q = client
      .from("erp_audit_logs")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(filters.limit || 250);

    if (filters.module) q = q.eq("module", filters.module);
    if (filters.unitId) q = q.eq("unit_id", filters.unitId);
    if (filters.result) q = q.eq("result", filters.result);
    if (filters.authVerification) q = q.eq("auth_verification", filters.authVerification);
    if (filters.actorQuery) {
      const clean = String(filters.actorQuery).trim();
      if (clean) q = q.ilike("actor_email", `%${clean}%`);
    }
    if (filters.actionQuery) {
      const clean = String(filters.actionQuery).trim();
      if (clean) q = q.ilike("action", `%${clean}%`);
    }
    if (filters.dateFrom) q = q.gte("created_at", `${filters.dateFrom}T00:00:00.000Z`);
    if (filters.dateTo) q = q.lte("created_at", `${filters.dateTo}T23:59:59.999Z`);

    const { data, error } = await q;
    if (error) throw new Error(error.message);
    return data || [];
  }

  /**
   * Aloca matrícula interna automática, única e permanente no servidor.
   */
  static async allocateEmployeeRegistration(client, { employeeId, unitId }) {
    if (!client) throw new Error("Serviço de dados indisponível.");
    const { data, error } = await client.rpc("erp_allocate_employee_registration", {
      p_employee_id: employeeId,
      p_unit_id: unitId,
    });
    if (error) throw buildFriendlyEmployeeRpcError(error, "Falha ao gerar matrícula interna.");
    if (!data?.ok) {
      const msgs = {
        UNAUTHENTICATED: "Sua sessão expirou. Faça login novamente.",
        FORBIDDEN: "Seu perfil não possui permissão para cadastrar colaboradores.",
        FORBIDDEN_UNIT: "Você não possui acesso autorizado a esta unidade.",
        MAINTENANCE_MODE: "O sistema está em modo de manutenção.",
      };
      const err = new Error(msgs[data?.error] || `Falha ao gerar matrícula (${data?.error || "ERRO"}).`);
      err.code = data?.error;
      throw err;
    }
    return data.registrationCode;
  }

  /**
   * Consulta dados pessoais protegidos por permissão VIEW_EMPLOYEE_PII e unidade.
   */
  static async getEmployeePersonalData(client, { employeeId, unitId = null }) {
    if (!client) throw new Error("Serviço de dados indisponível.");
    const { data, error } = await client.rpc("erp_get_employee_personal_data", {
      p_employee_id: employeeId,
      p_unit_id: unitId,
    });
    if (error) throw buildFriendlyEmployeeRpcError(error, "Falha ao consultar dados pessoais protegidos.");
    if (!data?.ok) {
      const msgs = {
        UNAUTHENTICATED: "Sua sessão expirou. Faça login novamente.",
        FORBIDDEN:
          "Seu perfil não possui autorização para consultar dados pessoais protegidos (LGPD).",
        FORBIDDEN_UNIT: "Acesso negado aos dados pessoais desta unidade.",
      };
      const err = new Error(msgs[data?.error] || `Acesso negado (${data?.error || "FORBIDDEN"}).`);
      err.code = data?.error;
      throw err;
    }
    return data.data || null;
  }

  /**
   * Grava ou atualiza dados pessoais protegidos validando CPF, unicidade e RBAC no servidor.
   */
  static async upsertEmployeePersonalData(client, payload) {
    if (!client) throw new Error("Serviço de dados indisponível.");
    const { data, error } = await client.rpc("erp_upsert_employee_personal_data", {
      p_payload: payload,
    });
    if (error) throw buildFriendlyEmployeeRpcError(error, "Falha ao salvar dados pessoais.");
    if (!data?.ok) {
      const msgs = {
        UNAUTHENTICATED: "Sua sessão expirou. Faça login novamente.",
        FORBIDDEN:
          "Seu perfil não possui autorização para gravar ou editar dados pessoais protegidos (LGPD).",
        FORBIDDEN_UNIT: "Você não possui acesso autorizado à unidade deste colaborador.",
        INVALID_CPF: "O CPF informado é inválido.",
        DUPLICATE_CPF: "Já existe outro colaborador cadastrado com este CPF.",
        INVALID_BIRTH_DATE: "A data de nascimento informada é inválida.",
        MAINTENANCE_MODE: "O sistema está em modo de manutenção.",
      };
      const err = new Error(msgs[data?.error] || `Não foi possível salvar os dados pessoais (${data?.error || "ERRO"}).`);
      err.code = data?.error;
      throw err;
    }
    return true;
  }

  /**
   * Remove dados pessoais na exclusão administrativa (matrícula permanece reservada).
   */
  static async deleteEmployeePersonalData(client, { employeeId, unitId = null }) {
    if (!client) throw new Error("Serviço de dados indisponível.");
    const { data, error } = await client.rpc("erp_delete_employee_personal_data", {
      p_employee_id: employeeId,
      p_unit_id: unitId,
    });
    if (error) throw buildFriendlyEmployeeRpcError(error, "Falha ao remover dados pessoais.");
    if (!data?.ok) {
      const err = new Error(`Exclusão administrativa recusada (${data?.error || "FORBIDDEN"}).`);
      err.code = data?.error;
      throw err;
    }
    return true;
  }

  /**
   * Admissão transacional atômica (PII + partições na mesma transação SQL).
   */
  static async admitEmployeeAtomic({
    client,
    personalData = null,
    prevPartitionsMap,
    nextDb,
    revisionsByKey,
    auditPayload = null,
  }) {
    if (!client) throw new Error("Serviço de dados indisponível.");
    const nextPartitionsMap = splitDatabaseIntoPartitions(nextDb);
    const writes = diffChangedPartitions(prevPartitionsMap, nextPartitionsMap, revisionsByKey);
    const auditArray = auditPayload
      ? [
          {
            module: auditPayload.module || "COLABORADORES",
            action: auditPayload.action || "ADMITIR_COLABORADOR",
            entity_type: auditPayload.entityType || "EMPLOYEE",
            entity_id: auditPayload.entityId ? String(auditPayload.entityId) : null,
            unit_id: auditPayload.unitId || null,
            summary: auditPayload.summary || "",
            before_state: auditPayload.beforeState || null,
            after_state: auditPayload.afterState || null,
          },
        ]
      : [];

    const { data: res, error: rpcErr } = await client.rpc("erp_admit_employee_atomic", {
      p_personal_data: personalData,
      p_writes: writes,
      p_audit: auditArray,
    });

    if (rpcErr) throw buildFriendlyEmployeeRpcError(rpcErr, "Falha ao concluir admissão.");
    if (!res?.ok) {
      const code = res?.error || "SAVE_REJECTED";
      const msgs = {
        FORBIDDEN: "Seu perfil não possui permissão para admitir colaboradores.",
        FORBIDDEN_UNIT: "Acesso negado à unidade informada.",
        INVALID_CPF: "O CPF informado é inválido.",
        DUPLICATE_CPF: "Já existe outro colaborador cadastrado com este CPF.",
        INVALID_BIRTH_DATE: "A data de nascimento informada é inválida.",
        REVISION_CONFLICT: "Conflito de revisão simultânea. Recarregue os dados.",
        MAINTENANCE_MODE: "O sistema está em modo de manutenção.",
      };
      const err = new Error(msgs[code] || `Não foi possível concluir a admissão (${code}).`);
      err.code = code;
      throw err;
    }

    const nextRevisions = new Map(revisionsByKey);
    for (const r of res.revisions || []) {
      nextRevisions.set(partitionKey(r.scope, r.kind, r.period), Number(r.revision));
    }
    return { ok: true, partitionsMap: nextPartitionsMap, revisionsByKey: nextRevisions };
  }

  /**
   * Exclusão transacional atômica de colaborador (partições + PII na mesma transação SQL).
   */
  static async deleteEmployeeAtomic({
    client,
    employeeId,
    unitId,
    prevPartitionsMap,
    nextDb,
    revisionsByKey,
    auditPayload = null,
  }) {
    if (!client) throw new Error("Serviço de dados indisponível.");
    const nextPartitionsMap = splitDatabaseIntoPartitions(nextDb);
    const writes = diffChangedPartitions(prevPartitionsMap, nextPartitionsMap, revisionsByKey);
    const auditArray = auditPayload
      ? [
          {
            module: auditPayload.module || "COLABORADORES",
            action: auditPayload.action || "EXCLUIR_COLABORADOR",
            entity_type: auditPayload.entityType || "EMPLOYEE",
            entity_id: auditPayload.entityId ? String(auditPayload.entityId) : String(employeeId),
            unit_id: auditPayload.unitId || unitId || null,
            summary: auditPayload.summary || "",
            before_state: auditPayload.beforeState || null,
            after_state: auditPayload.afterState || null,
          },
        ]
      : [];

    const { data: res, error: rpcErr } = await client.rpc("erp_delete_employee_atomic", {
      p_employee_id: employeeId,
      p_unit_id: unitId || "",
      p_writes: writes,
      p_audit: auditArray,
    });

    if (rpcErr) throw buildFriendlyEmployeeRpcError(rpcErr, "Falha ao excluir colaborador.");
    if (!res?.ok) {
      const err = new Error(
        res?.error === "FORBIDDEN"
          ? "Seu perfil não possui permissão para excluir colaboradores."
          : `Exclusão recusada (${res?.error || "ERRO"}).`
      );
      err.code = res?.error;
      throw err;
    }

    const nextRevisions = new Map(revisionsByKey);
    for (const r of res.revisions || []) {
      nextRevisions.set(partitionKey(r.scope, r.kind, r.period), Number(r.revision));
    }
    return { ok: true, partitionsMap: nextPartitionsMap, revisionsByKey: nextRevisions };
  }

  static async createSwapRequest(client, payload) {
    if (!client) throw new Error("Serviço de dados indisponível.");
    const { data, error } = await client.rpc("erp_create_swap_request", { p_payload: payload });
    if (error) throw new Error(error.message);
    if (!data?.ok) {
      const msgs = {
        FEATURE_DISABLED: "A funcionalidade de sugestões de troca está desabilitada pela Diretoria de RH.",
        FORBIDDEN: "Seu perfil não tem permissão para encaminhar sugestões de troca.",
        FORBIDDEN_UNIT: "Unidade fora do seu escopo autorizado.",
        FORBIDDEN_SECTOR: "Colaboradores fora dos setores vinculados ao seu perfil.",
        SCHEDULE_PUBLISHED: "Não é possível solicitar trocas para uma escala já publicada.",
        REASON_REQUIRED: "Informe o Motivo da solicitação com pelo menos 10 caracteres.",
        CONFLICTING_REQUEST: "Já existe uma solicitação ativa envolvendo estes colaboradores e datas.",
        INVALID_SWAP_CELLS: "As datas selecionadas não correspondem a uma folga/trabalho válidos.",
      };
      const err = new Error(msgs[data?.error] || `Solicitação recusada (${data?.error}).`);
      err.code = data?.error;
      throw err;
    }
    return data.request;
  }

  static async listSwapRequests(client, filters = {}) {
    if (!client) throw new Error("Serviço de dados indisponível.");
    const { data, error } = await client.rpc("erp_list_swap_requests", { p_filters: filters });
    if (error) throw new Error(error.message);
    if (!data?.ok) throw new Error(data?.error || "Falha ao listar solicitações.");
    return data.requests || [];
  }

  static async startSwapReview(client, requestId) {
    if (!client) throw new Error("Serviço de dados indisponível.");
    const { data, error } = await client.rpc("erp_start_swap_review", { p_request_id: requestId });
    if (error) throw new Error(error.message);
    if (!data?.ok) {
      const err = new Error(`Não foi possível iniciar análise (${data?.error}).`);
      err.code = data?.error;
      throw err;
    }
    return data.request;
  }

  static async rejectSwapRequest(client, requestId, notes) {
    if (!client) throw new Error("Serviço de dados indisponível.");
    const { data, error } = await client.rpc("erp_reject_swap_request", {
      p_request_id: requestId,
      p_notes: notes,
    });
    if (error) throw new Error(error.message);
    if (!data?.ok) {
      const msgs = {
        REASON_REQUIRED: "Informe uma justificativa com pelo menos 5 caracteres para recusar.",
        ALREADY_DECIDED: "Esta solicitação já foi decidida ou encerrada.",
        FORBIDDEN: "Apenas RH ou Diretoria de RH podem recusar solicitações.",
      };
      const err = new Error(msgs[data?.error] || `Recusa não concluída (${data?.error}).`);
      err.code = data?.error;
      throw err;
    }
    return data.request;
  }

  static async approveSwapRequest(
    client,
    { requestId, updatedScheduleData, expectedRevision, decisionNotes = null, allowRevalidated = false }
  ) {
    if (!client) throw new Error("Serviço de dados indisponível.");
    const { data, error } = await client.rpc("erp_approve_swap_request", {
      p_request_id: requestId,
      p_updated_schedule_data: updatedScheduleData,
      p_expected_revision: expectedRevision,
      p_decision_notes: decisionNotes,
      p_allow_revalidated: allowRevalidated,
    });
    if (error) throw new Error(error.message);
    if (!data?.ok) {
      const msgs = {
        FORBIDDEN: "Apenas RH ou Diretoria de RH podem aprovar e efetivar trocas.",
        ALREADY_DECIDED: "Esta solicitação já foi concluída anteriormente.",
        SCHEDULE_PUBLISHED: "A escala foi publicada e não aceita mais alterações.",
        REVISION_CONFLICT: "A escala foi alterada simultaneamente. Recarregue antes de aprovar.",
        SCHEDULE_OUTDATED:
          "A escala foi modificada após o envio desta solicitação. Revalide a proposta antes de aprovar.",
        SCHEDULE_OUTDATED_CELLS:
          "As folgas originais da proposta não existem mais nesta escala. Não é possível aprovar.",
      };
      const err = new Error(msgs[data?.error] || `Aprovação recusada (${data?.error}).`);
      err.code = data?.error;
      err.details = data;
      throw err;
    }
    return data;
  }

  static async listNotifications(client, limit = 50) {
    if (!client) throw new Error("Serviço de dados indisponível.");
    const { data, error } = await client.rpc("erp_list_notifications", { p_limit: limit });
    if (error) throw new Error(error.message);
    if (!data?.ok) return { notifications: [], unreadCount: 0, pendingSwapCount: 0 };
    return {
      notifications: data.notifications || [],
      unreadCount: Number(data.unreadCount || 0),
      pendingSwapCount: Number(data.pendingSwapCount || 0),
    };
  }

  static async markNotificationRead(client, notificationId = null) {
    if (!client) throw new Error("Serviço de dados indisponível.");
    const { data, error } = await client.rpc("erp_mark_notification_read", {
      p_notification_id: notificationId,
    });
    if (error) throw new Error(error.message);
    return Boolean(data?.ok);
  }

  static async setHrReopenDelegation(client, { enabled, targetUserId = null, reason = null }) {
    if (!client) throw new Error("Serviço de dados indisponível.");
    const { data, error } = await client.rpc("erp_set_hr_reopen_delegation", {
      p_enabled: Boolean(enabled),
      p_target_user_id: targetUserId,
      p_reason: reason,
    });
    if (error) throw new Error(error.message);
    if (!data?.ok) {
      const err = new Error(`Delegação recusada (${data?.error || "FORBIDDEN"}).`);
      err.code = data?.error;
      throw err;
    }
    return data;
  }

  static async createReopenRequest(client, { unitId, yearMonth, reason }) {
    if (!client) throw new Error("Serviço de dados indisponível.");
    const { data, error } = await client.rpc("erp_create_reopen_request", {
      p_unit_id: unitId,
      p_year_month: yearMonth,
      p_reason: reason,
    });
    if (error) throw new Error(error.message);
    if (!data?.ok) {
      const err = new Error(`Solicitação de reabertura recusada (${data?.error || "ERRO"}).`);
      err.code = data?.error;
      throw err;
    }
    return data.request;
  }

  static async listReopenRequests(client, filters = {}) {
    if (!client) throw new Error("Serviço de dados indisponível.");
    const { data, error } = await client.rpc("erp_list_reopen_requests", { p_filters: filters });
    if (error) throw new Error(error.message);
    if (!data?.ok) return [];
    return data.requests || [];
  }

  static async reviewReopenRequest(client, { requestId, approve, decisionNotes = null }) {
    if (!client) throw new Error("Serviço de dados indisponível.");
    const { data, error } = await client.rpc("erp_review_reopen_request", {
      p_request_id: requestId,
      p_approve: Boolean(approve),
      p_decision_notes: decisionNotes,
    });
    if (error) throw new Error(error.message);
    if (!data?.ok) {
      const err = new Error(`Decisão sobre reabertura recusada (${data?.error || "FORBIDDEN"}).`);
      err.code = data?.error;
      throw err;
    }
    return data;
  }

  static async listRevisionAlerts(client, filters = {}) {
    if (!client) throw new Error("Serviço de dados indisponível.");
    const { data, error } = await client.rpc("erp_list_revision_alerts", { p_filters: filters });
    if (error) throw new Error(error.message);
    if (!data?.ok) return [];
    return data.alerts || [];
  }

  static async resolveRevisionAlert(client, { alertId, status = "INCORPORATED", notes = null }) {
    if (!client) throw new Error("Serviço de dados indisponível.");
    const { data, error } = await client.rpc("erp_resolve_revision_alert", {
      p_alert_id: alertId,
      p_status: status,
      p_notes: notes,
    });
    if (error) throw new Error(error.message);
    if (!data?.ok) {
      const err = new Error(`Resolução de pendência recusada (${data?.error || "ERRO"}).`);
      err.code = data?.error;
      throw err;
    }
    return data;
  }
}
