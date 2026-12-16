// =============================================================================
// CAMADA DE DOMÍNIO PURA — GESTÃO DE COLABORADORES, VALIDAÇÕES E HISTÓRICO
// 100% determinística, sem dependência de React/UI, testável via Node Test Runner.
// =============================================================================

export const BR_STATES = [
  "AC", "AL", "AP", "AM", "BA", "CE", "DF", "ES", "GO", "MA",
  "MT", "MS", "MG", "PA", "PB", "PR", "PE", "PI", "RJ", "RN",
  "RS", "RO", "RR", "SC", "SP", "SE", "TO",
];

export const CONTRACT_TYPES = [
  { code: "CLT", label: "CLT — Prazo indeterminado" },
  { code: "CLT_EXPERIENCE", label: "CLT — Experiência" },
  { code: "TEMPORARY", label: "Temporário" },
  { code: "APPRENTICE", label: "Jovem Aprendiz" },
  { code: "INTERN", label: "Estagiário" },
];

export const EMPLOYMENT_STATUS_META = {
  ACTIVE: { label: "Ativo", tone: "success" },
  ON_VACATION: { label: "Em férias", tone: "info" },
  MATERNITY_LEAVE: { label: "Licença-maternidade", tone: "brand" },
  MEDICAL_LEAVE: { label: "Afastado INSS", tone: "warning" },
  NOTICE_PERIOD: { label: "Aviso prévio", tone: "danger" },
  TERMINATED: { label: "Desligado", tone: "neutral" },
};

export const SENSITIVE_PERSONAL_KEYS = [
  "cpf",
  "cpfDigits",
  "rg",
  "birthDate",
  "phone",
  "personalEmail",
  "corporateEmail",
  "emergencyContact",
  "address",
];

export function stripNonDigits(val) {
  return String(val || "").replace(/\D+/g, "");
}

export function formatCpf(val) {
  const d = stripNonDigits(val).slice(0, 11);
  if (d.length <= 3) return d;
  if (d.length <= 6) return `${d.slice(0, 3)}.${d.slice(3)}`;
  if (d.length <= 9) return `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6)}`;
  return `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9, 11)}`;
}

export function isValidCpf(val) {
  const d = stripNonDigits(val);
  if (d.length !== 11) return false;
  if (/^(\d)\1{10}$/.test(d)) return false;

  let sum = 0;
  for (let i = 0; i < 9; i++) sum += Number(d[i]) * (10 - i);
  let rem = (sum * 10) % 11;
  if (rem === 10) rem = 0;
  if (rem !== Number(d[9])) return false;

  sum = 0;
  for (let i = 0; i < 10; i++) sum += Number(d[i]) * (11 - i);
  rem = (sum * 10) % 11;
  if (rem === 10) rem = 0;
  return rem === Number(d[10]);
}

export function maskCpf(val) {
  const d = stripNonDigits(val);
  if (d.length !== 11) return "Não informado";
  return `***.${d.slice(3, 6)}.${d.slice(6, 9)}-**`;
}

export function formatCep(val) {
  const d = stripNonDigits(val).slice(0, 8);
  if (d.length <= 5) return d;
  return `${d.slice(0, 5)}-${d.slice(5, 8)}`;
}

export function isValidCep(val) {
  const d = stripNonDigits(val);
  return d.length === 8;
}

export function formatPhone(val) {
  const d = stripNonDigits(val).slice(0, 11);
  if (!d) return "";
  if (d.length <= 2) return `(${d}`;
  if (d.length <= 6) return `(${d.slice(0, 2)}) ${d.slice(2)}`;
  if (d.length <= 10) return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
  return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7, 11)}`;
}

export function isValidEmail(val) {
  const clean = String(val || "").trim();
  if (!clean) return true;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean);
}

export function formatDateBR(isoDate) {
  if (!isoDate) return "—";
  const s = String(isoDate).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  return s.split("-").reverse().join("/");
}

export function stripSensitivePersonalFields(employee) {
  if (!employee || typeof employee !== "object") return employee;
  const copy = { ...employee };
  for (const k of SENSITIVE_PERSONAL_KEYS) {
    delete copy[k];
  }
  return copy;
}

// -----------------------------------------------------------------------------
// RESOLUÇÃO AMIGÁVEL DE NOMES ORGANIZACIONAIS (Seção 9 — sem identificadores técnicos)
// -----------------------------------------------------------------------------
export function resolveUnitName(unitId, unitsById = {}) {
  if (!unitId) return "Unidade não informada";
  const u = unitsById[unitId];
  return u?.name || u?.code || "Unidade cadastrada";
}

export function resolveCompanyName(companyId, companiesById = {}) {
  if (!companyId) return "Empresa não informada";
  const c = companiesById[companyId];
  return c?.tradeName || c?.legalName || "Empresa cadastrada";
}

export function resolveSectorName(sectorId, sectorsById = {}) {
  if (!sectorId) return "Setor não informado";
  return sectorsById[sectorId]?.name || "Setor cadastrado";
}

export function resolveRoleName(roleId, rolesById = {}) {
  if (!roleId) return "Cargo não informado";
  return rolesById[roleId]?.name || "Cargo cadastrado";
}

/**
 * Formata um posto para exibição humana (ex.: "Gerente — Posto 01" ou "Supervisor — Posto compartilhado (Rateio)").
 */
export function formatPositionDisplay(pos, rolesById = {}) {
  if (!pos) return "Sem posto vinculado";
  const roleName = resolveRoleName(pos.roleId, rolesById);
  if (pos.isSharedRateio) {
    return `${pos.roleId && rolesById[pos.roleId] ? roleName : pos.title || "Posto"} — Posto compartilhado (Rateio)`;
  }
  const titleStr = String(pos.title || "").trim();
  const seqMatch = titleStr.match(/\b0*(\d+)$/);
  const codeNumMatch = String(pos.code || "").trim().match(/(\d+)$/);
  const posNum = seqMatch
    ? String(Number(seqMatch[1])).padStart(2, "0")
    : codeNumMatch
      ? String(Number(codeNumMatch[1])).padStart(2, "0")
      : String(pos.code || "").trim();

  if (pos.roleId && rolesById[pos.roleId]) {
    return posNum ? `${roleName} — Posto ${posNum}` : roleName;
  }
  if (titleStr) return titleStr;
  return posNum ? `Posto ${posNum}` : "Posto operacional";
}

/**
 * Linha secundária com nomes organizacionais reais (ex.: "Loja 03 · Administrativo Operacional").
 */
export function formatPositionLocationLine(pos, unitsById = {}, sectorsById = {}) {
  if (!pos) return "";
  const unitName = pos.isSharedRateio && Array.isArray(pos.authorizedUnitIds) && pos.authorizedUnitIds.length > 0
    ? formatRateioUnitsDisplay(pos.authorizedUnitIds, unitsById)
    : resolveUnitName(pos.unitId, unitsById);
  const sectorName = resolveSectorName(pos.sectorId, sectorsById);
  return `${unitName} · ${sectorName}`;
}

export function formatRateioUnitsDisplay(authorizedUnitIds = [], unitsById = {}) {
  const names = (authorizedUnitIds || [])
    .filter(Boolean)
    .map((uid) => resolveUnitName(uid, unitsById));
  if (names.length === 0) return "Nenhuma unidade selecionada";
  return names.join(", ");
}

export function resolveContractTypeLabel(code) {
  return CONTRACT_TYPES.find((c) => c.code === code)?.label || "CLT — Prazo indeterminado";
}

// -----------------------------------------------------------------------------
// VALIDAÇÕES DE CADASTRO, DADOS PESSOAIS, MOVIMENTAÇÃO E INTEGRIDADE HISTÓRICA
// -----------------------------------------------------------------------------
function isIsoDateValid(str) {
  if (!str) return false;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const [y, m, d] = str.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export function validateEmployeePersonalData(personal = {}) {
  const errors = {};
  const cpfDigits = stripNonDigits(personal.cpf);
  if (cpfDigits && !isValidCpf(cpfDigits)) {
    errors.cpf = "Informe um CPF válido (11 dígitos).";
  }

  if (personal.birthDate) {
    if (!isIsoDateValid(personal.birthDate)) {
      errors.birthDate = "Data de nascimento inválida.";
    } else {
      const todayIso = new Date().toISOString().slice(0, 10);
      if (personal.birthDate >= todayIso || personal.birthDate < "1920-01-01") {
        errors.birthDate = "Data de nascimento fora da faixa permitida.";
      }
    }
  }

  if (personal.personalEmail && !isValidEmail(personal.personalEmail)) {
    errors.personalEmail = "E-mail pessoal em formato inválido.";
  }
  if (personal.corporateEmail && !isValidEmail(personal.corporateEmail)) {
    errors.corporateEmail = "E-mail corporativo em formato inválido.";
  }

  const cepDigits = stripNonDigits(personal.address?.zipCode);
  if (cepDigits && cepDigits.length !== 8) {
    errors.zipCode = "CEP deve conter 8 dígitos.";
  }

  return {
    valid: Object.keys(errors).length === 0,
    errors,
  };
}

export function validateEmployeeCreation({ form = {}, personalData = {}, db = {} }) {
  const errors = {};
  const cleanName = String(form.fullName || "").trim();
  if (cleanName.length < 3) {
    errors.fullName = "Informe o nome completo do colaborador (mínimo 3 caracteres).";
  }

  if (!isIsoDateValid(form.hireDate)) {
    errors.hireDate = "Informe uma data de admissão válida.";
  }

  if (!form.unitId) {
    errors.unitId = "Selecione a unidade principal.";
  }

  const units = db.units || [];
  const sectors = db.sectors || [];
  const roles = db.roles || [];
  const positions = db.workPositions || [];
  const shifts = db.workShifts || [];
  const rules = db.scheduleRules || [];

  const unitObj = units.find((u) => u.id === form.unitId);
  if (form.unitId && !unitObj) {
    errors.unitId = "Unidade selecionada não existe no cadastro organizacional.";
  }
  if (form.companyId && unitObj?.companyId && unitObj.companyId !== form.companyId) {
    errors.unitId = "A unidade selecionada não pertence à empresa informada.";
  }

  if (!form.workPositionId) {
    errors.workPositionId = "Selecione o posto ou vaga operacional para alocação inicial.";
  } else {
    const posObj = positions.find((p) => p.id === form.workPositionId);
    if (!posObj) {
      errors.workPositionId = "O posto selecionado não existe.";
    } else {
      const unitMatches =
        posObj.unitId === form.unitId ||
        (posObj.isSharedRateio &&
          (!Array.isArray(posObj.authorizedUnitIds) ||
            posObj.authorizedUnitIds.length === 0 ||
            posObj.authorizedUnitIds.includes(form.unitId)));
      if (!unitMatches) {
        errors.workPositionId = "O posto selecionado não pertence à unidade escolhida.";
      }
      if (form.sectorId && posObj.sectorId !== form.sectorId) {
        errors.workPositionId = "O posto selecionado não pertence ao setor escolhido.";
      }
      if (form.roleId && posObj.roleId && posObj.roleId !== form.roleId) {
        errors.workPositionId = "O posto selecionado não corresponde ao cargo escolhido.";
      }
    }
  }

  if (form.sectorId && !sectors.some((s) => s.id === form.sectorId)) {
    errors.sectorId = "Setor inválido.";
  }
  if (form.roleId && !roles.some((r) => r.id === form.roleId)) {
    errors.roleId = "Cargo inválido.";
  }

  if (!form.workShiftId || !shifts.some((s) => s.id === form.workShiftId)) {
    errors.workShiftId = "Selecione uma jornada contratual válida.";
  }
  if (!form.scheduleRuleId || !rules.some((r) => r.id === form.scheduleRuleId)) {
    errors.scheduleRuleId = "Selecione uma regra de escala válida.";
  }

  const effStart = form.effectiveStartDate || form.hireDate;
  if (!isIsoDateValid(effStart)) {
    errors.effectiveStartDate = "Informe uma data de início de vigência válida.";
  } else if (isIsoDateValid(form.hireDate) && effStart < form.hireDate) {
    errors.effectiveStartDate = "A vigência inicial não pode ser anterior à data de admissão.";
  }

  if (form.anchorLastRestDate && !isIsoDateValid(form.anchorLastRestDate)) {
    errors.anchorLastRestDate = "Data-âncora da última folga inválida.";
  }

  // Prevenção de cadastros duplicados (mesmo nome + admissão na mesma unidade, ou mesma matrícula externa)
  const normalizedName = cleanName.toUpperCase();
  const cleanExternal = String(form.externalRegistrationCode || "").trim().toUpperCase();
  const existingEmployees = db.employees || [];

  if (
    normalizedName &&
    isIsoDateValid(form.hireDate) &&
    existingEmployees.some(
      (e) =>
        String(e.fullName || "").trim().toUpperCase() === normalizedName &&
        e.hireDate === form.hireDate &&
        e.homeUnitId === form.unitId
    )
  ) {
    errors.fullName = "Já existe um colaborador com este nome e data de admissão nesta unidade.";
  }

  if (
    cleanExternal &&
    existingEmployees.some(
      (e) =>
        String(e.externalRegistrationCode || "").trim().toUpperCase() === cleanExternal
    )
  ) {
    errors.externalRegistrationCode = "Já existe um colaborador cadastrado com esta matrícula externa.";
  }

  if (form.isSharedRateio && (!Array.isArray(form.authorizedUnitIds) || form.authorizedUnitIds.length === 0)) {
    errors.authorizedUnitIds = "Selecione ao menos uma unidade autorizada para o regime de rateio.";
  }

  const piiValidation = validateEmployeePersonalData(personalData);
  Object.assign(errors, piiValidation.errors);

  return {
    valid: Object.keys(errors).length === 0,
    errors,
  };
}

export function validateMovement({
  movType,
  targetUnitId,
  targetPositionId,
  newSectorId,
  newRoleId,
  shiftId,
  ruleId,
  startDate,
  reason,
  employee,
  db = {},
}) {
  const errors = {};
  if (!isIsoDateValid(startDate)) {
    errors.startDate = "Informe uma data de início de vigência válida.";
  } else if (employee?.hireDate && startDate < employee.hireDate) {
    errors.startDate = "A vigência da movimentação não pode ser anterior à data de admissão.";
  }

  if (!String(reason || "").trim()) {
    errors.reason = "Informe o motivo ou justificativa para registro no histórico funcional.";
  }
  if (!shiftId || !(db.workShifts || []).some((s) => s.id === shiftId)) {
    errors.shiftId = "Selecione uma jornada contratual válida.";
  }
  if (!ruleId || !(db.scheduleRules || []).some((r) => r.id === ruleId)) {
    errors.ruleId = "Selecione uma regra de escala válida.";
  }

  if (movType === "PROMOTION_TRANSFER") {
    if (!targetUnitId) errors.targetUnitId = "Selecione a unidade de destino.";
    if (!targetPositionId) errors.targetPositionId = "Selecione o posto vago de destino.";
  } else if (movType === "CREATE_NEW_POS") {
    if (!targetUnitId) errors.targetUnitId = "Selecione a unidade do novo posto.";
    if (!newSectorId) errors.newSectorId = "Selecione o setor de destino.";
    if (!newRoleId) errors.newRoleId = "Selecione a função/cargo de destino.";
  }

  return {
    valid: Object.keys(errors).length === 0,
    errors,
  };
}

/**
 * Impede exclusão de alocação que deixe o colaborador sem histórico ou viole competência publicada.
 */
export function canDeleteAllocationSafely({ alloc, employeeAllocs = [], monthlySchedules = [] }) {
  if (!alloc) {
    return { allowed: false, reason: "Registro de alocação inválido." };
  }
  if (employeeAllocs.length <= 1) {
    return {
      allowed: false,
      reason:
        "Não é permitido excluir a única alocação do colaborador. Realize uma nova movimentação ou desligamento.",
    };
  }
  const allocStartYm = String(alloc.startDate || "").slice(0, 7);
  const allocEndYm = alloc.endDate ? String(alloc.endDate).slice(0, 7) : null;
  const touchesPublished = (monthlySchedules || []).some((ms) => {
    if (ms.unitId !== alloc.unitId || ms.status !== "PUBLISHED") return false;
    if (!allocStartYm) return false;
    return ms.yearMonth >= allocStartYm && (!allocEndYm || ms.yearMonth <= allocEndYm);
  });
  if (touchesPublished) {
    return {
      allowed: false,
      reason:
        "Não é possível excluir uma alocação vinculada a competência com escala já publicada.",
    };
  }
  return { allowed: true, reason: "" };
}

// -----------------------------------------------------------------------------
// LINHA DO TEMPO DO HISTÓRICO FUNCIONAL (Seção 6.5 — sem códigos técnicos)
// -----------------------------------------------------------------------------
export function buildEmployeeFunctionalTimeline({
  employee,
  allocations = [],
  unavailabilityEvents = [],
  ruleAssignments = [],
  unitsById = {},
  sectorsById = {},
  rolesById = {},
  positionsById = {},
  shiftsById = {},
  rulesById = {},
}) {
  if (!employee) return [];
  const items = [];

  const empAllocs = allocations
    .filter((a) => a.employeeId === employee.id)
    .sort((a, b) => a.startDate.localeCompare(b.startDate));

  empAllocs.forEach((alloc, idx) => {
    const pos = positionsById[alloc.workPositionId];
    const unitName = resolveUnitName(alloc.unitId, unitsById);
    const sectorName = resolveSectorName(alloc.sectorId, sectorsById);
    const roleName = resolveRoleName(alloc.roleId || pos?.roleId, rolesById);
    const shift = shiftsById[alloc.workShiftId];
    const rule = rulesById[alloc.scheduleRuleId];
    const posDisplay = formatPositionDisplay(pos, rolesById);

    let category = "Movimentação profissional";
    let title = "Alteração de vínculo / alocação";

    if (idx === 0) {
      category = "Admissão";
      title = `Admissão — ${posDisplay}`;
    } else {
      const prev = empAllocs[idx - 1];
      const changedUnit = prev.unitId !== alloc.unitId;
      const changedRole = (prev.roleId || positionsById[prev.workPositionId]?.roleId) !== (alloc.roleId || pos?.roleId);
      const changedPos = prev.workPositionId !== alloc.workPositionId;
      const changedShiftOrRule =
        prev.workShiftId !== alloc.workShiftId || prev.scheduleRuleId !== alloc.scheduleRuleId;

      if (changedUnit && changedRole) {
        category = "Promoção e transferência";
        title = `Promoção e transferência para ${unitName} — ${roleName}`;
      } else if (changedUnit) {
        category = "Transferência";
        title = `Transferência para ${unitName} (${sectorName})`;
      } else if (changedRole) {
        category = "Alteração de cargo";
        title = `Alteração de cargo para ${roleName}`;
      } else if (changedPos) {
        category = "Alteração de posto";
        title = `Alteração de posto — ${posDisplay}`;
      } else if (changedShiftOrRule) {
        category = "Jornada e escala";
        title = `Alteração de jornada ou regra de escala`;
      }
    }

    items.push({
      id: `alloc_${alloc.id}`,
      sortDate: alloc.startDate,
      dateLabel: formatDateBR(alloc.startDate),
      endDateLabel: alloc.endDate ? formatDateBR(alloc.endDate) : "Vigente",
      category,
      title,
      locationLabel: `${unitName} · ${sectorName}`,
      details: [
        pos ? `Posto: ${posDisplay}` : null,
        shift ? `Jornada: ${shift.name} (${shift.entryTime}–${shift.effectiveExitTime})` : null,
        rule ? `Regra: ${rule.code} — ${rule.name}` : null,
        alloc.transferReason ? `Motivo: ${alloc.transferReason}` : null,
      ].filter(Boolean),
      isActive: !alloc.endDate,
      rawAlloc: alloc,
    });
  });

  // Alterações de regra registradas fora de uma troca de alocação
  (ruleAssignments || [])
    .filter((ra) => ra.employeeId === employee.id)
    .forEach((ra) => {
      const alreadyCoveredByAlloc = empAllocs.some(
        (a) => a.startDate === ra.effectiveFrom && a.scheduleRuleId === ra.ruleId
      );
      if (alreadyCoveredByAlloc) return;
      const rule = rulesById[ra.ruleId];
      items.push({
        id: `ra_${ra.id}`,
        sortDate: ra.effectiveFrom,
        dateLabel: formatDateBR(ra.effectiveFrom),
        endDateLabel: ra.effectiveTo ? formatDateBR(ra.effectiveTo) : "Vigente",
        category: "Regra de escala",
        title: `Vigência da regra ${rule ? `${rule.code} — ${rule.name}` : "de escala"}`,
        locationLabel: resolveUnitName(employee.homeUnitId, unitsById),
        details: [ra.reason ? `Motivo: ${ra.reason}` : null].filter(Boolean),
        isActive: !ra.effectiveTo,
      });
    });

  // Afastamentos / Férias / Aviso prévio
  const evLabels = {
    VACATION: "Férias regulamentares",
    MATERNITY_LEAVE: "Licença-maternidade",
    MEDICAL_LEAVE: "Afastamento previdenciário (INSS)",
    SOCIAL_SECURITY_LEAVE: "Afastamento previdenciário (INSS)",
    MEDICAL_CERTIFICATE: "Atestado médico",
    NOTICE_PERIOD: "Aviso prévio",
  };
  (unavailabilityEvents || [])
    .filter((ev) => ev.employeeId === employee.id)
    .forEach((ev) => {
      items.push({
        id: `unav_${ev.id}`,
        sortDate: ev.startDate,
        dateLabel: formatDateBR(ev.startDate),
        endDateLabel: formatDateBR(ev.endDate),
        category: ev.eventType === "NOTICE_PERIOD" ? "Desligamento" : "Afastamento",
        title: evLabels[ev.eventType] || "Indisponibilidade registrada",
        locationLabel: `Período: ${formatDateBR(ev.startDate)} a ${formatDateBR(ev.endDate)}`,
        details: [ev.notes || null].filter(Boolean),
        isActive: false,
      });
    });

  // Eventos funcionais explícitos (ex.: rateio multiunidade, retorno, desligamento)
  (employee.functionalEvents || []).forEach((fe) => {
    items.push({
      id: `fe_${fe.id}`,
      sortDate: fe.effectiveDate || employee.hireDate,
      dateLabel: formatDateBR(fe.effectiveDate),
      endDateLabel: "",
      category: fe.category || "Registro funcional",
      title: fe.title,
      locationLabel: fe.locationLabel || resolveUnitName(employee.homeUnitId, unitsById),
      details: fe.details || [],
      isActive: false,
    });
  });

  if (employee.terminationDate) {
    items.push({
      id: `term_${employee.id}`,
      sortDate: employee.terminationDate,
      dateLabel: formatDateBR(employee.terminationDate),
      endDateLabel: "",
      category: "Desligamento",
      title: "Desligamento do quadro operacional",
      locationLabel: resolveUnitName(employee.homeUnitId, unitsById),
      details: [employee.terminationReason ? `Motivo: ${employee.terminationReason}` : null].filter(Boolean),
      isActive: false,
    });
  }

  return items.sort((a, b) => String(b.sortDate || "").localeCompare(String(a.sortDate || "")));
}
