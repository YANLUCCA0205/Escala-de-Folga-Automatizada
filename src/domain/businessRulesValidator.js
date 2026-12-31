// =============================================================================
// CAMADA CENTRALIZADA DE VALIDAÇÃO DE REGRAS DE NEGÓCIO — WORKFORCE ERP
// Fonte única de verdade no frontend (espelhada no PostgreSQL em erp_save_batch).
// =============================================================================

import { addDaysISO, diffDaysISO, getDayOfWeekISO } from "./scheduleEngine.js";
import { calendarDescription } from "./calendarVisuals.js";

export const UNAVAILABILITY_PRECEDENCE = {
  SOCIAL_SECURITY_LEAVE: 5,
  MEDICAL_LEAVE: 5,
  MATERNITY_LEAVE: 4,
  MEDICAL_CERTIFICATE: 3,
  VACATION: 2,
  NOTICE_PERIOD: 1,
};

export const EMERGENCY_UNAVAILABILITY_TYPES = new Set([
  "MEDICAL_CERTIFICATE",
  "SOCIAL_SECURITY_LEAVE",
  "MEDICAL_LEAVE",
  "MATERNITY_LEAVE",
]);

export function isValidISODate(iso) {
  if (typeof iso !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() + 1 === m &&
    dt.getUTCDate() === d
  );
}

export function listYearMonthsInRange(startDate, endDate) {
  if (!isValidISODate(startDate) || !isValidISODate(endDate) || startDate > endDate) {
    return [];
  }
  const result = [];
  let [y, m] = startDate.slice(0, 7).split("-").map(Number);
  const [ey, em] = endDate.slice(0, 7).split("-").map(Number);
  while (y < ey || (y === ey && m <= em)) {
    result.push(`${y}-${String(m).padStart(2, "0")}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return result;
}

export function resolveAffectedUnitsForEmployee({
  employee,
  allocations = [],
  startDate = null,
  endDate = null,
}) {
  const units = new Set();
  if (employee?.homeUnitId) units.add(employee.homeUnitId);
  if (employee?.isSharedRateio && Array.isArray(employee.authorizedUnitIds)) {
    employee.authorizedUnitIds.filter(Boolean).forEach((u) => units.add(u));
  }
  for (const al of allocations || []) {
    if (al.employeeId !== employee?.id || !al.unitId) continue;
    if (startDate && endDate) {
      if (al.startDate <= endDate && (!al.endDate || al.endDate >= startDate)) {
        units.add(al.unitId);
      }
    } else {
      units.add(al.unitId);
    }
  }
  return Array.from(units);
}

function findImpactedSchedules({ unitIds, yearMonths, monthlySchedules = [] }) {
  const publishedImpacts = [];
  const validatedImpacts = [];
  for (const unitId of unitIds) {
    for (const ym of yearMonths) {
      const ms = (monthlySchedules || []).find(
        (x) => x.unitId === unitId && x.yearMonth === ym
      );
      if (ms?.status === "PUBLISHED") {
        publishedImpacts.push({ unitId, yearMonth: ym, versionNumber: ms.versionNumber || 1 });
      } else if (ms?.status === "VALIDATED") {
        validatedImpacts.push({ unitId, yearMonth: ym });
      }
    }
  }
  return { publishedImpacts, validatedImpacts };
}

/**
 * Valida criação, edição ou exclusão de férias e afastamentos.
 */
export function validateUnavailabilityMutation({
  mode = "create", // 'create' | 'edit' | 'delete'
  event = null,
  existingEvent = null,
  employee = null,
  allEvents = [],
  allocations = [],
  monthlySchedules = [],
  marketCalendarDays = [],
  dailyEntriesByMonth = {},
  canManageContract = false,
}) {
  const errors = [];
  const warnings = [];

  if (!employee) {
    errors.push({ code: "EMPLOYEE_NOT_FOUND", message: "Colaborador não encontrado." });
    return { ok: false, errors, warnings, affectedUnits: [], affectedPeriods: [], publishedImpacts: [], validatedImpacts: [] };
  }

  const targetType = mode === "delete" ? existingEvent?.eventType : event?.eventType;
  if (targetType === "NOTICE_PERIOD" && !canManageContract) {
    errors.push({
      code: "CONTRACT_PERMISSION_REQUIRED",
      message: "Apenas perfis com permissão contratual (MANAGE_EMPLOYEES_CONTRACT) podem gerenciar aviso prévio / desligamento programado.",
    });
  }

  const periodsSet = new Set();
  const unitsSet = new Set();

  if (existingEvent && isValidISODate(existingEvent.startDate) && isValidISODate(existingEvent.endDate)) {
    listYearMonthsInRange(existingEvent.startDate, existingEvent.endDate).forEach((ym) => periodsSet.add(ym));
    resolveAffectedUnitsForEmployee({
      employee,
      allocations,
      startDate: existingEvent.startDate,
      endDate: existingEvent.endDate,
    }).forEach((u) => unitsSet.add(u));
  }

  if (mode !== "delete") {
    if (!event || !isValidISODate(event.startDate) || !isValidISODate(event.endDate)) {
      errors.push({ code: "INVALID_DATE", message: "Informe datas válidas de início e término (YYYY-MM-DD)." });
    } else if (event.startDate > event.endDate) {
      errors.push({ code: "INVALID_DATE_RANGE", message: "A data de início não pode ser posterior à data de término." });
    } else {
      listYearMonthsInRange(event.startDate, event.endDate).forEach((ym) => periodsSet.add(ym));
      resolveAffectedUnitsForEmployee({
        employee,
        allocations,
        startDate: event.startDate,
        endDate: event.endDate,
      }).forEach((u) => unitsSet.add(u));

      // 1. Admissão e desligamento
      if (employee.hireDate && event.startDate < employee.hireDate) {
        errors.push({
          code: "BEFORE_HIRE_DATE",
          message: `Não é permitido registrar evento anterior à data de admissão (${employee.hireDate}).`,
        });
      }
      if (
        employee.terminationDate &&
        event.eventType !== "NOTICE_PERIOD" &&
        event.endDate > employee.terminationDate
      ) {
        errors.push({
          code: "AFTER_TERMINATION_DATE",
          message: `Não é permitido registrar evento posterior à data de desligamento (${employee.terminationDate}).`,
        });
      }

      // 2. Duplicidade de ID, duplicidade de conteúdo e sobreposição incompatível
      const others = (allEvents || []).filter(
        (ev) => ev.employeeId === employee.id && (!existingEvent || ev.id !== existingEvent.id)
      );
      if (event.id && (allEvents || []).some((ev) => ev.id === event.id && (!existingEvent || ev.id !== existingEvent.id))) {
        errors.push({
          code: "DUPLICATE_EVENT_ID",
          message: "Já existe um evento cadastrado com este identificador.",
        });
      }
      for (const other of others) {
        if (other.startDate === event.startDate && other.endDate === event.endDate && other.eventType === event.eventType) {
          errors.push({
            code: "DUPLICATE_EVENT",
            message: "Já existe um evento idêntico registrado para este colaborador no mesmo período.",
          });
          break;
        }
        if (other.startDate <= event.endDate && event.startDate <= other.endDate) {
          // Aviso prévio pode coexistir com atestado médico (conferência DP), demais combinações bloqueiam
          const compatibleNotice =
            (other.eventType === "NOTICE_PERIOD" && event.eventType === "MEDICAL_CERTIFICATE") ||
            (event.eventType === "NOTICE_PERIOD" && other.eventType === "MEDICAL_CERTIFICATE");
          if (compatibleNotice) {
            warnings.push({
              code: "NOTICE_MEDICAL_OVERLAP",
              message: "Atestado médico sobreposto ao aviso prévio. Conferir efeitos legais com o Departamento Pessoal.",
            });
          } else {
            errors.push({
              code: "OVERLAPPING_EVENT",
              message: `O período informado sobrepõe outro evento já registrado (${other.startDate} até ${other.endDate}).`,
            });
            break;
          }
        }
      }

      // 3. Regras trabalhistas de férias (CLT art. 134 §§1º e 3º)
      if (event.eventType === "VACATION") {
        const durationDays = diffDaysISO(event.endDate, event.startDate) + 1;
        if (durationDays < 5) {
          errors.push({
            code: "CLT_VACATION_MIN_DAYS",
            message: `Férias com ${durationDays} dia(s) violam o mínimo legal de 5 dias corridos por período (CLT art. 134, §1º).`,
          });
        }
        if (durationDays > 30) {
          warnings.push({
            code: "CLT_VACATION_OVER_30",
            message: `Período de férias com ${durationDays} dias excede 30 dias corridos. Conferir com o Departamento Pessoal.`,
          });
        }

        // CLT art. 134 §3º: vedado início no período de 2 dias que antecede feriado ou DSR
        const next1 = addDaysISO(event.startDate, 1);
        const next2 = addDaysISO(event.startDate, 2);
        const unitSetLocal = new Set(unitsSet);
        const holidayAhead = (marketCalendarDays || []).find(
          (c) =>
            (!c.unitId || unitSetLocal.has(c.unitId)) &&
            c.dayType === "HOLIDAY" &&
            (c.calendarDate === next1 || c.calendarDate === next2)
        );
        if (holidayAhead) {
          errors.push({
            code: "CLT_VACATION_BEFORE_HOLIDAY",
            message: `CLT art. 134, §3º: é vedado o início de férias nos 2 dias que antecedem feriado (${holidayAhead.calendarDate} — ${calendarDescription(holidayAhead)}).`,
          });
        } else {
          // REV-05: Consulta tanto o mês de início quanto o mês seguinte (caso next1/next2 cruze virada de mês)
          const ymNext1 = next1.slice(0, 7);
          const ymNext2 = next2.slice(0, 7);
          const candidateEntries = [
            ...(dailyEntriesByMonth?.[ymNext1] || []),
            ...(ymNext2 !== ymNext1 ? dailyEntriesByMonth?.[ymNext2] || [] : []),
          ].filter((en) => en.employeeId === employee.id);

          const dsrAhead = candidateEntries.find(
            (en) =>
              (en.workDate === next1 || en.workDate === next2) &&
              (en.status === "F" || en.status === "A")
          );
          if (dsrAhead) {
            errors.push({
              code: "CLT_VACATION_BEFORE_DSR",
              message: `CLT art. 134, §3º: o início das férias (${event.startDate}) antecede em até 2 dias o repouso semanal remunerado (${dsrAhead.workDate}).`,
            });
          } else if (candidateEntries.length === 0) {
            const dow = getDayOfWeekISO(event.startDate);
            if (dow === 5 || dow === 6) {
              warnings.push({
                code: "CLT_VACATION_WEEKEND_CHECK",
                message: "Início das férias próximo ao fim de semana sem escala prévia gerada. Conferir DSR do colaborador com o DP (CLT art. 134, §3º).",
              });
            }
          }
        }

        // REV-05: Fracionamento (art. 134 §1º) para 2 ou 3 períodos quando accrualPeriod está informado
        const accrual = String(event.accrualPeriod || "").trim();
        if (accrual) {
          const sameCycle = others.filter(
            (ev) => ev.eventType === "VACATION" && String(ev.accrualPeriod || "").trim() === accrual
          );
          const allFractions = [...sameCycle, event];
          const durations = allFractions.map((f) => diffDaysISO(f.endDate, f.startDate) + 1);
          const totalDays = durations.reduce((acc, d) => acc + d, 0);
          const has14 = durations.some((d) => d >= 14);

          if (allFractions.length > 3) {
            errors.push({
              code: "CLT_VACATION_MAX_SPLITS",
              message: `Período aquisitivo ${accrual} já possui ${sameCycle.length} frações. A CLT permite no máximo 3 períodos (art. 134, §1º).`,
            });
          } else if (allFractions.length === 3 && !has14) {
            errors.push({
              code: "CLT_VACATION_MISSING_14_DAYS",
              message: `No fracionamento em 3 períodos do ciclo ${accrual}, ao menos um deles deve ter 14 dias corridos ou mais (CLT art. 134, §1º).`,
            });
          } else if (allFractions.length === 2 && !has14 && totalDays > 16) {
            // Com 2 frações somando > 16 dias (sobrando < 14 dias de um saldo de 30), é impossível cumprir >= 14 dias na 3ª fração
            errors.push({
              code: "CLT_VACATION_MISSING_14_DAYS",
              message: `No ciclo ${accrual}, duas frações somando ${totalDays} dias sem nenhuma >= 14 dias inviabilizam o requisito mínimo de 14 dias corridos da CLT (art. 134, §1º).`,
            });
          } else if (totalDays > 30) {
            warnings.push({
              code: "CLT_VACATION_CYCLE_OVER_30",
              message: `A soma das frações do período aquisitivo ${accrual} totaliza ${totalDays} dias (> 30). Conferir abono/saldo com o Departamento Pessoal.`,
            });
          }
        } else {
          warnings.push({
            code: "VACATION_DP_CONFERENCE",
            message: "Período aquisitivo não informado: o sistema não controla saldos de folha. Confirme fracionamento e saldo com o Departamento Pessoal.",
          });
        }
      }

      // 4. Alerta operacional para atestado médico prolongado (sem reclassificar automaticamente como INSS)
      if (event.eventType === "MEDICAL_CERTIFICATE") {
        const dur = diffDaysISO(event.endDate, event.startDate) + 1;
        if (dur > 15) {
          warnings.push({
            code: "LONG_MEDICAL_CERTIFICATE_DP_CHECK",
            message: `Atestado com ${dur} dias corridos. Não foi reclassificado automaticamente como previdenciário — confirme eventual encaminhamento ao INSS com o Departamento Pessoal.`,
          });
        }
      }
    }
  }

  const affectedUnits = Array.from(unitsSet);
  const affectedPeriods = Array.from(periodsSet).sort();
  const { publishedImpacts, validatedImpacts } = findImpactedSchedules({
    unitIds: affectedUnits,
    yearMonths: affectedPeriods,
    monthlySchedules,
  });

  let requiresScheduleRevision = false;
  if (publishedImpacts.length > 0) {
    const isEmergencyCreate =
      mode === "create" &&
      event?.eventType &&
      EMERGENCY_UNAVAILABILITY_TYPES.has(event.eventType);

    if (isEmergencyCreate) {
      requiresScheduleRevision = true;
      warnings.push({
        code: "PENDING_SCHEDULE_REVISION",
        message: `A ocorrência emergencial atinge escala(s) PUBLICADA(s) (${publishedImpacts.map((p) => `${p.unitId}/${p.yearMonth}`).join(", ")}). Será registrada como PENDENTE DE REVISÃO DA ESCALA sem alterar a versão oficial até reabertura autorizada.`,
      });
    } else {
      errors.push({
        code: "SCHEDULE_PUBLISHED_BLOCKED",
        message: `Operação bloqueada: o período impacta escala(s) já PUBLICADA(s) (${publishedImpacts.map((p) => `${p.unitId}/${p.yearMonth}`).join(", ")}). Solicite ou execute a reabertura formal antes de alterar.`,
      });
    }
  }

  if (validatedImpacts.length > 0) {
    warnings.push({
      code: "VALIDATED_WILL_DOWNGRADE",
      message: `A alteração impacta escala(s) VALIDADA(s) (${validatedImpacts.map((p) => `${p.unitId}/${p.yearMonth}`).join(", ")}), que retornarão automaticamente para RASCUNHO.`,
    });
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    affectedUnits,
    affectedPeriods,
    publishedImpacts,
    validatedImpacts,
    requiresScheduleRevision,
  };
}

/**
 * Valida alteração no calendário operacional contra escalas publicadas/validadas.
 */
export function validateCalendarMutation({
  unitId,
  calendarDate,
  monthlySchedules = [],
}) {
  const errors = [];
  const warnings = [];
  if (!isValidISODate(calendarDate)) {
    errors.push({ code: "INVALID_DATE", message: "Data do calendário inválida." });
    return { ok: false, errors, warnings, publishedImpacts: [], validatedImpacts: [] };
  }
  const ym = calendarDate.slice(0, 7);
  const targetUnits = unitId
    ? [unitId]
    : Array.from(new Set((monthlySchedules || []).map((m) => m.unitId).filter(Boolean)));
  const { publishedImpacts, validatedImpacts } = findImpactedSchedules({
    unitIds: targetUnits,
    yearMonths: [ym],
    monthlySchedules,
  });
  if (publishedImpacts.length > 0) {
    errors.push({
      code: "SCHEDULE_PUBLISHED_BLOCKED",
      message: `Não é permitido alterar o calendário operacional de ${ym}: escala já PUBLICADA (${publishedImpacts.map((p) => p.unitId).join(", ")}). Reabra a escala antes.`,
    });
  }
  if (validatedImpacts.length > 0) {
    warnings.push({
      code: "VALIDATED_WILL_DOWNGRADE",
      message: `A alteração do calendário rebaixará a escala VALIDADA de ${ym} para RASCUNHO.`,
    });
  }
  return { ok: errors.length === 0, errors, warnings, publishedImpacts, validatedImpacts };
}

/**
 * Valida vigência de regra (`ruleAssignments`) quanto a datas, sobreposição e escalas publicadas.
 */
export function validateRuleAssignmentMutation({
  employee,
  unitId,
  effectiveFrom,
  effectiveTo = null,
  existingAssignments = [],
  allocations = [],
  monthlySchedules = [],
  allowOverlapReplace = false,
}) {
  const errors = [];
  const warnings = [];
  if (!isValidISODate(effectiveFrom)) {
    errors.push({ code: "INVALID_DATE", message: "Data inicial de vigência inválida." });
  }
  if (effectiveTo && (!isValidISODate(effectiveTo) || effectiveTo < effectiveFrom)) {
    errors.push({ code: "INVALID_DATE_RANGE", message: "Data final de vigência inválida ou anterior ao início." });
  }
  if (employee?.hireDate && isValidISODate(effectiveFrom) && effectiveFrom < employee.hireDate) {
    errors.push({
      code: "BEFORE_HIRE_DATE",
      message: `A vigência da regra (${effectiveFrom}) não pode ser anterior à admissão (${employee.hireDate}).`,
    });
  }
  let hasOverlap = false;
  const endCheck = effectiveTo || "9999-12-31";
  for (const ra of existingAssignments || []) {
    if (ra.employeeId !== employee?.id) continue;
    const raEnd = ra.effectiveTo || "9999-12-31";
    if (ra.effectiveFrom <= endCheck && effectiveFrom <= raEnd) {
      hasOverlap = true;
      if (allowOverlapReplace) {
        warnings.push({
          code: "OVERLAPPING_WILL_ADJUST",
          message: `A vigência anterior (${ra.effectiveFrom}${ra.effectiveTo ? ` até ${ra.effectiveTo}` : " em diante"}) será ajustada automaticamente.`,
        });
      } else {
        errors.push({
          code: "OVERLAPPING_RULE_ASSIGNMENT",
          message: `A vigência informada sobrepõe outra atribuição de regra (${ra.effectiveFrom}${ra.effectiveTo ? ` até ${ra.effectiveTo}` : " em diante"}).`,
        });
      }
      break;
    }
  }
  if (errors.length === 0 && isValidISODate(effectiveFrom)) {
    const affectedUnits = resolveAffectedUnitsForEmployee({ employee, allocations });
    if (unitId && !affectedUnits.includes(unitId)) affectedUnits.push(unitId);
    const ymFrom = effectiveFrom.slice(0, 7);
    const ymTo = effectiveTo ? effectiveTo.slice(0, 7) : "9999-12";
    const pubHit = (monthlySchedules || []).filter(
      (ms) =>
        affectedUnits.includes(ms.unitId) &&
        ms.status === "PUBLISHED" &&
        ms.yearMonth >= ymFrom &&
        ms.yearMonth <= ymTo
    );
    if (pubHit.length > 0) {
      errors.push({
        code: "SCHEDULE_PUBLISHED_BLOCKED",
        message: `A vigência de regra atinge escala(s) PUBLICADA(s) (${pubHit.map((p) => `${p.unitId}/${p.yearMonth}`).join(", ")}). Reabra ou defina início após o período publicado.`,
      });
    }
  }
  return { ok: errors.length === 0, errors, warnings, hasOverlap };
}

/**
 * Aplica uma lista de atribuições de regra em lote preservando continuidade
 * histórica sem sobreposição: encerra trechos anteriores na véspera e, quando
 * `effectiveTo` é informado, reabre automaticamente a regra anterior no dia seguinte.
 */
export function applyRuleAssignmentsWithSplit(
  existingAssignments = [],
  eligibleItems = [],
  { ruleId, effectiveFrom, effectiveTo = null, stamp = 0 }
) {
  const targetByEmpId = new Map(eligibleItems.map((item, idx) => [item.employee.id, { item, idx }]));
  const endCheck = effectiveTo || "9999-12-31";
  const prevDay = addDaysISO(effectiveFrom, -1);
  const nextDay = effectiveTo ? addDaysISO(effectiveTo, 1) : null;
  const nextList = [];

  for (const ra of existingAssignments || []) {
    const hit = targetByEmpId.get(ra.employeeId);
    if (!hit) {
      nextList.push(ra);
      continue;
    }

    const raEnd = ra.effectiveTo || "9999-12-31";
    const overlaps = ra.effectiveFrom <= endCheck && effectiveFrom <= raEnd;
    if (!overlaps) {
      nextList.push(ra);
      continue;
    }

    if (ra.effectiveFrom < effectiveFrom) {
      nextList.push({ ...ra, effectiveTo: prevDay });
      if (effectiveTo && (!ra.effectiveTo || ra.effectiveTo > effectiveTo)) {
        nextList.push({
          ...ra,
          id: `RA_${ra.employeeId}_${stamp}_${hit.idx}_RET`,
          effectiveFrom: nextDay,
          effectiveTo: ra.effectiveTo,
        });
      }
    } else if (effectiveTo && (!ra.effectiveTo || ra.effectiveTo > effectiveTo)) {
      nextList.push({ ...ra, effectiveFrom: nextDay });
    }
    // Caso contrário, o registro anterior fica totalmente contido no novo período e é substituído.
  }

  const created = [];
  for (let idx = 0; idx < eligibleItems.length; idx += 1) {
    const item = eligibleItems[idx];
    const newRa = {
      id: `RA_${item.employee.id}_${stamp}_${idx}`,
      employeeId: item.employee.id,
      unitId: item.unitId,
      ruleId,
      effectiveFrom,
      effectiveTo: effectiveTo || null,
    };
    created.push(newRa);
    nextList.push(newRa);
  }

  return { ruleAssignments: nextList, created };
}

/**
 * Encerra na véspera vigências anteriores (início < `startDate`) e substitui
 * registros com início igual ou posterior (`>= startDate`) ao gravar uma nova
 * vigência aberta (`endDate`/`effectiveTo` = null), evitando datas invertidas
 * (`INVALID_DATE_RANGE`) e sobreposições em correções de lançamento.
 */
export function applyOpenEndedEffectiveEntry(
  records = [],
  { employeeId, startDate, startKey, endKey, newEntry }
) {
  const prevEndDate = addDaysISO(startDate, -1);
  const next = [];
  const closed = [];
  const replaced = [];
  let reusedId = null;

  for (const rec of records || []) {
    if (rec?.employeeId !== employeeId) {
      next.push(rec);
      continue;
    }
    const recStart = rec[startKey];
    const recEnd = rec[endKey];
    const overlaps = !recEnd || recEnd >= startDate;
    if (!overlaps) {
      next.push(rec);
      continue;
    }
    if (recStart && recStart < startDate) {
      const updated = { ...rec, [endKey]: prevEndDate };
      closed.push(updated);
      next.push(updated);
    } else {
      replaced.push(rec);
      if (!reusedId && recStart === startDate && rec.id) {
        reusedId = rec.id;
      }
    }
  }

  const created = reusedId ? { ...newEntry, id: reusedId } : { ...newEntry };
  next.push(created);

  return { records: next, created, closed, replaced };
}

/**
 * Planeja a aplicação em massa de uma vigência de regra de escala para todos os
 * colaboradores ativos de um setor nas lojas selecionadas.
 */
export function planBulkSectorRuleAssignment({
  employees = [],
  allocations = [],
  workPositions = [],
  ruleAssignments = [],
  monthlySchedules = [],
  unitIds = [],
  sectorId,
  effectiveFrom,
  effectiveTo = null,
  allowOverlapReplace = true,
}) {
  if (!sectorId || !isValidISODate(effectiveFrom) || !Array.isArray(unitIds) || unitIds.length === 0) {
    return { eligible: [], blocked: [], affectedUnitIds: [], totalMatched: 0, overlappingCount: 0 };
  }

  const unitSet = new Set(unitIds.filter(Boolean));
  const positionsById = new Map((workPositions || []).map((p) => [p.id, p]));
  const employeesById = new Map((employees || []).map((e) => [e.id, e]));

  // Seleciona a alocação ativa mais recente por colaborador nas lojas e setor alvo
  const matchedByEmp = new Map();
  const sortedAllocs = [...(allocations || [])].sort(
    (a, b) =>
      String(b.startDate || "").localeCompare(String(a.startDate || "")) ||
      String(b.id || "").localeCompare(String(a.id || ""))
  );

  for (const alloc of sortedAllocs) {
    if (!alloc?.employeeId || !unitSet.has(alloc.unitId)) continue;
    if (alloc.startDate > effectiveFrom) continue;
    if (alloc.endDate && alloc.endDate < effectiveFrom) continue;

    const allocSectorId = alloc.sectorId || positionsById.get(alloc.workPositionId)?.sectorId;
    if (allocSectorId !== sectorId) continue;

    const emp = employeesById.get(alloc.employeeId);
    if (!emp) continue;
    if (emp.terminationDate && emp.terminationDate < effectiveFrom) continue;

    if (!matchedByEmp.has(emp.id)) {
      matchedByEmp.set(emp.id, { employee: emp, unitId: alloc.unitId, allocation: alloc });
    }
  }

  const eligible = [];
  const blocked = [];
  let overlappingCount = 0;

  for (const item of matchedByEmp.values()) {
    const check = validateRuleAssignmentMutation({
      employee: item.employee,
      unitId: item.unitId,
      effectiveFrom,
      effectiveTo: effectiveTo || null,
      existingAssignments: ruleAssignments,
      allocations,
      monthlySchedules,
      allowOverlapReplace,
    });
    if (check.ok) {
      if (check.hasOverlap) overlappingCount += 1;
      eligible.push({ ...item, willAdjustExisting: Boolean(check.hasOverlap) });
    } else {
      blocked.push({
        ...item,
        code: check.errors[0]?.code || "BLOCKED",
        reason: check.errors[0]?.message || "Vigência bloqueada.",
      });
    }
  }

  const byName = (a, b) =>
    String(a.employee?.fullName || "").localeCompare(String(b.employee?.fullName || ""), "pt-BR", {
      sensitivity: "base",
    });
  eligible.sort(byName);
  blocked.sort(byName);

  const affectedUnitIds = Array.from(new Set(eligible.map((item) => item.unitId).filter(Boolean)));
  return {
    eligible,
    blocked,
    affectedUnitIds,
    totalMatched: eligible.length + blocked.length,
    overlappingCount,
  };
}

/**
 * Valida desligamento ou transferência quanto a datas contratuais e escalas publicadas.
 */
export function validateContractDateChange({
  employee,
  targetDate,
  noticeEndDate = null,
  allocations = [],
  monthlySchedules = [],
  kind = "TERMINATION", // 'TERMINATION' | 'TRANSFER' | 'HIRE_DATE'
  targetUnitId = null,
}) {
  const errors = [];
  const warnings = [];
  if (!isValidISODate(targetDate)) {
    errors.push({ code: "INVALID_DATE", message: "Data informada é inválida." });
    return { ok: false, errors, warnings };
  }
  if (kind === "TERMINATION") {
    if (employee?.hireDate && targetDate < employee.hireDate) {
      errors.push({
        code: "TERMINATION_BEFORE_HIRE",
        message: `A data de desligamento (${targetDate}) não pode ser anterior à admissão (${employee.hireDate}).`,
      });
    }
    if (noticeEndDate && (!isValidISODate(noticeEndDate) || noticeEndDate < targetDate)) {
      errors.push({
        code: "INVALID_NOTICE_DATE",
        message: "A data final do aviso prévio deve ser igual ou posterior à data de desligamento.",
      });
    }
  }
  if (kind === "TRANSFER") {
    if (employee?.hireDate && targetDate < employee.hireDate) {
      errors.push({
        code: "TRANSFER_BEFORE_HIRE",
        message: `A data de transferência (${targetDate}) não pode ser anterior à admissão (${employee.hireDate}).`,
      });
    }
    if (employee?.terminationDate && targetDate > employee.terminationDate) {
      errors.push({
        code: "TRANSFER_AFTER_TERMINATION",
        message: `A data de transferência (${targetDate}) não pode ser posterior ao desligamento (${employee.terminationDate}).`,
      });
    }
    const invalidPrevAlloc = (allocations || []).find(
      (a) => a.employeeId === employee?.id && !a.endDate && targetDate <= a.startDate
    );
    if (invalidPrevAlloc) {
      errors.push({
        code: "TRANSFER_BEFORE_CURRENT_ALLOC",
        message: `A data da movimentação (${targetDate}) deve ser posterior ao início da alocação vigente (${invalidPrevAlloc.startDate}).`,
      });
    }
  }
  const units = resolveAffectedUnitsForEmployee({ employee, allocations });
  if (targetUnitId && !units.includes(targetUnitId)) units.push(targetUnitId);
  const ym = targetDate.slice(0, 7);
  const pubHit = (monthlySchedules || []).filter(
    (ms) => units.includes(ms.unitId) && ms.status === "PUBLISHED" && ms.yearMonth >= ym
  );
  if (pubHit.length > 0) {
    errors.push({
      code: "SCHEDULE_PUBLISHED_BLOCKED",
      message: `A movimentação/alteração contratual impacta escala(s) já PUBLICADA(s) (${pubHit.map((p) => `${p.unitId}/${p.yearMonth}`).join(", ")}). Reabra formalmente a escala antes de prosseguir.`,
    });
  }
  return { ok: errors.length === 0, errors, warnings };
}
