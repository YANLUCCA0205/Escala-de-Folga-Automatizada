import { isMainStore } from "../domain/specialSunday.js";
import { SundayCalendar } from "./SpecialSundays.jsx";
import { currentYearMonth } from "../domain/scheduleEngine.js";
import { calendarDescription, calendarDayLabel } from "../domain/calendarVisuals.js";
// =============================================================================
// REGRAS DE ESCALA, JORNADAS CONTRATUAIS E CALENDÁRIO OPERACIONAL (v9.0)
// =============================================================================

import { useState, useMemo } from "react";
import {
  validateCalendarMutation,
  validateRuleAssignmentMutation,
  planBulkSectorRuleAssignment,
  applyRuleAssignmentsWithSplit,
} from "../domain/businessRulesValidator.js";
import { sortSectorsPtBr } from "../domain/sectorSort.js";
import {
  ABERTURA_MERCADO_META,
  DIAS_SEMANA_CURTO,
  FAIXAS_ALMOCO_DOMINGO,
  calculateShiftMetrics,
  computeBaseWorkload,
  deriveRuleType,
  normalizeScheduleRule,
  parseTimeToMinutes,
  validateScheduleRuleConfig,
} from "../domain/scheduleEngine.js";
import { hasPermission, getAuthorizedUnitIdsForProfile, resolveUserScopeType } from "../services/erpRepository.js";
import { createUniaoModuleUi } from "../theme/uniaoTheme.js";
import {
  CALENDAR_COLOR_OPTIONS,
  CALENDAR_COLOR_BY_KEY,
  normalizeCalendarColorKey,
  resolveCalendarDayVisual,
  planMultiUnitCalendarSave,
  applyMultiUnitCalendarSaveToDraft,
} from "../domain/calendarVisuals.js";

function nowTimestamp() {
  return Date.now();
}

const SHIFT_COLUMNS = [
  { key: "shiftPeriod", num: null, label: "Turno", kind: "text", align: "center" },
  { key: "name", num: null, label: "Descrição", kind: "text", align: "left" },
  { key: "entryTime", num: "01", label: "Entrada", kind: "time", align: "center" },
  { key: "breakStart", num: "02", label: "Início intervalo", kind: "time", align: "center" },
  { key: "breakEnd", num: "03", label: "Fim intervalo", kind: "time", align: "center" },
  { key: "exitBaseTime", num: "04", label: "Saída base", kind: "time", align: "center" },
  { key: "baseWorkload", num: "05", label: "C.H. Base", kind: "duration", align: "center" },
  { key: "extensionWorkload", num: "06", label: "Adic. / Compl.", kind: "duration", align: "center" },
  { key: "effectiveExitTime", num: "07", label: "Saída real", kind: "time", align: "center" },
  { key: "totalEffective", num: null, label: "Total efetivo", kind: "duration", align: "center" },
];

export default function RulesShiftsAndCalendarModule({
  db,
  selectedUnitId,
  selectedYearMonth = currentYearMonth(),
  availableUnits = null,
  initialTab = "rules",
  currentUser = null,
  permissions = null,
  onMutateDb,
  onNotify = null,
}) {
  const effectivePerms = Array.isArray(permissions)
    ? permissions
    : currentUser?.permissions || null;
  const canManageRulesShifts =
    effectivePerms === null ? true : hasPermission(effectivePerms, "MANAGE_RULES_SHIFTS");
  const canAssignRules =
    effectivePerms === null
      ? true
      : hasPermission(effectivePerms, "ASSIGN_EMPLOYEE_RULES") || canManageRulesShifts;
  const canManageCalendar =
    effectivePerms === null ? true : hasPermission(effectivePerms, "MANAGE_MARKET_CALENDAR");
  const [subTab, setSubTab] = useState(
    initialTab === "calendar"
      ? "calendar"
      : initialTab === "shifts"
        ? "shifts"
        : "rules"
  );
  const unitsById = Object.fromEntries((db.units || []).map((u) => [u.id, u]));
  const selectedUnitLabel =
    unitsById[selectedUnitId]?.name || unitsById[selectedUnitId]?.code || selectedUnitId || "Unidade";

  // ───────────────────────────────────────────────────────────────────────────
  // 1. ESTADO DO CALENDÁRIO OPERACIONAL (CORES PADRONIZADAS + MULTIUNIDADE)
  // ───────────────────────────────────────────────────────────────────────────
  const [editingCalId, setEditingCalId] = useState(null);
  const [calDate, setCalDate] = useState(`${selectedYearMonth}-01`);
  const [calType, setCalType] = useState("HOLIDAY");
  const [calMode, setCalMode] = useState("FULL_DAY");
  const [calDesc, setCalDesc] = useState("");
  const [calHalfTime, setCalHalfTime] = useState("13:00");
  const [calLunch, setCalLunch] = useState(true);
  const [calColor, setCalColor] = useState("AUTO");
  const [selectedCalUnitIds, setSelectedCalUnitIds] = useState(() =>
    selectedUnitId ? [selectedUnitId] : []
  );
  const [calConflictPrompt, setCalConflictPrompt] = useState(null);
  const [calFormError, setCalFormError] = useState("");

  const authorizedCalendarUnits = useMemo(() => {
    if (Array.isArray(availableUnits) && availableUnits.length > 0) {
      return availableUnits.filter((u) => u.active !== false);
    }
    const activeAll = (db.units || []).filter((u) => u.active !== false);
    if (!currentUser) return activeAll;
    const scopeType = resolveUserScopeType(currentUser);
    if (scopeType === "GLOBAL") return activeAll;
    const allowedIds = getAuthorizedUnitIdsForProfile(currentUser) || [];
    return activeAll.filter((u) => allowedIds.includes(u.id));
  }, [availableUnits, db.units, currentUser]);

  const effectiveSelectedCalUnitIds = useMemo(() => {
    const allowedSet = new Set(authorizedCalendarUnits.map((u) => u.id));
    const valid = selectedCalUnitIds.filter((id) => allowedSet.has(id));
    if (valid.length > 0) return valid;
    if (selectedUnitId && allowedSet.has(selectedUnitId)) return [selectedUnitId];
    return authorizedCalendarUnits[0]?.id ? [authorizedCalendarUnits[0].id] : [];
  }, [selectedCalUnitIds, authorizedCalendarUnits, selectedUnitId]);

  const toggleCalendarTargetUnit = (uId) => {
    setCalFormError("");
    setCalConflictPrompt(null);
    setSelectedCalUnitIds((prev) => {
      const base = prev.length > 0 ? prev : effectiveSelectedCalUnitIds;
      return base.includes(uId) ? base.filter((id) => id !== uId) : [...base, uId];
    });
  };

  const liveCalPreview = useMemo(() => {
    const dow = calDate ? new Date(`${calDate}T12:00:00Z`).getUTCDay() : 0;
    return resolveCalendarDayVisual({
      isoDate: calDate || `${selectedYearMonth}-01`,
      dow: Number.isNaN(dow) ? 0 : dow,
      marketDay: {
        calendarDate: calDate,
        dayType: calType,
        openingMode: calMode,
        description: calDesc || calendarDayLabel(calType),
        requiresLunchScale: Boolean(calLunch && calMode !== "CLOSED"),
        headerColor: calColor,
      },
    });
  }, [calDate, calType, calMode, calDesc, calLunch, calColor, selectedYearMonth]);

  // ───────────────────────────────────────────────────────────────────────────
  // 2. ESTADO DAS REGRAS DE ESCALA (FORMULÁRIO ÚNICO + VIGÊNCIAS)
  // ───────────────────────────────────────────────────────────────────────────
  const [editingRuleId, setEditingRuleId] = useState(null);
  const [ruleCode, setRuleCode] = useState("");
  const [ruleName, setRuleName] = useState("");
  const [ruleWorkDays, setRuleWorkDays] = useState(5);
  const [ruleRestDays, setRuleRestDays] = useState(2);
  const [ruleMaxConsec, setRuleMaxConsec] = useState(5);
  const [ruleAllowedDows, setRuleAllowedDows] = useState([0, 6]);
  const [ruleFixedDows, setRuleFixedDows] = useState([0, 6]);
  const [ruleSundayLunch, setRuleSundayLunch] = useState(false);
  const [ruleClosedCountsRest, setRuleClosedCountsRest] = useState(true);
  const [ruleFormErrors, setRuleFormErrors] = useState([]);

  // Alteração de regra por colaborador e vigência (individual ou em massa por loja e setor)
  const [ovEmpId, setOvEmpId] = useState(db.employees[0]?.id || "");
  const [ovRuleId, setOvRuleId] = useState(db.scheduleRules[0]?.id || "RULE_5X2");
  const [ovFromDate, setOvFromDate] = useState(`${selectedYearMonth}-01`);
  const [ovToDate, setOvToDate] = useState("");
  const [ovBulkMode, setOvBulkMode] = useState(false);
  const [ovBulkUnitIds, setOvBulkUnitIds] = useState(() =>
    selectedUnitId ? [selectedUnitId] : []
  );
  const [ovBulkSectorId, setOvBulkSectorId] = useState("");

  const sortedActiveSectors = useMemo(
    () => sortSectorsPtBr((db.sectors || []).filter((s) => s.active !== false)),
    [db.sectors]
  );

  const authorizedBulkUnitIds = useMemo(() => {
    const allowedSet = new Set(authorizedCalendarUnits.map((u) => u.id));
    return ovBulkUnitIds.filter((id) => allowedSet.has(id));
  }, [ovBulkUnitIds, authorizedCalendarUnits]);

  const toggleOvBulkUnit = (uId) => {
    setOvBulkUnitIds((prev) =>
      prev.includes(uId) ? prev.filter((id) => id !== uId) : [...prev, uId]
    );
  };

  const bulkRulePreview = useMemo(() => {
    if (!ovBulkMode) {
      return { eligible: [], blocked: [], affectedUnitIds: [], totalMatched: 0, overlappingCount: 0 };
    }
    return planBulkSectorRuleAssignment({
      employees: db.employees || [],
      allocations: db.allocations || [],
      workPositions: db.workPositions || [],
      ruleAssignments: db.ruleAssignments || [],
      monthlySchedules: db.monthlySchedules || [],
      unitIds: authorizedBulkUnitIds,
      sectorId: ovBulkSectorId,
      effectiveFrom: ovFromDate,
      effectiveTo: ovToDate || null,
      allowOverlapReplace: true,
    });
  }, [
    ovBulkMode,
    db.employees,
    db.allocations,
    db.workPositions,
    db.ruleAssignments,
    db.monthlySchedules,
    authorizedBulkUnitIds,
    ovBulkSectorId,
    ovFromDate,
    ovToDate,
  ]);

  // ───────────────────────────────────────────────────────────────────────────
  // 3. ESTADO DE JORNADAS CONTRATUAIS (7 COLUNAS + ORDENAÇÃO)
  // ───────────────────────────────────────────────────────────────────────────
  const [editingShiftId, setEditingShiftId] = useState(null);
  const [shiftCode, setShiftCode] = useState("");
  const [shiftName, setShiftName] = useState("");
  const [shiftPeriod, setShiftPeriod] = useState("MANHÃ");
  const [entryTime, setEntryTime] = useState("07:00");
  const [breakStart, setBreakStart] = useState("11:30");
  const [breakEnd, setBreakEnd] = useState("13:00");
  const [exitBaseTime, setExitBaseTime] = useState("15:50");
  const [extensionWorkload, setExtensionWorkload] = useState("01:40");
  const [effectiveExitTime, setEffectiveExitTime] = useState("17:30");
  const [shiftSort, setShiftSort] = useState({ key: "shiftPeriod", direction: "asc" });

  // C.H. Base calculada reativamente: (Saída base - Entrada) - (Fim do intervalo - Início do intervalo)
  const computedBase = useMemo(
    () => computeBaseWorkload(entryTime, breakStart, breakEnd, exitBaseTime),
    [entryTime, breakStart, breakEnd, exitBaseTime]
  );
  const baseWorkload = computedBase.formatted;

  const liveShiftMetrics = useMemo(
    () =>
      calculateShiftMetrics({
        entryTime,
        breakStart,
        breakEnd,
        exitBaseTime,
        baseWorkload,
        extensionWorkload,
        effectiveExitTime,
        contractDailyWorkload: baseWorkload,
      }),
    [entryTime, breakStart, breakEnd, exitBaseTime, baseWorkload, extensionWorkload, effectiveExitTime]
  );

  const unitCalendarDays = useMemo(
    () =>
      (db.marketCalendarDays || []).filter(
        (c) => !selectedUnitId || c.unitId === selectedUnitId
      ),
    [db.marketCalendarDays, selectedUnitId]
  );

  const sortedWorkShifts = useMemo(() => {
    const colMeta = SHIFT_COLUMNS.find((c) => c.key === shiftSort.key);
    const dir = shiftSort.direction === "desc" ? -1 : 1;
    return [...(db.workShifts || [])].sort((a, b) => {
      if (!colMeta) return 0;
      if (colMeta.kind === "text") {
        const va = String(a[colMeta.key] || "");
        const vb = String(b[colMeta.key] || "");
        return dir * va.localeCompare(vb, "pt-BR", { sensitivity: "base" });
      }
      const getVal = (sh) => {
        if (colMeta.key === "baseWorkload") {
          return sh.baseWorkload
            ? parseTimeToMinutes(sh.baseWorkload)
            : computeBaseWorkload(sh.entryTime, sh.breakStart, sh.breakEnd, sh.exitBaseTime).minutes;
        }
        if (colMeta.key === "totalEffective") {
          return calculateShiftMetrics(sh).derivedTotalEffectiveMinutes;
        }
        return parseTimeToMinutes(sh[colMeta.key] || "00:00");
      };
      return dir * (getVal(a) - getVal(b));
    });
  }, [db.workShifts, shiftSort]);

  const handleToggleShiftSort = (key) => {
    setShiftSort((prev) =>
      prev.key === key
        ? { key, direction: prev.direction === "asc" ? "desc" : "asc" }
        : { key, direction: "asc" }
    );
  };

  // Salvar Jornada Contratual (Criar ou Editar)
  const handleSaveShift = async (e) => {
    e.preventDefault();
    if (!canManageRulesShifts) return;
    const autoName =
      shiftName.trim() ||
      `${entryTime} às ${exitBaseTime} (c/ ${extensionWorkload} compl. → ${effectiveExitTime})`;
    const autoCode =
      shiftCode.trim().toUpperCase() ||
      `${shiftPeriod}_${entryTime.replace(":", "")}_${effectiveExitTime.replace(":", "")}`;

    try {
      await onMutateDb({
        permission: "MANAGE_RULES_SHIFTS",
        module: "MOTOR_DE_REGRAS",
        action: editingShiftId ? "EDITAR_JORNADA_HORARIO" : "CRIAR_JORNADA_HORARIO",
        entityType: "WORK_SHIFT",
        entityId: editingShiftId || autoCode,
        summary: `${editingShiftId ? "Atualizada" : "Criada"} jornada contratual "${autoName}" [${shiftPeriod}] (C.H. Base: ${baseWorkload}, Compl.: ${extensionWorkload}, Saída Real: ${effectiveExitTime}).`,
        updater: (draft) => {
          if (editingShiftId) {
            const idx = draft.workShifts.findIndex((s) => s.id === editingShiftId);
            if (idx >= 0) {
              draft.workShifts[idx] = {
                ...draft.workShifts[idx],
                code: autoCode,
                name: autoName,
                shiftPeriod,
                entryTime,
                breakStart,
                breakEnd,
                exitBaseTime,
                baseWorkload,
                extensionWorkload,
                effectiveExitTime,
                contractDailyWorkload: baseWorkload,
              };
            }
          } else {
            draft.workShifts.push({
              id: `SH_${autoCode}_${Date.now()}`,
              code: autoCode,
              name: autoName,
              shiftPeriod,
              entryTime,
              breakStart,
              breakEnd,
              exitBaseTime,
              baseWorkload,
              extensionWorkload,
              effectiveExitTime,
              contractDailyWorkload: baseWorkload,
              weeklyHours: 44,
              active: true,
            });
          }
        },
      });

      setEditingShiftId(null);
      setShiftCode("");
      setShiftName("");
    } catch (err) {
      onNotify?.(err?.message || "Erro ao salvar jornada.", "err");
    }
  };

  const loadShiftIntoForm = (sh, asDuplicate = false) => {
    setEditingShiftId(asDuplicate ? null : sh.id);
    setShiftCode(asDuplicate ? `${sh.code}_COPIA` : sh.code);
    setShiftName(asDuplicate ? `${sh.name} (Cópia)` : sh.name);
    setShiftPeriod(sh.shiftPeriod || "MANHÃ");
    setEntryTime(sh.entryTime || "07:00");
    setBreakStart(sh.breakStart || "11:30");
    setBreakEnd(sh.breakEnd || "13:00");
    setExitBaseTime(sh.exitBaseTime || "15:50");
    setExtensionWorkload(sh.extensionWorkload || "01:40");
    setEffectiveExitTime(sh.effectiveExitTime || "17:30");
  };

  const handleToggleDeactivateShift = async (sh) => {
    if (!canManageRulesShifts || !sh) return;
    try {
      await onMutateDb({
        permission: "MANAGE_RULES_SHIFTS",
        module: "MOTOR_DE_REGRAS",
        action: sh.active === false ? "REATIVAR_JORNADA" : "DESATIVAR_JORNADA",
        entityType: "WORK_SHIFT",
        entityId: sh.id,
        summary: `Jornada "${sh.name}" ${sh.active === false ? "reativada" : "desativada (preservando histórico)"}.`,
        updater: (draft) => {
          const target = draft.workShifts.find((x) => x.id === sh.id);
          if (target) target.active = target.active === false ? true : false;
        },
      });
    } catch (err) {
      onNotify?.(err?.message || "Erro ao alterar status da jornada.", "err");
    }
  };

  const handleDeleteShift = async (sh) => {
    if (!canManageRulesShifts || !sh || (db.workShifts || []).length <= 1) return;
    try {
      await onMutateDb({
        permission: "MANAGE_RULES_SHIFTS",
        module: "MOTOR_DE_REGRAS",
        action: "EXCLUIR_JORNADA_HORARIO",
        entityType: "WORK_SHIFT",
        entityId: sh.id,
        summary: `Excluída jornada contratual "${sh.name}" [${sh.shiftPeriod}].`,
        updater: (draft) => {
          draft.workShifts = (draft.workShifts || []).filter((x) => x.id !== sh.id);
          const fallbackShiftId = draft.workShifts[0]?.id || null;
          if (fallbackShiftId) {
            (draft.workPositions || []).forEach((p) => {
              if (p.defaultShiftId === sh.id) p.defaultShiftId = fallbackShiftId;
            });
            (draft.allocations || []).forEach((a) => {
              if (a.workShiftId === sh.id) a.workShiftId = fallbackShiftId;
            });
          }
        },
      });
      if (editingShiftId === sh.id) {
        setEditingShiftId(null);
        setShiftCode("");
        setShiftName("");
      }
    } catch (err) {
      onNotify?.(err?.message || "Erro ao excluir jornada.", "err");
    }
  };

  const handleDeleteRule = async (r) => {
    if (!canManageRulesShifts || !r || (db.scheduleRules || []).length <= 1) return;
    try {
      await onMutateDb({
        permission: "MANAGE_RULES_SHIFTS",
        module: "MOTOR_DE_REGRAS",
        action: "EXCLUIR_REGRA_ESCALA",
        entityType: "SCHEDULE_RULE",
        entityId: r.id,
        summary: `Excluída regra de escala "${r.code} — ${r.name}".`,
        updater: (draft) => {
          draft.scheduleRules = (draft.scheduleRules || []).filter((x) => x.id !== r.id);
          draft.ruleAssignments = (draft.ruleAssignments || []).filter((ra) => ra.ruleId !== r.id);
          const fallbackRuleId = draft.scheduleRules[0]?.id || null;
          if (fallbackRuleId) {
            (draft.workPositions || []).forEach((p) => {
              if (p.defaultRuleId === r.id) p.defaultRuleId = fallbackRuleId;
            });
            (draft.allocations || []).forEach((a) => {
              if (a.scheduleRuleId === r.id) a.scheduleRuleId = fallbackRuleId;
            });
          }
        },
      });
      if (editingRuleId === r.id) {
        resetRuleForm();
      }
    } catch (err) {
      onNotify?.(err?.message || "Erro ao excluir regra de escala.", "err");
    }
  };

  const handleDeleteRuleAssignment = async (ra) => {
    if (!ra || !canAssignRules) return;
    const emp = db.employees.find((x) => x.id === ra.employeeId);
    const assignUnitId = ra.unitId || emp?.homeUnitId || selectedUnitId;
    try {
      await onMutateDb({
        permission: "ASSIGN_EMPLOYEE_RULES",
        module: "COLABORADORES",
        action: "EXCLUIR_VIGENCIA_REGRA",
        entityType: "RULE_ASSIGNMENT",
        entityId: ra.id,
        unitId: assignUnitId,
        summary: `Excluída vigência temporal de regra de escala de ${emp?.fullName || ra.employeeId} (${ra.effectiveFrom}).`,
        updater: (draft) => {
          draft.ruleAssignments = (draft.ruleAssignments || []).filter((x) => x.id !== ra.id);
        },
      });
    } catch (err) {
      onNotify?.(err?.message || "Erro ao excluir vigência de regra.", "err");
    }
  };

  // Salvar dia no Calendário Operacional (uma ou múltiplas unidades atomicamente)
  const executeCalendarSave = async (conflictMode = "PROMPT") => {
    if (!canManageCalendar || !calDate) return;
    setCalFormError("");

    const targetUnits = editingCalId
      ? [selectedUnitId]
      : effectiveSelectedCalUnitIds;

    if (
      new Date(calDate + "T12:00:00Z").getUTCDay() === 0 &&
      calMode !== "CLOSED" &&
      db.units.some(
        (u) =>
          targetUnits.includes(u.id) &&
          !isMainStore(u) &&
          (/^LOJA_0[23]$/.test(u.id) || /^(?:LOJA|LJ)[ _-]*0?[23](?:\s|$)/i.test(u.name || u.code || ""))
      )
    ) {
      setCalFormError("Aos domingos, apenas a Loja 01 abre. As demais lojas permanecem fechadas.");
      return;
    }
    if (db.marketCalendarDays.some(c=>c.specialSunday && c.calendarDate===calDate && targetUnits.includes(c.unitId))) {
      setCalFormError("Esta data tem abertura programada. Use a seção Domingo especial.");
      return;
    }
    const plan = planMultiUnitCalendarSave({
      db,
      profile: currentUser,
      permissions: effectivePerms,
      targetUnitIds: targetUnits,
      calendarDate: calDate,
      editingCalId,
      conflictMode,
    });

    if (plan.needsConflictDecision) {
      setCalConflictPrompt({
        conflictUnits: plan.conflictUnits,
        allTargetUnits: targetUnits,
      });
      return;
    }

    if (!plan.ok) {
      const msg = plan.errors[0]?.message || "Alteração no calendário bloqueada.";
      setCalFormError(msg);
      onNotify?.(msg, "err");
      return;
    }

    setCalConflictPrompt(null);
    const yearMonthAffected = calDate.slice(0, 7);
    const colorMeta = CALENDAR_COLOR_BY_KEY[normalizeCalendarColorKey(calColor)] || CALENDAR_COLOR_BY_KEY.AUTO;
    const targetNames = plan.unitsToWrite.map(
      (uId) => unitsById[uId]?.name || unitsById[uId]?.code || uId
    );
    const skippedNames = plan.skippedUnits.map((u) => u.unitName);
    const downgradeNote =
      plan.validatedDowngradeUnits.length > 0
        ? ` Escala VALIDADA rebaixada para RASCUNHO em: ${plan.validatedDowngradeUnits.map((u) => u.unitName).join(", ")}.`
        : "";

    try {
      await onMutateDb({
        permission: "MANAGE_MARKET_CALENDAR",
        module: "CALENDARIO_MERCADO",
        action: editingCalId
          ? "EDITAR_DIA_CALENDARIO"
          : plan.unitsToWrite.length > 1
            ? "CONFIGURAR_DIA_CALENDARIO_MULTIUNIDADE"
            : "CONFIGURAR_DIA_ABERTURA",
        entityType: "MARKET_CALENDAR_DAY",
        entityId:
          plan.unitsToWrite.length === 1
            ? editingCalId || `MC_${plan.unitsToWrite[0]}_${calDate}`
            : `MULTI_${calDate}_${plan.unitsToWrite.join("_")}`,
        unitId: plan.unitsToWrite[0],
        unitIds: plan.unitsToWrite,
        afterState: {
          calendarDate: calDate,
          dayType: calType,
          openingMode: calMode,
          headerColor: normalizeCalendarColorKey(calColor),
          unitsWritten: plan.unitsToWrite,
          unitsSkipped: plan.skippedUnits.map((u) => u.unitId),
          conflictMode,
        },
        summary: `Calendário ${calDate} (${calendarDayLabel(calType)} · ${ABERTURA_MERCADO_META[calMode]?.label} · Cor: ${colorMeta.shortLabel}) salvo em ${targetNames.join(", ")}${skippedNames.length > 0 ? ` (preservado existente em: ${skippedNames.join(", ")})` : ""}.${downgradeNote}`,
        updater: (draft) => {
          // Revalida contra o estado mais recente no momento da persistência
          const freshPlan = planMultiUnitCalendarSave({
            db: draft,
            profile: currentUser,
            permissions: effectivePerms,
            targetUnitIds: plan.unitsToWrite,
            calendarDate: calDate,
            editingCalId,
            conflictMode: "OVERWRITE",
          });
          if (!freshPlan.ok) {
            throw new Error(
              freshPlan.errors[0]?.message ||
                "Estado alterado concorrentemente: gravação no calendário bloqueada."
            );
          }
          applyMultiUnitCalendarSaveToDraft({
            draft,
            plan: freshPlan,
            calendarDate: calDate,
            dayType: calType,
            openingMode: calMode,
            description: calDesc,
            halfDayClosingTime: calHalfTime,
            requiresLunchScale: calLunch,
            headerColor: calColor,
            editingCalId,
          });
        },
      });
      setEditingCalId(null);
      setCalDesc("");
      setCalColor("AUTO");
      setCalFormError("");
      setCalConflictPrompt(null);
    } catch (err) {
      const msg = err?.message || `Erro ao salvar data do calendário (${yearMonthAffected}).`;
      setCalFormError(msg);
      onNotify?.(msg, "err");
    }
  };

  const handleSaveCalendarDay = async (e) => {
    e.preventDefault();
    await executeCalendarSave("PROMPT");
  };

  const handleRemoveCalendarDay = async (id) => {
    if (!canManageCalendar || !id) return;
    const targetDay = (db.marketCalendarDays || []).find((c) => c.id === id);
    if (targetDay?.calendarDate) {
      const calVal = validateCalendarMutation({
        unitId: targetDay.unitId || selectedUnitId,
        calendarDate: targetDay.calendarDate,
        monthlySchedules: db.monthlySchedules || [],
      });
      if (!calVal.ok) {
        onNotify?.(calVal.errors[0]?.message || "Remoção no calendário bloqueada.", "err");
        return;
      }
    }
    try {
      await onMutateDb({
        permission: "MANAGE_MARKET_CALENDAR",
        module: "CALENDARIO_MERCADO",
        action: "REMOVER_DIA_CALENDARIO",
        entityType: "MARKET_CALENDAR_DAY",
        entityId: id,
        unitId: selectedUnitId,
        summary: `Removida configuração especial de calendário ${id} (${selectedUnitId}).`,
        updater: (draft) => {
          draft.marketCalendarDays = draft.marketCalendarDays.filter((c) => c.id !== id);
        },
      });
    } catch (err) {
      onNotify?.(err?.message || "Erro ao remover data do calendário.", "err");
    }
  };

  const resetRuleForm = () => {
    setEditingRuleId(null);
    setRuleCode("");
    setRuleName("");
    setRuleWorkDays(5);
    setRuleRestDays(2);
    setRuleMaxConsec(5);
    setRuleAllowedDows([0, 6]);
    setRuleFixedDows([0, 6]);
    setRuleSundayLunch(false);
    setRuleClosedCountsRest(true);
    setRuleFormErrors([]);
  };

  const toggleAllowedDow = (dowNum) => {
    setRuleFormErrors([]);
    setRuleAllowedDows((prev) => {
      if (prev.includes(dowNum)) {
        setRuleFixedDows((fPrev) => fPrev.filter((d) => d !== dowNum));
        return prev.filter((d) => d !== dowNum);
      }
      return [...prev, dowNum];
    });
  };

  const toggleFixedDow = (dowNum) => {
    setRuleFormErrors([]);
    if (!ruleAllowedDows.includes(dowNum)) return;
    setRuleFixedDows((prev) =>
      prev.includes(dowNum) ? prev.filter((d) => d !== dowNum) : [...prev, dowNum]
    );
  };

  // Criar ou Editar Regra de Escala (formulário único)
  const handleSaveRule = async (e) => {
    e.preventDefault();
    const cleanCode = ruleCode.trim().toUpperCase().replace(/\s+/g, " ");
    const cleanName = ruleName.trim();
    const workDays = Number(ruleWorkDays);
    const restDays = Number(ruleRestDays);
    const maxConsec = Number(ruleMaxConsec);

    const validation = validateScheduleRuleConfig({
      workDaysInCycle: workDays,
      restDaysInCycle: restDays,
      maxConsecutiveWorkDays: maxConsec,
      allowedRestDows: ruleAllowedDows,
      fixedRestDows: ruleFixedDows,
    });

    const errors = [...validation.errors];
    if (!cleanCode) errors.unshift("Informe o código da regra.");
    if (!cleanName) errors.unshift("Informe o nome da regra.");

    const duplicateCode = (db.scheduleRules || []).some(
      (r) =>
        r.id !== editingRuleId &&
        String(r.code || "").trim().toUpperCase().replace(/\s+/g, " ") === cleanCode
    );
    if (duplicateCode) {
      errors.push(`Já existe uma regra cadastrada com o código "${cleanCode}".`);
    }

    if (errors.length > 0) {
      setRuleFormErrors(errors);
      return;
    }
    setRuleFormErrors([]);

    const derivedType = deriveRuleType({
      workDaysInCycle: workDays,
      restDaysInCycle: restDays,
      allowedRestDows: ruleAllowedDows,
      fixedRestDows: ruleFixedDows,
    });

    const isFullyFixedWeek =
      ruleFixedDows.length > 0 &&
      ruleFixedDows.length === restDays &&
      ruleAllowedDows.length === ruleFixedDows.length;

    if (!canManageRulesShifts) return;
    try {
      await onMutateDb({
        permission: "MANAGE_RULES_SHIFTS",
        module: "MOTOR_DE_REGRAS",
        action: editingRuleId ? "EDITAR_REGRA_ESCALA" : "CRIAR_REGRA_ESCALA",
        entityType: "SCHEDULE_RULE",
        entityId: editingRuleId || cleanCode,
        summary: `${editingRuleId ? "Atualizada" : "Criada"} regra de escala "${cleanCode} — ${cleanName}" (${workDays}x${restDays}).`,
        updater: (draft) => {
          const payload = {
            code: cleanCode,
            name: cleanName,
            description: `Ciclo ${workDays}x${restDays} — máx. ${maxConsec} dias consecutivos`,
            ruleType: derivedType,
            workDaysInCycle: workDays,
            restDaysInCycle: restDays,
            allowedRestDows: [...ruleAllowedDows],
            fixedRestDows: [...ruleFixedDows],
            fixedWeekdays: isFullyFixedWeek,
            maxConsecutiveWorkDays: maxConsec,
            requiresSundayLunchSlot: Boolean(ruleSundayLunch),
            closedMarketCountsAsRest: Boolean(ruleClosedCountsRest),
            effectiveFrom: "2026-01-01",
          };

          if (editingRuleId) {
            const idx = draft.scheduleRules.findIndex((r) => r.id === editingRuleId);
            if (idx >= 0) {
              draft.scheduleRules[idx] = {
                ...draft.scheduleRules[idx],
                ...payload,
              };
            }
          } else {
            draft.scheduleRules.push({
              id: `RULE_${cleanCode.replace(/\W+/g, "_")}_${Date.now()}`,
              ...payload,
            });
          }
        },
      });
      resetRuleForm();
    } catch (err) {
      onNotify?.(err?.message || "Erro ao salvar regra de escala.", "err");
    }
  };

  const loadRuleIntoForm = (r, asDuplicate = false) => {
    const norm = normalizeScheduleRule(r);
    setEditingRuleId(asDuplicate ? null : r.id);
    setRuleCode(asDuplicate ? `${r.code}_COPIA` : r.code);
    setRuleName(asDuplicate ? `${r.name} (Cópia)` : r.name);
    setRuleWorkDays(norm?.workDaysInCycle || 5);
    setRuleRestDays(norm?.restDaysInCycle || 2);
    setRuleMaxConsec(norm?.maxConsecutiveWorkDays || 5);
    setRuleAllowedDows(norm?.allowedRestDows || []);
    setRuleFixedDows(norm?.fixedRestDows || []);
    setRuleSundayLunch(r.requiresSundayLunchSlot !== false);
    setRuleClosedCountsRest(r.closedMarketCountsAsRest !== false);
    setRuleFormErrors([]);
  };

  // Atribuir alteração de regra com data de vigência (individual ou em massa por loja e setor)
  const handleAddRuleAssignment = async (e) => {
    e.preventDefault();
    if (!canAssignRules || !ovRuleId || !ovFromDate) return;
    const rule = db.scheduleRules.find((r) => r.id === ovRuleId);

    if (ovBulkMode) {
      if (authorizedBulkUnitIds.length === 0) {
        onNotify?.("Selecione ao menos uma loja participante.", "err");
        return;
      }
      if (!ovBulkSectorId) {
        onNotify?.("Selecione o setor alvo para a alteração em massa.", "err");
        return;
      }
      if (ovToDate && ovToDate < ovFromDate) {
        onNotify?.("A data final de vigência não pode ser anterior à data inicial.", "err");
        return;
      }
      if (bulkRulePreview.eligible.length === 0) {
        const msg =
          bulkRulePreview.blocked.length > 0
            ? `Nenhum colaborador elegível: ${bulkRulePreview.blocked[0].reason}`
            : "Nenhum colaborador ativo encontrado no setor e loja(s) selecionados na data informada.";
        onNotify?.(msg, "err");
        return;
      }

      const stamp = nowTimestamp();
      const eligibleCount = bulkRulePreview.eligible.length;
      const adjustedCount = bulkRulePreview.overlappingCount || 0;
      const sectorObj = (db.sectors || []).find((s) => s.id === ovBulkSectorId);
      const sectorLabel = sectorObj?.name || ovBulkSectorId;
      const affectedUnitIds = bulkRulePreview.affectedUnitIds;
      const unitNames = affectedUnitIds
        .map((id) => unitsById[id]?.name || unitsById[id]?.code || id)
        .join(", ");
      const skippedCount = bulkRulePreview.blocked.length;

      try {
        await onMutateDb({
          permission: "ASSIGN_EMPLOYEE_RULES",
          module: "COLABORADORES",
          action: "VIGENCIA_REGRA_LOTE_SETOR",
          entityType: "RULE_ASSIGNMENT",
          entityId: `BULK_${ovBulkSectorId}_${ovFromDate}_${stamp}`,
          unitId: affectedUnitIds[0],
          unitIds: affectedUnitIds,
          summary: `Vigência em massa da regra ${rule?.code} aplicada a ${eligibleCount} colaborador(es) do setor ${sectorLabel} (${unitNames}) a partir de ${ovFromDate}${ovToDate ? ` até ${ovToDate}` : ""}${adjustedCount > 0 ? ` (${adjustedCount} vigência(s) anterior(es) ajustada(s))` : ""}${skippedCount > 0 ? ` (${skippedCount} ignorado(s) por bloqueio)` : ""}.`,
          updater: (draft) => {
            const { ruleAssignments: nextAssignments } = applyRuleAssignmentsWithSplit(
              draft.ruleAssignments || [],
              bulkRulePreview.eligible,
              {
                ruleId: ovRuleId,
                effectiveFrom: ovFromDate,
                effectiveTo: ovToDate || null,
                stamp,
              }
            );
            draft.ruleAssignments = nextAssignments;
          },
        });
        onNotify?.(
          `Regra ${rule?.code || ""} aplicada a ${eligibleCount} colaborador(es) do setor ${sectorLabel}${adjustedCount > 0 ? ` (${adjustedCount} vigência(s) anterior(es) ajustada(s) automaticamente)` : ""}${skippedCount > 0 ? ` · ${skippedCount} ignorado(s) por escala publicada/bloqueio` : ""}.`,
          "ok"
        );
      } catch (err) {
        onNotify?.(err?.message || "Erro ao aplicar vigência em massa.", "err");
      }
      return;
    }

    if (!ovEmpId) return;
    const emp = db.employees.find((x) => x.id === ovEmpId);
    const assignUnitId = emp?.homeUnitId || selectedUnitId;

    const raVal = validateRuleAssignmentMutation({
      employee: emp,
      unitId: assignUnitId,
      effectiveFrom: ovFromDate,
      effectiveTo: ovToDate || null,
      existingAssignments: db.ruleAssignments || [],
      allocations: db.allocations || [],
      monthlySchedules: db.monthlySchedules || [],
    });
    if (!raVal.ok) {
      onNotify?.(raVal.errors[0]?.message || "Vigência de regra bloqueada.", "err");
      return;
    }

    const newAssign = {
      id: `RA_${ovEmpId}_${nowTimestamp()}`,
      employeeId: ovEmpId,
      unitId: assignUnitId,
      ruleId: ovRuleId,
      effectiveFrom: ovFromDate,
      effectiveTo: ovToDate || null,
    };

    try {
      await onMutateDb({
        permission: "ASSIGN_EMPLOYEE_RULES",
        module: "COLABORADORES",
        action: "VIGENCIA_REGRA_COLABORADOR",
        entityType: "RULE_ASSIGNMENT",
        entityId: newAssign.id,
        unitId: assignUnitId,
        summary: `Definida vigência da regra ${rule?.code} para ${emp?.fullName} a partir de ${ovFromDate}${ovToDate ? ` até ${ovToDate}` : ""}.`,
        updater: (draft) => {
          draft.ruleAssignments = draft.ruleAssignments || [];
          draft.ruleAssignments.push(newAssign);
        },
      });
    } catch (err) {
      onNotify?.(err?.message || "Erro ao aplicar vigência de regra.", "err");
    }
  };

  const formatDowsList = (dows) =>
    dows && dows.length > 0
      ? dows.map((d) => DIAS_SEMANA_CURTO[d]).join(" / ")
      : "—";

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button
          type="button"
          onClick={() => setSubTab("rules")}
          style={subTab === "rules" ? ui.subTabActive : ui.subTab}
        >
          Regras de escala
        </button>
        <button
          type="button"
          onClick={() => setSubTab("shifts")}
          style={subTab === "shifts" ? ui.subTabActive : ui.subTab}
        >
          Jornadas contratuais
        </button>
        <button
          type="button"
          onClick={() => setSubTab("calendar")}
          style={subTab === "calendar" ? ui.subTabActive : ui.subTab}
        >
          Calendário operacional — {selectedUnitLabel} ({unitCalendarDays.length})
        </button>
      </div>

      {subTab === "calendar" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          {canManageCalendar && authorizedCalendarUnits.some(u=>u.id===selectedUnitId) &&
            <SundayCalendar key={selectedUnitId+selectedYearMonth} db={db} unit={selectedUnitId}
              initialMonth={selectedYearMonth} profile={currentUser} permissions={effectivePerms} onMutateDb={onMutateDb}/>}
          {canManageCalendar && (
          <div style={ui.card}>
            <div style={ui.cardTitle}>
              {editingCalId
                ? `Editar data do calendário operacional (${selectedUnitLabel})`
                : `Calendário operacional — ${selectedUnitLabel}`}
            </div>
            <div style={{ fontSize: 12, color: "#64748b", marginBottom: 12 }}>
              Define o funcionamento da unidade <strong>{selectedUnitLabel}</strong> em feriados e datas especiais.
            </div>

            <form
              onSubmit={handleSaveCalendarDay}
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))",
                gap: 12,
                alignItems: "end",
              }}
            >
              <div style={{ minWidth: 0 }}>
                <label style={ui.label}>Data</label>
                <input
                  type="date"
                  required
                  value={calDate}
                  onChange={(e) => setCalDate(e.target.value)}
                  style={ui.input}
                />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={ui.label}>Classificação do dia</label>
                <select
                  value={calType}
                  onChange={(e) => {
                    const nextType = e.target.value;
                    setCalType(nextType);
                    setCalConflictPrompt(null);
                    if (!editingCalId) {
                      setCalLunch(!["CRITICAL_OFFER", "PAYDAY"].includes(nextType));
                    }
                  }}
                  style={ui.select}
                >
                  <option value="HOLIDAY">Feriado Nacional / Local</option>
                  <option value="OPTIONAL_HOLIDAY">Ponto Facultativo</option>
                  <option value="SUNDAY">Domingo (registro de calendário)</option>
                  <option value="CRITICAL_OFFER">Dia de Oferta / Promoção</option>
                  <option value="PAYDAY">Dia de Pagamento Salarial</option>
                </select>
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={ui.label}>Regime de abertura</label>
                <select
                  value={calMode}
                  onChange={(e) => setCalMode(e.target.value)}
                  style={ui.select}
                >
                  <option value="FULL_DAY">Dia Inteiro (Normal)</option>
                  <option value="HALF_DAY">Meio Dia (Meio Expediente)</option>
                  <option value="CLOSED">Fechado (Não Abre)</option>
                </select>
              </div>
              {calMode === "HALF_DAY" && (
                <div style={{ minWidth: 0 }}>
                  <label style={ui.label}>Fechamento meio dia</label>
                  <input
                    type="time"
                    value={calHalfTime}
                    onChange={(e) => setCalHalfTime(e.target.value)}
                    style={ui.input}
                  />
                </div>
              )}
              <div style={{ minWidth: 0 }}>
                <label style={ui.label}>Descrição</label>
                <input
                  type="text"
                  placeholder="Ex: Finados / Natal / Aniversário da Cidade"
                  value={calDesc}
                  onChange={(e) => setCalDesc(e.target.value)}
                  style={ui.input}
                />
              </div>

              {/* SELETOR DE CORES PADRONIZADAS (ESTRITAMENTE VISUAL) + PRÉ-VISUALIZAÇÃO */}
              <div
                style={{
                  gridColumn: "1 / -1",
                  padding: "10px 12px",
                  borderRadius: 8,
                  background: "#F8FAFC",
                  border: "1px solid #E2E8F0",
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 12,
                }}
              >
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <label style={{ ...ui.label, marginBottom: 0 }}>
                    Cor visual do cabeçalho (não altera regras operacionais)
                  </label>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                    {CALENDAR_COLOR_OPTIONS.map((opt) => {
                      const active = calColor === opt.key;
                      return (
                        <button
                          key={opt.key}
                          type="button"
                          onClick={() => setCalColor(opt.key)}
                          aria-pressed={active}
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 6,
                            padding: "5px 10px",
                            borderRadius: 999,
                            fontSize: 12,
                            fontWeight: active ? 700 : 600,
                            cursor: "pointer",
                            background: active ? "#EFF6FF" : "#FFFFFF",
                            color: "#0F172A",
                            border: active ? "2px solid #2B5690" : "1px solid #CBD5E1",
                          }}
                        >
                          <span
                            aria-hidden="true"
                            style={{
                              width: 12,
                              height: 12,
                              borderRadius: "50%",
                              background:
                                opt.key === "AUTO"
                                  ? "conic-gradient(#2B5690 0 120deg, #E9403C 120deg 240deg, #FDE68A 240deg 360deg)"
                                  : opt.swatchHex,
                              border: `1px solid ${opt.borderHex}`,
                              display: "inline-block",
                            }}
                          />
                          <span>{opt.shortLabel}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <span style={{ fontSize: 11.5, color: "#64748B", fontWeight: 600 }}>Prévia:</span>
                  <div
                    title="Pré-visualização na grade mensal"
                    style={{
                      minWidth: 44,
                      padding: "4px 8px",
                      borderRadius: 6,
                      textAlign: "center",
                      background: liveCalPreview.gridBgHex,
                      color: liveCalPreview.gridTextHex,
                      border: `1.5px solid ${liveCalPreview.borderHex}`,
                      fontSize: 10.5,
                      fontWeight: 800,
                      lineHeight: 1.15,
                    }}
                  >
                    <div>{calDate ? calDate.slice(8, 10) : "15"}</div>
                    {liveCalPreview.headerSubTag && (
                      <div style={{ fontSize: 8.5 }}>{liveCalPreview.headerSubTag}</div>
                    )}
                  </div>
                  <div
                    title="Pré-visualização na impressão / PDF"
                    style={{
                      minWidth: 44,
                      padding: "4px 8px",
                      borderRadius: 6,
                      textAlign: "center",
                      background: liveCalPreview.headerBgHex,
                      color: liveCalPreview.headerTextHex,
                      border: `1.5px solid ${liveCalPreview.borderHex}`,
                      fontSize: 10.5,
                      fontWeight: 800,
                      lineHeight: 1.15,
                    }}
                  >
                    <div>PDF</div>
                    {liveCalPreview.headerSubTag && (
                      <div style={{ fontSize: 8.5 }}>{liveCalPreview.headerSubTag}</div>
                    )}
                  </div>
                </div>
              </div>

              {/* SELEÇÃO DE UNIDADES (CADASTRO SIMULTÂNEO MULTIUNIDADE) */}
              {!editingCalId && authorizedCalendarUnits.length > 0 && (
                <div
                  style={{
                    gridColumn: "1 / -1",
                    padding: "10px 12px",
                    borderRadius: 8,
                    background: "#FFFFFF",
                    border: "1px solid #CBD5E1",
                    display: "flex",
                    flexDirection: "column",
                    gap: 8,
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      flexWrap: "wrap",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                    }}
                  >
                    <span style={{ fontSize: 12, fontWeight: 700, color: "#0F172A" }}>
                      Aplicar evento nas unidades ({effectiveSelectedCalUnitIds.length} de{" "}
                      {authorizedCalendarUnits.length} selecionada(s)):
                    </span>
                    <div style={{ display: "flex", gap: 6 }}>
                      <button
                        type="button"
                        onClick={() => {
                          setCalFormError("");
                          setCalConflictPrompt(null);
                          setSelectedCalUnitIds(authorizedCalendarUnits.map((u) => u.id));
                        }}
                        style={ui.btnSmall}
                      >
                        Selecionar todas autorizadas
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setCalFormError("");
                          setCalConflictPrompt(null);
                          setSelectedCalUnitIds(selectedUnitId ? [selectedUnitId] : []);
                        }}
                        style={ui.btnSmall}
                      >
                        Somente unidade ativa
                      </button>
                    </div>
                  </div>

                  <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                    {authorizedCalendarUnits.map((u) => {
                      const checked = effectiveSelectedCalUnitIds.includes(u.id);
                      const existingOnDate = (db.marketCalendarDays || []).find(
                        (c) => c.unitId === u.id && c.calendarDate === calDate
                      );
                      const ms = (db.monthlySchedules || []).find(
                        (m) => m.unitId === u.id && m.yearMonth === (calDate || "").slice(0, 7)
                      );
                      const isPub = ms?.status === "PUBLISHED";
                      const isVal = ms?.status === "VALIDATED";

                      return (
                        <label
                          key={u.id}
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 6,
                            padding: "6px 10px",
                            borderRadius: 6,
                            fontSize: 12,
                            cursor: "pointer",
                            background: checked ? "#EFF6FF" : "#F8FAFC",
                            border: isPub
                              ? "1px solid #FCA5A5"
                              : checked
                                ? "1.5px solid #2B5690"
                                : "1px solid #CBD5E1",
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleCalendarTargetUnit(u.id)}
                          />
                          <span style={{ fontWeight: 700, color: "#0F172A" }}>
                            {u.name || u.code || u.id}
                          </span>
                          {existingOnDate && (
                            <span
                              style={{
                                fontSize: 10,
                                fontWeight: 700,
                                padding: "1px 6px",
                                borderRadius: 999,
                                background: "#FEF3C7",
                                color: "#92400E",
                              }}
                              title={`Já cadastrado: ${calendarDescription(existingOnDate)}`}
                            >
                              Já cadastrado
                            </span>
                          )}
                          {isPub && (
                            <span
                              style={{
                                fontSize: 10,
                                fontWeight: 700,
                                padding: "1px 6px",
                                borderRadius: 999,
                                background: "#FEE2E2",
                                color: "#991B1B",
                              }}
                            >
                              Publicada (bloqueada)
                            </span>
                          )}
                          {isVal && (
                            <span
                              style={{
                                fontSize: 10,
                                fontWeight: 700,
                                padding: "1px 6px",
                                borderRadius: 999,
                                background: "#E0F2FE",
                                color: "#075985",
                              }}
                            >
                              Validada → Rascunho
                            </span>
                          )}
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}

              {calFormError && (
                <div
                  role="alert"
                  style={{
                    gridColumn: "1 / -1",
                    padding: "8px 12px",
                    borderRadius: 6,
                    background: "#FEF2F2",
                    border: "1px solid #FECACA",
                    color: "#991B1B",
                    fontSize: 12,
                    fontWeight: 600,
                  }}
                >
                  {calFormError}
                </div>
              )}

              {calConflictPrompt && (
                <div
                  role="region"
                  aria-label="Decisão de conflito de calendário"
                  style={{
                    gridColumn: "1 / -1",
                    padding: "12px 14px",
                    borderRadius: 8,
                    background: "#FFFBEB",
                    border: "1.5px solid #D97706",
                    color: "#78350F",
                    display: "flex",
                    flexDirection: "column",
                    gap: 8,
                    fontSize: 12,
                  }}
                >
                  <div style={{ fontWeight: 800 }}>
                    Conflito detectado em {calDate.split("-").reverse().join("/")}: já existe evento cadastrado em{" "}
                    {calConflictPrompt.conflictUnits.map((c) => c.unitName).join(", ")}.
                  </div>
                  <div>
                    Escolha explicitamente como deseja prosseguir antes de gravar:
                  </div>
                  <div style={{ fontSize: 11.5, color: "#92400E" }}>
                    • <strong>Sobrescrever existentes</strong> modificará:{" "}
                    {calConflictPrompt.allTargetUnits
                      .map((id) => unitsById[id]?.name || unitsById[id]?.code || id)
                      .join(", ")}
                    <br />• <strong>Preservar existentes</strong> gravará somente em:{" "}
                    {(() => {
                      const cSet = new Set(calConflictPrompt.conflictUnits.map((c) => c.unitId));
                      const remaining = calConflictPrompt.allTargetUnits.filter((id) => !cSet.has(id));
                      return remaining.length > 0
                        ? remaining.map((id) => unitsById[id]?.name || unitsById[id]?.code || id).join(", ")
                        : "Nenhuma unidade adicional";
                    })()}
                  </div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 8, paddingTop: 2 }}>
                    <button
                      type="button"
                      onClick={() => executeCalendarSave("OVERWRITE")}
                      style={{ ...ui.btnPrimary, background: "#B45309" }}
                    >
                      1. Sobrescrever eventos existentes
                    </button>
                    <button
                      type="button"
                      onClick={() => executeCalendarSave("SKIP_EXISTING")}
                      style={ui.btnPrimary}
                    >
                      2. Preservar existentes e cadastrar nas demais
                    </button>
                    <button
                      type="button"
                      onClick={() => setCalConflictPrompt(null)}
                      style={ui.btnSecondary}
                    >
                      Cancelar e revisar seleção
                    </button>
                  </div>
                </div>
              )}

              <div
                style={{
                  gridColumn: "1 / -1",
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 12,
                  paddingTop: 4,
                }}
              >
                <label
                  htmlFor="chk_lunch_cal"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 8,
                    fontSize: 12.5,
                    color: "#334155",
                    cursor: calMode === "CLOSED" ? "not-allowed" : "pointer",
                  }}
                >
                  <input
                    type="checkbox"
                    id="chk_lunch_cal"
                    checked={calLunch}
                    disabled={calMode === "CLOSED"}
                    onChange={(e) => setCalLunch(e.target.checked)}
                  />
                  <span>Exigir escala de almoço (N 01 a N 04)</span>
                </label>

                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <button type="submit" style={ui.btnPrimary}>
                    {editingCalId ? "Salvar alteração" : "Salvar no calendário"}
                  </button>
                  {editingCalId && (
                    <button
                      type="button"
                      onClick={() => {
                        setEditingCalId(null);
                        setCalDesc("");
                        setCalColor("AUTO");
                        setCalFormError("");
                        setCalConflictPrompt(null);
                      }}
                      style={ui.btnSecondary}
                    >
                      Cancelar
                    </button>
                  )}
                </div>
              </div>
            </form>
          </div>
          )}

          <div style={ui.card}>
            <div style={ui.cardTitle}>
              Calendário operacional — {selectedUnitLabel} ({unitCalendarDays.length} datas)
            </div>
            <div style={{ overflowX: "auto" }}>
              <table style={ui.table}>
                <thead>
                  <tr style={{ background: "var(--uniao-table-header-bg, #F1F5F9)" }}>
                    <th style={{ ...ui.th, textAlign: "center", whiteSpace: "nowrap" }}>Data</th>
                    <th style={{ ...ui.th, textAlign: "center", whiteSpace: "nowrap" }}>Unidade</th>
                    <th style={{ ...ui.th, textAlign: "center", whiteSpace: "nowrap" }}>Tipo</th>
                    <th style={{ ...ui.th, textAlign: "center", whiteSpace: "nowrap" }}>Cor visual</th>
                    <th style={{ ...ui.th, textAlign: "center", whiteSpace: "nowrap" }}>Regime de abertura</th>
                    <th style={{ ...ui.th, textAlign: "left" }}>Descrição</th>
                    <th style={{ ...ui.th, textAlign: "center", whiteSpace: "nowrap" }}>Escala almoço</th>
                    {canManageCalendar && <th style={{ ...ui.th, textAlign: "center", whiteSpace: "nowrap" }}>Ações</th>}
                  </tr>
                </thead>
                <tbody>
                  {unitCalendarDays.map((c) => {
                    const meta = ABERTURA_MERCADO_META[c.openingMode] || ABERTURA_MERCADO_META.FULL_DAY;
                    const colorKey = normalizeCalendarColorKey(c.headerColor);
                    const colorMeta = CALENDAR_COLOR_BY_KEY[colorKey] || CALENDAR_COLOR_BY_KEY.AUTO;
                    const dayDow = new Date(`${c.calendarDate}T12:00:00Z`).getUTCDay();
                    const dayVis = resolveCalendarDayVisual({
                      isoDate: c.calendarDate,
                      dow: Number.isNaN(dayDow) ? 0 : dayDow,
                      marketDay: c,
                    });
                    return (
                      <tr key={c.id} style={{ borderBottom: "1px solid #e2e8f0" }}>
                        <td style={{ ...ui.td, textAlign: "center", fontWeight: 700, whiteSpace: "nowrap" }}>
                          {c.calendarDate.split("-").reverse().join("/")}
                        </td>
                        <td style={{ ...ui.td, textAlign: "center", fontSize: 11.5, fontWeight: 700, whiteSpace: "nowrap" }}>
                          {unitsById[c.unitId]?.name || unitsById[c.unitId]?.code || c.unitId}
                        </td>
                        <td style={{ ...ui.td, textAlign: "center", fontSize: 11.5, whiteSpace: "nowrap" }}>{calendarDayLabel(c.dayType)}</td>
                        <td style={{ ...ui.td, textAlign: "center", whiteSpace: "nowrap" }}>
                          <span
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 5,
                              padding: "2px 8px",
                              borderRadius: 999,
                              fontSize: 11,
                              fontWeight: 700,
                              background: dayVis.gridBgHex,
                              color: dayVis.gridTextHex,
                              border: `1px solid ${dayVis.borderHex}`,
                            }}
                          >
                            <span
                              aria-hidden="true"
                              style={{
                                width: 8,
                                height: 8,
                                borderRadius: "50%",
                                background: dayVis.headerBgHex,
                                display: "inline-block",
                              }}
                            />
                            {colorMeta.shortLabel}
                          </span>
                        </td>
                        <td style={{ ...ui.td, textAlign: "center", whiteSpace: "nowrap" }}>
                          <span
                            style={{
                              display: "inline-block",
                              background: meta.bg,
                              color: meta.cor,
                              padding: "3px 8px",
                              borderRadius: 999,
                              fontSize: 11,
                              fontWeight: 700,
                              whiteSpace: "nowrap",
                            }}
                          >
                            {meta.label}
                            {c.openingMode === "HALF_DAY" ? ` (até ${c.halfDayClosingTime})` : ""}
                          </span>
                        </td>
                        <td style={{ ...ui.td, fontWeight: 600 }}>{calendarDescription(c)}</td>
                        <td style={{ ...ui.td, textAlign: "center", whiteSpace: "nowrap" }}>
                          {c.requiresLunchScale ? "Sim (N 01 a N 04)" : "Não"}
                        </td>
                        {canManageCalendar && (
                        <td style={{ ...ui.td, textAlign: "center", whiteSpace: "nowrap" }}>
                          <div style={{ display: "inline-flex", gap: 6, justifyContent: "center", flexWrap: "nowrap" }}>
                            <button
                              type="button"
                              onClick={() => {
                                if (c.specialSunday) {
                                  onNotify?.("Use Domingo especial no topo e selecione a data programada.", "ok");
                                  return;
                                }
                                setEditingCalId(c.id);
                                setCalDate(c.calendarDate);
                                setCalType(c.dayType);
                                setCalMode(c.openingMode);
                                setCalDesc(calendarDescription(c));
                                setCalHalfTime(c.halfDayClosingTime || "13:00");
                                setCalLunch(Boolean(c.requiresLunchScale));
                                setCalColor(normalizeCalendarColorKey(c.headerColor));
                                setSelectedCalUnitIds([c.unitId || selectedUnitId]);
                                setCalFormError("");
                                setCalConflictPrompt(null);
                              }}
                              style={ui.btnSmall}
                            >
                              Editar
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRemoveCalendarDay(c.id)}
                              style={{ ...ui.btnSmall, color: "#991b1b", borderColor: "#fca5a5" }}
                            >
                              Excluir
                            </button>
                          </div>
                        </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {subTab === "rules" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          {/* 1. Formulário de Cadastro / Edição de Regra de Escala */}
          {canManageRulesShifts && (
          <div style={ui.card}>
            <div style={ui.cardTitle}>
              {editingRuleId
                ? `Editar regra de escala: ${ruleCode}`
                : "Cadastrar / Editar regra de escala"}
            </div>

            {ruleFormErrors.length > 0 && (
              <div
                role="alert"
                style={{
                  marginTop: 8,
                  marginBottom: 12,
                  padding: "10px 12px",
                  borderRadius: 6,
                  background: "#fef2f2",
                  border: "1px solid #fecaca",
                  color: "#991b1b",
                  fontSize: 12,
                  fontWeight: 600,
                }}
              >
                {ruleFormErrors.map((err, i) => (
                  <div key={i}>• {err}</div>
                ))}
              </div>
            )}

            <form
              onSubmit={handleSaveRule}
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(175px, 1fr))",
                gap: 12,
                alignItems: "end",
                marginTop: 10,
              }}
            >
              <div style={{ minWidth: 0 }}>
                <label style={ui.label}>Código *</label>
                <input
                  type="text"
                  required
                  placeholder="Ex: 5X2 DOM QUA QUI"
                  value={ruleCode}
                  onChange={(e) => {
                    setRuleFormErrors([]);
                    setRuleCode(e.target.value);
                  }}
                  style={ui.input}
                />
              </div>
              <div style={{ minWidth: 0, gridColumn: "span 2" }}>
                <label style={ui.label}>Nome *</label>
                <input
                  type="text"
                  required
                  placeholder="Ex: Escala 5x2 (Domingo fixo + Quarta ou Quinta)"
                  value={ruleName}
                  onChange={(e) => {
                    setRuleFormErrors([]);
                    setRuleName(e.target.value);
                  }}
                  style={ui.input}
                />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={ui.label}>Dias de trabalho</label>
                <input
                  type="number"
                  min={1}
                  max={10}
                  value={ruleWorkDays}
                  onChange={(e) => {
                    setRuleFormErrors([]);
                    setRuleWorkDays(e.target.value);
                  }}
                  style={ui.input}
                />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={ui.label}>Dias de descanso</label>
                <input
                  type="number"
                  min={1}
                  max={5}
                  value={ruleRestDays}
                  onChange={(e) => {
                    setRuleFormErrors([]);
                    setRuleRestDays(e.target.value);
                  }}
                  style={ui.input}
                />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={ui.label}>Máx. dias consecutivos</label>
                <input
                  type="number"
                  min={1}
                  max={10}
                  value={ruleMaxConsec}
                  onChange={(e) => {
                    setRuleFormErrors([]);
                    setRuleMaxConsec(e.target.value);
                  }}
                  style={ui.input}
                />
              </div>

              <div style={{ minWidth: 0, gridColumn: "1 / -1" }}>
                <label style={ui.label}>Dias da semana permitidos para folga</label>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {DIAS_SEMANA_CURTO.map((lb, idx) => {
                    const selected = ruleAllowedDows.includes(idx);
                    return (
                      <button
                        type="button"
                        key={`allowed_${lb}`}
                        aria-pressed={selected}
                        onClick={() => toggleAllowedDow(idx)}
                        style={selected ? ui.pillActive : ui.pill}
                      >
                        {lb}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div style={{ minWidth: 0, gridColumn: "1 / -1" }}>
                <label style={ui.label}>
                  Dias de folga fixa na geração automática (subconjunto dos dias permitidos)
                </label>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {DIAS_SEMANA_CURTO.map((lb, idx) => {
                    const isAllowed = ruleAllowedDows.includes(idx);
                    const isFixed = ruleFixedDows.includes(idx);
                    return (
                      <button
                        type="button"
                        key={`fixed_${lb}`}
                        aria-pressed={isFixed}
                        disabled={!isAllowed}
                        title={
                          isAllowed
                            ? `Marcar ${lb} como folga fixa na geração automática`
                            : `Selecione ${lb} nos dias permitidos para poder marcá-lo como fixo`
                        }
                        onClick={() => toggleFixedDow(idx)}
                        style={{
                          ...(isFixed ? ui.pillActive : ui.pill),
                          opacity: isAllowed ? 1 : 0.45,
                          cursor: isAllowed ? "pointer" : "not-allowed",
                        }}
                      >
                        {lb}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div
                style={{
                  gridColumn: "1 / -1",
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 12,
                  paddingTop: 4,
                }}
              >
                <div style={{ display: "flex", gap: 18, flexWrap: "wrap" }}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, color: "#334155", cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={ruleSundayLunch}
                      onChange={(e) => setRuleSundayLunch(e.target.checked)}
                    />
                    <span>Exigir faixa de almoço aos domingos</span>
                  </label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, color: "#334155", cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={ruleClosedCountsRest}
                      onChange={(e) => setRuleClosedCountsRest(e.target.checked)}
                    />
                    <span>Mercado fechado conta como descanso no ciclo</span>
                  </label>
                </div>

                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <button type="submit" style={ui.btnPrimary}>
                    {editingRuleId ? "Salvar alterações da regra" : "Salvar regra"}
                  </button>
                  {editingRuleId && (
                    <button type="button" onClick={resetRuleForm} style={ui.btnSecondary}>
                      Cancelar
                    </button>
                  )}
                </div>
              </div>
            </form>
          </div>
          )}

          {/* 2. Tabela de Regras Cadastradas */}
          <div style={ui.card}>
            <div style={ui.cardTitle}>
              Regras de escala cadastradas ({db.scheduleRules.length})
            </div>
            <div style={{ overflowX: "auto" }}>
              <table style={ui.table}>
                <thead>
                  <tr style={{ background: "var(--uniao-table-header-bg, #F1F5F9)" }}>
                    <th style={{ ...ui.th, textAlign: "center", whiteSpace: "nowrap" }}>Código</th>
                    <th style={{ ...ui.th, textAlign: "left" }}>Nome da regra</th>
                    <th style={{ ...ui.th, textAlign: "center", whiteSpace: "nowrap" }}>Ciclo</th>
                    <th style={{ ...ui.th, textAlign: "center", whiteSpace: "nowrap" }}>Dias permitidos</th>
                    <th style={{ ...ui.th, textAlign: "center", whiteSpace: "nowrap" }}>Folga fixa (automática)</th>
                    <th style={{ ...ui.th, textAlign: "center", whiteSpace: "nowrap" }}>Máx. consecutivos</th>
                    {canManageRulesShifts && <th style={{ ...ui.th, textAlign: "center", whiteSpace: "nowrap" }}>Ações</th>}
                  </tr>
                </thead>
                <tbody>
                  {db.scheduleRules.map((r) => {
                    const norm = normalizeScheduleRule(r);
                    return (
                      <tr key={r.id} style={{ borderBottom: "1px solid #e2e8f0" }}>
                        <td style={{ ...ui.td, textAlign: "center", fontWeight: 700, color: "#1d4ed8", whiteSpace: "nowrap" }}>
                          {r.code}
                        </td>
                        <td style={{ ...ui.td, fontWeight: 600 }}>{r.name}</td>
                        <td style={{ ...ui.td, textAlign: "center", fontWeight: 700, whiteSpace: "nowrap" }}>
                          {norm.workDaysInCycle} × {norm.restDaysInCycle}
                        </td>
                        <td style={{ ...ui.td, textAlign: "center", fontSize: 12, whiteSpace: "nowrap" }}>
                          {norm.allowedRestDows.length > 0
                            ? formatDowsList(norm.allowedRestDows)
                            : "Contínuo"}
                        </td>
                        <td style={{ ...ui.td, textAlign: "center", fontSize: 12, whiteSpace: "nowrap" }}>
                          {norm.fixedRestDows.length > 0
                            ? formatDowsList(norm.fixedRestDows)
                            : "Variável"}
                        </td>
                        <td style={{ ...ui.td, textAlign: "center", whiteSpace: "nowrap" }}>
                          {norm.maxConsecutiveWorkDays} dias
                        </td>
                        {canManageRulesShifts && (
                        <td style={{ ...ui.td, textAlign: "center", whiteSpace: "nowrap" }}>
                          <div style={{ display: "inline-flex", gap: 6, justifyContent: "center", flexWrap: "nowrap" }}>
                            <button
                              type="button"
                              onClick={() => loadRuleIntoForm(r, false)}
                              style={ui.btnSmall}
                            >
                              Editar
                            </button>
                            <button
                              type="button"
                              onClick={() => loadRuleIntoForm(r, true)}
                              style={ui.btnSmall}
                            >
                              Duplicar
                            </button>
                            {db.scheduleRules.length > 1 && (
                              <button
                                type="button"
                                onClick={() => handleDeleteRule(r)}
                                style={{ ...ui.btnSmall, color: "#991b1b", borderColor: "#fca5a5" }}
                              >
                                Excluir
                              </button>
                            )}
                          </div>
                        </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* 3. Alteração de Regra de Escala por Colaborador (ou em massa por Loja e Setor) */}
          <div style={ui.card}>
            <div style={ui.cardTitle}>
              Alteração de regra de escala
            </div>
            {canAssignRules && (
            <form
              onSubmit={handleAddRuleAssignment}
              style={{
                display: "flex",
                flexDirection: "column",
                gap: 10,
                marginTop: 8,
              }}
            >
              <label
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 8,
                  fontSize: 13,
                  fontWeight: 600,
                  color: "#1e293b",
                  cursor: "pointer",
                  width: "fit-content",
                }}
              >
                <input
                  type="checkbox"
                  checked={ovBulkMode}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setOvBulkMode(checked);
                    if (checked && authorizedBulkUnitIds.length === 0 && selectedUnitId) {
                      setOvBulkUnitIds([selectedUnitId]);
                    }
                  }}
                />
                Aplicar em massa por loja e setor
              </label>

              {ovBulkMode && (
                <div
                  style={{
                    padding: "10px 12px",
                    borderRadius: 8,
                    background: "#F8FAFC",
                    border: "1px solid #CBD5E1",
                    display: "flex",
                    flexDirection: "column",
                    gap: 8,
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      flexWrap: "wrap",
                      gap: 8,
                    }}
                  >
                    <span style={{ fontSize: 12, fontWeight: 700, color: "#0F172A" }}>
                      Lojas participantes ({authorizedBulkUnitIds.length} de {authorizedCalendarUnits.length} selecionada(s)):
                    </span>
                    {authorizedCalendarUnits.length > 1 && (
                      <div style={{ display: "flex", gap: 6 }}>
                        <button
                          type="button"
                          onClick={() => setOvBulkUnitIds(authorizedCalendarUnits.map((u) => u.id))}
                          style={ui.btnSmall}
                        >
                          Selecionar todas
                        </button>
                        <button
                          type="button"
                          onClick={() => setOvBulkUnitIds(selectedUnitId ? [selectedUnitId] : [])}
                          style={ui.btnSmall}
                        >
                          Somente unidade ativa
                        </button>
                        <button
                          type="button"
                          onClick={() => setOvBulkUnitIds([])}
                          style={ui.btnSmall}
                        >
                          Limpar
                        </button>
                      </div>
                    )}
                  </div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                    {authorizedCalendarUnits.map((u) => {
                      const checked = authorizedBulkUnitIds.includes(u.id);
                      const ms = (db.monthlySchedules || []).find(
                        (m) => m.unitId === u.id && m.yearMonth === (ovFromDate || "").slice(0, 7)
                      );
                      const isPub = ms?.status === "PUBLISHED";
                      return (
                        <label
                          key={u.id}
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 6,
                            padding: "5px 10px",
                            borderRadius: 6,
                            fontSize: 12,
                            fontWeight: 600,
                            cursor: "pointer",
                            border: checked ? "1px solid #0E2363" : "1px solid #CBD5E1",
                            background: checked ? "#EEF2FF" : "#FFFFFF",
                            color: checked ? "#0E2363" : "#334155",
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleOvBulkUnit(u.id)}
                          />
                          <span>{u.name || u.code || u.id}</span>
                          {isPub && (
                            <span style={{ fontSize: 10, color: "#B91C1C", fontWeight: 700 }}>
                              (Publicada)
                            </span>
                          )}
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}

              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
                  gap: 10,
                  alignItems: "end",
                }}
              >
                {ovBulkMode ? (
                  <div style={{ minWidth: 0 }}>
                    <label style={ui.label}>Setor</label>
                    <select
                      value={ovBulkSectorId}
                      onChange={(e) => setOvBulkSectorId(e.target.value)}
                      style={ui.select}
                      required
                    >
                      <option value="">Selecione o setor...</option>
                      {sortedActiveSectors.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                    </select>
                  </div>
                ) : (
                  <div style={{ minWidth: 0 }}>
                    <label style={ui.label}>Colaborador</label>
                    <select
                      value={ovEmpId}
                      onChange={(e) => setOvEmpId(e.target.value)}
                      style={ui.select}
                    >
                      {db.employees.map((e) => (
                        <option key={e.id} value={e.id}>
                          {e.fullName}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                <div style={{ minWidth: 0 }}>
                  <label style={ui.label}>Nova regra de escala</label>
                  <select
                    value={ovRuleId}
                    onChange={(e) => setOvRuleId(e.target.value)}
                    style={ui.select}
                  >
                    {db.scheduleRules.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.code} — {r.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div style={{ minWidth: 0 }}>
                  <label style={ui.label}>Início da vigência</label>
                  <input
                    type="date"
                    required
                    value={ovFromDate}
                    onChange={(e) => setOvFromDate(e.target.value)}
                    style={ui.input}
                  />
                </div>
                <div style={{ minWidth: 0 }}>
                  <label style={ui.label}>Fim da vigência (opcional)</label>
                  <input
                    type="date"
                    value={ovToDate}
                    onChange={(e) => setOvToDate(e.target.value)}
                    style={ui.input}
                  />
                </div>
                <button
                  type="submit"
                  style={{
                    ...ui.btnPrimary,
                    opacity:
                      ovBulkMode && bulkRulePreview.eligible.length === 0 ? 0.6 : 1,
                    cursor:
                      ovBulkMode && bulkRulePreview.eligible.length === 0
                        ? "not-allowed"
                        : "pointer",
                  }}
                  disabled={ovBulkMode && bulkRulePreview.eligible.length === 0}
                >
                  {ovBulkMode
                    ? `Aplicar em massa (${bulkRulePreview.eligible.length})`
                    : "Aplicar vigência"}
                </button>
              </div>

              {ovBulkMode && (
                <div
                  style={{
                    padding: "9px 12px",
                    borderRadius: 8,
                    fontSize: 12,
                    border:
                      bulkRulePreview.blocked.length > 0
                        ? "1px solid #FDE68A"
                        : "1px solid #CBD5E1",
                    background:
                      bulkRulePreview.blocked.length > 0 ? "#FFFBEB" : "#F8FAFC",
                    color: "#334155",
                    display: "flex",
                    flexDirection: "column",
                    gap: 4,
                  }}
                >
                  {authorizedBulkUnitIds.length === 0 || !ovBulkSectorId ? (
                    <span>
                      Selecione ao menos uma <strong>loja participante</strong> e o{" "}
                      <strong>setor</strong> para visualizar os colaboradores que receberão a regra.
                    </span>
                  ) : bulkRulePreview.totalMatched === 0 ? (
                    <span>
                      Nenhum colaborador ativo alocado no setor selecionado na data{" "}
                      <strong>{ovFromDate ? ovFromDate.split("-").reverse().join("/") : "—"}</strong>.
                    </span>
                  ) : (
                    <>
                      <span>
                        <strong>{bulkRulePreview.eligible.length}</strong> colaborador(es) receberão
                        a regra{" "}
                        <strong>
                          {db.scheduleRules.find((r) => r.id === ovRuleId)?.code || ""}
                        </strong>
                        {bulkRulePreview.overlappingCount > 0 && (
                          <>
                            {" "}
                            (<strong>{bulkRulePreview.overlappingCount}</strong> com vigência
                            anterior ajustada automaticamente
                            {ovToDate
                              ? `, retornando à regra anterior após ${ovToDate.split("-").reverse().join("/")}`
                              : ""}
                            )
                          </>
                        )}
                        {bulkRulePreview.blocked.length > 0 && (
                          <>
                            {" · "}
                            <strong style={{ color: "#B45309" }}>
                              {bulkRulePreview.blocked.length}
                            </strong>{" "}
                            ignorado(s) por bloqueio ou escala publicada
                          </>
                        )}
                        .
                      </span>
                      {bulkRulePreview.eligible.length > 0 && (
                        <span style={{ fontSize: 11, color: "#475569" }}>
                          Elegíveis:{" "}
                          {bulkRulePreview.eligible
                            .slice(0, 8)
                            .map((item) => item.employee.fullName)
                            .join(", ")}
                          {bulkRulePreview.eligible.length > 8
                            ? ` e mais ${bulkRulePreview.eligible.length - 8}...`
                            : ""}
                        </span>
                      )}
                      {bulkRulePreview.blocked.length > 0 && (
                        <span style={{ fontSize: 11, color: "#92400E" }}>
                          Ignorados:{" "}
                          {bulkRulePreview.blocked
                            .slice(0, 5)
                            .map((item) => `${item.employee.fullName} (${item.reason})`)
                            .join(" · ")}
                          {bulkRulePreview.blocked.length > 5
                            ? ` e mais ${bulkRulePreview.blocked.length - 5}...`
                            : ""}
                        </span>
                      )}
                    </>
                  )}
                </div>
              )}
            </form>
            )}

            {(db.ruleAssignments || []).length > 0 && (
              <div style={{ marginTop: 14, overflowX: "auto" }}>
                <table style={ui.table}>
                  <thead>
                    <tr style={{ background: "#f1f5f9" }}>
                      <th style={{ ...ui.th, textAlign: "left" }}>Colaborador</th>
                      <th style={{ ...ui.th, textAlign: "center" }}>Regra aplicada</th>
                      <th style={{ ...ui.th, textAlign: "center" }}>Período de vigência</th>
                      {canAssignRules && <th style={{ ...ui.th, textAlign: "center" }}>Ações</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {(db.ruleAssignments || []).map((ra) => {
                      const emp = db.employees.find((x) => x.id === ra.employeeId);
                      const rule = db.scheduleRules.find((x) => x.id === ra.ruleId);
                      return (
                        <tr key={ra.id}>
                          <td style={{ ...ui.td, fontWeight: 700 }}>{emp?.fullName}</td>
                          <td style={{ ...ui.td, textAlign: "center", fontWeight: 700, color: "#1d4ed8", whiteSpace: "nowrap" }}>
                            {rule?.code}
                          </td>
                          <td style={{ ...ui.td, textAlign: "center", whiteSpace: "nowrap" }}>
                            A partir de {ra.effectiveFrom.split("-").reverse().join("/")}
                            {ra.effectiveTo ? ` até ${ra.effectiveTo.split("-").reverse().join("/")}` : " (Indeterminado)"}
                          </td>
                          {canAssignRules && (
                          <td style={{ ...ui.td, textAlign: "center", whiteSpace: "nowrap" }}>
                            <button
                              type="button"
                              onClick={() => handleDeleteRuleAssignment(ra)}
                              style={{ ...ui.btnSmall, color: "#991b1b", borderColor: "#fca5a5" }}
                            >
                              Excluir
                            </button>
                          </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {subTab === "shifts" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          {/* Formulário de Cadastro / Edição de Jornada Contratual (7 colunas) */}
          {canManageRulesShifts && (
          <div style={ui.card}>
            <div style={ui.cardTitle}>
              {editingShiftId
                ? `Editar jornada contratual: ${shiftCode}`
                : "Cadastrar / Editar jornada contratual"}
            </div>

            <form
              onSubmit={handleSaveShift}
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))",
                gap: 10,
                alignItems: "end",
                marginTop: 10,
              }}
            >
              <div style={{ minWidth: 0 }}>
                <label style={ui.label}>Turno</label>
                <select
                  value={shiftPeriod}
                  onChange={(e) => setShiftPeriod(e.target.value)}
                  style={ui.select}
                >
                  <option value="MANHÃ">MANHÃ</option>
                  <option value="TARDE">TARDE</option>
                  <option value="INTERMEDIÁRIO">INTERMEDIÁRIO</option>
                  <option value="NOITE">NOITE</option>
                </select>
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={ui.label}>1. Entrada</label>
                <input
                  type="time"
                  value={entryTime}
                  onChange={(e) => setEntryTime(e.target.value)}
                  style={ui.input}
                />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={ui.label}>2. Início do intervalo</label>
                <input
                  type="time"
                  value={breakStart}
                  onChange={(e) => setBreakStart(e.target.value)}
                  style={ui.input}
                />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={ui.label}>3. Fim do intervalo</label>
                <input
                  type="time"
                  value={breakEnd}
                  onChange={(e) => setBreakEnd(e.target.value)}
                  style={ui.input}
                />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={ui.label}>4. Saída base</label>
                <input
                  type="time"
                  value={exitBaseTime}
                  onChange={(e) => setExitBaseTime(e.target.value)}
                  style={ui.input}
                />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={ui.label}>5. C.H. Base</label>
                <input
                  type="time"
                  value={baseWorkload}
                  readOnly
                  aria-readonly="true"
                  style={{ ...ui.input, background: "#f1f5f9", fontWeight: 700 }}
                />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={ui.label}>6. Adicional / Complemento</label>
                <input
                  type="time"
                  value={extensionWorkload}
                  onChange={(e) => setExtensionWorkload(e.target.value)}
                  style={ui.input}
                />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={ui.label}>7. Saída real</label>
                <input
                  type="time"
                  value={effectiveExitTime}
                  onChange={(e) => setEffectiveExitTime(e.target.value)}
                  style={ui.input}
                />
              </div>
              <div style={{ minWidth: 0, gridColumn: "span 2" }}>
                <label style={ui.label}>Descrição (opcional)</label>
                <input
                  type="text"
                  placeholder="Ex: 07:00 às 15:50 (c/ 1h40 compl. → 17:30)"
                  value={shiftName}
                  onChange={(e) => setShiftName(e.target.value)}
                  style={ui.input}
                />
              </div>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                <button type="submit" style={ui.btnPrimary}>
                  {editingShiftId ? "Salvar jornada" : "Cadastrar jornada"}
                </button>
                {editingShiftId && (
                  <button
                    type="button"
                    onClick={() => {
                      setEditingShiftId(null);
                      setShiftCode("");
                      setShiftName("");
                    }}
                    style={ui.btnSecondary}
                  >
                    Cancelar
                  </button>
                )}
              </div>
            </form>

            {liveShiftMetrics.warnings.length > 0 && (
              <div
                style={{
                  marginTop: 12,
                  padding: "8px 12px",
                  borderRadius: 6,
                  background: "#fffbeb",
                  border: "1px solid #fde68a",
                  fontSize: 12,
                  color: "#92400e",
                }}
              >
                {liveShiftMetrics.warnings.map((w, i) => (
                  <div key={i}>• {w}</div>
                ))}
              </div>
            )}
          </div>
          )}

          {/* Tabela das Jornadas Contratuais */}
          <div style={ui.card}>
            <div style={ui.cardTitle}>
              Jornadas contratuais cadastradas ({db.workShifts.length})
            </div>
            <div style={{ overflowX: "auto" }}>
              <table style={ui.table}>
                <thead>
                  <tr style={{ background: "var(--uniao-table-header-bg, #F1F5F9)" }}>
                    {SHIFT_COLUMNS.map((col) => {
                      const isSorted = shiftSort.key === col.key;
                      const ariaSort = isSorted
                        ? shiftSort.direction === "asc"
                          ? "ascending"
                          : "descending"
                        : "none";
                      const indicator = isSorted
                        ? shiftSort.direction === "asc"
                          ? "↑"
                          : "↓"
                        : "↕";
                      return (
                        <th
                          key={col.key}
                          aria-sort={ariaSort}
                          style={{
                            ...ui.th,
                            textAlign: col.align,
                            padding: 0,
                            verticalAlign: "bottom",
                          }}
                        >
                          <button
                            type="button"
                            onClick={() => handleToggleShiftSort(col.key)}
                            style={{
                              width: "100%",
                              padding: "8px 10px",
                              border: "none",
                              background: "transparent",
                              color: "inherit",
                              font: "inherit",
                              cursor: "pointer",
                              display: "flex",
                              flexDirection: "column",
                              alignItems: col.align === "left" ? "flex-start" : "center",
                              gap: 2,
                            }}
                          >
                            {col.num && (
                              <span style={{ fontSize: 10, fontWeight: 700, opacity: 0.7 }}>
                                {col.num}
                              </span>
                            )}
                            <span
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                gap: 4,
                                whiteSpace: "nowrap",
                              }}
                            >
                              <span>{col.label}</span>
                              <span
                                aria-hidden="true"
                                style={{
                                  fontSize: 10.5,
                                  opacity: isSorted ? 0.95 : 0.35,
                                }}
                              >
                                {indicator}
                              </span>
                            </span>
                          </button>
                        </th>
                      );
                    })}
                    {canManageRulesShifts && (
                    <th style={{ ...ui.th, textAlign: "center", verticalAlign: "bottom", whiteSpace: "nowrap" }}>
                      Ações
                    </th>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {sortedWorkShifts.map((sh) => {
                    const m = calculateShiftMetrics(sh);
                    const computedRowBase = computeBaseWorkload(
                      sh.entryTime,
                      sh.breakStart,
                      sh.breakEnd,
                      sh.exitBaseTime
                    ).formatted;
                    return (
                      <tr
                        key={sh.id}
                        style={{
                          borderBottom: "1px solid #e2e8f0",
                          opacity: sh.active === false ? 0.55 : 1,
                        }}
                      >
                        <td style={{ ...ui.td, textAlign: "center", fontWeight: 700, whiteSpace: "nowrap" }}>
                          <span
                            style={{
                              display: "inline-block",
                              background: sh.shiftPeriod === "MANHÃ" ? "#dbeafe" : "#fef3c7",
                              color: sh.shiftPeriod === "MANHÃ" ? "#1e40af" : "#92400e",
                              padding: "2px 8px",
                              borderRadius: 4,
                              fontSize: 11,
                              whiteSpace: "nowrap",
                            }}
                          >
                            {sh.shiftPeriod}
                          </span>
                        </td>
                        <td style={{ ...ui.td, fontWeight: 600 }}>
                          {sh.name}
                          {!m.valid && (
                            <div style={{ fontSize: 10.5, color: "#b45309", marginTop: 2 }}>
                              {m.warnings[0]}
                            </div>
                          )}
                        </td>
                        <td style={{ ...ui.td, textAlign: "center", whiteSpace: "nowrap" }}>{sh.entryTime}</td>
                        <td style={{ ...ui.td, textAlign: "center", whiteSpace: "nowrap" }}>{sh.breakStart}</td>
                        <td style={{ ...ui.td, textAlign: "center", whiteSpace: "nowrap" }}>{sh.breakEnd}</td>
                        <td style={{ ...ui.td, textAlign: "center", whiteSpace: "nowrap" }}>{sh.exitBaseTime}</td>
                        <td style={{ ...ui.td, textAlign: "center", fontWeight: 700, whiteSpace: "nowrap" }}>
                          {sh.baseWorkload || computedRowBase}
                        </td>
                        <td style={{ ...ui.td, textAlign: "center", color: "#64748b", whiteSpace: "nowrap" }}>
                          +{sh.extensionWorkload || "00:00"}
                        </td>
                        <td style={{ ...ui.td, textAlign: "center", fontWeight: 700, color: "#0f172a", whiteSpace: "nowrap" }}>
                          {sh.effectiveExitTime}
                        </td>
                        <td
                          style={{
                            ...ui.td,
                            textAlign: "center",
                            fontWeight: 700,
                            color: m.valid ? "#166534" : "#b45309",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {m.derivedTotalEffectiveFormatted}h
                        </td>
                        {canManageRulesShifts && (
                        <td style={{ ...ui.td, textAlign: "center", whiteSpace: "nowrap" }}>
                          <div style={{ display: "inline-flex", gap: 6, justifyContent: "center", flexWrap: "nowrap" }}>
                            <button
                              type="button"
                              onClick={() => loadShiftIntoForm(sh, false)}
                              style={ui.btnSmall}
                            >
                              Editar
                            </button>
                            <button
                              type="button"
                              onClick={() => loadShiftIntoForm(sh, true)}
                              style={ui.btnSmall}
                            >
                              Duplicar
                            </button>
                            <button
                              type="button"
                              onClick={() => handleToggleDeactivateShift(sh)}
                              style={{ ...ui.btnSmall, color: "#475569" }}
                            >
                              {sh.active === false ? "Ativar" : "Desativar"}
                            </button>
                            {db.workShifts.length > 1 && (
                              <button
                                type="button"
                                onClick={() => handleDeleteShift(sh)}
                                style={{ ...ui.btnSmall, color: "#991b1b", borderColor: "#fca5a5" }}
                              >
                                Excluir
                              </button>
                            )}
                          </div>
                        </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* Tabela de Faixas de Almoço de Domingo / Feriado */}
          <div style={ui.card}>
            <div style={ui.cardTitle}>
              Faixas de almoço aos domingos e feriados (N 01 a N 04)
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 10 }}>
              {Object.entries(FAIXAS_ALMOCO_DOMINGO).map(([num, info]) => (
                <div
                  key={num}
                  style={{
                    background: "#f0fdf4",
                    border: "1px solid #bbf7d0",
                    borderRadius: 8,
                    padding: "10px 14px",
                  }}
                >
                  <div style={{ fontSize: 13.5, fontWeight: 700, color: "#166534" }}>
                    Célula "{num}" → {info.codigo}
                  </div>
                  <div style={{ fontSize: 12, color: "#15803d", marginTop: 2 }}>
                    Horário de almoço: <strong>{info.horario}</strong>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

const ui = createUniaoModuleUi({
  select: {
    width: "100%",
  },
  input: {
    width: "100%",
  },
});
