import { SundayPlanning } from "./SpecialSundays.jsx";
import { sundayLabel, planningCalendar } from "../domain/specialSunday.js";
import { positionAllocations, positionOccupant, effectivePositionStatus } from "../domain/positionContinuity.js";
import CompetencePicker from "../ui/CompetencePicker.jsx";
import { projectVacationCells } from "../domain/scheduleOperations.js";
// =============================================================================
// MÓDULO DE ESCALAS MENSAIS (v8.0) — REENGENHARIA COMPLETA DE UX, EDIÇÃO E MOTOR
// Inclui: Colunas Fixas (Sticky), Rolagem Horizontal Fluida, Modo Compacto/Detalhado,
// Popover Contextual de Célula, Modo Pincel de Edição Rápida, Desfazer/Refazer,
// Construir Escala Manual, Limpar Mês, Validação em 10 Níveis e Governança Publicada
// =============================================================================

import { Fragment, useState, useMemo, useCallback, useEffect, useRef } from "react";
import {
  listDatesInYearMonth,
  getPreviousYearMonth,
  getNextYearMonth,
  getDayOfWeekISO,
  generateEmployeeScheduleForMonth,
  projectNextMonthFirstRestDate,
  isCellModificationNoOp,
  evaluateBilateralRestSwap,
  validateManualCellEdit,
  validateMonthlyScheduleChecklist,
  getActiveAllocationOnDate,
  getEffectiveRuleForDate,
  calculateEmployeeMonthlyWorkload,
  computeEmployeeRotationRanks,
  formatShiftScheduleDisplay,
  isScheduleLockedForEditing,
  reopenPublishedSchedule,
  DIAS_SEMANA_CURTO,
  FAIXAS_ALMOCO_DOMINGO,
  STATUS_VAGA_META,
  STATUS_CELULA_META,
} from "../domain/scheduleEngine.js";
import UniaoLogo from "../components/UniaoLogo.jsx";
import { createUniaoModuleUi } from "../theme/uniaoTheme.js";
import {
  Icon,
  Button,
  Badge,
  PopoverMenu,
  SearchInput,
} from "../ui/index.jsx";
import { buildSchedulePrintDocument } from "../domain/schedulePrintDocument.js";
import { sortSectorsPtBr } from "../domain/sectorSort.js";
import {
  resolveCalendarDayVisual,
  isOperationalSundayOrHolidayDay,
} from "../domain/calendarVisuals.js";
import { downloadSchedulePdf } from "../domain/schedulePdfExporter.js";
import { ErpRepository, hasPermission } from "../services/erpRepository.js";
import {
  computeUnitMonthGeneration,
  applyUnitClearMonth,
  applyUnitManualBuild,
  applyUnitSundayLunchRebalance,
  previewPlanningOperationScope,
  applyUnitLifecycleUpdate,
  resolveCellOwningUnitId,
  applyCellEditsBatchToDraft,
  reconcileEditSessionConflicts,
} from "../domain/scheduleOperations.js";

const EDIT_MODE_AUTOSAVE_SECONDS = 180; // 3 minutos

function formatEditCountdown(totalSeconds) {
  const safe = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function formatCellValueBadge(status, lunchSlot) {
  if (status === "AUTO_RESTORE") return "Automático";
  if (status === "EMPTY") return "Vazio (—)";
  if (status === "MEIO_EXP") return lunchSlot ? `1/2 · Alm. ${lunchSlot}` : "1/2";
  if (status === "T" && lunchSlot) return `T · Alm. ${lunchSlot}`;
  return status || "T";
}
import SchedulePrintPreviewModal, {
  ScheduleDefaultPrintPortal,
} from "./schedule/SchedulePrintPreviewModal.jsx";

const BRUSH_TOOLS = [
  { id: "T", group: "Jornada", label: "Trabalhando (T)" },
  { id: "F", group: "Folgas", label: "Folga normal (F)" },
  { id: "A", group: "Folgas", label: "Folga adicional (A)" },
  { id: "AUTO_RESTORE", group: "Correção", label: "Borracha (Restaurar regra)" },
  { id: "EMPTY", group: "Correção", label: "Limpar célula (—)" },
];

export default function ScheduleGridModule({
  initialSectorId = "",
  initialDay,
  db,
  selectedUnitId,
  selectedYearMonth,
  setSelectedYearMonth,
  currentUser = null,
  currentUserRole = "ADMIN",
  currentUserEmail = "operador@uniaosupermercados.com.br",
  permissions = null,
  isPreviewingRole = false,
  swapSuggestionsEnabled = false,
  pendingSwapRequests = [],
  supabaseClient = null,
  syncStatus = "idle",
  onMutateDb,
  onSwapRequestCreated = null,
  onReloadDatabase = null,
  onRefreshProfile = null,
  onNavigate,
  onNotify = null,
}) {
  const effectivePerms = useMemo(() => {
    if (Array.isArray(permissions)) return permissions;
    if (currentUser?.permissions) return currentUser.permissions;
    return [
      "VIEW_SCHEDULE",
      "EXPORT_SCHEDULE",
      "EDIT_SCHEDULE",
      "RECALCULATE_PROJECTIONS",
      "VALIDATE_SCHEDULE",
      "PUBLISH_REOPEN_SCHEDULE",
    ];
  }, [permissions, currentUser]);

  const isMasterUnrestricted = currentUser?.role === "MASTER" && !isPreviewingRole;
  const canEditSchedule =
    isMasterUnrestricted || hasPermission(effectivePerms, "EDIT_SCHEDULE");
  const canRecalculate =
    isMasterUnrestricted ||
    hasPermission(effectivePerms, "RECALCULATE_PROJECTIONS") ||
    canEditSchedule;
  const canValidate =
    isMasterUnrestricted ||
    hasPermission(effectivePerms, "VALIDATE_SCHEDULE") ||
    hasPermission(effectivePerms, "VALIDATE_PUBLISH_SCHEDULE");
  const canPublish =
    isMasterUnrestricted ||
    hasPermission(effectivePerms, "PUBLISH_SCHEDULE") ||
    hasPermission(effectivePerms, "PUBLISH_REOPEN_SCHEDULE") ||
    hasPermission(effectivePerms, "VALIDATE_PUBLISH_SCHEDULE");
  const canReopen =
    isMasterUnrestricted ||
    hasPermission(effectivePerms, "REOPEN_SCHEDULE") ||
    hasPermission(effectivePerms, "PUBLISH_REOPEN_SCHEDULE") ||
    hasPermission(effectivePerms, "VALIDATE_PUBLISH_SCHEDULE") ||
    Boolean(currentUser?.reopenDelegationActive && currentUserRole === "HR");
  const canManageGovernance =
    isMasterUnrestricted || currentUserRole === "HR_DIRECTOR" || currentUserRole === "MASTER";
  const canRequestReopen =
    !canReopen && (currentUserRole === "HR" || hasPermission(effectivePerms, "EDIT_SCHEDULE"));

  // REV-01 & REV-06: Estados de solicitações de reabertura, delegação e alertas de revisão emergencial
  const [reopenRequestModalOpen, setReopenRequestModalOpen] = useState(false);
  const [reopenRequestReason, setReopenRequestReason] = useState("");
  const [reopenRequestSubmitting, setReopenRequestSubmitting] = useState(false);
  const [governanceModalOpen, setGovernanceModalOpen] = useState(false);
  const [reopenRequestsList, setReopenRequestsList] = useState([]);
  const [hrReopenDelegated, setHrReopenDelegated] = useState(false);
  const [revisionAlerts, setRevisionAlerts] = useState([]);

  const refreshGovernanceState = useCallback(async () => {
    if (!supabaseClient || !selectedUnitId) return;
    try {
      const [reqs, alerts] = await Promise.all([
        canManageGovernance || currentUserRole === "HR"
          ? ErpRepository.listReopenRequests(supabaseClient, { unitId: selectedUnitId })
          : Promise.resolve([]),
        ErpRepository.listRevisionAlerts(supabaseClient, {
          unitId: selectedUnitId,
          yearMonth: selectedYearMonth,
          status: "PENDING",
        }),
      ]);
      setReopenRequestsList(reqs || []);
      setRevisionAlerts(alerts || []);
    } catch {
      // Silencia erro de telemetria secundária
    }
  }, [supabaseClient, selectedUnitId, selectedYearMonth, canManageGovernance, currentUserRole]);

  useEffect(() => {
    Promise.resolve().then(() => {
      refreshGovernanceState();
    });
  }, [refreshGovernanceState]);

  const handleCreateReopenRequest = async () => {
    if (!supabaseClient) return;
    const reason = String(reopenRequestReason || "").trim();
    if (reason.length < 10) {
      onNotify?.("Informe o motivo da solicitação com pelo menos 10 caracteres.", "err");
      return;
    }
    setReopenRequestSubmitting(true);
    try {
      await ErpRepository.createReopenRequest(supabaseClient, {
        unitId: selectedUnitId,
        yearMonth: selectedYearMonth,
        reason,
      });
      onNotify?.("Solicitação formal de reabertura enviada à Diretoria de RH.", "ok");
      setReopenRequestModalOpen(false);
      setReopenRequestReason("");
      await refreshGovernanceState();
      onSwapRequestCreated?.();
    } catch (err) {
      onNotify?.(err?.message || "Falha ao solicitar reabertura.", "err");
    } finally {
      setReopenRequestSubmitting(false);
    }
  };

  const handleReviewReopenRequest = async (requestId, approve) => {
    if (!supabaseClient) return;
    try {
      await ErpRepository.reviewReopenRequest(supabaseClient, {
        requestId,
        approve,
        decisionNotes: approve ? "Aprovado pela Diretoria de RH" : "Recusado pela Diretoria de RH",
      });
      onNotify?.(
        approve
          ? "Reabertura aprovada. Versão oficial anterior preservada."
          : "Solicitação de reabertura recusada.",
        "ok"
      );
      await refreshGovernanceState();
      await onReloadDatabase?.();
      onSwapRequestCreated?.();
    } catch (err) {
      onNotify?.(err?.message || "Falha ao processar solicitação de reabertura.", "err");
    }
  };

  const handleToggleHrReopenDelegation = async (nextEnabled) => {
    if (!supabaseClient) return;
    try {
      await ErpRepository.setHrReopenDelegation(supabaseClient, {
        enabled: nextEnabled,
        targetUserId: null,
        reason: nextEnabled
          ? "Delegação controlada habilitada pela Diretoria de RH"
          : "Delegação revogada pela Diretoria de RH",
      });
      setHrReopenDelegated(nextEnabled);
      onNotify?.(
        nextEnabled
          ? "Delegação de reabertura habilitada para o perfil RH."
          : "Delegação de reabertura revogada para o perfil RH.",
        "ok"
      );
      await onRefreshProfile?.();
    } catch (err) {
      onNotify?.(err?.message || "Falha ao atualizar delegação de reabertura.", "err");
    }
  };

  const handleResolveRevisionAlert = async (alertId, status = "INCORPORATED") => {
    if (!supabaseClient) return;
    try {
      await ErpRepository.resolveRevisionAlert(supabaseClient, {
        alertId,
        status,
        notes: status === "INCORPORATED" ? "Incorporado na escala após reabertura autorizada" : "Dispensado pelo RH",
      });
      onNotify?.("Pendência de afastamento emergencial encerrada e auditada.", "ok");
      await refreshGovernanceState();
      await onReloadDatabase?.();
    } catch (err) {
      onNotify?.(err?.message || "Não foi possível encerrar a pendência.", "err");
    }
  };
  const canExport =
    isMasterUnrestricted || hasPermission(effectivePerms, "EXPORT_SCHEDULE");
  const isSelfEmployeeView =
    !isMasterUnrestricted &&
    (currentUserRole === "EMPLOYEE" ||
      (hasPermission(effectivePerms, "VIEW_OWN_SCHEDULE") &&
        !hasPermission(effectivePerms, "VIEW_SCHEDULE")));
  const canSuggestSwapBase =
    !isMasterUnrestricted &&
    !canEditSchedule &&
    Boolean(swapSuggestionsEnabled) &&
    hasPermission(effectivePerms, "SUGGEST_SCHEDULE_SWAP");

  // Filtros e modos visuais (Seção 10)
  const revealDay = useCallback(node => {
    node?.scrollIntoView({block:"nearest",inline:"center"});
  }, []);
  const [filterSectorId, setFilterSectorId] = useState(initialSectorId);
  const [filterShiftPeriod, setFilterShiftPeriod] = useState("");
  const [filterStatus, setFilterStatus] = useState("");
  const [searchEmp, setSearchEmp] = useState("");
  const [showVacantPositions, setShowVacantPositions] = useState(true);
  const [showPrevMonthTail, setShowPrevMonthTail] = useState(() => {
    try { return localStorage.getItem("schedule.showPrevMonthTail") !== "false"; }
    catch { return true; }
  });
  const changePrevMonthTail = (visible) => {
    setShowPrevMonthTail(visible);
    try { localStorage.setItem("schedule.showPrevMonthTail", String(visible)); }
    catch { /* A preferência continua válida nesta tela. */ }
  };
  const [viewDensity, setViewDensity] = useState("compact"); // 'compact' | 'detailed'
  const [advancedFiltersOpen, setAdvancedFiltersOpen] = useState(false);
  const [legendOpen, setLegendOpen] = useState(false);
  const [isExpandedFullscreen, setIsExpandedFullscreen] = useState(false);
  const [collapsedSectorIds, setCollapsedSectorIds] = useState(() => new Set());

  // Modo Edição (rascunho local em memória com auto-envio em 3 min, atalhos e resolução de conflitos)
  const [editModeActive, setEditModeActive] = useState(false);
  const [activeBrush, setActiveBrush] = useState("NONE");
  const [isMousePainting, setIsMousePainting] = useState(false);
  const brushStrokeRef = useRef(new Map());
  const [brushPreviewMap, setBrushPreviewMap] = useState({});
  const pendingEditsRef = useRef(new Map());
  const [pendingEditsMap, setPendingEditsMap] = useState({});
  const editDraftUndoRef = useRef([]);
  const [editDraftUndoCount, setEditDraftUndoCount] = useState(0);
  const [isSavingEditSession, setIsSavingEditSession] = useState(false);
  const [editSecondsLeft, setEditSecondsLeft] = useState(EDIT_MODE_AUTOSAVE_SECONDS);
  const [editConflictModal, setEditConflictModal] = useState(null);
  const [selectedCellKey, setSelectedCellKey] = useState(null);
  const [cellPopover, setCellPopover] = useState(null); // { emp, pos, isoDate, anchorRect }
  const [undoStack, setUndoStack] = useState([]);
  const [redoStack, setRedoStack] = useState([]);
  const pendingEditsCount = Object.keys(pendingEditsMap).length;

  // Modais Operacionais (Seções 11, 12, 14, 15 + Sugestões de Troca)
  const [impactReport, setImpactReport] = useState(null);
  const [swapTarget, setSwapTarget] = useState(null);
  const [swapSuggestOpen, setSwapSuggestOpen] = useState(false);
  const [swapSuggestForm, setSwapSuggestForm] = useState({
    targetEmpId: "",
    targetRestDate: "",
    candidateEmpId: "",
    candidateRestDate: "",
    reason: "",
  });
  const [swapSuggestBusy, setSwapSuggestBusy] = useState(false);
  const [swapSuggestErr, setSwapSuggestErr] = useState("");
  const [manualBuildModalOpen, setManualBuildModalOpen] = useState(false);
  const [manualCopySourceMonth, setManualCopySourceMonth] = useState(() =>
    getPreviousYearMonth(selectedYearMonth)
  );
  const [clearMonthModalOpen, setClearMonthModalOpen] = useState(false);
  const [clearConfirmChecked, setClearConfirmChecked] = useState(false);
  const [pendingEraseConfirm, setPendingEraseConfirm] = useState(null);
  const [eraseConfirmChecked, setEraseConfirmChecked] = useState(false);
  // Seletor de abrangência para todas as 7 operações de planejamento (Fase P3)
  const [planningScopeMode, setPlanningScopeMode] = useState("UNIT"); // 'UNIT' | 'SECTOR'
  const [planningTargetSectorId, setPlanningTargetSectorId] = useState("");
  const [planningConfirmOp, setPlanningConfirmOp] = useState(null); // null | { op: 'RECALC_CONT' | 'RECALC_ZERO' | 'LUNCH_BALANCE' | 'CLEAR' }
  const [validationModalData, setValidationModalData] = useState(null);
  const [reopenModalOpen, setReopenModalOpen] = useState(false);
  const [reopenReasonText, setReopenReasonText] = useState("");
  const [printPreviewOpen, setPrintPreviewOpen] = useState(false);
  const [validationNotice, setValidationNotice] = useState("");

  const notifyBlocked = useCallback(
    (message) => {
      setValidationNotice(message);
      if (onNotify) onNotify(message, "err");
    },
    [onNotify]
  );

  const prevYearMonth = useMemo(() => getPreviousYearMonth(selectedYearMonth), [selectedYearMonth]);
  const nextYearMonth = useMemo(() => getNextYearMonth(selectedYearMonth), [selectedYearMonth]);

  const monthDates = useMemo(() => listDatesInYearMonth(selectedYearMonth), [selectedYearMonth]);
  const prevTailDates = useMemo(
    () => listDatesInYearMonth(prevYearMonth).slice(-6),
    [prevYearMonth]
  );

  const sectorsById = useMemo(
    () => Object.fromEntries(db.sectors.map((s) => [s.id, s])),
    [db.sectors]
  );
  const sortedSectors = useMemo(() => sortSectorsPtBr(db.sectors || []), [db.sectors]);
  const shiftsById = useMemo(
    () => Object.fromEntries(db.workShifts.map((s) => [s.id, s])),
    [db.workShifts]
  );
  const rulesById = useMemo(
    () => Object.fromEntries(db.scheduleRules.map((r) => [r.id, r])),
    [db.scheduleRules]
  );
  const marketCalendarByDate = useMemo(
    () => planningCalendar(db.units,selectedUnitId,db.marketCalendarDays,selectedYearMonth),
    [db.units,db.marketCalendarDays,selectedUnitId,selectedYearMonth]
  );

  const allMonthEntries = useMemo(
    () => db.dailyEntriesByMonth[selectedYearMonth] || [],
    [db.dailyEntriesByMonth, selectedYearMonth]
  );
  // Colaboradores em rateio autorizados a constar na unidade selecionada
  const sharedRateioEmpIdsForUnit = useMemo(() => {
    const ids = new Set();
    for (const emp of db.employees || []) {
      if (emp.isSharedRateio && (emp.authorizedUnitIds || []).includes(selectedUnitId)) {
        ids.add(emp.id);
      }
    }
    const rateioPosIds = new Set(
      (db.workPositions || [])
        .filter(
          (p) =>
            p.isSharedRateio &&
            p.status !== "DEACTIVATED" &&
            (!Array.isArray(p.authorizedUnitIds) ||
              p.authorizedUnitIds.length === 0 ||
              p.authorizedUnitIds.includes(selectedUnitId))
        )
        .map((p) => p.id)
    );
    for (const a of db.allocations || []) {
      if (
        rateioPosIds.has(a.workPositionId) &&
        a.startDate <= `${selectedYearMonth}-31` &&
        (!a.endDate || a.endDate >= `${selectedYearMonth}-01`)
      ) {
        ids.add(a.employeeId);
      }
    }
    return ids;
  }, [db.employees, db.workPositions, db.allocations, selectedUnitId, selectedYearMonth]);

  const monthEntries = useMemo(
    () =>
      allMonthEntries.filter(
        (e) =>
          !e.unitId ||
          e.unitId === selectedUnitId ||
          sharedRateioEmpIdsForUnit.has(e.employeeId)
      ),
    [allMonthEntries, selectedUnitId, sharedRateioEmpIdsForUnit]
  );
  const prevMonthEntries = useMemo(
    () =>
      (db.dailyEntriesByMonth[prevYearMonth] || []).filter(
        (e) =>
          !e.unitId ||
          e.unitId === selectedUnitId ||
          sharedRateioEmpIdsForUnit.has(e.employeeId)
      ),
    [db.dailyEntriesByMonth, prevYearMonth, selectedUnitId, sharedRateioEmpIdsForUnit]
  );
  const nextMonthEntries = useMemo(
    () =>
      (db.dailyEntriesByMonth[nextYearMonth] || []).filter(
        (e) =>
          !e.unitId ||
          e.unitId === selectedUnitId ||
          sharedRateioEmpIdsForUnit.has(e.employeeId)
      ),
    [db.dailyEntriesByMonth, nextYearMonth, selectedUnitId, sharedRateioEmpIdsForUnit]
  );

  // Mapa rápido de pré-escalas de vagas abertas autorizadas (prevYearMonth + selectedYearMonth)
  const vacantPlansByPosDate = useMemo(() => {
    const map = {};
    const addList = (list) => {
      for (const vp of list || []) {
        if (!vp?.workPositionId || !vp?.workDate) continue;
        if (vp.unitId && vp.unitId !== selectedUnitId) {
          const posObj = (db.workPositions || []).find((p) => p.id === vp.workPositionId);
          if (!posObj?.isSharedRateio) continue;
        }
        if (!map[vp.workPositionId]) map[vp.workPositionId] = {};
        map[vp.workPositionId][vp.workDate] = vp;
      }
    };
    addList(db.vacantPositionPlansByMonth?.[prevYearMonth]);
    addList(db.vacantPositionPlansByMonth?.[selectedYearMonth]);
    return map;
  }, [db.vacantPositionPlansByMonth, db.workPositions, prevYearMonth, selectedYearMonth, selectedUnitId]);

  const entriesByEmpDate = useMemo(
    () =>
      projectVacationCells({
        entries: [...prevMonthEntries, ...monthEntries],
        dates: [...prevTailDates, ...monthDates],
        events: db.unavailabilityEvents,
        schedules: db.monthlySchedules,
        unitId: selectedUnitId,
        reconstructContext: {
          employees: db.employees || [],
          allocations: db.allocations || [],
          ruleAssignments: db.ruleAssignments || [],
          rulesById,
          marketCalendarByDate,
          dailyEntriesByMonth: db.dailyEntriesByMonth || {},
          cycleStates: db.cycleStates || [],
          workPositions: db.workPositions || [],
        },
      }),
    [
      prevMonthEntries,
      monthEntries,
      prevTailDates,
      monthDates,
      db.unavailabilityEvents,
      db.monthlySchedules,
      selectedUnitId,
      db.employees,
      db.allocations,
      db.ruleAssignments,
      rulesById,
      marketCalendarByDate,
      db.dailyEntriesByMonth,
      db.cycleStates,
      db.workPositions,
    ]
  );

  const orphanReconstructionSummary = useMemo(() => {
    let reconstructedCount = 0;
    let ambiguousCount = 0;
    for (const empDates of Object.values(entriesByEmpDate)) {
      for (const dt of monthDates) {
        const cell = empDates[dt];
        if (cell?.projectedFromOrphanVacation && cell?.vacationRestoreKind === "ENGINE_RECONSTRUCTED") {
          reconstructedCount += 1;
          if (cell.reconstructionAmbiguity) ambiguousCount += 1;
        }
      }
    }
    return { reconstructedCount, ambiguousCount };
  }, [entriesByEmpDate, monthDates]);

  const currentMonthlySchedule = useMemo(
    () =>
      (db.monthlySchedules || []).find(
        (ms) => ms.unitId === selectedUnitId && ms.yearMonth === selectedYearMonth
      ) || {
        unitId: selectedUnitId,
        yearMonth: selectedYearMonth,
        status: "DRAFT",
        versionNumber: 1,
        versionHistory: [],
        impactWarning: null,
      },
    [db.monthlySchedules, selectedUnitId, selectedYearMonth]
  );

  const isLockedPublished = isScheduleLockedForEditing(currentMonthlySchedule);
  const canSuggestSwap = canSuggestSwapBase && !isLockedPublished;
  const pendingSwapsForMonth = useMemo(
    () =>
      (pendingSwapRequests || []).filter(
        (r) =>
          r.unitId === selectedUnitId &&
          r.yearMonth === selectedYearMonth &&
          (r.status === "PENDING" || r.status === "IN_REVIEW")
      ),
    [pendingSwapRequests, selectedUnitId, selectedYearMonth]
  );

  // Validação e Conflitos em tempo real (Checklist de 10 níveis — Seção 12)
  const rotationRankByEmpId = useMemo(
    () =>
      computeEmployeeRotationRanks({
        employees: db.employees,
        allocations: db.allocations,
        workPositions: db.workPositions,
        ruleAssignments: db.ruleAssignments || [],
        rulesById,
        unitId: selectedUnitId,
        yearMonth: selectedYearMonth,
      }),
    [db.employees, db.allocations, db.workPositions, db.ruleAssignments, rulesById, selectedUnitId, selectedYearMonth]
  );

  const currentCycleStatesByEmpId = useMemo(
    () =>
      Object.fromEntries(
        (db.cycleStates || [])
          .filter((cs) => cs.yearMonth === selectedYearMonth)
          .map((cs) => [cs.employeeId, cs])
      ),
    [db.cycleStates, selectedYearMonth]
  );

  const projectedValidationEntries = useMemo(() => {
    const out = [];
    for (const empDates of Object.values(entriesByEmpDate)) {
      for (const dt of monthDates) {
        if (empDates[dt]) out.push(empDates[dt]);
      }
    }
    return out;
  }, [entriesByEmpDate, monthDates]);

  const validationChecklist = useMemo(
    () =>
      validateMonthlyScheduleChecklist({
        unitId: selectedUnitId,
        yearMonth: selectedYearMonth,
        employees: db.employees,
        allocations: db.allocations,
        ruleAssignments: db.ruleAssignments || [],
        rulesById,
        shiftsById,
        sectorsById,
        unitSectors: db.unitSectors,
        unavailabilityEvents: db.unavailabilityEvents,
        marketCalendarByDate,
        monthEntries: projectedValidationEntries,
        relatedEntries: db.dailyEntriesByMonth,
        previousMonthEntries: prevMonthEntries,
        existingCycleStates: (db.cycleStates || []).filter((cs) => cs.yearMonth === selectedYearMonth),
      }),
    [
      selectedUnitId,
      selectedYearMonth,
      db.employees,
      db.allocations,
      db.ruleAssignments,
      rulesById,
      shiftsById,
      sectorsById,
      db.unitSectors,
      db.unavailabilityEvents,
      marketCalendarByDate,
      projectedValidationEntries,
      db.dailyEntriesByMonth,
      prevMonthEntries,
      db.cycleStates,
    ]
  );

  // Índice rápido de erros/alertas por (employeeId, workDate) para sinalização direta na célula
  const conflictsByEmpDate = useMemo(() => {
    const map = {};
    for (const c of validationChecklist.allConflicts || []) {
      const empId = c.employeeId;
      const dt = c.workDate || c.date;
      if (!empId || !dt) continue;
      if (!map[empId]) map[empId] = {};
      if (!map[empId][dt]) map[empId][dt] = [];
      map[empId][dt].push(c);
    }
    return map;
  }, [validationChecklist.allConflicts]);

  const toggleSectorCollapse = (sectorId) => {
    setCollapsedSectorIds((prev) => {
      const next = new Set(prev);
      if (next.has(sectorId)) next.delete(sectorId);
      else next.add(sectorId);
      return next;
    });
  };

  const expandAllSectors = () => setCollapsedSectorIds(new Set());
  const collapseAllSectors = () =>
    setCollapsedSectorIds(new Set((db.sectors || []).map((s) => s.id)));

  // Empilha snapshot isolado por unidade para Desfazer / Refazer na sessão
  const pushUndoSnapshot = useCallback(
    (label) => {
      const empHomeById = new Map((db.employees || []).map((e) => [e.id, e.homeUnitId]));
      const snapshot = structuredClone(
        (db.dailyEntriesByMonth[selectedYearMonth] || []).filter(
          (e) => (e.unitId || empHomeById.get(e.employeeId) || selectedUnitId) === selectedUnitId
        )
      );
      setUndoStack((prev) => [
        ...prev.slice(-24),
        { label, unitId: selectedUnitId, yearMonth: selectedYearMonth, entries: snapshot },
      ]);
      setRedoStack([]);
    },
    [db.dailyEntriesByMonth, db.employees, selectedUnitId, selectedYearMonth]
  );

  const handleUndo = () => {
    if (!canEditSchedule || isLockedPublished || undoStack.length === 0) return;
    const last = undoStack[undoStack.length - 1];
    if (last.unitId && last.unitId !== selectedUnitId) return;
    const empHomeById = new Map((db.employees || []).map((e) => [e.id, e.homeUnitId]));
    const currentSnapshot = structuredClone(
      (db.dailyEntriesByMonth[last.yearMonth] || []).filter(
        (e) => (e.unitId || empHomeById.get(e.employeeId) || selectedUnitId) === selectedUnitId
      )
    );
    setRedoStack((prev) => [
      ...prev,
      { label: last.label, unitId: selectedUnitId, yearMonth: last.yearMonth, entries: currentSnapshot },
    ]);
    setUndoStack((prev) => prev.slice(0, -1));

    onMutateDb({
      permission: "EDIT_SCHEDULE",
      module: "ESCALA_MENSAL",
      action: "DESFAZER_EDICAO_ESCALA",
      entityType: "MONTHLY_SCHEDULE",
      entityId: `${selectedUnitId}_${last.yearMonth}`,
      unitId: selectedUnitId,
      yearMonth: last.yearMonth,
      summary: `Desfeita ação na escala (${last.label}) em ${last.yearMonth}.`,
      updater: (draft) => {
        const homeMap = new Map((draft.employees || []).map((e) => [e.id, e.homeUnitId]));
        const otherUnits = (draft.dailyEntriesByMonth[last.yearMonth] || []).filter(
          (e) => (e.unitId || homeMap.get(e.employeeId) || selectedUnitId) !== selectedUnitId
        );
        draft.dailyEntriesByMonth[last.yearMonth] = [...otherUnits, ...last.entries];
      },
    });
  };

  const handleRedo = () => {
    if (!canEditSchedule || isLockedPublished || redoStack.length === 0) return;
    const next = redoStack[redoStack.length - 1];
    if (next.unitId && next.unitId !== selectedUnitId) return;
    const empHomeById = new Map((db.employees || []).map((e) => [e.id, e.homeUnitId]));
    const currentSnapshot = structuredClone(
      (db.dailyEntriesByMonth[next.yearMonth] || []).filter(
        (e) => (e.unitId || empHomeById.get(e.employeeId) || selectedUnitId) === selectedUnitId
      )
    );
    setUndoStack((prev) => [
      ...prev,
      { label: next.label, unitId: selectedUnitId, yearMonth: next.yearMonth, entries: currentSnapshot },
    ]);
    setRedoStack((prev) => prev.slice(0, -1));

    onMutateDb({
      permission: "EDIT_SCHEDULE",
      module: "ESCALA_MENSAL",
      action: "REFAZER_EDICAO_ESCALA",
      entityType: "MONTHLY_SCHEDULE",
      entityId: `${selectedUnitId}_${next.yearMonth}`,
      unitId: selectedUnitId,
      yearMonth: next.yearMonth,
      summary: `Refeita ação na escala (${next.label}) em ${next.yearMonth}.`,
      updater: (draft) => {
        const homeMap = new Map((draft.employees || []).map((e) => [e.id, e.homeUnitId]));
        const otherUnits = (draft.dailyEntriesByMonth[next.yearMonth] || []).filter(
          (e) => (e.unitId || homeMap.get(e.employeeId) || selectedUnitId) !== selectedUnitId
        );
        draft.dailyEntriesByMonth[next.yearMonth] = [...otherUnits, ...next.entries];
      },
    });
  };

  const openPlanningOperationModal = (opKey) => {
    if (isLockedPublished) return;
    const defaultSector = filterSectorId || sortedSectors[0]?.id || "";
    setPlanningScopeMode(filterSectorId ? "SECTOR" : "UNIT");
    setPlanningTargetSectorId(defaultSector);
    if (opKey === "MANUAL_BUILD") {
      setManualCopySourceMonth(getPreviousYearMonth(selectedYearMonth));
      setPendingEraseConfirm(null);
      setEraseConfirmChecked(false);
      setManualBuildModalOpen(true);
    } else if (opKey === "CLEAR") {
      setClearConfirmChecked(false);
      setClearMonthModalOpen(true);
    } else {
      setPlanningConfirmOp({ op: opKey });
    }
  };

  const resolveEffectiveTargetSectorId = () =>
    planningScopeMode === "SECTOR" && planningTargetSectorId ? planningTargetSectorId : null;

  // Gera ou Recalcula a escala do mês selecionado com Continuidade Histórica (unidade inteira ou setor isolado)
  const handleGenerateMonthSchedule = (preserveManual = true, explicitTargetSectorId = null) => {
    if ((!canEditSchedule && !canRecalculate) || isLockedPublished) return;
    const targetSectorId = explicitTargetSectorId || null;
    const sectorLabel = targetSectorId ? sectorsById[targetSectorId]?.name || targetSectorId : "Toda a unidade";
    pushUndoSnapshot(
      `${preserveManual ? "Gerar com Continuidade" : "Recalcular do Zero"} (${sectorLabel})`
    );

    const initialPreserve = Boolean(preserveManual);

    const computeGenerationForDraft = (draft, shouldPreserve) =>
      computeUnitMonthGeneration({
        draft,
        selectedUnitId,
        selectedYearMonth,
        prevYearMonth,
        monthDates,
        rulesById,
        shiftsById,
        marketCalendarByDate,
        shouldPreserve,
        targetSectorId,
      });

    const previewResult = computeGenerationForDraft(db, initialPreserve);
    const scopeTag = targetSectorId ? `Setor "${sectorLabel}"` : "Toda a unidade";

    if (previewResult.scopeBoundaryConflicts?.length > 0) {
      const msg = previewResult.scopeBoundaryConflicts[0].message;
      setValidationNotice(`Conflito de fronteira setorial: ${msg}`);
      onNotify?.(msg, "err");
    }

    const summaryText =
      previewResult.changedCellsCount > 0
        ? `Escala de ${selectedYearMonth} (${scopeTag}) ${initialPreserve ? "gerada com continuidade" : "recalculada do zero"} (${prevYearMonth}): ${previewResult.changedCellsCount} célula(s) atualizada(s) (${previewResult.employeesCount} colaborador(es) · ${previewResult.restCount} folgas · ${previewResult.sundayIntervalCount} intervalos).`
        : `Escala de ${selectedYearMonth} (${scopeTag}) recalculada (${prevYearMonth}): todos os ${previewResult.employeesCount} colaborador(es) já estavam sincronizados com a regra.`;

    onMutateDb({
      permission: "RECALCULATE_PROJECTIONS",
      module: "ESCALA_MENSAL",
      action: initialPreserve ? "GERAR_ESCALA_COM_CONTINUIDADE" : "RECALCULAR_ESCALA_DO_ZERO",
      entityType: "MONTHLY_SCHEDULE",
      entityId: `${selectedUnitId}_${selectedYearMonth}`,
      unitId: selectedUnitId,
      yearMonth: selectedYearMonth,
      afterState: {
        sectorScope: targetSectorId ? "SECTOR" : "UNIT",
        sectorId: targetSectorId,
        sectorName: sectorLabel,
        preserveManual: initialPreserve,
        changedCellsCount: previewResult.changedCellsCount,
        employeesCount: previewResult.employeesCount,
        boundaryConflicts: previewResult.scopeBoundaryConflicts?.length || 0,
      },
      summary: summaryText,
      updater: (draft) => {
        const applied = computeGenerationForDraft(draft, previewResult.effectivePreserve);
        draft.dailyEntriesByMonth[selectedYearMonth] = applied.balancedAll;
        draft.cycleStates = applied.nextCycleStates;

        const existingHeader = draft.monthlySchedules.find(
          (ms) => ms.unitId === selectedUnitId && ms.yearMonth === selectedYearMonth
        );
        if (existingHeader) {
          existingHeader.status = "DRAFT";
          existingHeader.impactWarning = null;
          existingHeader.lastGeneratedAt = new Date().toISOString();
          delete existingHeader.validatedEntriesHash;
        } else {
          draft.monthlySchedules.push({
            id: `MS_${selectedUnitId}_${selectedYearMonth}`,
            unitId: selectedUnitId,
            yearMonth: selectedYearMonth,
            status: "DRAFT",
            versionNumber: 1,
            versionHistory: [],
            impactWarning: null,
            lastGeneratedAt: new Date().toISOString(),
          });
        }
      },
    });
    setImpactReport(null);
    setPlanningConfirmOp(null);
  };

  // Valida e prepara o descritor de edição de uma célula (usado tanto por edição pontual quanto por lote do Modo Pincel)
  const prepareCellEditDescriptor = useCallback(
    ({
      emp,
      pos,
      isoDate,
      targetStatus = null,
      targetLunchSlot = undefined,
      restoreAuto = false,
    }) => {
      if (!canEditSchedule || isLockedPublished) return null;

      // Pré-escala de vaga aberta autorizada (sem titular): bloqueia apenas FROZEN / DEACTIVATED / OPEN_UNPLANNED
      if (emp?.isVacantPlaceholder) {
        if (!pos || ["FROZEN", "DEACTIVATED", "OPEN_UNPLANNED"].includes(pos.status)) {
          notifyBlocked("Vaga congelada ou não autorizada — edição bloqueada.");
          return null;
        }
        const owningUnitId = pos.unitId || selectedUnitId;
        if (owningUnitId && owningUnitId !== selectedUnitId) {
          const ownerHeader = (db.monthlySchedules || []).find(
            (ms) => ms.unitId === owningUnitId && ms.yearMonth === selectedYearMonth
          );
          if (isScheduleLockedForEditing(ownerHeader)) {
            notifyBlocked(
              `Edição bloqueada: a unidade proprietária (${owningUnitId}) está com ${selectedYearMonth} PUBLICADA.`
            );
            return null;
          }
        }
        const curPlan = vacantPlansByPosDate[pos.id]?.[isoDate] || null;
        const curPlanStatus = curPlan?.status || "EMPTY";
        const nextPlanStatus = restoreAuto
          ? "EMPTY"
          : targetStatus !== null
            ? targetStatus
            : curPlanStatus;
        if (nextPlanStatus === curPlanStatus && !restoreAuto) return null;
        if (restoreAuto && !curPlan) return null;
        return {
          emp,
          pos,
          isoDate,
          isVacantPlan: true,
          workPositionId: pos.id,
          curEntry: curPlan,
          curStatus: curPlanStatus,
          nextStatus: nextPlanStatus,
          nextLunchSlot: null,
          restoreAuto,
          owningUnitId,
        };
      }

      const curEntry = entriesByEmpDate[emp.id]?.[isoDate];
      const curStatus = curEntry?.status || "T";
      if (["V", "LM", "INSS", "AT", "ADM", "DEM"].includes(curStatus)) return null;

      // Resolve a unidade proprietária única da partição (evita duplicação ou bloqueio silencioso em rateio)
      const owningUnitId = resolveCellOwningUnitId({
        currentEntry: curEntry,
        workPosition: pos,
        employee: emp,
        selectedUnitId,
      });

      if (owningUnitId && owningUnitId !== selectedUnitId) {
        const ownerHeader = (db.monthlySchedules || []).find(
          (ms) => ms.unitId === owningUnitId && ms.yearMonth === selectedYearMonth
        );
        if (isScheduleLockedForEditing(ownerHeader)) {
          const ownerName =
            (db.units || []).find((u) => u.id === owningUnitId)?.name || owningUnitId;
          notifyBlocked(
            `Edição bloqueada: o colaborador ${emp.fullName} está em posto rateado cuja unidade proprietária (${ownerName}) está com a competência ${selectedYearMonth} PUBLICADA.`
          );
          return null;
        }
      }

      const dow = getDayOfWeekISO(isoDate);
      const isSundayOrHoliday = isOperationalSundayOrHolidayDay({
        dow,
        marketDay: marketCalendarByDate[isoDate],
      });

      if (
        isCellModificationNoOp({
          currentEntry: curEntry,
          targetStatus,
          targetLunchSlot,
          restoreAuto,
          isSundayOrHoliday,
        })
      ) {
        return null;
      }

      const nextStatusCandidate = targetStatus !== null ? targetStatus : curStatus;
      if (!restoreAuto && nextStatusCandidate !== "EMPTY") {
        const editValidation = validateManualCellEdit({
          employee: emp,
          isoDate,
          targetStatus: nextStatusCandidate,
          allocations: db.allocations,
          ruleAssignments: db.ruleAssignments || [],
          rulesById,
          marketCalendarByDate,
          unavailabilityEvents: db.unavailabilityEvents || [],
        });
        if (!editValidation.allowed) {
          notifyBlocked(editValidation.message);
          return null;
        }
      }

      const nextStatus = targetStatus !== null ? targetStatus : curStatus;
      let nextLunchSlot =
        targetLunchSlot !== undefined ? targetLunchSlot : curEntry?.lunchSlot || null;
      if (nextStatus !== "T" && nextStatus !== "MEIO_EXP") {
        nextLunchSlot = null;
      } else if (isSundayOrHoliday && targetLunchSlot === undefined) {
        // Não atribui automaticamente faixa de almoço (1..4) ao marcar trabalho (T) no domingo
        nextLunchSlot = null;
      }

      return {
        emp,
        pos,
        isoDate,
        curEntry,
        curStatus,
        nextStatus,
        nextLunchSlot,
        restoreAuto,
        owningUnitId,
      };
    },
    [
      canEditSchedule,
      isLockedPublished,
      entriesByEmpDate,
      vacantPlansByPosDate,
      selectedUnitId,
      selectedYearMonth,
      db.monthlySchedules,
      db.units,
      db.allocations,
      db.ruleAssignments,
      db.unavailabilityEvents,
      marketCalendarByDate,
      rulesById,
      notifyBlocked,
    ]
  );

  // Persiste um lote (1 ou N células) em uma única transação de mutação (P4)
  const commitCellEditsBatch = useCallback(
    (
      descriptors,
      {
        skipUndoSnapshot = false,
        isBrushBatch = false,
        suppressReloadOnConflict = false,
        suppressConflictToast = false,
      } = {}
    ) => {
      if (!Array.isArray(descriptors) || descriptors.length === 0) return Promise.resolve(null);
      setValidationNotice("");

      if (!skipUndoSnapshot) {
        const undoLabel =
          descriptors.length === 1
            ? `Edição ${descriptors[0].emp.fullName} (${descriptors[0].isoDate})`
            : `Modo edição (${descriptors.length} células)`;
        pushUndoSnapshot(undoLabel);
      }

      const affectedUnitIds = Array.from(
        new Set(descriptors.map((d) => d.owningUnitId).filter(Boolean))
      );
      const primaryUnitId = affectedUnitIds[0] || selectedUnitId;
      const single = descriptors.length === 1 ? descriptors[0] : null;
      const action = single
        ? single.restoreAuto
          ? "RESTAURAR_CELULA_AUTOMATICA"
          : "EDICAO_DIRETA_CELULA"
        : isBrushBatch
          ? "EDICAO_EM_LOTE_MODO_EDICAO"
          : "EDICAO_EM_LOTE_CELULAS";

      const summary = single
        ? single.restoreAuto
          ? `Célula de ${single.emp.fullName} em ${single.isoDate} restaurada para o cálculo automático da regra.`
          : `Edição em ${single.isoDate} (${single.emp.fullName}): Status ${single.curStatus} → ${single.nextStatus}${single.nextLunchSlot ? ` | Almoço N 0${single.nextLunchSlot}` : ""}.`
        : `Edições salvas do Modo edição: ${descriptors.length} célula(s) atualizada(s) em ${selectedYearMonth}.`;

      return onMutateDb({
        permission: "EDIT_SCHEDULE",
        module: "ESCALA_MENSAL",
        action,
        entityType: single ? "DAILY_SCHEDULE_ENTRY" : "MONTHLY_SCHEDULE",
        entityId: single
          ? `${single.emp.id}_${single.isoDate}`
          : `${primaryUnitId}_${selectedYearMonth}`,
        unitId: primaryUnitId,
        unitIds: affectedUnitIds,
        yearMonth: selectedYearMonth,
        coalesceKey: `ESCALA_EDIT:${selectedUnitId}:${selectedYearMonth}`,
        suppressReloadOnConflict,
        suppressConflictToast,
        beforeState: single ? single.curEntry || null : null,
        afterState: single
          ? { status: single.nextStatus, lunchSlot: single.nextLunchSlot, unitId: single.owningUnitId }
          : {
              editedCellsCount: descriptors.length,
              unitIds: affectedUnitIds,
              cells: descriptors.slice(0, 20).map((d) => ({
                employeeId: d.emp.id,
                workDate: d.isoDate,
                status: d.restoreAuto ? "AUTO_RESTORE" : d.nextStatus,
                lunchSlot: d.nextLunchSlot,
              })),
            },
        summary,
        updater: (draft) => {
          const batchRes = applyCellEditsBatchToDraft({
            draft,
            selectedUnitId,
            selectedYearMonth,
            prevYearMonth,
            nextYearMonth,
            rulesById,
            marketCalendarByDate,
            rotationRankByEmpId,
            edits: descriptors,
          });
          if (batchRes.impactReports.length > 0) {
            setImpactReport(batchRes.impactReports[batchRes.impactReports.length - 1]);
          }
        },
      });
    },
    [
      pushUndoSnapshot,
      selectedUnitId,
      selectedYearMonth,
      prevYearMonth,
      nextYearMonth,
      rulesById,
      marketCalendarByDate,
      rotationRankByEmpId,
      onMutateDb,
    ]
  );

  // Acumula alterações no rascunho local do Modo Edição (zero requisições até salvar ou auto-envio de 3 min)
  const stageEditModeDescriptors = useCallback((descriptors) => {
    if (!Array.isArray(descriptors) || descriptors.length === 0) return;
    const wasEmpty = pendingEditsRef.current.size === 0;
    const prevSnapshot = new Map(pendingEditsRef.current);
    const nextMap = new Map(pendingEditsRef.current);
    let changed = false;

    for (const desc of descriptors) {
      const cellKey = `${desc.emp.id}|${desc.isoDate}`;
      const existing = nextMap.get(cellKey);
      const baseEntry = existing ? existing.baseEntry : desc.curEntry || null;
      const fallbackBase = desc.isVacantPlan ? "EMPTY" : "T";
      const baseStatus = baseEntry?.status || fallbackBase;
      const baseLunchSlot = baseEntry?.lunchSlot || null;

      const isRevertToBase =
        !desc.restoreAuto &&
        desc.nextStatus === baseStatus &&
        (desc.nextLunchSlot || null) === (baseLunchSlot || null);

      if (isRevertToBase) {
        if (existing) {
          nextMap.delete(cellKey);
          changed = true;
        }
        continue;
      }

      nextMap.set(cellKey, {
        ...desc,
        baseEntry,
        curEntry: baseEntry,
        curStatus: baseStatus,
      });
      changed = true;
    }

    if (!changed) return;

    editDraftUndoRef.current = [...editDraftUndoRef.current.slice(-29), prevSnapshot];
    setEditDraftUndoCount(editDraftUndoRef.current.length);
    pendingEditsRef.current = nextMap;
    setPendingEditsMap(Object.fromEntries(nextMap.entries()));
    setEditModeActive(true);
    setValidationNotice("");
    if (wasEmpty && nextMap.size > 0) {
      setEditSecondsLeft(EDIT_MODE_AUTOSAVE_SECONDS);
    }
  }, []);

  const clearEditSessionBuffer = useCallback(() => {
    pendingEditsRef.current = new Map();
    editDraftUndoRef.current = [];
    setEditDraftUndoCount(0);
    setPendingEditsMap({});
    setBrushPreviewMap({});
    brushStrokeRef.current = new Map();
    setEditSecondsLeft(EDIT_MODE_AUTOSAVE_SECONDS);
  }, []);

  const handleSaveEditSession = useCallback(
    async ({ exitAfterSave = true, isAutoSave = false } = {}) => {
      if (isSavingEditSession) return;
      const descriptors = Array.from(pendingEditsRef.current.values());
      if (descriptors.length === 0) {
        if (exitAfterSave) {
          setEditModeActive(false);
          setActiveBrush("NONE");
        }
        return;
      }

      setIsSavingEditSession(true);
      try {
        await commitCellEditsBatch(descriptors, {
          skipUndoSnapshot: false,
          isBrushBatch: descriptors.length > 1,
          suppressReloadOnConflict: true,
          suppressConflictToast: true,
        });
        clearEditSessionBuffer();
        if (exitAfterSave) {
          setEditModeActive(false);
          setActiveBrush("NONE");
        }
        if (isAutoSave) {
          onNotify?.(
            `Auto-salvamento concluído (${descriptors.length} alteração(ões) enviada(s)).`,
            "ok"
          );
        }
      } catch (err) {
        if (err?.code === "REVISION_CONFLICT") {
          // Recarrega em modo silencioso para NÃO desmontar a tela nem perder o rascunho local
          let pendingList = descriptors;
          for (let attempt = 0; attempt < 2; attempt += 1) {
            const freshDb = await onReloadDatabase?.({ silent: true });
            if (!freshDb) {
              onNotify?.(
                "Outro operador atualizou a escala e não foi possível carregar a versão mais recente. Suas alterações foram mantidas — tente salvar novamente.",
                "err"
              );
              return;
            }
            const reconciled = reconcileEditSessionConflicts({
              pendingDescriptors: pendingList,
              latestDailyEntriesByMonth: freshDb.dailyEntriesByMonth || {},
              latestVacantPositionPlansByMonth: freshDb.vacantPositionPlansByMonth || {},
            });

            if (reconciled.conflicts.length > 0) {
              const initialChoices = Object.fromEntries(
                reconciled.conflicts.map((c) => [c.cellKey, "KEEP_SERVER"])
              );
              setEditConflictModal({
                autoMerge: reconciled.autoMerge,
                conflicts: reconciled.conflicts,
                choices: initialChoices,
                exitAfterSave,
              });
              return;
            }

            if (reconciled.autoMerge.length === 0) {
              clearEditSessionBuffer();
              if (exitAfterSave) {
                setEditModeActive(false);
                setActiveBrush("NONE");
              }
              onNotify?.("As alterações já estavam sincronizadas com o servidor.", "ok");
              return;
            }

            try {
              await commitCellEditsBatch(reconciled.autoMerge, {
                skipUndoSnapshot: false,
                isBrushBatch: reconciled.autoMerge.length > 1,
                suppressReloadOnConflict: true,
                suppressConflictToast: true,
              });
              clearEditSessionBuffer();
              if (exitAfterSave) {
                setEditModeActive(false);
                setActiveBrush("NONE");
              }
              onNotify?.(
                "Alterações mescladas automaticamente com as atualizações de outro operador e salvas.",
                "ok"
              );
              return;
            } catch (retryErr) {
              if (retryErr?.code === "REVISION_CONFLICT" && attempt === 0) {
                pendingList = reconciled.autoMerge;
                continue;
              }
              onNotify?.(
                retryErr?.message ||
                  "Novo conflito durante o salvamento. Suas alterações foram mantidas — tente salvar novamente.",
                "err"
              );
              return;
            }
          }
          return;
        }
        onNotify?.(err?.message || "Erro ao salvar alterações do Modo edição.", "err");
      } finally {
        setIsSavingEditSession(false);
      }
    },
    [
      isSavingEditSession,
      commitCellEditsBatch,
      clearEditSessionBuffer,
      onReloadDatabase,
      onNotify,
    ]
  );

  const handleConfirmEditConflicts = useCallback(async () => {
    if (!editConflictModal || isSavingEditSession) return;
    const { autoMerge, conflicts, choices, exitAfterSave } = editConflictModal;
    const toApply = [
      ...autoMerge,
      ...conflicts
        .filter((c) => choices[c.cellKey] === "OVERWRITE")
        .map((c) => c.descriptor),
    ];

    setIsSavingEditSession(true);
    try {
      if (toApply.length > 0) {
        await commitCellEditsBatch(toApply, {
          skipUndoSnapshot: false,
          isBrushBatch: toApply.length > 1,
          suppressReloadOnConflict: false,
          suppressConflictToast: false,
        });
      }
      setEditConflictModal(null);
      clearEditSessionBuffer();
      if (exitAfterSave) {
        setEditModeActive(false);
        setActiveBrush("NONE");
      }
      const keptCount =
        conflicts.length - conflicts.filter((c) => choices[c.cellKey] === "OVERWRITE").length;
      onNotify?.(
        `Conflitos resolvidos: ${toApply.length} alteração(ões) salva(s)${keptCount > 0 ? ` · ${keptCount} mantida(s) do servidor` : ""}.`,
        "ok"
      );
    } catch (err) {
      onNotify?.(err?.message || "Não foi possível concluir a resolução de conflitos.", "err");
    } finally {
      setIsSavingEditSession(false);
    }
  }, [editConflictModal, isSavingEditSession, commitCellEditsBatch, clearEditSessionBuffer, onNotify]);

  const handleDiscardEditSession = useCallback(() => {
    if (
      pendingEditsRef.current.size > 0 &&
      !window.confirm(
        `Descartar ${pendingEditsRef.current.size} alteração(ões) não salva(s) do Modo edição?`
      )
    ) {
      return;
    }
    clearEditSessionBuffer();
    setEditModeActive(false);
    setActiveBrush("NONE");
  }, [clearEditSessionBuffer]);

  // Auto-envio a cada 3 minutos quando houver alterações pendentes no Modo Edição
  useEffect(() => {
    if (pendingEditsCount === 0 || isSavingEditSession || editConflictModal) return undefined;
    const timerId = setInterval(() => {
      setEditSecondsLeft((prev) => {
        if (prev <= 1) {
          handleSaveEditSession({ exitAfterSave: false, isAutoSave: true });
          return EDIT_MODE_AUTOSAVE_SECONDS;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(timerId);
  }, [pendingEditsCount, isSavingEditSession, editConflictModal, handleSaveEditSession]);

  // Aviso ao fechar/recarregar a aba com alterações locais não salvas
  useEffect(() => {
    if (pendingEditsCount === 0) return undefined;
    const handleBeforeUnload = (ev) => {
      ev.preventDefault();
      ev.returnValue = "Existem alterações não salvas no Modo edição da escala.";
      return ev.returnValue;
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [pendingEditsCount]);

  // Aplicação explícita de status ou faixa de almoço em uma célula (Popover ou Teclado)
  // Abre automaticamente o Modo Edição e acumula localmente até salvar
  const applyCellModification = useCallback(
    ({
      emp,
      pos,
      isoDate,
      targetStatus = null,
      targetLunchSlot = undefined,
      restoreAuto = false,
    }) => {
      const descriptor = prepareCellEditDescriptor({
        emp,
        pos,
        isoDate,
        targetStatus,
        targetLunchSlot,
        restoreAuto,
      });
      if (!descriptor) return;
      stageEditModeDescriptors([descriptor]);
    },
    [prepareCellEditDescriptor, stageEditModeDescriptors]
  );

  // Acumula células durante arraste rápido e envia ao rascunho local do Modo Edição ao soltar o mouse
  const stageBrushCell = useCallback(
    (emp, pos, isoDate) => {
      if (!emp || isLockedPublished || !canEditSchedule || activeBrush === "NONE") return;
      const curEntry = emp?.isVacantPlaceholder
        ? vacantPlansByPosDate[pos?.id]?.[isoDate]
        : entriesByEmpDate[emp.id]?.[isoDate];
      const curStatus = curEntry?.status || (emp?.isVacantPlaceholder ? "EMPTY" : "T");
      if (["V", "LM", "INSS", "AT", "ADM", "DEM"].includes(curStatus)) return;

      let params;
      if (activeBrush === "AUTO_RESTORE") {
        params = { emp, pos, isoDate, restoreAuto: true };
      } else {
        params = { emp, pos, isoDate, targetStatus: activeBrush };
      }

      const descriptor = prepareCellEditDescriptor(params);
      if (!descriptor) return;

      const cellKey = `${emp.id}|${isoDate}`;
      brushStrokeRef.current.set(cellKey, descriptor);
      setBrushPreviewMap((prev) => ({
        ...prev,
        [cellKey]: {
          status: descriptor.restoreAuto ? curStatus : descriptor.nextStatus,
          lunchSlot: descriptor.nextLunchSlot,
          restoreAuto: descriptor.restoreAuto,
        },
      }));
    },
    [isLockedPublished, canEditSchedule, activeBrush, entriesByEmpDate, vacantPlansByPosDate, prepareCellEditDescriptor]
  );

  const flushBrushStroke = useCallback(() => {
    setIsMousePainting(false);
    const pendingMap = brushStrokeRef.current;
    if (!pendingMap || pendingMap.size === 0) return;
    const descriptors = Array.from(pendingMap.values());
    brushStrokeRef.current = new Map();
    setBrushPreviewMap({});
    stageEditModeDescriptors(descriptors);
  }, [stageEditModeDescriptors]);

  useEffect(() => {
    if (!isMousePainting) return undefined;
    const handleGlobalMouseUp = () => {
      flushBrushStroke();
    };
    window.addEventListener("mouseup", handleGlobalMouseUp);
    return () => window.removeEventListener("mouseup", handleGlobalMouseUp);
  }, [isMousePainting, flushBrushStroke]);

  const openSwapSuggestionModal = useCallback(
    (prefill = null) => {
      if (!canSuggestSwap) return;
      const empId = prefill?.emp?.id || "";
      const restDate = prefill?.isoDate || "";
      setSwapSuggestErr("");
      setSwapSuggestForm({
        targetEmpId: empId,
        targetRestDate: restDate,
        candidateEmpId: "",
        candidateRestDate: "",
        reason: "",
      });
      setSwapSuggestOpen(true);
    },
    [canSuggestSwap]
  );

  // Clique em uma célula da grade: Pincel/Popover para RH; Sugestão de Troca para Gerente/Líder (se habilitada)
  const handleCellInteraction = (emp, pos, isoDate, ev, openPopover = false) => {
    if (!emp || isLockedPublished) return;
    const curEntry = emp?.isVacantPlaceholder
      ? vacantPlansByPosDate[pos?.id]?.[isoDate]
      : entriesByEmpDate[emp.id]?.[isoDate];
    const curStatus = curEntry?.status || (emp?.isVacantPlaceholder ? "EMPTY" : "T");
    if (["V", "LM", "INSS", "AT", "ADM", "DEM"].includes(curStatus)) return;

    const cellKey = `${emp.id}|${isoDate}`;
    setSelectedCellKey(cellKey);

    if (!canEditSchedule) {
      if (canSuggestSwap && (curStatus === "F" || curStatus === "A")) {
        openSwapSuggestionModal({ emp, isoDate });
      }
      return;
    }

    if (activeBrush !== "NONE" && !openPopover) {
      stageBrushCell(emp, pos, isoDate);
      return;
    }

    if (!openPopover) {
      // Botão esquerdo apenas seleciona/foca a célula para uso imediato dos atalhos (T/F/A/R/Del)
      setCellPopover(null);
      if (ev?.currentTarget && typeof ev.currentTarget.focus === "function") {
        ev.currentTarget.focus();
      }
      return;
    }

    const rect = ev.currentTarget.getBoundingClientRect();
    setCellPopover({
      emp,
      pos,
      isoDate,
      top: Math.min(window.innerHeight - 360, rect.bottom + 6),
      left: Math.min(window.innerWidth - 320, Math.max(12, rect.left - 80)),
    });
  };

  // Fluxo "Construir Escala Manual" (Seção 11.1 — 3 opções com suporte a abrangência por setor)
  const handleExecuteManualBuild = (mode, explicitTargetSectorId = null) => {
    if (!canEditSchedule || isLockedPublished) return;
    const targetSectorId =
      explicitTargetSectorId !== null ? explicitTargetSectorId : resolveEffectiveTargetSectorId();
    const sectorLabel = targetSectorId ? sectorsById[targetSectorId]?.name || targetSectorId : "Toda a unidade";
    pushUndoSnapshot(`Construir Escala Manual (${mode} · ${sectorLabel})`);

    onMutateDb({
      permission: "EDIT_SCHEDULE",
      module: "ESCALA_MENSAL",
      action: `CONSTRUIR_ESCALA_MANUAL_${mode}`,
      entityType: "MONTHLY_SCHEDULE",
      entityId: `${selectedUnitId}_${selectedYearMonth}`,
      unitId: selectedUnitId,
      yearMonth: selectedYearMonth,
      afterState: {
        mode,
        sectorScope: targetSectorId ? "SECTOR" : "UNIT",
        sectorId: targetSectorId,
        sectorName: sectorLabel,
        sourceMonth: mode === "COPY" ? manualCopySourceMonth : null,
      },
      summary:
        mode === "EMPTY"
          ? `Iniciada escala manual vazia para ${selectedYearMonth} (${selectedUnitId} · ${sectorLabel}), preservando férias, atestados, afastamentos, admissões e feriados fechados.`
          : mode === "COPY"
            ? `Escala manual de ${selectedYearMonth} (${sectorLabel}) inicializada copiando padrão de ${manualCopySourceMonth}, preservando indisponibilidades da competência.`
            : `Escala automática de ${selectedYearMonth} (${sectorLabel}) convertida em rascunho manual editável.`,
      updater: (draft) => {
        applyUnitManualBuild({
          draft,
          mode,
          selectedUnitId,
          selectedYearMonth,
          manualCopySourceMonth,
          monthDates,
          marketCalendarByDate,
          targetSectorId,
        });
      },
    });

    setManualBuildModalOpen(false);
  };

  // Fluxo "Limpar Lançamentos do Mês" (Seção 11.2 — unidade inteira ou setor isolado)
  const handleConfirmClearMonth = (explicitTargetSectorId = null) => {
    if (!canEditSchedule || isLockedPublished) return;
    clearEditSessionBuffer();
    const targetSectorId =
      explicitTargetSectorId !== null ? explicitTargetSectorId : resolveEffectiveTargetSectorId();
    const sectorLabel = targetSectorId ? sectorsById[targetSectorId]?.name || targetSectorId : "Toda a unidade";
    pushUndoSnapshot(`Limpar Lançamentos de ${selectedYearMonth} (${sectorLabel})`);

    const preview = previewPlanningOperationScope({
      db,
      operation: "CLEAR",
      selectedUnitId,
      selectedYearMonth,
      monthDates,
      targetSectorId,
      marketCalendarByDate,
    });

    onMutateDb({
      permission: "EDIT_SCHEDULE",
      module: "ESCALA_MENSAL",
      action: "LIMPAR_LANCAMENTOS_MES",
      entityType: "MONTHLY_SCHEDULE",
      entityId: `${selectedUnitId}_${selectedYearMonth}`,
      unitId: selectedUnitId,
      yearMonth: selectedYearMonth,
      afterState: {
        sectorScope: targetSectorId ? "SECTOR" : "UNIT",
        sectorId: targetSectorId,
        sectorName: sectorLabel,
        affectedEntriesCount: preview.affectedEntriesCount,
      },
      summary: `Limpos lançamentos operacionais de ${selectedYearMonth} (${selectedUnitId} · ${sectorLabel}), preservando férias, atestados, afastamentos, admissões e feriados fechados.`,
      updater: (draft) => {
        applyUnitClearMonth({
          draft,
          selectedUnitId,
          selectedYearMonth,
          targetSectorId,
        });
      },
    });
    setClearMonthModalOpen(false);
  };

  // Propagar recálculo para o mês seguinte impactado preservando edições manuais (Seção 14)
  const handleApplyImpactRecalculation = () => {
    if (!impactReport) return;
    const nextHeaderCur = (db.monthlySchedules || []).find(
      (ms) => ms.unitId === selectedUnitId && ms.yearMonth === impactReport.nextYearMonth
    );
    if (isScheduleLockedForEditing(nextHeaderCur)) {
      notifyBlocked(
        `A competência ${impactReport.nextYearMonth} (${selectedUnitId}) já está PUBLICADA. Solicite ou execute a reabertura formal antes de propagar o recálculo.`
      );
      return;
    }
    const emp = db.employees.find((e) => e.id === impactReport.employeeId);
    if (!emp) return;

    onMutateDb({
      permission: "RECALCULATE_PROJECTIONS",
      module: "ESCALA_MENSAL",
      action: "RECALCULAR_PERIODO_FUTURO_IMPACTADO",
      entityType: "MONTHLY_SCHEDULE",
      entityId: `${selectedUnitId}_${impactReport.nextYearMonth}`,
      unitId: selectedUnitId,
      yearMonth: impactReport.nextYearMonth,
      summary: `Recalculada escala futura de ${emp.fullName} em ${impactReport.nextYearMonth} após edição em ${selectedYearMonth}, preservando lançamentos manuais.`,
      updater: (draft) => {
        const curList = (draft.dailyEntriesByMonth[selectedYearMonth] || []).filter(
          (e) => e.employeeId === emp.id
        );
        const nextList = draft.dailyEntriesByMonth[impactReport.nextYearMonth] || [];
        const manualNextMap = {};
        nextList
          .filter((e) => e.employeeId === emp.id && e.origin === "MANUAL_OVERRIDE")
          .forEach((e) => {
            manualNextMap[e.workDate] = e;
          });

        const curCycle = (draft.cycleStates || []).find(
          (cs) => cs.employeeId === emp.id && cs.yearMonth === selectedYearMonth
        );
        const nextRanks = computeEmployeeRotationRanks({
          employees: draft.employees,
          allocations: draft.allocations,
          workPositions: draft.workPositions,
          ruleAssignments: draft.ruleAssignments || [],
          rulesById,
          unitId: selectedUnitId,
          yearMonth: impactReport.nextYearMonth,
        });

        const res = generateEmployeeScheduleForMonth({
          employee: emp,
          yearMonth: impactReport.nextYearMonth,
          allocations: draft.allocations,
          ruleAssignments: draft.ruleAssignments || [],
          rulesById,
          unavailabilityEvents: draft.unavailabilityEvents,
          marketCalendarByDate,
          previousMonthEntries: curList,
          previousCycleState: curCycle || null,
          employeeRotationRank: nextRanks[emp.id] ?? rotationRankByEmpId[emp.id] ?? 0,
          preserveManualOverrides: true,
          existingManualEntriesByDate: manualNextMap,
        });

        const unitNextEntries = res.entries.filter(
          (e) => (e.unitId || emp.homeUnitId) === selectedUnitId
        );
        draft.dailyEntriesByMonth[impactReport.nextYearMonth] = [
          ...nextList.filter(
            (e) => !(e.employeeId === emp.id && (!e.unitId || e.unitId === selectedUnitId))
          ),
          ...unitNextEntries,
        ];
      },
    });
    setImpactReport(null);
  };

  // Validar ou Publicar escala mensal (Seção 12)
  const handleOpenValidationModal = () => {
    setValidationModalData(validationChecklist);
  };

  const handleConfirmLifecycleChange = (newStatus) => {
    if (pendingEditsCount > 0) {
      notifyBlocked("Salve ou descarte as alterações do Modo edição antes de validar ou publicar a escala.");
      return;
    }
    if (newStatus === "PUBLISHED" && !canPublish) {
      notifyBlocked("A publicação oficial de escalas é exclusiva da Diretoria de RH.");
      return;
    }
    if (newStatus === "VALIDATED" && !canValidate && !canPublish) {
      notifyBlocked("Seu perfil não possui permissão para validar escalas.");
      return;
    }
    if (!validationChecklist.canValidate) {
      setValidationModalData(validationChecklist);
      return;
    }

    onMutateDb({
      permission: newStatus === "PUBLISHED" ? "PUBLISH_SCHEDULE" : "VALIDATE_SCHEDULE",
      module: "ESCALA_MENSAL",
      action: newStatus === "PUBLISHED" ? "PUBLICAR_ESCALA" : "VALIDAR_ESCALA",
      entityType: "MONTHLY_SCHEDULE",
      entityId: `${selectedUnitId}_${selectedYearMonth}`,
      unitId: selectedUnitId,
      yearMonth: selectedYearMonth,
      summary: `Escala mensal ${selectedYearMonth} (${selectedUnitId}) ${newStatus === "PUBLISHED" ? "PUBLICADA oficialmente" : "VALIDADA no checklist de 10 níveis"} (Versão #${currentMonthlySchedule.versionNumber || 1}).`,
      updater: (draft) => {
        applyUnitLifecycleUpdate({
          draft,
          selectedUnitId,
          selectedYearMonth,
          newStatus,
          validationChecklist,
        });
      },
    });
    setValidationModalData(null);
  };

  // Reabrir Escala Publicada com Justificativa Obrigatória e Nova Versão (Seção 15)
  const handleConfirmReopenPublished = () => {
    if (!canReopen) {
      notifyBlocked("A reabertura direta de escalas publicadas exige permissão REOPEN_SCHEDULE ou delegação ativa da Diretoria de RH.");
      return;
    }
    try {
      const reopened = reopenPublishedSchedule({
        monthlySchedule: currentMonthlySchedule,
        reason: reopenReasonText,
        actorEmail: currentUserEmail,
        actorRole: currentUserRole,
      });

      onMutateDb({
        permission: "REOPEN_SCHEDULE",
        module: "ESCALA_MENSAL",
        action: "REABRIR_ESCALA_PUBLICADA",
        entityType: "MONTHLY_SCHEDULE",
        entityId: `${selectedUnitId}_${selectedYearMonth}`,
        unitId: selectedUnitId,
        yearMonth: selectedYearMonth,
        beforeState: {
          status: currentMonthlySchedule.status,
          versionNumber: currentMonthlySchedule.versionNumber || 1,
        },
        afterState: {
          status: reopened.status,
          versionNumber: reopened.versionNumber,
          reopenReason: reopened.reopenReason,
        },
        summary: `Escala publicada de ${selectedYearMonth} (${selectedUnitId}) REABERTA para Versão #${reopened.versionNumber}. Justificativa: "${reopened.reopenReason}".`,
        updater: (draft) => {
          const idx = draft.monthlySchedules.findIndex(
            (x) => x.unitId === selectedUnitId && x.yearMonth === selectedYearMonth
          );
          if (idx >= 0) {
            draft.monthlySchedules[idx] = reopened;
          }
        },
      });
      setReopenModalOpen(false);
      setReopenReasonText("");
    } catch (err) {
      window.alert(err.message);
    }
  };

  // Troca bilateral de folga entre dois colaboradores do mesmo setor
  const handleExecuteSwap = (candidateEmp, candidateRestDate) => {
    if (!canEditSchedule || !swapTarget || isLockedPublished) return;
    const { emp: targetEmp, isoDate: targetRestDate } = swapTarget;

    const previewSwap = evaluateBilateralRestSwap({
      targetEmp,
      targetRestDate,
      candidateEmp,
      candidateRestDate,
      monthEntries,
      nextYearMonth,
      nextMonthEntries,
      allocations: db.allocations,
      ruleAssignments: db.ruleAssignments || [],
      rulesById,
      shiftsById,
      unavailabilityEvents: db.unavailabilityEvents,
      marketCalendarByDate,
      rotationRankByEmpId,
      cycleStatesByEmpId: currentCycleStatesByEmpId,
    });

    if (!previewSwap.allowed) {
      notifyBlocked(
        previewSwap.blockedReason || "Troca bilateral não permitida pela regra vigente."
      );
      return;
    }

    if (
      previewSwap.hasShiftPeriodMismatch &&
      typeof window !== "undefined" &&
      !window.confirm(
        `Atenção: ${targetEmp.fullName} (${previewSwap.targetShiftPeriod}) e ${candidateEmp.fullName} (${previewSwap.candidateShiftPeriod}) atuam em turnos distintos. Deseja confirmar a troca bilateral de folga mesmo assim?`
      )
    ) {
      return;
    }

    setValidationNotice("");
    pushUndoSnapshot(`Troca ${targetEmp.fullName} ↔ ${candidateEmp.fullName}`);

    onMutateDb({
      permission: "EDIT_SCHEDULE",
      module: "ESCALA_MENSAL",
      action: "TROCA_BILATERAL_FOLGA",
      entityType: "DAILY_SCHEDULE_ENTRY",
      entityId: `${targetEmp.id}_${candidateEmp.id}`,
      unitId: selectedUnitId,
      yearMonth: selectedYearMonth,
      summary: `Troca de folga realizada: ${targetEmp.fullName} cedeu folga do dia ${targetRestDate.slice(8, 10)} para ${candidateEmp.fullName} em troca do dia ${candidateRestDate.slice(8, 10)}.`,
      updater: (draft) => {
        const list = draft.dailyEntriesByMonth[selectedYearMonth] || [];
        const findEntry = (eId, dt) =>
          list.find(
            (x) =>
              x.employeeId === eId &&
              x.workDate === dt &&
              (!x.unitId || x.unitId === selectedUnitId)
          );

        const aRest = findEntry(targetEmp.id, targetRestDate);
        const aWork = findEntry(targetEmp.id, candidateRestDate);
        const bWork = findEntry(candidateEmp.id, targetRestDate);
        const bRest = findEntry(candidateEmp.id, candidateRestDate);

        if (aRest) {
          aRest.status = "T";
          aRest.origin = "MANUAL_OVERRIDE";
        }
        if (aWork) {
          aWork.status = "F";
          aWork.origin = "MANUAL_OVERRIDE";
          aWork.lunchSlot = null;
        }
        if (bWork) {
          bWork.status = "F";
          bWork.origin = "MANUAL_OVERRIDE";
          bWork.lunchSlot = null;
        }
        if (bRest) {
          bRest.status = "T";
          bRest.origin = "MANUAL_OVERRIDE";
        }

        const firstImpacted = previewSwap.impacts.find((imp) => imp.isImpacted);
        if (firstImpacted) {
          setImpactReport(firstImpacted);
          const nextHeader = draft.monthlySchedules.find(
            (ms) => ms.unitId === selectedUnitId && ms.yearMonth === nextYearMonth
          );
          if (nextHeader && nextHeader.status !== "PUBLISHED") {
            nextHeader.status = "IMPACTED_BY_PAST_CHANGE";
            nextHeader.impactWarning = `Troca bilateral entre ${targetEmp.fullName} e ${candidateEmp.fullName} impacta a projeção de ${nextYearMonth}.`;
          }
        }
      },
    });
    setSwapTarget(null);
  };

  const getNextMonthFirstRestLabel = (emp) => {
    if (!emp) return "—";
    const empIdx = db.employees.findIndex((x) => x.id === emp.id);
    const projectedDate = projectNextMonthFirstRestDate({
      employee: emp,
      nextYearMonth,
      nextMonthEntries,
      currentMonthEntries: monthEntries,
      allocations: db.allocations,
      ruleAssignments: db.ruleAssignments || [],
      rulesById,
      unavailabilityEvents: db.unavailabilityEvents,
      marketCalendarByDate,
      previousCycleState: currentCycleStatesByEmpId[emp.id] || null,
      employeeRotationRank: rotationRankByEmpId[emp.id] ?? Math.max(0, empIdx),
    });
    if (!projectedDate) return "—";
    return `FOLGA ${projectedDate.slice(8, 10)}/${projectedDate.slice(5, 7)}`;
  };

  // Agrupa postos e colaboradores por Setor na competência selecionada (ordenação visual alfabética pt-BR)
  // Inclui colaboradores em regime de RATEIO autorizados para a loja selecionada (constam em todas as lojas rateadas)
  const sectorsToRender = useMemo(() => {
    return sortedSectors
      .filter((sec) => !filterSectorId || sec.id === filterSectorId)
      .map((sec) => {
        const directUnitPositions = db.workPositions.filter(
          (p) =>
            p.unitId === selectedUnitId &&
            p.sectorId === sec.id &&
            p.status !== "DEACTIVATED"
        );
        const directPosIds = new Set(directUnitPositions.map((p) => p.id));
        const sharedRateioPositions = db.workPositions.filter((p) => {
          if (directPosIds.has(p.id) || p.sectorId !== sec.id || p.status === "DEACTIVATED") {
            return false;
          }
          const isRateioPosVisible =
            Boolean(p.isSharedRateio) &&
            (!Array.isArray(p.authorizedUnitIds) ||
              p.authorizedUnitIds.length === 0 ||
              p.authorizedUnitIds.includes(selectedUnitId));
          if (isRateioPosVisible) return true;
          const alloc = db.allocations.find(
            (a) =>
              a.workPositionId === p.id &&
              a.startDate <= `${selectedYearMonth}-31` &&
              (!a.endDate || a.endDate >= `${selectedYearMonth}-01`)
          );
          if (!alloc) return false;
          return sharedRateioEmpIdsForUnit.has(alloc.employeeId);
        });

        const positionsInSector = [...directUnitPositions, ...sharedRateioPositions]
          .map((pos) => {
            const alloc = positionAllocations(db,pos.id,monthDates[0],monthDates.at(-1))[0];
            const emp = alloc ? db.employees.find((e) => e.id === alloc.employeeId) : null;
            const shift = shiftsById[alloc?.workShiftId || pos.defaultShiftId];
            const monthEndIso = monthDates.at(-1);
            const effectiveRuleRefDate =
              alloc?.endDate && alloc.endDate < monthEndIso
                ? alloc.endDate
                : emp?.terminationDate && emp.terminationDate < monthEndIso
                  ? emp.terminationDate
                  : monthEndIso;
            const rule =
              (emp &&
                getEffectiveRuleForDate({
                  employeeId: emp.id,
                  isoDate: effectiveRuleRefDate,
                  allocations: db.allocations,
                  ruleAssignments: db.ruleAssignments || [],
                  rulesById,
                })) ||
              rulesById[alloc?.scheduleRuleId || pos.defaultRuleId];
            const empEntries = emp
              ? monthEntries.filter((e) => e.employeeId === emp.id)
              : [];
            const workloadSummary = emp
              ? calculateEmployeeMonthlyWorkload({
                  employeeEntries: empEntries,
                  allocations: db.allocations,
                  shiftsById,
                  marketCalendarByDate,
                })
              : null;

            return { pos, emp, alloc, shift, rule, workloadSummary, empEntries };
          })
          .filter((row) => {
            if (!showVacantPositions && !row.emp) return false;
            if (filterShiftPeriod && row.shift?.shiftPeriod !== filterShiftPeriod) return false;
            if (filterStatus) {
              if (!row.emp) return false;
              const hasTargetStatus = row.empEntries.some((e) => e.status === filterStatus);
              if (!hasTargetStatus) return false;
            }
            if (searchEmp.trim()) {
              const q = searchEmp.toLowerCase();
              const matchEmp = row.emp?.fullName.toLowerCase().includes(q);
              const matchPos = row.pos.title.toLowerCase().includes(q);
              return matchEmp || matchPos;
            }
            return true;
          });

        return {
          sector: sec,
          rows: positionsInSector,
        };
      })
      .filter((group) => group.rows.length > 0);
  }, [
    sortedSectors,
    db, monthDates,
    filterSectorId,
    selectedUnitId,
    selectedYearMonth,
    shiftsById,
    rulesById,
    monthEntries,
    marketCalendarByDate,
    showVacantPositions,
    filterShiftPeriod,
    filterStatus,
    searchEmp,
    sharedRateioEmpIdsForUnit,
  ]);

  const dayColWidth = viewDensity === "detailed" ? 44 : 34;

  const activeAdvancedFilterCount = [
    filterShiftPeriod,
    filterStatus,
    !showVacantPositions ? "no_vacant" : "",
  ].filter(Boolean).length;

  const clearAllFilters = () => {
    setFilterSectorId("");
    setSearchEmp("");
    setFilterShiftPeriod("");
    setFilterStatus("");
    setShowVacantPositions(true);
  };

  const handleExportCsv = () => {
    const headerCols = [
      "Setor",
      "Colaborador",
      "Regra",
      "Turno",
      ...monthDates.map((d) => d.slice(8, 10)),
      "Projecao_Prox_Mes",
    ];
    const csvLines = [headerCols.join(";")];
    for (const { sector, rows } of sectorsToRender) {
      for (const { emp, pos, shift, rule } of rows) {
        if (!emp) continue;
        const dayVals = monthDates.map((d) => {
          const holder = positionOccupant(db,pos.id,d);
          const en = holder ? entriesByEmpDate[holder.employeeId]?.[d] : null;
          const st = holder ? (en?.status || "EMPTY") : "DEM";
          if (en?.specialSunday && sundayLabel(en)) return sundayLabel(en);
          return en?.lunchSlot && (st === "T" || st === "MEIO_EXP")
            ? `${st}(N0${en.lunchSlot})`
            : st;
        });
        const rowVals = [
          sector.name,
          emp.fullName,
          rule?.code || "",
          shift ? formatShiftScheduleDisplay(shift).fullText : "",
          ...dayVals,
          getNextMonthFirstRestLabel(emp),
        ].map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`);
        csvLines.push(rowVals.join(";"));
      }
    }
    const blob = new Blob(["\uFEFF" + csvLines.join("\n")], {
      type: "text/csv;charset=utf-8;",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    const unitSlug = String(activeUnitObj?.code || activeUnitObj?.name || selectedUnitId)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-");
    a.download = `escala-${unitSlug}-${selectedYearMonth}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const handleRebalanceSundayLunch = (explicitTargetSectorId = null) => {
    if (!canEditSchedule || isLockedPublished) return;
    const targetSectorId = explicitTargetSectorId || null;
    const sectorLabel = targetSectorId ? sectorsById[targetSectorId]?.name || targetSectorId : "Toda a unidade";
    pushUndoSnapshot(`Balancear Almoços de Domingo/Feriado (${sectorLabel})`);
    onMutateDb({
      permission: "EDIT_SCHEDULE",
      module: "ESCALA_MENSAL",
      action: "BALANCEAR_ALMOCOS_DOMINGO",
      entityType: "MONTHLY_SCHEDULE",
      entityId: `${selectedUnitId}_${selectedYearMonth}`,
      unitId: selectedUnitId,
      yearMonth: selectedYearMonth,
      afterState: {
        sectorScope: targetSectorId ? "SECTOR" : "UNIT",
        sectorId: targetSectorId,
        sectorName: sectorLabel,
      },
      summary: `Redistribuídas faixas de almoço (1..4) em ${selectedYearMonth} (${selectedUnitId} · ${sectorLabel}).`,
      updater: (draft) => {
        applyUnitSundayLunchRebalance({
          draft,
          selectedUnitId,
          selectedYearMonth,
          shiftsById,
          targetSectorId,
        });
      },
    });
    setPlanningConfirmOp(null);
  };

  const handleGridCellKeyDown = (ev, emp, pos, isoDate) => {
    const tag = String(ev.target?.tagName || "").toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;

    if (ev.key === "Escape") {
      if (cellPopover) setCellPopover(null);
      else if (activeBrush !== "NONE") setActiveBrush("NONE");
      return;
    }

    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      handleCellInteraction(emp, pos, isoDate, ev, true);
      return;
    }

    // Atalhos diretos de teclado para edição rápida (ignora Ctrl/Cmd/Alt para preservar atalhos do navegador)
    if (
      canEditSchedule &&
      !isLockedPublished &&
      !ev.ctrlKey &&
      !ev.metaKey &&
      !ev.altKey
    ) {
      const k = String(ev.key || "").toLowerCase();
      if (k === "t") {
        ev.preventDefault();
        applyCellModification({ emp, pos, isoDate, targetStatus: "T" });
        return;
      }
      if (k === "f") {
        ev.preventDefault();
        applyCellModification({ emp, pos, isoDate, targetStatus: "F" });
        return;
      }
      if (k === "a") {
        ev.preventDefault();
        applyCellModification({ emp, pos, isoDate, targetStatus: "A" });
        return;
      }
      if (k === "r") {
        ev.preventDefault();
        applyCellModification({ emp, pos, isoDate, restoreAuto: true });
        return;
      }
      if (ev.key === "Delete" || ev.key === "Backspace") {
        ev.preventDefault();
        applyCellModification({ emp, pos, isoDate, targetStatus: "EMPTY" });
        return;
      }
    }

    if (!["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp"].includes(ev.key)) return;
    ev.preventDefault();
    const td = ev.currentTarget;
    const tr = td.parentElement;
    if (!tr) return;
    const colIndex = Array.from(tr.children).indexOf(td);
    let targetCell = null;
    if (ev.key === "ArrowRight") targetCell = td.nextElementSibling;
    else if (ev.key === "ArrowLeft") targetCell = td.previousElementSibling;
    else if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      let siblingRow = ev.key === "ArrowDown" ? tr.nextElementSibling : tr.previousElementSibling;
      while (siblingRow && siblingRow.dataset.sectorHeader === "true") {
        siblingRow =
          ev.key === "ArrowDown"
            ? siblingRow.nextElementSibling
            : siblingRow.previousElementSibling;
      }
      if (siblingRow && siblingRow.children[colIndex]) {
        targetCell = siblingRow.children[colIndex];
      }
    }
    if (targetCell && typeof targetCell.focus === "function" && targetCell.tabIndex >= 0) {
      targetCell.focus();
    }
  };

  const clearModalTargetSectorId = resolveEffectiveTargetSectorId();
  const clearModalPreview = clearMonthModalOpen && canEditSchedule
    ? previewPlanningOperationScope({
        db,
        operation: "CLEAR",
        selectedUnitId,
        selectedYearMonth,
        monthDates,
        targetSectorId: clearModalTargetSectorId,
        marketCalendarByDate,
      })
    : null;

  const activeUnitObj = (db.units || []).find((u) => u.id === selectedUnitId);
  const totalDayCols = (showPrevMonthTail ? prevTailDates.length : 0) + monthDates.length;

  // Dados auxiliares do modal de Sugestão de Troca (MANAGER / SECTOR_LEADER)
  const swapEligibleEmployees = useMemo(() => {
    const seen = new Set();
    const list = [];
    for (const secBlock of sectorsToRender) {
      for (const row of secBlock.rows || []) {
        if (row.emp && !seen.has(row.emp.id)) {
          seen.add(row.emp.id);
          list.push({ emp: row.emp, pos: row.pos, sector: secBlock.sector });
        }
      }
    }
    return list;
  }, [sectorsToRender]);

  const swapSuggestionPreview = useMemo(() => {
    if (!swapSuggestOpen) return null;
    const tEmp = (db.employees || []).find((e) => e.id === swapSuggestForm.targetEmpId);
    const cEmp = (db.employees || []).find((e) => e.id === swapSuggestForm.candidateEmpId);
    if (!tEmp || !cEmp || !swapSuggestForm.targetRestDate || !swapSuggestForm.candidateRestDate) {
      return null;
    }
    return evaluateBilateralRestSwap({
      targetEmp: tEmp,
      targetRestDate: swapSuggestForm.targetRestDate,
      candidateEmp: cEmp,
      candidateRestDate: swapSuggestForm.candidateRestDate,
      monthEntries,
      nextYearMonth,
      nextMonthEntries,
      allocations: db.allocations,
      ruleAssignments: db.ruleAssignments || [],
      rulesById,
      shiftsById,
      unavailabilityEvents: db.unavailabilityEvents,
      marketCalendarByDate,
      rotationRankByEmpId,
      cycleStatesByEmpId: currentCycleStatesByEmpId,
    });
  }, [
    swapSuggestOpen,
    swapSuggestForm,
    db.employees,
    db.allocations,
    db.ruleAssignments,
    db.unavailabilityEvents,
    monthEntries,
    nextYearMonth,
    nextMonthEntries,
    rulesById,
    shiftsById,
    marketCalendarByDate,
    rotationRankByEmpId,
    currentCycleStatesByEmpId,
  ]);

  const handleSubmitSwapSuggestion = async (e) => {
    e.preventDefault();
    if (!canSuggestSwap || !supabaseClient) return;
    const cleanReason = String(swapSuggestForm.reason || "").trim();
    if (!swapSuggestForm.targetEmpId || !swapSuggestForm.targetRestDate) {
      setSwapSuggestErr("Selecione o primeiro colaborador e a respectiva data de folga.");
      return;
    }
    if (!swapSuggestForm.candidateEmpId || !swapSuggestForm.candidateRestDate) {
      setSwapSuggestErr("Selecione o segundo colaborador e a respectiva data de folga.");
      return;
    }
    if (cleanReason.length < 10) {
      setSwapSuggestErr("Informe o Motivo da solicitação com no mínimo 10 caracteres.");
      return;
    }
    setSwapSuggestBusy(true);
    setSwapSuggestErr("");
    try {
      const tAlloc = getActiveAllocationOnDate(
        db.allocations,
        swapSuggestForm.targetEmpId,
        swapSuggestForm.targetRestDate
      );
      const cAlloc = getActiveAllocationOnDate(
        db.allocations,
        swapSuggestForm.candidateEmpId,
        swapSuggestForm.candidateRestDate
      );
      await ErpRepository.createSwapRequest(supabaseClient, {
        unitId: selectedUnitId,
        yearMonth: selectedYearMonth,
        targetEmployeeId: swapSuggestForm.targetEmpId,
        targetRestDate: swapSuggestForm.targetRestDate,
        candidateEmployeeId: swapSuggestForm.candidateEmpId,
        candidateRestDate: swapSuggestForm.candidateRestDate,
        targetSectorId: tAlloc?.sectorId || "",
        candidateSectorId: cAlloc?.sectorId || "",
        reason: cleanReason,
      });
      setSwapSuggestOpen(false);
      await onSwapRequestCreated?.();
      onNotify?.("Solicitação de troca encaminhada ao RH para análise.", "ok");
    } catch (err) {
      setSwapSuggestErr(err?.message || "Não foi possível enviar a solicitação de troca.");
    } finally {
      setSwapSuggestBusy(false);
    }
  };

  // Visão exclusiva do perfil EMPLOYEE: somente sua própria escala publicada
  if (isSelfEmployeeView) {
    const linkedEmpId = currentUser?.linkedEmployeeId || db.employees?.[0]?.id || "";
    const selfEmp = (db.employees || []).find((e) => e.id === linkedEmpId) || null;
    const isPublishedForEmployee = currentMonthlySchedule.status === "PUBLISHED";
    const selfAlloc = selfEmp
      ? getActiveAllocationOnDate(db.allocations, selfEmp.id, `${selectedYearMonth}-01`) ||
        (db.allocations || []).find((a) => a.employeeId === selfEmp.id)
      : null;
    const selfShift = selfAlloc ? shiftsById[selfAlloc.workShiftId] : null;
    const selfRule = selfAlloc ? rulesById[selfAlloc.scheduleRuleId] : null;
    const selfEntries = selfEmp && isPublishedForEmployee ? entriesByEmpDate[selfEmp.id] || {} : {};
    const selfRestDates = isPublishedForEmployee
      ? monthDates.filter((d) => ["F", "A", "FECHADO"].includes(selfEntries[d]?.status))
      : [];

    const handleExportOwnCsv = () => {
      if (!selfEmp || !isPublishedForEmployee) return;
      const lines = ["Data;Dia;Status;Horario;AlmoçoDomingo"];
      for (const d of monthDates) {
        const en = selfEntries[d];
        const st = en?.status || "T";
        const dow = getDayOfWeekISO(d);
        lines.push(
          [
            d.split("-").reverse().join("/"),
            DIAS_SEMANA_CURTO[dow],
            st,
            (en?.specialSunday && sundayLabel(en)) || (selfShift ? formatShiftScheduleDisplay(selfShift).fullText : ""),
            en?.lunchSlot ? FAIXAS_ALMOCO_DOMINGO[en.lunchSlot]?.horario || en.lunchSlot : "",
          ].join(";")
        );
      }
      const blob = new Blob(["\uFEFF" + lines.join("\n")], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `minha-escala-${selectedYearMonth}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    };

    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <div
          className="erp-surface no-print"
          style={{
            padding: "12px 16px",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 10,
          }}
        >
          <div>
            <strong style={{ fontSize: "var(--erp-text-lg)", color: "var(--erp-ink)" }}>
              Minha escala mensal · {selectedYearMonth}
            </strong>
            <div style={{ fontSize: 12, color: "var(--erp-ink-muted)", marginTop: 2 }}>
              {selfEmp ? `${selfEmp.fullName} · ${activeUnitObj?.name || selectedUnitId}` : "Colaborador vinculado"}
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <CompetencePicker value={selectedYearMonth} onChange={setSelectedYearMonth}
              db={db} unitId={selectedUnitId} own={isSelfEmployeeView} />
            {canExport && isPublishedForEmployee && (
              <>
                <Button variant="secondary" size="sm" icon="download" onClick={handleExportOwnCsv}>
                  Exportar CSV
                </Button>
                <Button variant="primary" size="sm" icon="printer" onClick={() => setPrintPreviewOpen(true)}>
                  Imprimir minha escala
                </Button>
              </>
            )}
          </div>
        </div>

        {!selfEmp ? (
          <div className="erp-surface" style={{ padding: 20, fontSize: 13, color: "var(--erp-ink-muted)" }}>
            Nenhum colaborador está vinculado à sua conta de usuário para exibição da escala.
          </div>
        ) : !isPublishedForEmployee ? (
          <div className="erp-surface" style={{ padding: 20 }}>
            <div style={{ fontWeight: 700, fontSize: 14, color: "var(--erp-ink)", marginBottom: 4 }}>
              Escala ainda não publicada oficialmente para {selectedYearMonth}
            </div>
            <div style={{ fontSize: 12.5, color: "var(--erp-ink-muted)" }}>
              A consulta individual é liberada automaticamente após a publicação oficial pela Diretoria de RH.
            </div>
          </div>
        ) : (
          <>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 10 }}>
              <div className="erp-surface" style={{ padding: "12px 14px" }}>
                <div style={{ fontSize: 11, fontWeight: 700, color: "var(--erp-ink-muted)" }}>HORÁRIO CONTRATUAL</div>
                <div style={{ fontSize: 14, fontWeight: 700, marginTop: 4 }}>
                  {selfShift ? formatShiftScheduleDisplay(selfShift).fullText : "Não informado"}
                </div>
                <div style={{ fontSize: 12, color: "var(--erp-ink-muted)", marginTop: 2 }}>
                  Regra: {selfRule ? `${selfRule.code} — ${selfRule.name}` : "Padrão"}
                </div>
              </div>
              <div className="erp-surface" style={{ padding: "12px 14px" }}>
                <div style={{ fontSize: 11, fontWeight: 700, color: "var(--erp-ink-muted)" }}>FOLGAS NESTE MÊS ({selfRestDates.length})</div>
                <div style={{ fontSize: 12.5, fontWeight: 600, marginTop: 4, display: "flex", flexWrap: "wrap", gap: 6 }}>
                  {selfRestDates.length === 0 ? (
                    <span style={{ color: "var(--erp-ink-muted)" }}>Nenhuma folga programada.</span>
                  ) : (
                    selfRestDates.map((d) => (
                      <Badge key={d} tone="info">
                        {d.split("-").reverse().join("/")} ({DIAS_SEMANA_CURTO[getDayOfWeekISO(d)]})
                      </Badge>
                    ))
                  )}
                </div>
              </div>
            </div>

            <div className="erp-surface" style={{ padding: 14, overflowX: "auto" }}>
              <table className="erp-table">
                <thead>
                  <tr>
                    <th>Dia</th>
                    <th>Semana</th>
                    <th>Status</th>
                    <th>Almoço domingo / feriado</th>
                  </tr>
                </thead>
                <tbody>
                  {monthDates.map((d) => {
                    const en = selfEntries[d];
                    const st = en?.status || "T";
                    const dow = getDayOfWeekISO(d);
                    return (
                      <tr key={d}>
                        <td style={{ fontWeight: 700 }}>{d.split("-").reverse().join("/")}</td>
                        <td>{DIAS_SEMANA_CURTO[dow]}</td>
                        <td>
                          <Badge tone={st === "F" || st === "A" ? "info" : st === "T" ? "success" : "neutral"}>
                            {(en?.specialSunday && sundayLabel(en)) || STATUS_CELULA_META[st]?.label || st}
                          </Badge>
                        </td>
                        <td>{en?.lunchSlot ? FAIXAS_ALMOCO_DOMINGO[en.lunchSlot]?.horario || en.lunchSlot : "—"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}

        {printPreviewOpen && isPublishedForEmployee && selfAlloc && (
          <SchedulePrintPreviewModal
            open
            onClose={() => setPrintPreviewOpen(false)}
            db={{ ...db, employees: selfEmp ? [selfEmp] : [], allocations: selfAlloc ? [selfAlloc] : [] }}
            unitId={selectedUnitId}
            yearMonth={selectedYearMonth}
            initialFilterSectorId={selfAlloc.sectorId}
          />
        )}
      </div>
    );
  }

  return (
    <div
      style={
        isExpandedFullscreen
          ? {
              position: "fixed",
              inset: 0,
              zIndex: 1800,
              background: "var(--erp-bg-canvas)",
              padding: "12px 16px",
              overflowY: "auto",
              display: "flex",
              flexDirection: "column",
              gap: 8,
            }
          : { display: "flex", flexDirection: "column", gap: 10 }
      }
      onMouseUp={flushBrushStroke}
    >
      {/* 1. CABEÇALHO OPERACIONAL COMPACTO */}
      {validationNotice && (
        <div
          role="alert"
          className="no-print"
          style={{
            padding: "9px 14px",
            borderRadius: 8,
            background: "#fef2f2",
            border: "1px solid #fecaca",
            color: "#991b1b",
            fontSize: 12,
            fontWeight: 600,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
          }}
        >
          <span>{validationNotice}</span>
          <button
            type="button"
            onClick={() => setValidationNotice("")}
            style={{
              border: "none",
              background: "transparent",
              color: "#991b1b",
              fontWeight: 700,
              cursor: "pointer",
            }}
          >
            Fechar
          </button>
        </div>
      )}
      <div
        className="erp-surface no-print"
        style={{
          padding: "10px 14px",
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <strong style={{ fontSize: "var(--erp-text-lg)", color: "var(--erp-ink)" }}>
            Escala mensal · {selectedYearMonth}
          </strong>
          <Badge tone="neutral">{activeUnitObj?.name || selectedUnitId}</Badge>
          <ScheduleStatusPill
            status={currentMonthlySchedule.status}
            version={currentMonthlySchedule.versionNumber || 1}
          />
          <button
            type="button"
            onClick={handleOpenValidationModal}
            className={`erp-badge ${
              validationChecklist.blockingErrors.length > 0
                ? "erp-badge--danger"
                : validationChecklist.operationalWarnings.length > 0
                  ? "erp-badge--warning"
                  : "erp-badge--success"
            }`}
            style={{ cursor: "pointer" }}
            title="Abrir diagnóstico completo de validação em 10 níveis"
          >
            {validationChecklist.blockingErrors.length} erros ·{" "}
            {validationChecklist.operationalWarnings.length} alertas
          </button>
          {syncStatus === "saving" && (
            <Badge tone="warning" dot>
              Gravando alterações...
            </Badge>
          )}
          {undoStack.length > 0 && syncStatus !== "saving" && (
            <span style={{ fontSize: 12, color: "var(--erp-ink-muted)" }}>
              {undoStack.length} ajuste(s) na sessão
            </span>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          {(canManageGovernance || currentUserRole === "HR") && supabaseClient && (
            <Button
              variant="secondary"
              size="sm"
              icon="shield"
              onClick={() => {
                refreshGovernanceState();
                setGovernanceModalOpen(true);
              }}
            >
              Governança
              {reopenRequestsList.filter((r) => r.status === "PENDING").length > 0
                ? ` (${reopenRequestsList.filter((r) => r.status === "PENDING").length})`
                : ""}
            </Button>
          )}
          {isLockedPublished ? (
            canReopen ? (
              <Button
                variant="secondary"
                size="sm"
                icon="unlock"
                onClick={() => setReopenModalOpen(true)}
              >
                Reabrir escala (nova versão)
              </Button>
            ) : canRequestReopen && supabaseClient ? (
              <Button
                variant="secondary"
                size="sm"
                icon="unlock"
                onClick={() => setReopenRequestModalOpen(true)}
              >
                Solicitar reabertura
              </Button>
            ) : null
          ) : currentMonthlySchedule.status === "VALIDATED" ? (
            canPublish ? (
              <Button
                variant="primary"
                size="sm"
                icon="check"
                onClick={() =>
                  pendingSwapsForMonth.length > 0
                    ? handleOpenValidationModal()
                    : handleConfirmLifecycleChange("PUBLISHED")
                }
              >
                Publicar escala oficial
              </Button>
            ) : null
          ) : canValidate ? (
            <Button
              variant="primary"
              size="sm"
              icon="shield"
              onClick={handleOpenValidationModal}
            >
              {validationChecklist.blockingErrors.length > 0
                ? `Revisar pendências (${validationChecklist.blockingErrors.length})`
                : "Validar escala mensal"}
            </Button>
          ) : null}

          <Button
            variant="tertiary"
            size="sm"
            icon={isExpandedFullscreen ? "minimize" : "maximize"}
            onClick={() => setIsExpandedFullscreen((v) => !v)}
            title={isExpandedFullscreen ? "Sair da tela ampliada" : "Ampliar área da grade"}
          >
            {isExpandedFullscreen ? "Reduzir" : "Ampliar"}
          </Button>
        </div>
      </div>

      {/* REV-06: Banner operacional de afastamentos emergenciais pendentes de revisão */}
      {revisionAlerts.length > 0 && (
        <div
          className="no-print"
          style={{
            padding: "10px 14px",
            borderRadius: 10,
            background: "#fffbeb",
            border: "1px solid #f59e0b",
            color: "#78350f",
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          <div style={{ fontWeight: 700, fontSize: 13 }}>
            Atenção operacional: {revisionAlerts.length} afastamento(s) emergencial(is) confirmado(s) aguardando revisão da escala ({selectedYearMonth})
          </div>
          {revisionAlerts.map((al) => {
            const empObj = (db.employees || []).find((e) => e.id === al.employee_id);
            return (
              <div
                key={al.id}
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  fontSize: 12,
                  padding: "6px 10px",
                  borderRadius: 6,
                  background: "#ffffff",
                  border: "1px solid #fde68a",
                }}
              >
                <span>
                  <strong>{empObj?.fullName || al.employee_id}</strong> — Indisponível ({al.event_type}) de{" "}
                  <strong>{al.start_date}</strong> até <strong>{al.end_date}</strong> (não considerar disponível operacionalmente).
                </span>
                {!isLockedPublished && (canEditSchedule || canRecalculate) && (
                  <div style={{ display: "flex", gap: 6 }}>
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={() => handleResolveRevisionAlert(al.id, "INCORPORATED")}
                    >
                      Incorporar e encerrar pendência
                    </Button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <SundayPlanning key={selectedUnitId+selectedYearMonth} db={db} unit={selectedUnitId} month={selectedYearMonth}
        allowed={!isLockedPublished && (isMasterUnrestricted || hasPermission(effectivePerms, "RECALCULATE_PROJECTIONS"))}
        onMutateDb={onMutateDb}/>

      {/* 2. BARRA DE FILTROS + FERRAMENTAS ORGANIZADAS POR FINALIDADE */}
      <div
        className="erp-surface no-print"
        style={{ padding: "8px 12px", display: "flex", flexDirection: "column", gap: 8 }}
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
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
            <CompetencePicker value={selectedYearMonth} onChange={setSelectedYearMonth}
              db={db} unitId={selectedUnitId} own={isSelfEmployeeView} />
            <select
              aria-label="Filtrar por setor"
              value={filterSectorId}
              onChange={(e) => setFilterSectorId(e.target.value)}
              className="erp-select erp-select--sm"
              style={{ width: 195 }}
            >
              <option value="">Todos os setores</option>
              {sortedSectors.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
            <SearchInput
              size="sm"
              value={searchEmp}
              onChange={setSearchEmp}
              onClear={() => setSearchEmp("")}
              placeholder="Colaborador ou posto..."
              style={{ width: 195 }}
            />
            <Button
              variant="secondary"
              size="sm"
              icon="filter"
              onClick={() => setAdvancedFiltersOpen((v) => !v)}
            >
              Filtros{activeAdvancedFilterCount > 0 ? ` (${activeAdvancedFilterCount})` : ""}
            </Button>
            {(filterSectorId || searchEmp || activeAdvancedFilterCount > 0) && (
              <Button variant="tertiary" size="sm" icon="x" onClick={clearAllFilters}>
                Limpar
              </Button>
            )}
          </div>

          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            {(canEditSchedule || canRecalculate) && !isLockedPublished && (
              <PopoverMenu
                trigger={({ toggle }) => (
                  <Button
                    variant="secondary"
                    size="sm"
                    icon="refresh"
                    iconRight="chevronDown"
                    disabled={isLockedPublished}
                    onClick={toggle}
                  >
                    Planejamento
                  </Button>
                )}
                items={[
                  {
                    id: "gen_cont",
                    icon: "refresh",
                    label: `Gerar com continuidade (${prevYearMonth})...`,
                    onClick: () => openPlanningOperationModal("RECALC_CONT"),
                  },
                  {
                    id: "gen_cont_full",
                    icon: "refresh",
                    label: `Recalcular competência do zero (${prevYearMonth})...`,
                    onClick: () => openPlanningOperationModal("RECALC_ZERO"),
                  },
                  ...(canEditSchedule
                    ? [
                        { separator: true },
                        {
                          id: "lunch_bal",
                          icon: "clock",
                          label: "Balancear intervalos de domingo (1 a 4)...",
                          onClick: () => openPlanningOperationModal("LUNCH_BALANCE"),
                        },
                        {
                          id: "manual_build",
                          icon: "trash",
                          label: "Apagar escala...",
                          danger: true,
                          onClick: () => openPlanningOperationModal("MANUAL_BUILD"),
                        },
                      ]
                    : []),
                ]}
              />
            )}

            {canEditSchedule && !isLockedPublished && (
              <>
                <Button
                  variant={editModeActive ? "primary" : "secondary"}
                  size="sm"
                  icon="edit"
                  disabled={isLockedPublished}
                  onClick={() => {
                    if (editModeActive && pendingEditsCount > 0) {
                      handleSaveEditSession({ exitAfterSave: true });
                      return;
                    }
                    setEditModeActive((prev) => {
                      const next = !prev;
                      if (!next) setActiveBrush("NONE");
                      return next;
                    });
                  }}
                >
                  {editModeActive
                    ? pendingEditsCount > 0
                      ? `Modo edição (${pendingEditsCount})`
                      : "Modo edição ativo"
                    : "Modo edição"}
                </Button>

                <Button
                  variant="secondary"
                  size="sm"
                  icon="undo"
                  disabled={
                    isLockedPublished ||
                    (pendingEditsCount > 0 ? editDraftUndoCount === 0 : undoStack.length === 0)
                  }
                  onClick={() => {
                    if (editDraftUndoRef.current.length > 0) {
                      const prevSnap = editDraftUndoRef.current.pop();
                      setEditDraftUndoCount(editDraftUndoRef.current.length);
                      pendingEditsRef.current = prevSnap;
                      setPendingEditsMap(Object.fromEntries(prevSnap.entries()));
                      return;
                    }
                    handleUndo();
                  }}
                  title={
                    editDraftUndoCount > 0
                      ? "Desfazer última edição local"
                      : undoStack.length
                        ? `Desfazer: ${undoStack[undoStack.length - 1].label}`
                        : "Nada para desfazer"
                  }
                />
                <Button
                  variant="secondary"
                  size="sm"
                  icon="redo"
                  disabled={isLockedPublished || redoStack.length === 0}
                  onClick={handleRedo}
                  title="Refazer última edição"
                />
              </>
            )}

            {canSuggestSwap && (
              <Button
                variant="primary"
                size="sm"
                icon="swap"
                onClick={() => openSwapSuggestionModal()}
              >
                Sugerir troca de folga
              </Button>
            )}

            <Button
              variant="secondary"
              size="sm"
              icon="shield"
              onClick={handleOpenValidationModal}
            >
              Validação
            </Button>

            <PopoverMenu
              trigger={({ toggle }) => (
                <Button
                  variant="secondary"
                  size="sm"
                  icon="eye"
                  iconRight="chevronDown"
                  onClick={toggle}
                >
                  Exibição
                </Button>
              )}
              items={[
                {
                  id: "previous_month",
                  icon: "eye",
                  label: showPrevMonthTail
                    ? "Ocultar dias da competência anterior"
                    : "Mostrar dias da competência anterior",
                  onClick: () => changePrevMonthTail(!showPrevMonthTail),
                },
                {
                  id: "density",
                  icon: "layers",
                  label:
                    viewDensity === "compact"
                      ? "Alternar para modo detalhado (+Horas)"
                      : "Alternar para modo compacto",
                  onClick: () =>
                    setViewDensity((d) => (d === "compact" ? "detailed" : "compact")),
                },
                {
                  id: "expand_all",
                  icon: "chevronDown",
                  label: "Expandir todos os setores",
                  onClick: expandAllSectors,
                },
                {
                  id: "collapse_all",
                  icon: "chevronRight",
                  label: "Recolher todos os setores",
                  onClick: collapseAllSectors,
                },
                { separator: true },
                {
                  id: "legend",
                  icon: "info",
                  label: legendOpen ? "Ocultar legenda de siglas" : "Exibir legenda de siglas",
                  onClick: () => setLegendOpen((v) => !v),
                },
              ]}
            />

            {canExport && (
              <PopoverMenu
                trigger={({ toggle }) => (
                  <Button
                    variant="secondary"
                    size="sm"
                    icon="printer"
                    iconRight="chevronDown"
                    onClick={toggle}
                  >
                    Documentos
                  </Button>
                )}
                items={[
                  {
                    id: "print_preview",
                    icon: "printer",
                    label: "Imprimir / Visualizar escala (A4 Paisagem)",
                    onClick: () => setPrintPreviewOpen(true),
                  },
                  {
                    id: "export_pdf_direct",
                    icon: "fileText",
                    label: "Salvar em PDF (Escala completa A4)",
                    onClick: () => {
                      const doc = buildSchedulePrintDocument({
                        db,
                        unitId: selectedUnitId,
                        yearMonth: selectedYearMonth,
                        sectorScope: "ALL",
                        includeJourneyDetails: false,
                      });
                      downloadSchedulePdf(doc);
                    },
                  },
                  { separator: true },
                  {
                    id: "export_csv",
                    icon: "download",
                    label: "Exportar competência (CSV)",
                    onClick: handleExportCsv,
                  },
                  ...(isLockedPublished && canReopen
                    ? [
                        { separator: true },
                        {
                          id: "reopen",
                          icon: "unlock",
                          label: "Reabrir escala publicada...",
                          onClick: () => setReopenModalOpen(true),
                        },
                      ]
                    : []),
                ]}
              />
            )}

            {canEditSchedule && !isLockedPublished && (
              <PopoverMenu
                trigger={({ toggle }) => (
                  <Button
                    variant="tertiary"
                    size="sm"
                    icon="more"
                    onClick={toggle}
                    title="Ações avançadas"
                  />
                )}
                items={[
                  {
                    id: "regen_overwrite",
                    icon: "refresh",
                    label: "Recalcular descartando ajustes manuais...",
                    danger: true,
                    onClick: () => openPlanningOperationModal("RECALC_ZERO"),
                  },
                  { separator: true },
                  {
                    id: "clear_month",
                    icon: "trash",
                    label: "Limpar lançamentos da competência...",
                    danger: true,
                    onClick: () => openPlanningOperationModal("CLEAR"),
                  },
                ]}
              />
            )}
          </div>
        </div>

        {advancedFiltersOpen && (
          <div
            style={{
              paddingTop: 8,
              borderTop: "1px solid var(--erp-border)",
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              gap: 14,
              fontSize: 12,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <span style={{ fontWeight: 600, color: "var(--erp-ink-secondary)" }}>Turno:</span>
              <select
                value={filterShiftPeriod}
                onChange={(e) => setFilterShiftPeriod(e.target.value)}
                className="erp-select erp-select--sm"
              >
                <option value="">Todos</option>
                <option value="MANHÃ">Manhã</option>
                <option value="TARDE">Tarde</option>
              </select>
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <span style={{ fontWeight: 600, color: "var(--erp-ink-secondary)" }}>Ocorrência:</span>
              <select
                value={filterStatus}
                onChange={(e) => setFilterStatus(e.target.value)}
                className="erp-select erp-select--sm"
              >
                <option value="">Todas</option>
                <option value="F">Com folga normal (F)</option>
                <option value="A">Com folga adicional (A)</option>
                <option value="V">Em férias (FÉR)</option>
                <option value="AT">Atestado Médico (AT)</option>
                <option value="INSS">Afastamento INSS / LM</option>
                <option value="EMPTY">Com células vazias (—)</option>
              </select>
            </div>

            <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={showPrevMonthTail}
                onChange={(e) => changePrevMonthTail(e.target.checked)}
              />
              Mostrar últimos 6 dias do mês anterior
            </label>

            <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={showVacantPositions}
                onChange={(e) => setShowVacantPositions(e.target.checked)}
              />
              Exibir postos vagos / congelados
            </label>
          </div>
        )}

        {editModeActive && !isLockedPublished && (
          <div
            style={{
              padding: "8px 10px",
              borderRadius: 6,
              background: pendingEditsCount > 0 ? "#FFFBEB" : "var(--erp-surface-subtle)",
              border:
                pendingEditsCount > 0
                  ? "1px solid #F59E0B"
                  : "1px solid var(--erp-brand-blue-border)",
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
              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                <Badge tone={pendingEditsCount > 0 ? "warning" : "brand"}>
                  {pendingEditsCount > 0
                    ? `Modo edição · ${pendingEditsCount} alteração(ões) não salva(s)`
                    : "Modo edição ativo"}
                </Badge>
                {pendingEditsCount > 0 && (
                  <span style={{ fontSize: 11, fontWeight: 600, color: "#92400E" }}>
                    Auto-envio em {formatEditCountdown(editSecondsLeft)}
                  </span>
                )}
                <span style={{ fontSize: 11, color: "#475569" }}>
                  Clique esq.: selecionar · Botão dir.: menu · Atalhos: <strong>T</strong> trabalho ·{" "}
                  <strong>F</strong> folga · <strong>A</strong> adicional · <strong>R</strong>{" "}
                  restaurar · <strong>Del</strong> limpar
                </span>
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                {pendingEditsCount > 0 && (
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={isSavingEditSession}
                    onClick={handleDiscardEditSession}
                  >
                    Descartar
                  </Button>
                )}
                <Button
                  variant={pendingEditsCount > 0 ? "primary" : "tertiary"}
                  size="sm"
                  icon={pendingEditsCount > 0 ? "check" : "x"}
                  disabled={isSavingEditSession}
                  onClick={() => handleSaveEditSession({ exitAfterSave: true })}
                >
                  {isSavingEditSession
                    ? "Salvando..."
                    : pendingEditsCount > 0
                      ? `Salvar e sair (${pendingEditsCount})`
                      : "Sair do modo edição"}
                </Button>
              </div>
            </div>

            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 5 }}>
              <span style={{ fontSize: 11, fontWeight: 700, color: "var(--erp-brand-blue)" }}>
                Arrastar/clicar rápido (opcional):
              </span>
              <button
                type="button"
                onClick={() => setActiveBrush("NONE")}
                className={`erp-btn erp-btn--sm ${
                  activeBrush === "NONE" ? "erp-btn--primary" : "erp-btn--secondary"
                }`}
              >
                Selecionar (atalhos)
              </button>
              {BRUSH_TOOLS.map((tool) => {
                const isSelected = activeBrush === tool.id;
                return (
                  <button
                    key={tool.id}
                    type="button"
                    onClick={() => setActiveBrush(tool.id)}
                    className={`erp-btn erp-btn--sm ${
                      isSelected ? "erp-btn--primary" : "erp-btn--secondary"
                    }`}
                  >
                    {tool.label}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {legendOpen && (
          <div
            style={{
              paddingTop: 8,
              borderTop: "1px solid var(--erp-border)",
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              gap: 12,
              fontSize: 12,
            }}
          >
            <LegendItem bg="#ffffff" color="#15803d" text="T · Trabalhando" />
            <LegendItem bg="#2B5690" color="#ffffff" text="F · Folga normal" />
            <LegendItem bg="#5B21B6" color="#ffffff" text="A · Folga adicional" />
            <LegendItem bg="#fef3c7" color="#92400e" text="1/2 · Meio expediente" />
            <LegendItem bg="#fee2e2" color="#991b1b" text="FECH · Mercado fechado" />
            <LegendItem bg="#B91C1C" color="#ffffff" text="FÉR (Férias)" />
            <LegendItem bg="#C2410C" color="#ffffff" text="AT (Atestado)" />
            <LegendItem bg="#6D28D9" color="#ffffff" text="LM / INSS" />
            <span style={{ color: "var(--erp-ink-muted)" }}>
              Faixas de almoço (Dom/Feriado): <strong>1</strong> (09–10h) ·{" "}
              <strong>2</strong> (10–11h) · <strong>3</strong> (11–12h) ·{" "}
              <strong>4</strong> (12–13h)
            </span>
            <span style={{ color: "var(--erp-ink-muted)" }}>
              Jornada:{" "}
              <span style={{ color: "var(--erp-ink, #0F1E36)", fontWeight: 600 }}>
                Entrada – Saída normal
              </span>{" "}
              <strong style={{ color: "#92400E" }}>(Saída c/ H.E.)</strong>
            </span>
          </div>
        )}
      </div>

      {monthEntries.length === 0 && sectorsToRender.length > 0 && !isLockedPublished && (canEditSchedule || canRecalculate) && (
        <div
          className="erp-alert erp-alert--info no-print"
          style={{
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 10,
          }}
        >
          <div>
            <div style={{ fontWeight: 700 }}>
              Competência {selectedYearMonth} ainda não possui lançamentos gerados para esta unidade
            </div>
            <div style={{ fontSize: 12 }}>
              Gere automaticamente a escala aplicando as regras de trabalho, folgas, intervalos de domingo e continuidade histórica de <strong>{prevYearMonth}</strong>.
            </div>
          </div>
          <Button
            variant="primary"
            size="sm"
            icon="refresh"
            onClick={() => handleGenerateMonthSchedule(false)}
          >
            Gerar escala com continuidade ({prevYearMonth})
          </Button>
        </div>
      )}

      {orphanReconstructionSummary.reconstructedCount > 0 && (
        <div
          className={`erp-alert ${
            orphanReconstructionSummary.ambiguousCount > 0
              ? "erp-alert--warning"
              : "erp-alert--info"
          } no-print`}
          style={{ alignItems: "center", flexWrap: "wrap", gap: 8 }}
        >
          <div>
            <div style={{ fontWeight: 700 }}>
              {orphanReconstructionSummary.reconstructedCount} dia(s) de férias antigas reconstruído(s) deterministicamente na exibição
            </div>
            <div style={{ fontSize: 12 }}>
              Férias removidas ou encurtadas sem registro anterior salvo foram reconstruídas pelo motor (sem alterar o banco e sem criar ajustes manuais).
              {orphanReconstructionSummary.ambiguousCount > 0
                ? ` ${orphanReconstructionSummary.ambiguousCount} dia(s) possuem ambiguidade (ex.: ausência de âncora histórica) e estão sinalizados em âmbar para conferência.`
                : " Todas as células reconstruídas possuem continuidade determinística completa."}
            </div>
          </div>
        </div>
      )}

      {currentMonthlySchedule.status === "IMPACTED_BY_PAST_CHANGE" &&
        currentMonthlySchedule.impactWarning && (
          <div
            className="erp-alert erp-alert--warning no-print"
            style={{ alignItems: "center", flexWrap: "wrap", gap: 8 }}
          >
            <div>
              <div style={{ fontWeight: 700 }}>
                Competência sinalizada por alteração em mês anterior
              </div>
              <div style={{ fontSize: 12 }}>{currentMonthlySchedule.impactWarning}</div>
            </div>
          </div>
        )}

      {impactReport && (
        <div
          className="erp-alert erp-alert--warning no-print"
          style={{ alignItems: "center", flexWrap: "wrap" }}
        >
          <div>
            <div style={{ fontWeight: 700 }}>
              Impacto temporal detectado em {impactReport.nextYearMonth}
            </div>
            <div style={{ fontSize: 12 }}>
              O ajuste de <strong>{impactReport.employeeName}</strong> em {selectedYearMonth} altera{" "}
              <strong>{impactReport.differences.length} dia(s)</strong> na competência seguinte (
              {impactReport.differences
                .slice(0, 4)
                .map(
                  (d) =>
                    `${d.workDate.slice(8, 10)}/${d.workDate.slice(5, 7)}: ${d.previousStatus}→${d.newProjectedStatus}`
                )
                .join(", ")}
              ).
            </div>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <Button variant="primary" size="sm" onClick={handleApplyImpactRecalculation}>
              Recalcular {impactReport.nextYearMonth}
            </Button>
            <Button variant="secondary" size="sm" onClick={() => setImpactReport(null)}>
              Manter como está
            </Button>
          </div>
        </div>
      )}

      {/* 3. GRADE CENTRAL DE ESCALAS — PRIORIDADE MÁXIMA DE ESPAÇO */}
      <div
        className="erp-surface"
        style={{
          overflow: "hidden",
          display: "flex",
          flexDirection: "column",
        }}
      >
        <div
          style={{
            background: "var(--erp-surface-subtle)",
            borderBottom: "1px solid var(--erp-border)",
            padding: "6px 12px",
            fontSize: 12,
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 10,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <UniaoLogo variant="original" size="sm" idSuffix="grid_hdr" />
            <span style={{ fontWeight: 600, color: "var(--erp-ink-secondary)" }}>
              {activeUnitObj?.legalName || activeUnitObj?.name || db.companies[0]?.tradeName || ""}
              {" · "}
              {activeUnitObj?.cnpj ? (
                `CNPJ ${activeUnitObj.cnpj}`
              ) : (
                <span style={{ color: "#b45309" }}>CNPJ pendente (completar cadastro da unidade)</span>
              )}
            </span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span className="no-print" style={{ display: "inline-flex", gap: 6 }}>
              <button
                type="button"
                onClick={expandAllSectors}
                className="erp-btn erp-btn--tertiary erp-btn--sm"
              >
                Expandir todos
              </button>
              <button
                type="button"
                onClick={collapseAllSectors}
                className="erp-btn erp-btn--tertiary erp-btn--sm"
              >
                Recolher todos
              </button>
            </span>
            <strong style={{ color: "var(--erp-ink)" }}>
              {activeUnitObj?.name || selectedUnitId} · {selectedYearMonth} · v
              {currentMonthlySchedule.versionNumber || 1}
            </strong>
          </div>
        </div>

        <div
          style={{
            overflow: "auto",
            maxWidth: "100%",
            maxHeight: isExpandedFullscreen ? "calc(100vh - 160px)" : "calc(100vh - 250px)",
            position: "relative",
          }}
        >
          <table
            style={{
              borderCollapse: "separate",
              borderSpacing: 0,
              fontSize: viewDensity === "detailed" ? 12 : 11.5,
              minWidth: "max-content",
              width: "100%",
              fontVariantNumeric: "tabular-nums",
            }}
          >
            <thead>
              <tr>
                <th
                  style={{
                    ...ui.thSticky,
                    top: 0,
                    left: 0,
                    zIndex: 30,
                    width: 52,
                    minWidth: 52,
                    background: "#1B3963",
                    color: "#FFFFFF",
                  }}
                >
                  Posto
                </th>
                <th
                  style={{
                    ...ui.thSticky,
                    top: 0,
                    left: 52,
                    zIndex: 30,
                    width: 158,
                    minWidth: 158,
                    textAlign: "left",
                    background: "#1B3963",
                    color: "#FFFFFF",
                  }}
                >
                  Função / Cargo
                </th>
                <th
                  style={{
                    ...ui.thSticky,
                    top: 0,
                    left: 210,
                    zIndex: 30,
                    width: 170,
                    minWidth: 170,
                    textAlign: "left",
                    background: "#1B3963",
                    color: "#FFFFFF",
                  }}
                >
                  Colaborador / Vaga
                </th>
                <th
                  style={{
                    ...ui.thSticky,
                    top: 0,
                    left: 380,
                    zIndex: 30,
                    width: viewDensity === "detailed" ? 154 : 138,
                    minWidth: viewDensity === "detailed" ? 154 : 138,
                    background: "#1B3963",
                    color: "#FFFFFF",
                    borderRight: "2px solid #2B5690",
                  }}
                  title="Regra de jornada · Entrada – Saída normal (Saída com horas extras)"
                >
                  Jornada · Regra
                </th>

                {showPrevMonthTail &&
                  prevTailDates.map((d, idx) => {
                    const dow = getDayOfWeekISO(d);
                    const isLastTail = idx === prevTailDates.length - 1;
                    return (
                      <th
                        key={d}
                        style={{
                          ...ui.thGrid,
                          position: "sticky",
                          top: 0,
                          zIndex: 20,
                          width: dayColWidth,
                          minWidth: dayColWidth,
                          background: "#E2E8F0",
                          color: "#475569",
                          borderRight: isLastTail ? "2px solid #2B5690" : "1px solid #CBD5E1",
                        }}
                        title={`Transição competência anterior: ${d}`}
                      >
                        <div style={{ fontSize: 10 }}>{DIAS_SEMANA_CURTO[dow]}</div>
                        <div style={{ fontSize: 11, fontWeight: 700 }}>{Number(d.slice(8, 10))}</div>
                      </th>
                    );
                  })}

                {monthDates.map((d) => {
                  const dow = getDayOfWeekISO(d);
                  const mDay = marketCalendarByDate[d];
                  const visual = resolveCalendarDayVisual({
                    isoDate: d,
                    dow,
                    marketDay: mDay,
                  });

                  return (
                    <th
                      key={d}
                      ref={d === initialDay ? revealDay : undefined}
                      data-header-tone={visual.headerTone}
                      data-header-color={visual.colorKey}
                      style={{
                        ...ui.thGrid,
                        boxShadow: d === initialDay ? "inset 0 -3px var(--erp-brand-blue)" : undefined,
                        position: "sticky",
                        top: 0,
                        zIndex: 20,
                        width: dayColWidth,
                        minWidth: dayColWidth,
                        background: visual.gridBgHex,
                        color: visual.gridTextHex,
                        borderBottom: visual.isCustomColor || mDay ? `2px solid ${visual.borderHex}` : undefined,
                      }}
                      title={visual.tooltip}
                    >
                      <div style={{ fontSize: 10, fontWeight: 600 }}>{DIAS_SEMANA_CURTO[dow]}</div>
                      <div style={{ fontSize: 11.5, fontWeight: 700 }}>{Number(d.slice(8, 10))}</div>
                      {visual.headerSubTag && (
                        <div style={{ fontSize: 8.5, fontWeight: 800, lineHeight: 1 }}>
                          {visual.headerSubTag}
                        </div>
                      )}
                    </th>
                  );
                })}

                <th
                  style={{
                    ...ui.thGrid,
                    position: "sticky",
                    top: 0,
                    zIndex: 20,
                    width: 98,
                    minWidth: 98,
                    background: "#1B3963",
                    color: "#FFFFFF",
                  }}
                >
                  Próx. folga
                </th>
              </tr>
            </thead>

            <tbody>
              {sectorsToRender.map(({ sector, rows }) => {
                const isCollapsed = collapsedSectorIds.has(sector.id);
                const filledCount = rows.filter((r) => Boolean(r.emp)).length;
                const sectorErrors = rows.reduce((acc, r) => {
                  if (!r.emp) return acc;
                  const empMap = conflictsByEmpDate[r.emp.id] || {};
                  return acc + Object.values(empMap).flat().length;
                }, 0);

                return (
                  <Fragment key={sector.id}>
                    <tr data-sector-header="true">
                      <td
                        colSpan={4}
                        onClick={() => toggleSectorCollapse(sector.id)}
                        style={{
                          position: "sticky",
                          left: 0,
                          zIndex: 14,
                          padding: "6px 10px",
                          background: "#EEF2F7",
                          borderBottom: "1px solid #CBD5E1",
                          borderRight: "2px solid #2B5690",
                          cursor: "pointer",
                          fontWeight: 700,
                          fontSize: 12,
                          color: "#0F1E36",
                        }}
                      >
                        <div
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 8,
                          }}
                        >
                          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                            <Icon name={isCollapsed ? "chevronRight" : "chevronDown"} size={14} />
                            <span>{sector.name}</span>
                          </span>
                          <span
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 6,
                              fontSize: 11,
                              fontWeight: 600,
                              color: "#475569",
                            }}
                          >
                            <span>
                              {filledCount}/{rows.length} ocupados
                            </span>
                            {sectorErrors > 0 && (
                              <span
                                style={{
                                  background: "#FEE2E2",
                                  color: "#B91C1C",
                                  padding: "1px 6px",
                                  borderRadius: 4,
                                  fontWeight: 700,
                                }}
                              >
                                {sectorErrors} alerta(s)
                              </span>
                            )}
                          </span>
                        </div>
                      </td>
                      <td
                        colSpan={totalDayCols + 1}
                        onClick={() => toggleSectorCollapse(sector.id)}
                        style={{
                          background: "#F4F7FA",
                          borderBottom: "1px solid #CBD5E1",
                          cursor: "pointer",
                          padding: "4px 10px",
                          fontSize: 11,
                          color: "#64748B",
                        }}
                      >
                        {isCollapsed
                          ? `Setor recolhido (${rows.length} postos) — clique para expandir`
                          : `Cobertura mínima diária: ${sector.minDailyCoverage || 1} colaborador(es)`}
                      </td>
                    </tr>

                    {!isCollapsed &&
                      rows.map(({ pos, emp, shift, rule, workloadSummary }) => {
                        const isVacant = !emp;
                        const posMeta =
                          STATUS_VAGA_META[pos.status] || STATUS_VAGA_META.OPEN_UNPLANNED;
                        const stickyRowBg = isVacant ? "#F8FAFC" : "#FFFFFF";

                        return (
                          <tr key={pos.id} style={{ background: stickyRowBg }}>
                            <td
                              style={{
                                ...ui.tdSticky,
                                left: 0,
                                width: 52,
                                minWidth: 52,
                                background: stickyRowBg,
                                textAlign: "center",
                                fontWeight: 700,
                                fontSize: 11,
                                color: pos.isSharedRateio ? "#6D28D9" : "#1E293B",
                              }}
                            >
                              {pos.isSharedRateio ? "RAT" : pos.code}
                            </td>

                            <td
                              style={{
                                ...ui.tdSticky,
                                left: 52,
                                width: 158,
                                minWidth: 158,
                                background: stickyRowBg,
                                color: "#334155",
                                fontWeight: 500,
                                fontSize: 11.5,
                                whiteSpace: "nowrap",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                              }}
                              title={pos.notes || pos.title}
                            >
                              {pos.title}
                            </td>

                            <td
                              style={{
                                ...ui.tdSticky,
                                left: 210,
                                width: 170,
                                minWidth: 170,
                                background: isVacant ? posMeta.bg : "#FFFFFF",
                                color: isVacant ? posMeta.cor : "#0F1E36",
                                fontWeight: 600,
                                fontSize: 12,
                                whiteSpace: "nowrap",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                              }}
                              title={pos.notes || emp?.fullName || posMeta.label}
                            >
                              {emp ? emp.fullName : `VAGA (${posMeta.label})`}
                            </td>

                            <td
                              style={{
                                ...ui.tdSticky,
                                left: 380,
                                width: viewDensity === "detailed" ? 154 : 138,
                                minWidth: viewDensity === "detailed" ? 154 : 138,
                                background: stickyRowBg,
                                textAlign: "center",
                                fontSize: 11,
                                borderRight: "2px solid #2B5690",
                              }}
                              title={(() => {
                                const sd = formatShiftScheduleDisplay(shift);
                                if (!sd.hasShift) return rule?.name || rule?.code || "Sem jornada";
                                return `${rule?.code || "—"} | Entrada: ${sd.entryTime} | Saída normal: ${sd.normalExitTime}${sd.hasOvertime ? ` | Saída c/ H.E.: ${sd.overtimeExitTime}` : ""}`;
                              })()}
                            >
                              {(() => {
                                const sd = formatShiftScheduleDisplay(shift);
                                return (
                                  <>
                                    <div style={{ fontWeight: 700, color: "#2B5690", lineHeight: 1.2 }}>
                                      {rule?.code || "—"}
                                    </div>
                                    <div
                                      style={{
                                        color: "var(--erp-ink, #0F1E36)",
                                        fontSize: 10.5,
                                        fontWeight: 500,
                                        lineHeight: 1.2,
                                        whiteSpace: "nowrap",
                                      }}
                                    >
                                      {sd.baseRangeText}
                                      {sd.hasOvertime && (
                                        <>
                                          {" "}
                                          <span style={{ color: "#92400E", fontWeight: 700 }}>
                                            {sd.overtimeText}
                                          </span>
                                        </>
                                      )}
                                    </div>
                                    {viewDensity === "detailed" && workloadSummary && (
                                      <div style={{ fontSize: 10, color: "#64748B", marginTop: 1 }}>
                                        {workloadSummary.workedDaysCount}d ·{" "}
                                        <strong>{workloadSummary.totalEffectiveFormatted}h</strong>
                                        {workloadSummary.abonoMinutes > 0 && <div>Abono RH {workloadSummary.abonoFormatted}</div>}
                                      </div>
                                    )}
                                  </>
                                );
                              })()}
                            </td>

                            {showPrevMonthTail &&
                              prevTailDates.map((d, idx) => {
                                const isLastTail = idx === prevTailDates.length - 1;
                                const vacantAuthorizedTail =
                                  isVacant && pos.status === "OPEN_AUTHORIZED";
                                if (isVacant && !vacantAuthorizedTail) {
                                  return (
                                    <td
                                      key={d}
                                      style={{
                                        ...ui.tdGrid,
                                        background: "#F1F5F9",
                                        borderRight: isLastTail
                                          ? "2px solid #2B5690"
                                          : "1px solid #E2E8F0",
                                      }}
                                    />
                                  );
                                }
                                const prevEntry = vacantAuthorizedTail
                                  ? vacantPlansByPosDate[pos.id]?.[d]
                                  : entriesByEmpDate[emp.id]?.[d];
                                const st = prevEntry?.status || (vacantAuthorizedTail ? "EMPTY" : "T");
                                return (
                                  <td
                                    key={d}
                                    style={{
                                      ...ui.tdGrid,
                                      textAlign: "center",
                                      background:
                                        st === "F"
                                          ? "#DBEAFE"
                                          : st === "A"
                                            ? "#EDE9FE"
                                            : st === "V"
                                              ? "#FEE2E2"
                                              : "#F8FAFC",
                                      color:
                                        st === "F"
                                          ? "#1E40AF"
                                          : st === "A"
                                            ? "#5B21B6"
                                            : st === "V"
                                              ? "#991B1B"
                                              : "#64748B",
                                      fontSize: 10.5,
                                      fontWeight: 600,
                                      borderRight: isLastTail
                                        ? "2px solid #2B5690"
                                        : "1px solid #E2E8F0",
                                    }}
                                    title={`Competência anterior (${d}): ${st === "EMPTY" ? "—" : st}`}
                                  >
                                    {st === "EMPTY" ? "—" : st === "F" ? "F" : st === "A" ? "A" : st === "V" ? "FÉR" : st === "AT" ? "AT" : st === "LM" || st === "INSS" ? st : "T"}
                                  </td>
                                );
                              })}

                            {monthDates.map((d) => {
                              const holder = isVacant ? null : positionOccupant(db, pos.id, d);
                              const dayEffectiveStatus = holder
                                ? "FILLED"
                                : effectivePositionStatus(db, pos, d);
                              const isEditableVacantDay =
                                !holder && dayEffectiveStatus === "OPEN_AUTHORIZED";

                              if (!holder && !isEditableVacantDay) {
                                return (
                                  <td
                                    key={d}
                                    title={
                                      pos.status === "FROZEN"
                                        ? "Vaga congelada — edição bloqueada"
                                        : pos.status === "DEACTIVATED"
                                          ? "Posto desativado — edição bloqueada"
                                          : "Posto sem ocupante na data"
                                    }
                                    style={{
                                      ...ui.tdGrid,
                                      background: "#F1F5F9",
                                      color: "#94a3b8",
                                      textAlign: "center",
                                    }}
                                  >
                                    {pos.status === "FROZEN" ? "" : "—"}
                                  </td>
                                );
                              }

                              const cellEmp = holder
                                ? db.employees.find((e) => e.id === holder.employeeId) || emp
                                : {
                                    id: `__VACANT__${pos.id}`,
                                    fullName: `Vaga aberta — ${pos.title}`,
                                    isVacantPlaceholder: true,
                                  };
                              const entry = holder
                                ? entriesByEmpDate[cellEmp.id]?.[d]
                                : vacantPlansByPosDate[pos.id]?.[d];
                              const cellKey = `${cellEmp.id}|${d}`;
                              const stagedEdit = pendingEditsMap[cellKey] || null;
                              const brushPreview = brushPreviewMap[cellKey] || null;
                              const activePreview = brushPreview || (stagedEdit
                                ? {
                                    status: stagedEdit.restoreAuto
                                      ? entry?.status || (isEditableVacantDay ? "EMPTY" : "T")
                                      : stagedEdit.nextStatus,
                                    lunchSlot: stagedEdit.nextLunchSlot,
                                    restoreAuto: stagedEdit.restoreAuto,
                                    isStaged: true,
                                  }
                                : null);
                              const st =
                                activePreview?.status ||
                                entry?.status ||
                                (isEditableVacantDay || monthEntries.length === 0 ? "EMPTY" : "T");
                              const effectiveLunchSlot = activePreview
                                ? activePreview.lunchSlot
                                : entry?.lunchSlot;
                              const dow = getDayOfWeekISO(d);
                              const mDay = marketCalendarByDate[d];
                              const isSunOrHoliday = isOperationalSundayOrHolidayDay({
                                dow,
                                marketDay: mDay,
                              });
                              const isManual =
                                Boolean(activePreview && !activePreview.restoreAuto) ||
                                entry?.origin === "MANUAL_OVERRIDE";
                              const isEngineReconstructed =
                                entry?.vacationRestoreKind === "ENGINE_RECONSTRUCTED";
                              const isAmbiguousReconstruction = Boolean(
                                entry?.projectedFromOrphanVacation && entry?.reconstructionAmbiguity
                              );
                              const restoreNote =
                                entry?.vacationRestoreKind === "EXACT_PREVIOUS"
                                  ? " | Restaurado do lançamento anterior"
                                  : isEngineReconstructed
                                    ? ` | Reconstruído pelo motor${
                                        isAmbiguousReconstruction
                                          ? ` (conferir: ${
                                              entry.reconstructionAmbiguity === "MISSING_HISTORICAL_ANCHOR"
                                                ? "sem âncora histórica"
                                                : entry.reconstructionAmbiguity
                                            })`
                                          : entry.reconstructionHasNearbyManual
                                            ? " (há ajustes manuais vizinhos)"
                                            : ""
                                      }`
                                    : "";
                              const cellConflicts = conflictsByEmpDate[cellEmp.id]?.[d] || [];
                              const hasBlockingErr = cellConflicts.some(
                                (c) => c.severity === "ERROR" || c.blocking
                              );

                              let cellBg = isSunOrHoliday ? "#F8FAFC" : "#FFFFFF";
                              let cellColor = "#15803D";
                              let mainBadge = viewDensity === "detailed" ? "T" : "";

                              if (st === "F") {
                                cellBg = "#2B5690";
                                cellColor = "#FFFFFF";
                                mainBadge = "F";
                              } else if (st === "A") {
                                cellBg = "#5B21B6";
                                cellColor = "#FFFFFF";
                                mainBadge = "A";
                              } else if (st === "FECHADO") {
                                cellBg = "#FEE2E2";
                                cellColor = "#991B1B";
                                mainBadge = "FECH";
                              } else if (st === "MEIO_EXP") {
                                cellBg = "#FEF3C7";
                                cellColor = "#92400E";
                                mainBadge = "1/2";
                              } else if (st === "V") {
                                cellBg = "#B91C1C";
                                cellColor = "#FFFFFF";
                                mainBadge = "FÉR";
                              } else if (st === "AT") {
                                cellBg = "#C2410C";
                                cellColor = "#FFFFFF";
                                mainBadge = "AT";
                              } else if (st === "LM" || st === "INSS") {
                                cellBg = "#6D28D9";
                                cellColor = "#FFFFFF";
                                mainBadge = st;
                              } else if (st === "ADM" || st === "DEM") {
                                cellBg = "#E2E8F0";
                                cellColor = "#475569";
                                mainBadge = st;
                              } else if (st === "EMPTY") {
                                cellBg = isEditableVacantDay ? "#F8FAFC" : "#FFF1F2";
                                cellColor = isEditableVacantDay ? "#94A3B8" : "#BE123C";
                                mainBadge = "—";
                              } else if (st === "T" && isSunOrHoliday) {
                                cellBg = "#ECFDF5";
                                cellColor = "#166534";
                              }

                              if (entry?.specialSunday && sundayLabel(entry)) mainBadge = st === "F" ? "FC" : "DE";
                              // Não exibe o número de faixa de almoço (1..4) na grade interativa
                              const showLunchTag = false;

                              const isSelectedCell = selectedCellKey === cellKey;

                              const conflictText =
                                cellConflicts.length > 0
                                  ? ` | Alertas: ${cellConflicts
                                      .map((c) => c.message || c.type)
                                      .join("; ")}`
                                  : "";

                              const cellInteractive =
                                isEditableVacantDay
                                  ? canEditSchedule
                                  : !entry?.sundayMove &&
                                    !entry?.specialSunday &&
                                    cellEmp.id === emp.id &&
                                    (canEditSchedule ||
                                      (canSuggestSwap && (st === "F" || st === "A")));

                              return (
                                <td
                                  key={d}
                                  tabIndex={isLockedPublished || !cellInteractive ? -1 : 0}
                                  onFocus={() => cellInteractive && setSelectedCellKey(cellKey)}
                                  onKeyDown={(ev) => cellInteractive && handleGridCellKeyDown(ev, cellEmp, pos, d)}
                                  onMouseDown={(ev) => {
                                    if (ev.button !== 0 || !cellInteractive) return;
                                    if (canEditSchedule && activeBrush !== "NONE") {
                                      setIsMousePainting(true);
                                    }
                                    handleCellInteraction(cellEmp, pos, d, ev, false);
                                  }}
                                  onMouseEnter={(ev) => {
                                    if (cellInteractive && canEditSchedule && isMousePainting && activeBrush !== "NONE") {
                                      handleCellInteraction(cellEmp, pos, d, ev, false);
                                    }
                                  }}
                                  onContextMenu={(ev) => {
                                    if (!cellInteractive || isLockedPublished) return;
                                    ev.preventDefault();
                                    handleCellInteraction(cellEmp, pos, d, ev, true);
                                  }}
                                  style={{
                                    ...ui.tdGrid,
                                    width: dayColWidth,
                                    minWidth: dayColWidth,
                                    height: viewDensity === "detailed" ? 30 : 25,
                                    background: cellBg,
                                    color: cellColor,
                                    textAlign: "center",
                                    fontWeight: 700,
                                    fontSize: 11,
                                    cursor:
                                      isLockedPublished || !cellInteractive ? "default" : "pointer",
                                    position: "relative",
                                    outline: isSelectedCell
                                      ? "2px solid #2563EB"
                                      : brushPreview
                                        ? "2px dashed #1D4ED8"
                                        : stagedEdit
                                          ? "2px dashed #D97706"
                                          : "none",
                                    outlineOffset:
                                      isSelectedCell || brushPreview || stagedEdit ? "-2px" : "0",
                                    boxShadow:
                                      cellConflicts.length > 0
                                        ? `inset 0 0 0 2px ${
                                            hasBlockingErr ? "#DC2626" : "#D97706"
                                          }`
                                        : isAmbiguousReconstruction
                                          ? "inset 0 0 0 1px #D97706"
                                          : isEngineReconstructed
                                            ? "inset 0 -2px 0 0 #0EA5E9"
                                            : isManual
                                              ? "inset 0 -2px 0 0 #2B5690"
                                              : "none",
                                    userSelect: "none",
                                  }}
                                  title={`${cellEmp.fullName} — ${d.slice(8, 10)}/${d.slice(5, 7)} (${
                                    DIAS_SEMANA_CURTO[dow]
                                  }): ${st}${
                                    entry?.lunchSlot
                                      ? ` | Almoço ${FAIXAS_ALMOCO_DOMINGO[entry.lunchSlot]?.horario}`
                                      : ""
                                  }${isManual ? " | Ajuste manual" : ""}${restoreNote}${conflictText} ${sundayLabel(entry)}`}
                                >
                                  {cellConflicts.length > 0 && (
                                    <span
                                      aria-hidden="true"
                                      style={{
                                        position: "absolute",
                                        top: 0,
                                        right: 0,
                                        width: 0,
                                        height: 0,
                                        borderStyle: "solid",
                                        borderWidth: "0 7px 7px 0",
                                        borderColor: `transparent ${
                                          hasBlockingErr ? "#DC2626" : "#D97706"
                                        } transparent transparent`,
                                      }}
                                    />
                                  )}
                                  <div
                                    style={{
                                      display: "flex",
                                      alignItems: "center",
                                      justifyContent: "center",
                                      gap: 2,
                                    }}
                                  >
                                    <span>{mainBadge}</span>
                                    {showLunchTag && (
                                      <span
                                        style={{
                                          background: st === "MEIO_EXP" ? "#92400E" : "#15803D",
                                          color: "#FFFFFF",
                                          borderRadius: 2,
                                          padding: "0 3px",
                                          fontSize: 9.5,
                                          fontWeight: 700,
                                          lineHeight: "14px",
                                        }}
                                      >
                                        {effectiveLunchSlot}
                                      </span>
                                    )}
                                  </div>
                                </td>
                              );
                            })}

                            <td
                              style={{
                                ...ui.tdGrid,
                                fontSize: 10.5,
                                fontWeight: 600,
                                textAlign: "center",
                                color: "#1E3A8A",
                                background: "#F8FAFC",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {emp ? getNextMonthFirstRestLabel(emp) : "—"}
                            </td>
                          </tr>
                        );
                      })}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>

        {/* Rodapé Oficial da Planilha: Escala de Intervalos e Contagem de Quadro */}
        <div
          style={{
            background: "var(--uniao-surface-subtle, #f8fafc)",
            borderTop: "3px solid #2B5690",
            padding: "10px 16px",
            display: "flex",
            flexWrap: "wrap",
            justifyContent: "space-between",
            alignItems: "center",
            fontSize: 11,
          }}
        >
          <div style={{ fontWeight: 800, color: "var(--uniao-text-primary, #142B4D)" }}>
            TOTAL DO QUADRO PRÓPRIO PREENCHIDO:{" "}
            {
              db.workPositions.filter(
                (p) =>
                  p.unitId === selectedUnitId &&
                  !p.isSharedRateio &&
                  db.allocations.some(
                    (a) =>
                      a.workPositionId === p.id &&
                      a.startDate <= `${selectedYearMonth}-31` &&
                      (!a.endDate || a.endDate >= `${selectedYearMonth}-01`)
                  )
              ).length
            }{" "}
            COLABORADORES (+{" "}
            {
              db.workPositions.filter(
                (p) =>
                  p.status !== "DEACTIVATED" &&
                  p.isSharedRateio &&
                  (p.unitId === selectedUnitId ||
                    !Array.isArray(p.authorizedUnitIds) ||
                    p.authorizedUnitIds.length === 0 ||
                    p.authorizedUnitIds.includes(selectedUnitId))
              ).length
            }{" "}
            POSTOS DE RATEIO COMPARTILHADO)
          </div>
          <div style={{ display: "flex", gap: 14, flexWrap: "wrap", fontWeight: 700, color: "#2B5690" }}>
            <span>ESCALA DE INTERVALOS (DOMINGOS / FERIADOS):</span>
            <span>N 01 — 09:00 às 10:00</span>
            <span>N 02 — 10:00 às 11:00</span>
            <span>N 03 — 11:00 às 12:00</span>
            <span>N 04 — 12:00 às 13:00</span>
          </div>
        </div>
      </div>

      {/* POPOVER CONTEXTUAL DE EDIÇÃO DIRETA DE CÉLULA (Seção 9 — Corrige BUG-01 e BUG-02) */}
      {cellPopover && canEditSchedule && (
        <div
          className="no-print"
          style={ui.modalBackdropTransparent}
          onClick={() => setCellPopover(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              position: "fixed",
              top: cellPopover.top,
              left: cellPopover.left,
              width: 315,
              background: "#fff",
              borderRadius: 12,
              border: "1px solid #cbd5e1",
              boxShadow: "0 20px 40px rgba(15,23,42,0.28)",
              padding: "14px 14px",
              zIndex: 2500,
            }}
          >
            {(() => {
              const { emp, pos, isoDate } = cellPopover;
              const entry = emp?.isVacantPlaceholder
                ? vacantPlansByPosDate[pos?.id]?.[isoDate]
                : entriesByEmpDate[emp.id]?.[isoDate];
              const curStatus = entry?.status || (emp?.isVacantPlaceholder ? "EMPTY" : "T");
              const dow = getDayOfWeekISO(isoDate);

              return (
                <>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "start" }}>
                    <div>
                      <div style={{ fontSize: 12.5, fontWeight: 800, color: "#0f172a" }}>
                        {emp.fullName}
                      </div>
                      <div style={{ fontSize: 11, color: "#475569" }}>
                        {pos.title} · Dia{" "}
                        <strong>
                          {isoDate.slice(8, 10)}/{isoDate.slice(5, 7)} ({DIAS_SEMANA_CURTO[dow]})
                        </strong>
                      </div>
                    </div>
                    <button
                      onClick={() => setCellPopover(null)}
                      style={{
                        border: "none",
                        background: "#f1f5f9",
                        borderRadius: 6,
                        padding: "2px 7px",
                        cursor: "pointer",
                        fontWeight: 800,
                      }}
                    >
                      ✕
                    </button>
                  </div>

                  <div
                    style={{
                      marginTop: 8,
                      marginBottom: 8,
                      fontSize: 10.5,
                      color: "#64748b",
                      background: "#f8fafc",
                      padding: "5px 8px",
                      borderRadius: 6,
                    }}
                  >
                    Status Atual: <strong>{STATUS_CELULA_META[curStatus]?.label || curStatus}</strong> ·
                    Origem: <strong>{entry?.origin || "AUTO_GENERATED"}</strong>
                  </div>

                  <div style={{ fontSize: 10.5, fontWeight: 800, color: "#334155", marginBottom: 5 }}>
                    1. Selecionar Status do Dia:
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
                    {[
                      { code: "T", label: "🟢 Trabalhando (T)" },
                      { code: "F", label: "🔵 Folga Normal (F)" },
                      { code: "A", label: "🟣 Folga Adicional (A)" },
                      { code: "EMPTY", label: "🗑️ Excluir / Limpar Dia (—)" },
                    ].map((opt) => {
                      const checkOpt =
                        opt.code === "EMPTY" || emp?.isVacantPlaceholder
                          ? { allowed: true }
                          : validateManualCellEdit({
                              employee: emp,
                              isoDate,
                              targetStatus: opt.code,
                              allocations: db.allocations,
                              ruleAssignments: db.ruleAssignments || [],
                              rulesById,
                              marketCalendarByDate,
                            });
                      return (
                        <button
                          key={opt.code}
                          type="button"
                          disabled={!checkOpt.allowed}
                          title={!checkOpt.allowed ? checkOpt.message : undefined}
                          onClick={() => {
                            if (!checkOpt.allowed) {
                              notifyBlocked(checkOpt.message);
                              return;
                            }
                            applyCellModification({
                              emp,
                              pos,
                              isoDate,
                              targetStatus: opt.code,
                            });
                            setCellPopover(null);
                          }}
                          style={{
                            padding: "7px 8px",
                            fontSize: 11,
                            fontWeight: curStatus === opt.code ? 800 : 600,
                            borderRadius: 6,
                            border:
                              curStatus === opt.code ? "2px solid #0f172a" : "1px solid #cbd5e1",
                            background: curStatus === opt.code ? "#e2e8f0" : "#fff",
                            cursor: checkOpt.allowed ? "pointer" : "not-allowed",
                            opacity: checkOpt.allowed ? 1 : 0.48,
                            textAlign: "left",
                          }}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                  {(() => {
                    const restCheck = validateManualCellEdit({
                      employee: emp,
                      isoDate,
                      targetStatus: "F",
                      allocations: db.allocations,
                      ruleAssignments: db.ruleAssignments || [],
                      rulesById,
                      marketCalendarByDate,
                    });
                    const workCheck = validateManualCellEdit({
                      employee: emp,
                      isoDate,
                      targetStatus: "T",
                      allocations: db.allocations,
                      ruleAssignments: db.ruleAssignments || [],
                      rulesById,
                      marketCalendarByDate,
                    });
                    const blockMsg = !workCheck.allowed
                      ? workCheck.message
                      : !restCheck.allowed
                        ? restCheck.message
                        : null;
                    if (!blockMsg) return null;
                    return (
                      <div
                        style={{
                          marginTop: 6,
                          padding: "6px 8px",
                          borderRadius: 6,
                          background: "#fef2f2",
                          border: "1px solid #fecaca",
                          color: "#991b1b",
                          fontSize: 10.5,
                          fontWeight: 600,
                        }}
                      >
                        {blockMsg}
                      </div>
                    );
                  })()}

                  {/* Ações Complementares: Restaurar Automático, Troca de Folga e Calendário */}
                  <div
                    style={{
                      marginTop: 10,
                      paddingTop: 8,
                      borderTop: "1px solid #e2e8f0",
                      display: "flex",
                      flexDirection: "column",
                      gap: 5,
                    }}
                  >
                    <button
                      onClick={() => {
                        applyCellModification({ emp, pos, isoDate, restoreAuto: true });
                        setCellPopover(null);
                      }}
                      style={{ ...ui.btnSecondary, width: "100%", textAlign: "left" }}
                    >
                      🔄 Restaurar Cálculo Automático da Regra
                    </button>

                    {!emp?.isVacantPlaceholder && (curStatus === "F" || curStatus === "A") && (
                      <button
                        onClick={() => {
                          setSwapTarget({ emp, pos, isoDate });
                          setCellPopover(null);
                        }}
                        style={{ ...ui.btnSecondary, width: "100%", textAlign: "left", color: "#1d4ed8" }}
                      >
                        🤝 Sugerir Troca Bilateral de Folga no Setor
                      </button>
                    )}

                    {onNavigate && (
                      <button
                        onClick={() => {
                          setCellPopover(null);
                          onNavigate("calendar");
                        }}
                        style={{
                          ...ui.btnSecondary,
                          width: "100%",
                          textAlign: "left",
                          fontSize: 10.5,
                          color: "#64748b",
                        }}
                      >
                        🗓️ Configurar Feriado / Mercado Fechado no Calendário
                      </button>
                    )}
                  </div>
                </>
              );
            })()}
          </div>
        </div>
      )}

      {/* MODAL: APAGAR ESCALA (Seção 11.1 + Seletor de Abrangência por Setor P3 + Confirmação Explícita) */}
      {manualBuildModalOpen && canEditSchedule && (() => {
        const effTargetSec = resolveEffectiveTargetSectorId();
        const scopePrev = previewPlanningOperationScope({
          db,
          operation: "EMPTY",
          selectedUnitId,
          selectedYearMonth,
          monthDates,
          targetSectorId: effTargetSec,
          marketCalendarByDate,
        });
        return (
        <div style={ui.modalBackdrop}>
          <div style={{ ...ui.modalCard, width: 560 }}>
            <div style={{ fontSize: 15, fontWeight: 800, marginBottom: 6, color: "#991B1B" }}>
              Apagar Escala ({selectedYearMonth} · {activeUnitObj?.name || activeUnitObj?.code || selectedUnitId})
            </div>
            <div style={{ fontSize: 12, color: "#475569", marginBottom: 12 }}>
              Escolha a abrangência (unidade inteira ou somente um setor) e a ação desejada para esta competência. Qualquer exclusão exige confirmação explícita no próximo passo.
            </div>

            <div
              style={{
                padding: "10px 12px",
                borderRadius: 8,
                background: "#F8FAFC",
                border: "1px solid #CBD5E1",
                marginBottom: 12,
                display: "flex",
                flexDirection: "column",
                gap: 8,
                fontSize: 12,
              }}
            >
              <div style={{ fontWeight: 700, color: "#0F172A" }}>Abrangência da operação:</div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                  <input
                    type="radio"
                    name="manual_build_scope"
                    checked={planningScopeMode === "UNIT"}
                    onChange={() => setPlanningScopeMode("UNIT")}
                  />
                  <span>Toda a unidade</span>
                </label>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                  <input
                    type="radio"
                    name="manual_build_scope"
                    checked={planningScopeMode === "SECTOR"}
                    onChange={() => {
                      setPlanningScopeMode("SECTOR");
                      if (!planningTargetSectorId) {
                        setPlanningTargetSectorId(filterSectorId || sortedSectors[0]?.id || "");
                      }
                    }}
                  />
                  <span>Somente um setor específico</span>
                </label>
              </div>
              {planningScopeMode === "SECTOR" && (
                <select
                  aria-label="Setor alvo da operação"
                  value={planningTargetSectorId}
                  onChange={(e) => setPlanningTargetSectorId(e.target.value)}
                  style={ui.select}
                >
                  {sortedSectors.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              )}
              <div style={{ fontSize: 11.5, color: "#334155", lineHeight: 1.45 }}>
                <strong>Escopo:</strong> {scopePrev.sectorName} ·{" "}
                <strong>{scopePrev.affectedEmployeesCount}</strong> colaborador(es) ·{" "}
                <strong>{scopePrev.affectedEntriesCount}</strong> dia(s) operacionais ·{" "}
                <strong>{scopePrev.preservedMandatoryCount}</strong> dia(s) obrigatórios preservados (Férias, AT, INSS, LM, ADM, DEM, FECH).
                {planningScopeMode === "SECTOR" && (
                  <> Todos os demais setores permanecem integralmente preservados.</>
                )}
                {scopePrev.willDowngradeValidated && (
                  <div style={{ color: "#92400E", fontWeight: 700, marginTop: 4 }}>
                    Atenção: a escala desta competência está VALIDADA e retornará para RASCUNHO após a alteração.
                  </div>
                )}
              </div>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={ui.optionBox}>
                <div style={{ fontWeight: 800, fontSize: 12.5, color: "#991B1B" }}>
                  1. Apagar Escala (Grade Vazia)
                </div>
                <div style={{ fontSize: 11.5, color: "#64748b", margin: "4px 0 8px" }}>
                  Apaga lançamentos e ajustes manuais no escopo selecionado ({scopePrev.manualOverridesInScope} célula(s) manuais) para preenchimento do zero, preservando Férias, Atestados (AT), Licenças, INSS, Admissões, Desligamentos e Feriados Fechados.
                </div>
                <button
                  disabled={planningScopeMode === "SECTOR" && !planningTargetSectorId}
                  onClick={() => {
                    setEraseConfirmChecked(false);
                    setPendingEraseConfirm({
                      mode: "EMPTY",
                      targetSectorId: effTargetSec,
                      scopePrev,
                    });
                  }}
                  style={{ ...ui.btnPrimary, background: "#B91C1C" }}
                >
                  Apagar escala ({scopePrev.sectorName})...
                </button>
              </div>

              <div style={ui.optionBox}>
                <div style={{ fontWeight: 800, fontSize: 12.5, color: "#0f172a" }}>
                  2. Copiar Escala de Outro Período (Substituir Atual)
                </div>
                <div style={{ fontSize: 11.5, color: "#64748b", margin: "4px 0 8px" }}>
                  Substitui lançamentos e ajustes manuais do escopo pelos dados de outra competência (preserva férias/afastamentos do destino e não importa afastamentos da origem):
                </div>
                <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <input
                    type="month"
                    value={manualCopySourceMonth}
                    onChange={(e) => setManualCopySourceMonth(e.target.value)}
                    style={ui.input}
                  />
                  <button
                    disabled={planningScopeMode === "SECTOR" && !planningTargetSectorId}
                    onClick={() => {
                      setEraseConfirmChecked(false);
                      setPendingEraseConfirm({
                        mode: "COPY",
                        targetSectorId: effTargetSec,
                        scopePrev,
                        copySourceMonth: manualCopySourceMonth,
                      });
                    }}
                    style={ui.btnPrimary}
                  >
                    Copiar de {manualCopySourceMonth} ({scopePrev.sectorName})...
                  </button>
                </div>
              </div>

              <div style={ui.optionBox}>
                <div style={{ fontWeight: 800, fontSize: 12.5, color: "#0f172a" }}>
                  3. Converter Escala Automática Atual em Rascunho Editável
                </div>
                <div style={{ fontSize: 11.5, color: "#64748b", margin: "4px 0 8px" }}>
                  Fixa os lançamentos operacionais atuais do escopo como base manual (`MANUAL_OVERRIDE`), preservando ajustes manuais e indisponibilidades.
                </div>
                <button
                  disabled={planningScopeMode === "SECTOR" && !planningTargetSectorId}
                  onClick={() => handleExecuteManualBuild("CONVERT_DRAFT", effTargetSec)}
                  style={ui.btnSecondary}
                >
                  Converter em Rascunho Manual ({scopePrev.sectorName})
                </button>
              </div>
            </div>

            <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 14 }}>
              <button onClick={() => setManualBuildModalOpen(false)} style={ui.btnSecondary}>
                Fechar
              </button>
            </div>
          </div>
        </div>
        );
      })()}

      {/* MODAL: LIMPAR LANÇAMENTOS DO MÊS (Seção 11.2 + Abrangência por Setor P3) */}
      {clearMonthModalOpen && canEditSchedule && clearModalPreview && (
        <div style={ui.modalBackdrop}>
          <div style={{ ...ui.modalCard, width: 540 }}>
            <div style={{ fontSize: 15, fontWeight: 800, color: "#991B1B", marginBottom: 8 }}>
              Confirmar Exclusão dos Lançamentos ({selectedYearMonth} · {clearModalPreview.unitName})
            </div>

            <div
              style={{
                padding: "10px 12px",
                borderRadius: 8,
                background: "#F8FAFC",
                border: "1px solid #CBD5E1",
                marginBottom: 12,
                display: "flex",
                flexDirection: "column",
                gap: 8,
                fontSize: 12,
              }}
            >
              <div style={{ fontWeight: 700, color: "#0F172A" }}>Abrangência da limpeza:</div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                  <input
                    type="radio"
                    name="clear_month_scope"
                    checked={planningScopeMode === "UNIT"}
                    onChange={() => {
                      setClearConfirmChecked(false);
                      setPlanningScopeMode("UNIT");
                    }}
                  />
                  <span>Toda a unidade</span>
                </label>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                  <input
                    type="radio"
                    name="clear_month_scope"
                    checked={planningScopeMode === "SECTOR"}
                    onChange={() => {
                      setClearConfirmChecked(false);
                      setPlanningScopeMode("SECTOR");
                      if (!planningTargetSectorId) {
                        setPlanningTargetSectorId(filterSectorId || sortedSectors[0]?.id || "");
                      }
                    }}
                  />
                  <span>Somente um setor específico</span>
                </label>
              </div>
              {planningScopeMode === "SECTOR" && (
                <select
                  aria-label="Setor alvo da limpeza"
                  value={planningTargetSectorId}
                  onChange={(e) => {
                    setClearConfirmChecked(false);
                    setPlanningTargetSectorId(e.target.value);
                  }}
                  style={ui.select}
                >
                  {sortedSectors.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              )}
            </div>

            <div style={{ fontSize: 12, color: "#334155", lineHeight: 1.5, marginBottom: 14 }}>
              <strong>Unidade:</strong> {clearModalPreview.unitName} · <strong>Competência:</strong> {selectedYearMonth}
              <br />
              <strong>Escopo selecionado:</strong> {clearModalPreview.sectorName} ({clearModalPreview.affectedEmployeesCount} colaborador(es) · {clearModalPreview.affectedEntriesCount} lançamento(s) operacionais)
              <br />
              <strong>Intervenções manuais no escopo:</strong> {clearModalPreview.manualOverridesInScope} célula(s) serão substituídas por vazio (—).
              {planningScopeMode === "SECTOR" && (
                <>
                  <br />
                  🔒 <strong>Demais setores:</strong> integralmente preservados (lançamentos, manuais, intervalos e ciclos).
                </>
              )}
              <br />
              ✅ <strong>Preservados automaticamente:</strong> Férias (`FÉR`), Atestados (`AT`), Licenças (`LM`/`INSS`), Admissões (`ADM`), Desligamentos (`DEM`) e Mercado Fechado (`FECH`) ({clearModalPreview.preservedMandatoryCount} dia(s)).
              {clearModalPreview.willDowngradeValidated && (
                <div style={{ color: "#92400E", fontWeight: 700, marginTop: 6 }}>
                  Atenção: a escala desta competência está VALIDADA e retornará para RASCUNHO.
                </div>
              )}
            </div>
            <label
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: 8,
                padding: "9px 10px",
                marginBottom: 14,
                borderRadius: 6,
                background: "#FEF2F2",
                border: "1px solid #FECACA",
                fontSize: 12,
                color: "#7F1D1D",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              <input
                type="checkbox"
                checked={clearConfirmChecked}
                onChange={(e) => setClearConfirmChecked(e.target.checked)}
                style={{ marginTop: 2 }}
              />
              <span>
                Confirmo que desejo apagar os lançamentos operacionais e edições manuais de{" "}
                <strong>{clearModalPreview.sectorName}</strong> ({selectedYearMonth}).
              </span>
            </label>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button
                onClick={() => {
                  setClearConfirmChecked(false);
                  setClearMonthModalOpen(false);
                }}
                style={ui.btnSecondary}
              >
                Cancelar
              </button>
              <button
                disabled={
                  !clearConfirmChecked ||
                  (planningScopeMode === "SECTOR" && !planningTargetSectorId)
                }
                onClick={() => {
                  handleConfirmClearMonth(clearModalTargetSectorId);
                  setClearConfirmChecked(false);
                }}
                style={{
                  ...ui.btnPrimary,
                  background: "#B91C1C",
                  opacity:
                    !clearConfirmChecked ||
                    (planningScopeMode === "SECTOR" && !planningTargetSectorId)
                      ? 0.5
                      : 1,
                  cursor:
                    !clearConfirmChecked ||
                    (planningScopeMode === "SECTOR" && !planningTargetSectorId)
                      ? "not-allowed"
                      : "pointer",
                }}
              >
                Confirmar e apagar ({clearModalPreview.sectorName})
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL: SEGUNDA CONFIRMAÇÃO EXPLÍCITA PARA APAGAR / SUBSTITUIR ESCALA */}
      {pendingEraseConfirm && canEditSchedule && (
        <div style={{ ...ui.modalBackdrop, zIndex: 10050 }}>
          <div style={{ ...ui.modalCard, width: 490 }}>
            <div style={{ fontSize: 15, fontWeight: 800, color: "#991B1B", marginBottom: 8 }}>
              {pendingEraseConfirm.mode === "COPY"
                ? `Confirmar substituição da escala (${selectedYearMonth})`
                : `Confirmar exclusão da escala (${selectedYearMonth})`}
            </div>
            <div style={{ fontSize: 12, color: "#334155", lineHeight: 1.55, marginBottom: 12 }}>
              <strong>Unidade:</strong> {pendingEraseConfirm.scopePrev.unitName} ·{" "}
              <strong>Escopo:</strong> {pendingEraseConfirm.scopePrev.sectorName}
              <br />
              <strong>Colaboradores afetados:</strong>{" "}
              {pendingEraseConfirm.scopePrev.affectedEmployeesCount} ·{" "}
              <strong>Lançamentos operacionais:</strong>{" "}
              {pendingEraseConfirm.scopePrev.affectedEntriesCount}
              <br />
              <strong>Edições manuais que serão substituídas:</strong>{" "}
              {pendingEraseConfirm.scopePrev.manualOverridesInScope}
              {pendingEraseConfirm.mode === "COPY" && (
                <>
                  <br />
                  <strong>Origem da cópia:</strong> {pendingEraseConfirm.copySourceMonth}
                </>
              )}
              <br />
              <strong>Preservados:</strong> Férias, Atestados (AT), Licenças, INSS, Admissões,
              Desligamentos e Feriados Fechados ({pendingEraseConfirm.scopePrev.preservedMandatoryCount} dia(s)).
            </div>

            <label
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: 8,
                padding: "9px 10px",
                marginBottom: 14,
                borderRadius: 6,
                background: "#FEF2F2",
                border: "1px solid #FECACA",
                fontSize: 12,
                color: "#7F1D1D",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              <input
                type="checkbox"
                checked={eraseConfirmChecked}
                onChange={(e) => setEraseConfirmChecked(e.target.checked)}
                style={{ marginTop: 2 }}
              />
              <span>
                {pendingEraseConfirm.mode === "COPY"
                  ? `Confirmo que desejo substituir a escala de ${pendingEraseConfirm.scopePrev.sectorName} copiando ${pendingEraseConfirm.copySourceMonth}.`
                  : `Confirmo que desejo apagar a escala de ${pendingEraseConfirm.scopePrev.sectorName} em ${selectedYearMonth}.`}
              </span>
            </label>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button
                type="button"
                onClick={() => {
                  setPendingEraseConfirm(null);
                  setEraseConfirmChecked(false);
                }}
                style={ui.btnSecondary}
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={!eraseConfirmChecked}
                onClick={() => {
                  const confirmData = pendingEraseConfirm;
                  setPendingEraseConfirm(null);
                  setEraseConfirmChecked(false);
                  clearEditSessionBuffer();
                  handleExecuteManualBuild(confirmData.mode, confirmData.targetSectorId);
                }}
                style={{
                  ...ui.btnPrimary,
                  background: "#B91C1C",
                  opacity: eraseConfirmChecked ? 1 : 0.5,
                  cursor: eraseConfirmChecked ? "pointer" : "not-allowed",
                }}
              >
                {pendingEraseConfirm.mode === "COPY"
                  ? "Confirmar e substituir"
                  : "Confirmar e apagar escala"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL UNIFICADO DE CONFIRMAÇÃO E ABRANGÊNCIA (RECALC_CONT / RECALC_ZERO / LUNCH_BALANCE — Fase P3) */}
      {planningConfirmOp && (canEditSchedule || canRecalculate) && !isLockedPublished && (() => {
        const effTargetSec = resolveEffectiveTargetSectorId();
        const opKey = planningConfirmOp.op;
        const opMeta = {
          RECALC_CONT: {
            title: `Gerar / Recalcular com Continuidade (${prevYearMonth})`,
            confirmLabel: "Confirmar geração com continuidade",
            manualMsg: "Preserva todas as intervenções manuais (MANUAL_OVERRIDE) no escopo selecionado.",
            danger: false,
            onConfirm: () => handleGenerateMonthSchedule(true, effTargetSec),
          },
          RECALC_ZERO: {
            title: `Recalcular Competência do Zero (${prevYearMonth})`,
            confirmLabel: "Confirmar recálculo do zero",
            manualMsg: "Substitui as intervenções manuais dentro do escopo selecionado (preservando férias, atestados, afastamentos, feriados fechados e todos os demais setores).",
            danger: true,
            onConfirm: () => handleGenerateMonthSchedule(false, effTargetSec),
          },
          LUNCH_BALANCE: {
            title: "Balancear Intervalos de Domingo / Feriado (Faixas 1 a 4)",
            confirmLabel: "Confirmar balanceamento de intervalos",
            manualMsg: "Preserva intervalos definidos manualmente (MANUAL_OVERRIDE) e redistribui somente faixas automáticas no escopo selecionado.",
            danger: false,
            onConfirm: () => handleRebalanceSundayLunch(effTargetSec),
          },
        }[opKey];
        if (!opMeta) return null;
        const opPrev = previewPlanningOperationScope({
          db,
          operation: opKey,
          selectedUnitId,
          selectedYearMonth,
          monthDates,
          targetSectorId: effTargetSec,
          marketCalendarByDate,
        });
        return (
          <div style={ui.modalBackdrop}>
            <div style={{ ...ui.modalCard, width: 540 }}>
              <div style={{ fontSize: 15, fontWeight: 800, color: opMeta.danger ? "#991B1B" : "#0F172A", marginBottom: 8 }}>
                {opMeta.title}
              </div>

              <div
                style={{
                  padding: "10px 12px",
                  borderRadius: 8,
                  background: "#F8FAFC",
                  border: "1px solid #CBD5E1",
                  marginBottom: 12,
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                  fontSize: 12,
                }}
              >
                <div style={{ fontWeight: 700, color: "#0F172A" }}>Abrangência da operação:</div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                    <input
                      type="radio"
                      name="planning_op_scope"
                      checked={planningScopeMode === "UNIT"}
                      onChange={() => setPlanningScopeMode("UNIT")}
                    />
                    <span>Toda a unidade</span>
                  </label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                    <input
                      type="radio"
                      name="planning_op_scope"
                      checked={planningScopeMode === "SECTOR"}
                      onChange={() => {
                        setPlanningScopeMode("SECTOR");
                        if (!planningTargetSectorId) {
                          setPlanningTargetSectorId(filterSectorId || sortedSectors[0]?.id || "");
                        }
                      }}
                    />
                    <span>Somente um setor específico</span>
                  </label>
                </div>
                {planningScopeMode === "SECTOR" && (
                  <select
                    aria-label="Setor selecionado para planejamento"
                    value={planningTargetSectorId}
                    onChange={(e) => setPlanningTargetSectorId(e.target.value)}
                    style={ui.select}
                  >
                    {sortedSectors.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <div style={{ fontSize: 12, color: "#334155", lineHeight: 1.55, marginBottom: 14 }}>
                <strong>Unidade:</strong> {opPrev.unitName} · <strong>Competência:</strong> {selectedYearMonth}
                <br />
                <strong>Setor / Escopo:</strong> {opPrev.sectorName}
                <br />
                <strong>Impacto estimado:</strong> {opPrev.affectedEmployeesCount} colaborador(es) · {opPrev.affectedEntriesCount} lançamento(s) operacionais
                <br />
                <strong>Intervenções manuais ({opPrev.manualOverridesInScope} no escopo):</strong> {opMeta.manualMsg}
                {planningScopeMode === "SECTOR" && (
                  <>
                    <br />
                    🔒 <strong>Isolamento garantido:</strong> Todos os demais setores (lançamentos, ajustes manuais, intervalos e ciclos) permanecerão intactos.
                  </>
                )}
                {opPrev.willDowngradeValidated && (
                  <div style={{ color: "#92400E", fontWeight: 700, marginTop: 6 }}>
                    Atenção: esta competência está VALIDADA e retornará para RASCUNHO após a execução.
                  </div>
                )}
              </div>

              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                <button onClick={() => setPlanningConfirmOp(null)} style={ui.btnSecondary}>
                  Cancelar
                </button>
                <button
                  disabled={planningScopeMode === "SECTOR" && !planningTargetSectorId}
                  onClick={opMeta.onConfirm}
                  style={opMeta.danger ? { ...ui.btnPrimary, background: "#B91C1C" } : ui.btnPrimary}
                >
                  {opMeta.confirmLabel}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* MODAL: CHECKLIST DE VALIDAÇÃO EM 10 NÍVEIS (Seção 12) */}
      {validationModalData && (
        <div style={ui.modalBackdrop}>
          <div style={{ ...ui.modalCard, width: 620 }}>
            <div style={{ fontSize: 15, fontWeight: 800, color: "#0f172a", marginBottom: 6 }}>
              ✓ Checklist Oficial de Validação da Escala ({selectedYearMonth} · {activeUnitObj?.name || activeUnitObj?.code || selectedUnitId})
            </div>
            <div style={{ fontSize: 12, color: "#475569", marginBottom: 12 }}>
              A validação consolida o estado final do ciclo (`cycleStates`) de cada colaborador para garantir continuidade exata no mês seguinte (<strong>{nextYearMonth}</strong>).
            </div>

            <div
              style={{
                padding: "10px 12px",
                borderRadius: 8,
                marginBottom: 12,
                background: validationModalData.canValidate ? "#f0fdf4" : "#fef2f2",
                border: `1px solid ${validationModalData.canValidate ? "#bbf7d0" : "#fecaca"}`,
                color: validationModalData.canValidate ? "#166534" : "#991b1b",
                fontSize: 12,
                fontWeight: 700,
              }}
            >
              {validationModalData.canValidate
                ? `✅ Nenhum erro bloqueante encontrado! (${validationModalData.operationalWarnings.length} alerta(s) operacional(is) de cobertura/jornada). A escala está apta para Validação e Publicação.`
                : `⛔ Existem ${validationModalData.blockingErrors.length} erro(s) bloqueante(s) que precisam ser corrigidos antes de validar ou publicar.`}
            </div>

            {validationModalData.blockingErrors.length > 0 && (
              <div style={{ marginBottom: 12 }}>
                <div style={{ fontSize: 11.5, fontWeight: 800, color: "#991b1b", marginBottom: 4 }}>
                  Erros Bloqueantes ({validationModalData.blockingErrors.length}):
                </div>
                <div
                  style={{
                    maxHeight: 150,
                    overflowY: "auto",
                    background: "#fff1f2",
                    border: "1px solid #fecdd3",
                    borderRadius: 6,
                    padding: 8,
                    fontSize: 11,
                    color: "#881337",
                  }}
                >
                  {validationModalData.blockingErrors.slice(0, 25).map((err) => (
                    <div key={err.id} style={{ marginBottom: 3 }}>
                      • <strong>[{err.type}]</strong> {err.message}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {validationModalData.operationalWarnings.length > 0 && (
              <div style={{ marginBottom: 12 }}>
                <div style={{ fontSize: 11.5, fontWeight: 800, color: "#b45309", marginBottom: 4 }}>
                  Alertas Operacionais Não-Bloqueantes ({validationModalData.operationalWarnings.length}):
                </div>
                <div
                  style={{
                    maxHeight: 150,
                    overflowY: "auto",
                    background: "#fffbeb",
                    border: "1px solid #fde68a",
                    borderRadius: 6,
                    padding: 8,
                    fontSize: 11,
                    color: "#78350f",
                  }}
                >
                  {validationModalData.operationalWarnings.slice(0, 25).map((w) => (
                    <div key={w.id} style={{ marginBottom: 3 }}>
                      • <strong>[{w.type}]</strong> {w.message}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {pendingSwapsForMonth.length > 0 && !isLockedPublished && (
              <div
                style={{
                  marginTop: 12,
                  padding: "9px 12px",
                  borderRadius: 8,
                  background: "#fffbeb",
                  border: "1px solid #fde68a",
                  color: "#92400e",
                  fontSize: 12,
                }}
              >
                Existem <strong>{pendingSwapsForMonth.length}</strong> solicitação(ões) de troca de
                folga pendente(s) ou em análise nesta competência. Se você publicar agora, elas
                serão encerradas automaticamente como &ldquo;Encerrada sem alteração&rdquo;.
              </div>
            )}

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 14 }}>
              <button onClick={() => setValidationModalData(null)} style={ui.btnSecondary}>
                Fechar
              </button>
              {validationModalData.canValidate && !isLockedPublished && (
                <>
                  {canValidate && currentMonthlySchedule.status !== "VALIDATED" && (
                    <button
                      onClick={() => handleConfirmLifecycleChange("VALIDATED")}
                      style={{ ...ui.btnPrimary, background: "#1d4ed8" }}
                    >
                      Confirmar validação e salvar ciclo p/ {nextYearMonth}
                    </button>
                  )}
                  {canPublish && currentMonthlySchedule.status === "VALIDATED" && (
                    <button
                      onClick={() => handleConfirmLifecycleChange("PUBLISHED")}
                      style={{ ...ui.btnPrimary, background: "#166534" }}
                    >
                      Validar e publicar oficialmente
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* MODAL: REABRIR ESCALA PUBLICADA COM JUSTIFICATIVA OBRIGATÓRIA (Seção 15) */}
      {reopenModalOpen && canReopen && (
        <div style={ui.modalBackdrop}>
          <div style={ui.modalCard}>
            <div style={{ fontSize: 15, fontWeight: 800, color: "#0f172a", marginBottom: 6 }}>
              Reabrir Escala Publicada ({selectedYearMonth} · Versão #{currentMonthlySchedule.versionNumber || 1})
            </div>
            <div style={{ fontSize: 12, color: "#475569", marginBottom: 12 }}>
              A reabertura cria a <strong>Versão #{(currentMonthlySchedule.versionNumber || 1) + 1}</strong> em modo Rascunho e registra a justificativa na trilha de auditoria.
            </div>
            <div>
              <label style={ui.label}>Justificativa Obrigatória da Reabertura *</label>
              <textarea
                rows={3}
                value={reopenReasonText}
                onChange={(e) => setReopenReasonText(e.target.value)}
                placeholder="Ex: Ajuste de cobertura no setor de Caixa após atestado médico..."
                style={{ ...ui.input, width: "100%", boxSizing: "border-box" }}
              />
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 14 }}>
              <button onClick={() => setReopenModalOpen(false)} style={ui.btnSecondary}>
                Cancelar
              </button>
              <button onClick={handleConfirmReopenPublished} style={ui.btnPrimary}>
                Confirmar Reabertura Auditada
              </button>
            </div>
          </div>
        </div>
      )}

      {/* REV-01: Modal de Solicitação Formal de Reabertura pelo RH */}
      {reopenRequestModalOpen && (
        <div style={ui.modalBackdrop}>
          <div style={ui.modalCard}>
            <div style={{ fontSize: 15, fontWeight: 800, color: "#0f172a", marginBottom: 6 }}>
              Solicitar Reabertura de Escala Publicada ({selectedUnitId} · {selectedYearMonth})
            </div>
            <div style={{ fontSize: 12, color: "#475569", marginBottom: 12 }}>
              A solicitação será encaminhada formalmente à Diretoria de RH. A versão oficial atual permanece preservada até aprovação e nova publicação.
            </div>
            <div>
              <label style={ui.label}>Justificativa da Solicitação (mínimo 10 caracteres) *</label>
              <textarea
                rows={3}
                value={reopenRequestReason}
                onChange={(e) => setReopenRequestReason(e.target.value)}
                placeholder="Descreva o motivo operacional ou afastamento emergencial que exige reabertura..."
                style={{ ...ui.input, width: "100%", boxSizing: "border-box" }}
              />
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 14 }}>
              <button onClick={() => setReopenRequestModalOpen(false)} style={ui.btnSecondary}>
                Cancelar
              </button>
              <button
                disabled={reopenRequestSubmitting}
                onClick={handleCreateReopenRequest}
                style={ui.btnPrimary}
              >
                {reopenRequestSubmitting ? "Enviando..." : "Enviar Solicitação"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* REV-01: Modal de Governança — Solicitações de Reabertura e Delegação Controlada */}
      {governanceModalOpen && (
        <div style={ui.modalBackdrop}>
          <div style={{ ...ui.modalCard, maxWidth: 640 }}>
            <div style={{ fontSize: 15, fontWeight: 800, color: "#0f172a", marginBottom: 6 }}>
              Governança de Reaberturas — {selectedUnitId}
            </div>

            {canManageGovernance && (
              <div
                style={{
                  padding: "10px 12px",
                  borderRadius: 8,
                  background: "#f8fafc",
                  border: "1px solid #cbd5e1",
                  marginBottom: 12,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 12,
                }}
              >
                <div style={{ fontSize: 12, color: "#334155" }}>
                  <strong>Delegação controlada de reabertura ao RH:</strong> permite que analistas RH reabram escalas publicadas com justificativa (a publicação permanece exclusiva da Diretoria).
                </div>
                <Button
                  size="sm"
                  variant={hrReopenDelegated ? "secondary" : "primary"}
                  onClick={() => handleToggleHrReopenDelegation(!hrReopenDelegated)}
                >
                  {hrReopenDelegated ? "Revogar delegação RH" : "Delegar reabertura ao RH"}
                </Button>
              </div>
            )}

            <div style={{ fontSize: 12, fontWeight: 700, color: "#334155", marginBottom: 6 }}>
              Solicitações de Reabertura ({reopenRequestsList.length})
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 280, overflowY: "auto" }}>
              {reopenRequestsList.length === 0 ? (
                <div style={{ fontSize: 12, color: "#64748b" }}>Nenhuma solicitação registrada para esta unidade.</div>
              ) : (
                reopenRequestsList.map((req) => (
                  <div
                    key={req.id}
                    style={{
                      padding: "8px 10px",
                      borderRadius: 8,
                      border: "1px solid #e2e8f0",
                      background: "#ffffff",
                      fontSize: 12,
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                      <strong>
                        {req.year_month} (v{req.version_number}) — {req.requested_by_name}
                      </strong>
                      <Badge
                        tone={
                          req.status === "APPROVED"
                            ? "success"
                            : req.status === "REJECTED"
                              ? "danger"
                              : "warning"
                        }
                      >
                        {req.status}
                      </Badge>
                    </div>
                    <div style={{ color: "#475569", marginTop: 4 }}>{req.reason}</div>
                    {canManageGovernance && req.status === "PENDING" && (
                      <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
                        <Button
                          size="sm"
                          variant="primary"
                          onClick={() => handleReviewReopenRequest(req.id, true)}
                        >
                          Aprovar e reabrir
                        </Button>
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => handleReviewReopenRequest(req.id, false)}
                        >
                          Recusar
                        </Button>
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>

            <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 14 }}>
              <button onClick={() => setGovernanceModalOpen(false)} style={ui.btnSecondary}>
                Fechar
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal de Resolução de Conflitos do Modo Edição */}
      {editConflictModal && (
        <div style={ui.modalBackdrop}>
          <div style={{ ...ui.modalCard, maxWidth: 640 }}>
            <div style={{ fontSize: 15, fontWeight: 700, marginBottom: 6, color: "#92400E" }}>
              Conflito detectado ao salvar ({editConflictModal.conflicts.length} célula(s))
            </div>
            <div style={{ fontSize: 12, color: "#475569", marginBottom: 10 }}>
              Outro operador alterou estas mesmas células enquanto você editava.
              {editConflictModal.autoMerge.length > 0 && (
                <>
                  {" "}
                  As demais <strong>{editConflictModal.autoMerge.length}</strong> célula(s) sem
                  conflito serão mescladas automaticamente.
                </>
              )}{" "}
              Escolha o que manter em cada linha:
            </div>

            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 10 }}>
              <button
                type="button"
                style={ui.btnSmall}
                onClick={() =>
                  setEditConflictModal((prev) => ({
                    ...prev,
                    choices: Object.fromEntries(
                      prev.conflicts.map((c) => [c.cellKey, "KEEP_SERVER"])
                    ),
                  }))
                }
              >
                Manter todos do servidor
              </button>
              <button
                type="button"
                style={ui.btnSmall}
                onClick={() =>
                  setEditConflictModal((prev) => ({
                    ...prev,
                    choices: Object.fromEntries(
                      prev.conflicts.map((c) => [c.cellKey, "OVERWRITE"])
                    ),
                  }))
                }
              >
                Sobrescrever todos com os meus
              </button>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 300, overflowY: "auto" }}>
              {editConflictModal.conflicts.map((c) => {
                const choice = editConflictModal.choices[c.cellKey] || "KEEP_SERVER";
                return (
                  <div
                    key={c.cellKey}
                    style={{
                      border: "1px solid #E2E8F0",
                      borderRadius: 8,
                      padding: "8px 10px",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      flexWrap: "wrap",
                      gap: 8,
                      fontSize: 12,
                      background: "#F8FAFC",
                    }}
                  >
                    <div>
                      <strong>{c.employeeName}</strong> ·{" "}
                      {c.isoDate.split("-").reverse().join("/")}
                      <div style={{ fontSize: 11, color: "#475569", marginTop: 2 }}>
                        Servidor: <strong>{formatCellValueBadge(c.serverStatus, c.serverLunchSlot)}</strong>
                        {" → "}
                        Seu valor: <strong style={{ color: "#1D4ED8" }}>{formatCellValueBadge(c.mineStatus, c.mineLunchSlot)}</strong>
                      </div>
                    </div>
                    <div style={{ display: "flex", gap: 6 }}>
                      <button
                        type="button"
                        className={`erp-btn erp-btn--sm ${
                          choice === "KEEP_SERVER" ? "erp-btn--primary" : "erp-btn--secondary"
                        }`}
                        onClick={() =>
                          setEditConflictModal((prev) => ({
                            ...prev,
                            choices: { ...prev.choices, [c.cellKey]: "KEEP_SERVER" },
                          }))
                        }
                      >
                        Manter servidor
                      </button>
                      <button
                        type="button"
                        className={`erp-btn erp-btn--sm ${
                          choice === "OVERWRITE" ? "erp-btn--primary" : "erp-btn--secondary"
                        }`}
                        onClick={() =>
                          setEditConflictModal((prev) => ({
                            ...prev,
                            choices: { ...prev.choices, [c.cellKey]: "OVERWRITE" },
                          }))
                        }
                      >
                        Sobrescrever
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 14 }}>
              <button
                type="button"
                disabled={isSavingEditSession}
                onClick={() => setEditConflictModal(null)}
                style={ui.btnSecondary}
              >
                Voltar ao modo edição
              </button>
              <button
                type="button"
                disabled={isSavingEditSession}
                onClick={handleConfirmEditConflicts}
                style={ui.btnPrimary}
              >
                {isSavingEditSession ? "Salvando..." : "Confirmar e salvar"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal de Troca Bilateral de Folga (RH) */}
      {swapTarget && canEditSchedule && (
        <div style={ui.modalBackdrop}>
          <div style={ui.modalCard}>
            <div style={{ fontSize: 15, fontWeight: 700, marginBottom: 8 }}>
              🤝 Sugestão de Troca Bilateral de Folga
            </div>
            <div style={{ fontSize: 12, color: "#475569", marginBottom: 12 }}>
              Transferir a folga de <strong>{swapTarget.emp.fullName}</strong> no dia{" "}
              <strong>{swapTarget.isoDate.split("-").reverse().join("/")}</strong> para um colega do
              mesmo setor que esteja trabalhando nessa data:
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 280, overflowY: "auto" }}>
              {db.employees
                .filter((cand) => {
                  if (cand.id === swapTarget.emp.id) return false;
                  const alloc = getActiveAllocationOnDate(
                    db.allocations,
                    cand.id,
                    swapTarget.isoDate
                  );
                  if (!alloc || alloc.sectorId !== swapTarget.pos.sectorId) return false;
                  const entryOnTarget = entriesByEmpDate[cand.id]?.[swapTarget.isoDate];
                  return entryOnTarget?.status === "T";
                })
                .map((cand) => {
                  const candRestEntry = monthEntries.find(
                    (e) =>
                      e.employeeId === cand.id &&
                      e.workDate !== swapTarget.isoDate &&
                      e.status === "F"
                  );
                  if (!candRestEntry) return null;
                  return (
                    <div
                      key={cand.id}
                      style={{
                        border: "1px solid #cbd5e1",
                        borderRadius: 8,
                        padding: "8px 12px",
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                      }}
                    >
                      <div>
                        <div style={{ fontWeight: 700, fontSize: 12 }}>{cand.fullName}</div>
                        <div style={{ fontSize: 11, color: "#64748b" }}>
                          Cede a folga do dia{" "}
                          <strong>{candRestEntry.workDate.split("-").reverse().join("/")}</strong>
                        </div>
                      </div>
                      <button
                        onClick={() => handleExecuteSwap(cand, candRestEntry.workDate)}
                        style={ui.btnPrimary}
                      >
                        Confirmar Troca
                      </button>
                    </div>
                  );
                })}
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 14 }}>
              <button onClick={() => setSwapTarget(null)} style={ui.btnSecondary}>
                Cancelar
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal de Sugestão de Troca de Folga (MANAGER / SECTOR_LEADER quando habilitado pela Diretoria de RH) */}
      {swapSuggestOpen && canSuggestSwap && (() => {
        const targetRestDates = swapSuggestForm.targetEmpId
          ? monthDates.filter((d) => ["F", "A"].includes(entriesByEmpDate[swapSuggestForm.targetEmpId]?.[d]?.status))
          : [];
        const tAllocForDate =
          swapSuggestForm.targetEmpId && swapSuggestForm.targetRestDate
            ? getActiveAllocationOnDate(db.allocations, swapSuggestForm.targetEmpId, swapSuggestForm.targetRestDate)
            : null;
        const eligibleCandidates = swapEligibleEmployees.filter(({ emp }) => {
          if (emp.id === swapSuggestForm.targetEmpId) return false;
          if (!swapSuggestForm.targetRestDate || !tAllocForDate) return true;
          const cAlloc = getActiveAllocationOnDate(db.allocations, emp.id, swapSuggestForm.targetRestDate);
          if (!cAlloc || cAlloc.sectorId !== tAllocForDate.sectorId) return false;
          return entriesByEmpDate[emp.id]?.[swapSuggestForm.targetRestDate]?.status === "T";
        });
        const candidateRestDates = swapSuggestForm.candidateEmpId
          ? monthDates.filter((d) => {
              if (d === swapSuggestForm.targetRestDate) return false;
              const stCand = entriesByEmpDate[swapSuggestForm.candidateEmpId]?.[d]?.status;
              if (!["F", "A"].includes(stCand)) return false;
              if (!swapSuggestForm.targetEmpId) return true;
              return (entriesByEmpDate[swapSuggestForm.targetEmpId]?.[d]?.status || "T") === "T";
            })
          : [];
        const emp1 = (db.employees || []).find((e) => e.id === swapSuggestForm.targetEmpId);
        const emp2 = (db.employees || []).find((e) => e.id === swapSuggestForm.candidateEmpId);

        return (
          <div style={ui.modalBackdrop}>
            <div style={{ ...ui.modalCard, width: 620, maxWidth: "95vw" }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 15, fontWeight: 700 }}>
                  <Icon name="swap" size={18} />
                  <span>Sugerir troca de folgas para análise do RH</span>
                </div>
                <Badge tone="info">Não altera a escala até aprovação</Badge>
              </div>
              <form onSubmit={handleSubmitSwapSuggestion} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                  <div>
                    <label style={ui.label}>1. Primeiro colaborador *</label>
                    <select
                      className="erp-select erp-select--sm"
                      style={{ width: "100%" }}
                      value={swapSuggestForm.targetEmpId}
                      onChange={(e) =>
                        setSwapSuggestForm((f) => ({
                          ...f,
                          targetEmpId: e.target.value,
                          targetRestDate: "",
                          candidateEmpId: "",
                          candidateRestDate: "",
                        }))
                      }
                      required
                    >
                      <option value="">Selecione...</option>
                      {swapEligibleEmployees.map(({ emp, sector }) => (
                        <option key={emp.id} value={emp.id}>
                          {emp.fullName} ({sector?.name || ""})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label style={ui.label}>Data de folga do 1º colaborador *</label>
                    <select
                      className="erp-select erp-select--sm"
                      style={{ width: "100%" }}
                      value={swapSuggestForm.targetRestDate}
                      onChange={(e) =>
                        setSwapSuggestForm((f) => ({
                          ...f,
                          targetRestDate: e.target.value,
                          candidateEmpId: "",
                          candidateRestDate: "",
                        }))
                      }
                      disabled={!swapSuggestForm.targetEmpId}
                      required
                    >
                      <option value="">Selecione a folga...</option>
                      {targetRestDates.map((d) => (
                        <option key={d} value={d}>
                          {d.split("-").reverse().join("/")} ({DIAS_SEMANA_CURTO[getDayOfWeekISO(d)]})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label style={ui.label}>2. Segundo colaborador (mesmo setor) *</label>
                    <select
                      className="erp-select erp-select--sm"
                      style={{ width: "100%" }}
                      value={swapSuggestForm.candidateEmpId}
                      onChange={(e) =>
                        setSwapSuggestForm((f) => ({
                          ...f,
                          candidateEmpId: e.target.value,
                          candidateRestDate: "",
                        }))
                      }
                      disabled={!swapSuggestForm.targetRestDate}
                      required
                    >
                      <option value="">Selecione...</option>
                      {eligibleCandidates.map(({ emp }) => (
                        <option key={emp.id} value={emp.id}>
                          {emp.fullName}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label style={ui.label}>Data de folga do 2º colaborador *</label>
                    <select
                      className="erp-select erp-select--sm"
                      style={{ width: "100%" }}
                      value={swapSuggestForm.candidateRestDate}
                      onChange={(e) =>
                        setSwapSuggestForm((f) => ({ ...f, candidateRestDate: e.target.value }))
                      }
                      disabled={!swapSuggestForm.candidateEmpId}
                      required
                    >
                      <option value="">Selecione a folga...</option>
                      {candidateRestDates.map((d) => (
                        <option key={d} value={d}>
                          {d.split("-").reverse().join("/")} ({DIAS_SEMANA_CURTO[getDayOfWeekISO(d)]})
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {emp1 && emp2 && swapSuggestForm.targetRestDate && swapSuggestForm.candidateRestDate && (
                  <div
                    style={{
                      border: "1px solid var(--erp-border)",
                      borderRadius: 8,
                      padding: "10px 12px",
                      background: "var(--erp-surface-subtle)",
                      fontSize: 12,
                    }}
                  >
                    <div style={{ fontWeight: 700, marginBottom: 6 }}>Prévia da troca proposta</div>
                    <div>
                      <strong>{emp1.fullName}</strong>: passa de{" "}
                      <strong>{swapSuggestForm.targetRestDate.split("-").reverse().join("/")}</strong>{" "}
                      para{" "}
                      <strong>{swapSuggestForm.candidateRestDate.split("-").reverse().join("/")}</strong>
                    </div>
                    <div style={{ marginTop: 2 }}>
                      <strong>{emp2.fullName}</strong>: passa de{" "}
                      <strong>{swapSuggestForm.candidateRestDate.split("-").reverse().join("/")}</strong>{" "}
                      para{" "}
                      <strong>{swapSuggestForm.targetRestDate.split("-").reverse().join("/")}</strong>
                    </div>
                    {swapSuggestionPreview && !swapSuggestionPreview.allowed && (
                      <div style={{ marginTop: 6, color: "#991b1b", fontWeight: 600 }}>
                        Alerta preliminar da regra: {swapSuggestionPreview.blockedReason}
                      </div>
                    )}
                    {swapSuggestionPreview?.hasShiftPeriodMismatch && (
                      <div style={{ marginTop: 6, color: "#92400e", fontWeight: 600 }}>
                        Observação: colaboradores atuam em turnos distintos (
                        {swapSuggestionPreview.targetShiftPeriod} x {swapSuggestionPreview.candidateShiftPeriod}).
                      </div>
                    )}
                  </div>
                )}

                <div>
                  <label style={ui.label}>Motivo da solicitação *</label>
                  <textarea
                    rows={3}
                    value={swapSuggestForm.reason}
                    onChange={(e) =>
                      setSwapSuggestForm((f) => ({ ...f, reason: e.target.value }))
                    }
                    placeholder="Explique detalhadamente a necessidade operacional da troca..."
                    style={{ ...ui.input, width: "100%", boxSizing: "border-box" }}
                    required
                  />
                </div>

                {swapSuggestErr && (
                  <div style={{ color: "#991b1b", fontSize: 12, fontWeight: 600 }}>
                    {swapSuggestErr}
                  </div>
                )}

                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                  <Button
                    variant="secondary"
                    onClick={() => setSwapSuggestOpen(false)}
                    disabled={swapSuggestBusy}
                  >
                    Cancelar
                  </Button>
                  <Button type="submit" variant="primary" icon="check" loading={swapSuggestBusy}>
                    Encaminhar solicitação ao RH
                  </Button>
                </div>
              </form>
            </div>
          </div>
        );
      })()}

      {/* VISUALIZAÇÃO PRÉVIA DOCUMENTAL A4 PAISAGEM + IMPRESSÃO FÍSICA E EXPORTAÇÃO PDF */}
      {printPreviewOpen && (
        <SchedulePrintPreviewModal
          open
          onClose={() => setPrintPreviewOpen(false)}
          db={db}
          unitId={selectedUnitId}
          yearMonth={selectedYearMonth}
          initialFilterSectorId={filterSectorId}
        />
      )}
      <ScheduleDefaultPrintPortal
        db={db}
        unitId={selectedUnitId}
        yearMonth={selectedYearMonth}
        disabled={printPreviewOpen}
      />
    </div>
  );
}

function ScheduleStatusPill({ status, version = 1 }) {
  const map = {
    DRAFT: { label: `Rascunho (v${version})`, bg: "#f1f5f9", color: "#475569" },
    VALIDATED: { label: `Validada (v${version})`, bg: "#dbeafe", color: "#1d4ed8" },
    PUBLISHED: { label: `Publicada (v${version})`, bg: "#dcfce7", color: "#166534" },
    IMPACTED_BY_PAST_CHANGE: {
      label: `Impactada p/ Recálculo (v${version})`,
      bg: "#fef3c7",
      color: "#b45309",
    },
  };
  const m = map[status] || map.DRAFT;
  return (
    <span
      style={{
        background: m.bg,
        color: m.color,
        padding: "5px 10px",
        borderRadius: 999,
        fontSize: 11,
        fontWeight: 800,
      }}
    >
      ● {m.label}
    </span>
  );
}

function LegendItem({ bg, color, text }) {
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
      <span
        style={{
          width: 12,
          height: 12,
          background: bg,
          color,
          border: "1px solid #94a3b8",
          borderRadius: 2,
          display: "inline-block",
        }}
      />
      <span>{text}</span>
    </span>
  );
}

const ui = createUniaoModuleUi({
  card: {
    padding: "12px 15px",
  },
  label: {
    fontSize: 10,
    marginBottom: 2,
  },
  select: {
    fontSize: 11.5,
    padding: "5px 8px",
  },
  input: {
    fontSize: 11.5,
    padding: "5px 8px",
  },
  btnPrimary: {
    fontSize: 11.5,
    padding: "6px 11px",
  },
  btnSecondary: {
    fontSize: 11.5,
    padding: "6px 11px",
  },
  thSticky: {
    position: "sticky",
    zIndex: 12,
    padding: "5px 6px",
    borderBottom: "1px solid #1B3963",
    borderRight: "1px solid #3A69A8",
    fontSize: 9.5,
    fontWeight: 800,
    textAlign: "center",
  },
  tdSticky: {
    position: "sticky",
    zIndex: 8,
    padding: "3px 6px",
    borderBottom: "1px solid #cbd5e1",
    borderRight: "1px solid #cbd5e1",
  },
  thGrid: {
    padding: "4px 2px",
    borderBottom: "1px solid #3A69A8",
    borderRight: "1px solid #3A69A8",
    fontSize: 9,
    fontWeight: 700,
    textAlign: "center",
  },
  tdGrid: {
    padding: "2px 2px",
    borderBottom: "1px solid #cbd5e1",
    borderRight: "1px solid #cbd5e1",
  },
  modalCard: {
    width: 470,
    maxWidth: "92%",
  },
});
