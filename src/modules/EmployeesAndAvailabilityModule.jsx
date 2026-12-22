// =============================================================================
// GESTÃO DE COLABORADORES, FICHA INDIVIDUAL E FÉRIAS / AFASTAMENTOS
// Interface corporativa padronizada (Design System União ERP), sem emojis,
// sem exposição de códigos técnicos e com separação clara entre listagem,
// cadastro progressivo dedicado e ficha individual do colaborador.
// =============================================================================

import { useState, useMemo } from "react";
import { computeDynamicEmploymentStatus, currentISODate, currentYearMonth, listDatesInYearMonth } from "../domain/scheduleEngine.js";
import { validateUnavailabilityMutation } from "../domain/businessRulesValidator.js";
import {
  applyUnavailabilitySaveToDraft,
  applyUnavailabilityRemoveFromDraft,
} from "../domain/scheduleOperations.js";
import {
  EMPLOYMENT_STATUS_META,
  formatDateBR,
  formatPositionDisplay,
  formatRateioUnitsDisplay,
  resolveRoleName,
  resolveSectorName,
  resolveUnitName,
} from "../domain/employeeDomain.js";
import { hasPermission } from "../services/erpRepository.js";
import { sortSectorsPtBr } from "../domain/sectorSort.js";
import {
  PageHeader,
  Tabs,
  Button,
  FilterBar,
  SearchInput,
  Select,
  Badge,
  PopoverMenu,
  IconButton,
  ConfirmDialog,
  EmptyState,
  Field,
  TextInput,
  Icon,
} from "../ui/index.jsx";
import EmployeeCreatePage from "./employees/EmployeeCreatePage.jsx";
import EmployeeDetailPage from "./employees/EmployeeDetailPage.jsx";

const UNAVAILABILITY_TYPE_LABELS = {
  VACATION: "Férias regulamentares",
  MEDICAL_CERTIFICATE: "Atestado médico",
  SOCIAL_SECURITY_LEAVE: "Afastamento previdenciário (INSS)",
  MEDICAL_LEAVE: "Afastamento previdenciário (INSS)",
  MATERNITY_LEAVE: "Licença-maternidade",
  NOTICE_PERIOD: "Aviso prévio",
};

const OPTIONAL_COLUMNS = [
  { key: "role", label: "Cargo" },
  { key: "position", label: "Posto" },
  { key: "shift", label: "Jornada" },
  { key: "rule", label: "Regra de escala" },
];

export default function EmployeesAndAvailabilityModule({
  db,
  selectedUnitId,
  selectedYearMonth,
  initialTab = "employees",
  currentUser = null,
  permissions = null,
  isPreviewingRole = false,
  availableUnits = null,
  supabaseClient = null,
  onMutateDb,
  onNotify = null,
}) {
  const activeReferenceDate = selectedYearMonth
    ? `${selectedYearMonth}-01`
    : currentISODate();

  // Permissões efetivas (mantém compatibilidade com testes SSR isolados quando permissions=null)
  const effectivePerms = useMemo(() => {
    if (Array.isArray(permissions)) return permissions;
    if (currentUser?.permissions) return currentUser.permissions;
    return [
      "VIEW_BI",
      "VIEW_EMPLOYEES",
      "MANAGE_EMPLOYEES_BASIC",
      "MANAGE_EMPLOYEES_CONTRACT",
      "VIEW_EMPLOYEE_PII",
      "EDIT_EMPLOYEE_PII",
      "TRANSFER_EMPLOYEES",
      "ASSIGN_EMPLOYEE_RULES",
      "MANAGE_UNAVAILABILITY",
    ];
  }, [permissions, currentUser]);

  const isMasterUnrestricted = currentUser?.role === "MASTER" && !isPreviewingRole;

  const canManageBasic =
    isMasterUnrestricted ||
    hasPermission(effectivePerms, "MANAGE_EMPLOYEES_BASIC") ||
    hasPermission(effectivePerms, "MANAGE_EMPLOYEES");
  const canManageContract =
    isMasterUnrestricted ||
    hasPermission(effectivePerms, "MANAGE_EMPLOYEES_CONTRACT") ||
    hasPermission(effectivePerms, "MANAGE_EMPLOYEES");
  const canManageEmployees = canManageBasic || canManageContract;
  const canTransferEmployees =
    isMasterUnrestricted || hasPermission(effectivePerms, "TRANSFER_EMPLOYEES");
  const canAssignRules =
    isMasterUnrestricted ||
    hasPermission(effectivePerms, "ASSIGN_EMPLOYEE_RULES") ||
    hasPermission(effectivePerms, "MANAGE_RULES_SHIFTS");
  const canCreatePositions =
    isMasterUnrestricted || hasPermission(effectivePerms, "CREATE_POSITIONS");
  const canEditSchedule = isMasterUnrestricted || hasPermission(effectivePerms, "EDIT_SCHEDULE");
  const canManageUnavailability =
    isMasterUnrestricted || hasPermission(effectivePerms, "MANAGE_UNAVAILABILITY");
  const canViewPii =
    isMasterUnrestricted || hasPermission(effectivePerms, "VIEW_EMPLOYEE_PII");
  const canEditPii =
    isMasterUnrestricted ||
    hasPermission(effectivePerms, "EDIT_EMPLOYEE_PII") ||
    (!currentUser && hasPermission(effectivePerms, "VIEW_EMPLOYEE_PII"));
  const canAdminDelete =
    hasPermission(effectivePerms, "DELETE_EMPLOYEES") ||
    (!currentUser && canManageContract);

  const authorizedUnitsList = useMemo(() => {
    if (Array.isArray(availableUnits) && availableUnits.length > 0) {
      return availableUnits;
    }
    const active = (db.units || []).filter((u) => u.active !== false);
    if (!currentUser || currentUser.role === "MASTER") return active;
    const allowed = Array.isArray(currentUser.authorizedUnits) ? currentUser.authorizedUnits : [];
    return active.filter((u) => allowed.includes(u.id));
  }, [availableUnits, db.units, currentUser]);

  const authorizedUnitIdsSet = useMemo(
    () => new Set(authorizedUnitsList.map((u) => u.id)),
    [authorizedUnitsList]
  );

  const unitsById = useMemo(
    () => Object.fromEntries((db.units || []).map((u) => [u.id, u])),
    [db.units]
  );
  const sectorsById = useMemo(
    () => Object.fromEntries((db.sectors || []).map((s) => [s.id, s])),
    [db.sectors]
  );
  const rolesById = useMemo(
    () => Object.fromEntries((db.roles || []).map((r) => [r.id, r])),
    [db.roles]
  );
  const positionsById = useMemo(
    () => Object.fromEntries((db.workPositions || []).map((p) => [p.id, p])),
    [db.workPositions]
  );
  const shiftsById = useMemo(
    () => Object.fromEntries((db.workShifts || []).map((s) => [s.id, s])),
    [db.workShifts]
  );
  const rulesById = useMemo(
    () => Object.fromEntries((db.scheduleRules || []).map((r) => [r.id, r])),
    [db.scheduleRules]
  );

  const [subTab, setSubTab] = useState(
    initialTab === "unavailability" ? "availability" : "employees"
  );

  // Subviews dedicadas: 'list' | 'create' | 'detail'
  const [viewMode, setViewMode] = useState("list");
  const [detailEmpId, setDetailEmpId] = useState(null);

  // Filtros, ordenação, colunas opcionais e paginação da listagem
  const [searchEmp, setSearchEmp] = useState("");
  const [trackedGlobalUnitId, setTrackedGlobalUnitId] = useState(selectedUnitId);
  const [filterUnitId, setFilterUnitId] = useState(() => selectedUnitId || "ALL");
  const [filterSectorId, setFilterSectorId] = useState("");
  const [filterStatus, setFilterStatus] = useState("");
  const [sortConfig, setSortConfig] = useState({ key: "fullName", dir: "asc" });
  const [visibleCols, setVisibleCols] = useState({
    role: false,
    position: false,
    shift: false,
    rule: false,
  });
  const [pageSize, setPageSize] = useState(25);
  const [currentPage, setCurrentPage] = useState(1);

  // Sincroniza filtro local quando o seletor global de unidade no cabeçalho muda
  if (trackedGlobalUnitId !== selectedUnitId) {
    setTrackedGlobalUnitId(selectedUnitId);
    setFilterUnitId(selectedUnitId || "ALL");
    setCurrentPage(1);
  }

  // Exclusão administrativa rápida a partir do menu contextual
  const [empPendingDelete, setEmpPendingDelete] = useState(null);

  // Estado para Registro e Edição de Férias / Afastamento
  const [editingUnavId, setEditingUnavId] = useState(null);
  const [unavEmpId, setUnavEmpId] = useState(db.employees?.[0]?.id || "");
  const [unavType, setUnavType] = useState("VACATION");
  const [unavStart, setUnavStart] = useState(`${selectedYearMonth || currentYearMonth()}-01`);
  const [unavEnd, setUnavEnd] = useState(() => listDatesInYearMonth(selectedYearMonth || currentYearMonth()).slice(0, 30).at(-1));
  const [unavNotes, setUnavNotes] = useState("");
  const [unavAccrualPeriod, setUnavAccrualPeriod] = useState("");
  const [unavFeedback, setUnavFeedback] = useState({ errors: [], warnings: [] });

  const activeUnitFilter =
    authorizedUnitsList.length <= 1
      ? selectedUnitId || authorizedUnitsList[0]?.id || ""
      : filterUnitId === "ALL"
        ? ""
        : filterUnitId || selectedUnitId || "";

  // Colaboradores de postos em rateio visíveis na unidade filtrada
  const rateioPositionEmpIdsForUnit = useMemo(() => {
    const ids = new Set();
    if (!activeUnitFilter) return ids;
    const rateioPosIds = new Set(
      (db.workPositions || [])
        .filter(
          (p) =>
            p.isSharedRateio &&
            p.status !== "DEACTIVATED" &&
            (!Array.isArray(p.authorizedUnitIds) ||
              p.authorizedUnitIds.length === 0 ||
              p.authorizedUnitIds.includes(activeUnitFilter))
        )
        .map((p) => p.id)
    );
    for (const a of db.allocations || []) {
      if (rateioPosIds.has(a.workPositionId) && (!a.endDate || a.endDate >= activeReferenceDate)) {
        ids.add(a.employeeId);
      }
    }
    return ids;
  }, [db.workPositions, db.allocations, activeUnitFilter, activeReferenceDate]);

  // Mapa rápido da alocação vigente de cada colaborador
  const currentAllocByEmpId = useMemo(() => {
    const map = new Map();
    const sorted = [...(db.allocations || [])].sort((a, b) =>
      b.startDate.localeCompare(a.startDate)
    );
    for (const al of sorted) {
      if (!map.has(al.employeeId)) {
        map.set(al.employeeId, al);
      } else if (!al.endDate && map.get(al.employeeId)?.endDate) {
        map.set(al.employeeId, al);
      }
    }
    return map;
  }, [db.allocations]);

  // Listagem filtrada e enriquecida para exibição e ordenação
  const filteredEmployees = useMemo(() => {
    const q = searchEmp.trim().toLowerCase();

    const rows = (db.employees || [])
      .filter((emp) => {
        if (currentUser && !isMasterUnrestricted && authorizedUnitIdsSet.size > 0) {
          const empTouchesAuthorized =
            authorizedUnitIdsSet.has(emp.homeUnitId) ||
            (emp.authorizedUnitIds || []).some((uid) => authorizedUnitIdsSet.has(uid)) ||
            (db.allocations || []).some(
              (a) => a.employeeId === emp.id && authorizedUnitIdsSet.has(a.unitId)
            );
          if (!empTouchesAuthorized) return false;
        }

        if (activeUnitFilter) {
          const matchesUnit =
            emp.homeUnitId === activeUnitFilter ||
            (emp.isSharedRateio && (emp.authorizedUnitIds || []).includes(activeUnitFilter)) ||
            rateioPositionEmpIdsForUnit.has(emp.id) ||
            (db.allocations || []).some(
              (a) => a.employeeId === emp.id && a.unitId === activeUnitFilter
            );
          if (!matchesUnit) return false;
        }

        const curAlloc = currentAllocByEmpId.get(emp.id);
        if (filterSectorId && curAlloc?.sectorId !== filterSectorId) {
          return false;
        }

        const dyn = computeDynamicEmploymentStatus({
          employee: emp,
          unavailabilityEvents: db.unavailabilityEvents || [],
          referenceDate: activeReferenceDate,
        });
        if (filterStatus && dyn !== filterStatus) return false;

        if (q) {
          const matchName = String(emp.fullName || "").toLowerCase().includes(q);
          const matchSocial = String(emp.socialName || "").toLowerCase().includes(q);
          const matchReg = String(emp.registrationCode || "").toLowerCase().includes(q);
          const matchExt = String(emp.externalRegistrationCode || "").toLowerCase().includes(q);
          if (!matchName && !matchSocial && !matchReg && !matchExt) return false;
        }

        return true;
      })
      .map((emp) => {
        const currentAlloc = currentAllocByEmpId.get(emp.id) || null;
        const pos = currentAlloc ? positionsById[currentAlloc.workPositionId] : null;
        const shift = currentAlloc ? shiftsById[currentAlloc.workShiftId] : null;
        const rule = currentAlloc ? rulesById[currentAlloc.scheduleRuleId] : null;
        const empUnitId = currentAlloc?.unitId || emp.homeUnitId || selectedUnitId;
        const empUnitName = resolveUnitName(empUnitId, unitsById);
        const empSectorName = currentAlloc?.sectorId
          ? resolveSectorName(currentAlloc.sectorId, sectorsById)
          : "Sem alocação ativa";
        const empRoleName = currentAlloc
          ? resolveRoleName(currentAlloc.roleId || pos?.roleId, rolesById)
          : "—";
        const empPosDisplay = pos ? formatPositionDisplay(pos, rolesById) : "—";
        const dynStatus = computeDynamicEmploymentStatus({
          employee: emp,
          unavailabilityEvents: db.unavailabilityEvents || [],
          referenceDate: activeReferenceDate,
        });
        const statusMeta = EMPLOYMENT_STATUS_META[dynStatus] || EMPLOYMENT_STATUS_META.ACTIVE;

        return {
          emp,
          empUnitName,
          empSectorName,
          empRoleName,
          empPosDisplay,
          shiftLabel: shift ? `${shift.name} (${shift.entryTime}–${shift.effectiveExitTime})` : "—",
          ruleLabel: rule ? rule.code : "—",
          dynStatus,
          statusMeta,
        };
      });

    const factor = sortConfig.dir === "desc" ? -1 : 1;
    rows.sort((a, b) => {
      let cmp;
      if (sortConfig.key === "registrationCode") {
        cmp = String(a.emp.registrationCode || "").localeCompare(
          String(b.emp.registrationCode || ""),
          "pt-BR",
          { numeric: true }
        );
      } else if (sortConfig.key === "unit") {
        cmp = a.empUnitName.localeCompare(b.empUnitName, "pt-BR");
      } else if (sortConfig.key === "sector") {
        cmp = a.empSectorName.localeCompare(b.empSectorName, "pt-BR");
      } else if (sortConfig.key === "hireDate") {
        cmp = String(a.emp.hireDate || "").localeCompare(String(b.emp.hireDate || ""));
      } else if (sortConfig.key === "status") {
        cmp = a.statusMeta.label.localeCompare(b.statusMeta.label, "pt-BR");
      } else {
        cmp = String(a.emp.fullName || "").localeCompare(String(b.emp.fullName || ""), "pt-BR");
      }
      if (cmp !== 0) return factor * cmp;
      return String(a.emp.fullName || "").localeCompare(String(b.emp.fullName || ""), "pt-BR");
    });

    return rows;
  }, [
    db.employees,
    db.allocations,
    db.unavailabilityEvents,
    currentUser,
    isMasterUnrestricted,
    authorizedUnitIdsSet,
    activeUnitFilter,
    rateioPositionEmpIdsForUnit,
    currentAllocByEmpId,
    filterSectorId,
    filterStatus,
    searchEmp,
    activeReferenceDate,
    positionsById,
    shiftsById,
    rulesById,
    selectedUnitId,
    unitsById,
    sectorsById,
    rolesById,
    sortConfig,
  ]);

  const totalItems = filteredEmployees.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const safePage = Math.min(currentPage, totalPages);
  const pageStartIdx = (safePage - 1) * pageSize;
  const pagedEmployees = useMemo(
    () => filteredEmployees.slice(pageStartIdx, pageStartIdx + pageSize),
    [filteredEmployees, pageStartIdx, pageSize]
  );

  const toggleSort = (key) => {
    setSortConfig((prev) =>
      prev.key === key
        ? { key, dir: prev.dir === "asc" ? "desc" : "asc" }
        : { key, dir: "asc" }
    );
    setCurrentPage(1);
  };

  const detailEmployee = useMemo(
    () => (db.employees || []).find((e) => e.id === detailEmpId) || null,
    [db.employees, detailEmpId]
  );

  const openEmployeeDetail = (empId) => {
    setDetailEmpId(empId);
    setViewMode("detail");
    setSubTab("employees");
  };

  const handleConfirmDeleteFromList = async () => {
    const emp = empPendingDelete;
    if (!emp) return;
    try {
      const targetUnit = emp.homeUnitId || selectedUnitId;
      await onMutateDb({
        permission: "DELETE_EMPLOYEES",
        module: "COLABORADORES",
        action: "EXCLUIR_COLABORADOR",
        entityType: "EMPLOYEE",
        entityId: emp.id,
        unitId: targetUnit,
        atomicMode: supabaseClient ? "delete" : null,
        summary: `Exclusão administrativa de ${emp.fullName} (${emp.registrationCode}). Matrícula mantida sem reutilização.`,
        updater: (draft) => {
          const occupiedPosIds = new Set(
            (draft.allocations || [])
              .filter((a) => a.employeeId === emp.id && !a.endDate)
              .map((a) => a.workPositionId)
          );
          draft.employees = (draft.employees || []).filter((x) => x.id !== emp.id);
          draft.allocations = (draft.allocations || []).filter((a) => a.employeeId !== emp.id);
          draft.unavailabilityEvents = (draft.unavailabilityEvents || []).filter(
            (ev) => ev.employeeId !== emp.id
          );
          draft.ruleAssignments = (draft.ruleAssignments || []).filter(
            (ra) => ra.employeeId !== emp.id
          );
          draft.cycleStates = (draft.cycleStates || []).filter((cs) => cs.employeeId !== emp.id);

          Object.keys(draft.dailyEntriesByMonth || {}).forEach((ym) => {
            draft.dailyEntriesByMonth[ym] = (draft.dailyEntriesByMonth[ym] || []).filter(
              (e) => e.employeeId !== emp.id
            );
          });

          (draft.workPositions || []).forEach((p) => {
            if (occupiedPosIds.has(p.id) && p.status === "FILLED") {
              const stillOccupied = (draft.allocations || []).some(
                (a) => a.workPositionId === p.id && !a.endDate
              );
              if (!stillOccupied) p.status = "OPEN_AUTHORIZED";
            }
          });
        },
      });
      setEmpPendingDelete(null);
    } catch (err) {
      if (onNotify) onNotify(err?.message || "Erro ao excluir colaborador.", "err");
      setEmpPendingDelete(null);
    }
  };

  const unitScopedEmployeesForAvailability = useMemo(() => {
    const targetUnit = selectedUnitId || authorizedUnitsList[0]?.id || "";
    const rateioIdsForSelected = new Set(
      (db.workPositions || [])
        .filter(
          (p) =>
            p.isSharedRateio &&
            p.status !== "DEACTIVATED" &&
            (!Array.isArray(p.authorizedUnitIds) ||
              p.authorizedUnitIds.length === 0 ||
              p.authorizedUnitIds.includes(targetUnit))
        )
        .flatMap((p) =>
          (db.allocations || [])
            .filter((a) => a.workPositionId === p.id && !a.endDate)
            .map((a) => a.employeeId)
        )
    );
    return (db.employees || [])
      .filter((e) => !targetUnit || e.homeUnitId === targetUnit || rateioIdsForSelected.has(e.id))
      .sort((a, b) => String(a.fullName || "").localeCompare(String(b.fullName || ""), "pt-BR"));
  }, [db.employees, db.workPositions, db.allocations, selectedUnitId, authorizedUnitsList]);

  const unitScopedUnavailabilityEvents = useMemo(() => {
    const allowedEmpIds = new Set(unitScopedEmployeesForAvailability.map((e) => e.id));
    return (db.unavailabilityEvents || []).filter((ev) => allowedEmpIds.has(ev.employeeId));
  }, [db.unavailabilityEvents, unitScopedEmployeesForAvailability]);

  const handleSaveUnavailability = async (e) => {
    e.preventDefault();
    const effectiveEmpId = unitScopedEmployeesForAvailability.some((x) => x.id === unavEmpId)
      ? unavEmpId
      : unitScopedEmployeesForAvailability[0]?.id || unavEmpId;
    if (!canManageUnavailability || !effectiveEmpId) return;
    const emp = (db.employees || []).find((x) => x.id === effectiveEmpId);
    const existingEv = editingUnavId
      ? (db.unavailabilityEvents || []).find((x) => x.id === editingUnavId) || null
      : null;

    const validation = validateUnavailabilityMutation({
      mode: editingUnavId ? "edit" : "create",
      event: {
        employeeId: effectiveEmpId,
        eventType: unavType,
        startDate: unavStart,
        endDate: unavEnd,
        accrualPeriod: unavType === "VACATION" ? unavAccrualPeriod.trim() || null : null,
      },
      existingEvent: existingEv,
      employee: emp,
      allEvents: db.unavailabilityEvents || [],
      allocations: db.allocations || [],
      monthlySchedules: db.monthlySchedules || [],
      marketCalendarDays: db.marketCalendarDays || [],
      dailyEntriesByMonth: db.dailyEntriesByMonth || {},
      canManageContract,
    });

    setUnavFeedback({ errors: validation.errors, warnings: validation.warnings });
    if (!validation.ok) {
      onNotify?.(validation.errors[0]?.message || "Registro bloqueado pelas regras de negócio.", "err");
      return;
    }

    const syncStatus = validation.requiresScheduleRevision ? "PENDING_SCHEDULE_REVISION" : "APPLIED";

    try {
      await onMutateDb({
        permission: "MANAGE_UNAVAILABILITY",
        module: "DISPONIBILIDADE_FERIAS",
        action: editingUnavId ? "EDITAR_INDISPONIBILIDADE" : "REGISTRAR_INDISPONIBILIDADE",
        entityType: "UNAVAILABILITY_EVENT",
        entityId: editingUnavId || `${effectiveEmpId}_${unavStart}`,
        unitId: emp?.homeUnitId || selectedUnitId,
        summary: `${editingUnavId ? "Atualizado" : "Registrado"} evento ${UNAVAILABILITY_TYPE_LABELS[unavType] || unavType} para ${emp?.fullName} (${formatDateBR(unavStart)} até ${formatDateBR(unavEnd)})${syncStatus === "PENDING_SCHEDULE_REVISION" ? " [PENDENTE REVISÃO DA ESCALA PUBLICADA]" : ""}.`,
        updater: (draft) => {
          applyUnavailabilitySaveToDraft({
            draft,
            editingUnavId,
            effectiveEmpId,
            unavType,
            unavStart,
            unavEnd,
            unavAccrualPeriod,
            unavNotes,
            syncStatus,
            canManageContract,
            canEditSchedule,
            authorizedUnitIds: isMasterUnrestricted ? null : Array.from(authorizedUnitIdsSet),
            activeReferenceDate,
          });
        },
      });

      setEditingUnavId(null);
      setUnavNotes("");
      setUnavAccrualPeriod("");
    } catch (err) {
      onNotify?.(err?.message || "Erro ao salvar afastamento.", "err");
    }
  };

  const handleRemoveUnavailability = async (evId) => {
    if (!canManageUnavailability) return;
    const targetEv = (db.unavailabilityEvents || []).find((x) => x.id === evId);
    const emp = (db.employees || []).find((x) => x.id === targetEv?.employeeId);

    const validation = validateUnavailabilityMutation({
      mode: "delete",
      existingEvent: targetEv,
      employee: emp,
      allEvents: db.unavailabilityEvents || [],
      allocations: db.allocations || [],
      monthlySchedules: db.monthlySchedules || [],
      canManageContract,
    });
    if (!validation.ok) {
      onNotify?.(validation.errors[0]?.message || "Exclusão bloqueada pelas regras de negócio.", "err");
      return;
    }

    try {
      await onMutateDb({
        permission: "MANAGE_UNAVAILABILITY",
        module: "DISPONIBILIDADE_FERIAS",
        action: "EXCLUIR_INDISPONIBILIDADE",
        entityType: "UNAVAILABILITY_EVENT",
        entityId: evId,
        unitId: emp?.homeUnitId || selectedUnitId,
        summary: `Excluído evento de indisponibilidade de ${emp?.fullName || "colaborador"} e recalculado status funcional.`,
        updater: (draft) => {
          applyUnavailabilityRemoveFromDraft({
            draft,
            evId,
            targetEv,
            canManageContract,
            canEditSchedule,
            authorizedUnitIds: isMasterUnrestricted ? null : Array.from(authorizedUnitIdsSet),
            activeReferenceDate,
          });
        },
      });
    } catch (err) {
      onNotify?.(err?.message || "Erro ao excluir afastamento.", "err");
    }
  };

  // Subview dedicada: Cadastro Progressivo
  if (subTab === "employees" && viewMode === "create") {
    return (
      <EmployeeCreatePage
        db={db}
        selectedUnitId={selectedUnitId}
        availableUnits={authorizedUnitsList}
        canEditPii={canEditPii}
        canCreatePositions={canCreatePositions}
        canEditSchedule={canEditSchedule}
        supabaseClient={supabaseClient}
        onMutateDb={onMutateDb}
        onCancel={() => setViewMode("list")}
        onCreated={(newEmpId) => openEmployeeDetail(newEmpId)}
        onNotify={onNotify}
      />
    );
  }

  // Subview dedicada: Ficha Individual do Colaborador
  if (subTab === "employees" && viewMode === "detail" && detailEmployee) {
    return (
      <EmployeeDetailPage
        key={detailEmployee.id}
        db={db}
        employee={detailEmployee}
        activeReferenceDate={activeReferenceDate}
        availableUnits={authorizedUnitsList}
        canManageEmployees={canManageBasic}
        canManageContract={canManageContract}
        canEditSchedule={canEditSchedule}
        canTransferEmployees={canTransferEmployees}
        canAssignRules={canAssignRules}
        canCreatePositions={canCreatePositions}
        canManageUnavailability={canManageUnavailability}
        canViewPii={canViewPii}
        canEditPii={canEditPii}
        canAdminDelete={canAdminDelete}
        supabaseClient={supabaseClient}
        onMutateDb={onMutateDb}
        onBack={() => {
          setDetailEmpId(null);
          setViewMode("list");
        }}
        onGoToAbsence={(empId) => {
          setUnavEmpId(empId);
          setSubTab("availability");
          setViewMode("list");
        }}
        onNotify={onNotify}
      />
    );
  }

  const activeFilterCount =
    (authorizedUnitsList.length > 1 && filterUnitId && filterUnitId !== selectedUnitId ? 1 : 0) +
    (filterSectorId ? 1 : 0) +
    (filterStatus ? 1 : 0);

  const renderSortHeader = (colKey, label) => {
    const active = sortConfig.key === colKey;
    return (
      <button
        type="button"
        onClick={() => toggleSort(colKey)}
        style={{
          border: "none",
          background: "transparent",
          padding: 0,
          margin: 0,
          font: "inherit",
          color: "inherit",
          display: "inline-flex",
          alignItems: "center",
          gap: 4,
          cursor: "pointer",
        }}
      >
        <span>{label}</span>
        {active && (
          <Icon
            name={sortConfig.dir === "asc" ? "chevronUp" : "chevronDown"}
            size={12}
          />
        )}
      </button>
    );
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <Tabs
        ariaLabel="Seções de gestão de pessoas"
        activeId={subTab}
        onChange={(id) => {
          setSubTab(id);
          setViewMode("list");
        }}
        items={[
          { id: "employees", label: "Colaboradores", icon: "people", badge: totalItems },
          {
            id: "availability",
            label: "Férias e afastamentos",
            icon: "calendarClock",
            badge: (db.unavailabilityEvents || []).length,
          },
        ]}
      />

      {subTab === "employees" ? (
        <>
          <PageHeader
            title="Colaboradores"
            subtitle={`Quadro nominal e consulta operacional — ${
              activeUnitFilter ? resolveUnitName(activeUnitFilter, unitsById) : "Todas as unidades autorizadas"
            }`}
            actions={
              canManageEmployees && (
                <Button variant="primary" icon="plus" onClick={() => setViewMode("create")}>
                  Cadastrar colaborador
                </Button>
              )
            }
          />

          <FilterBar
            primaryFilters={
              <>
                <Field label="Pesquisa" style={{ flex: "1 1 300px", minWidth: 280, maxWidth: 420 }}>
                  {() => (
                    <SearchInput
                      value={searchEmp}
                      onChange={(v) => {
                        setSearchEmp(v);
                        setCurrentPage(1);
                      }}
                      onClear={() => {
                        setSearchEmp("");
                        setCurrentPage(1);
                      }}
                      placeholder="Pesquisar por nome ou matrícula..."
                      style={{ width: "100%" }}
                    />
                  )}
                </Field>

                {authorizedUnitsList.length > 1 && (
                  <Field label="Unidade" style={{ minWidth: 190 }}>
                    {(id) => (
                      <Select
                        id={id}
                        value={filterUnitId || selectedUnitId || "ALL"}
                        onChange={(e) => {
                          setFilterUnitId(e.target.value);
                          setCurrentPage(1);
                        }}
                      >
                        <option value="ALL">Todas as unidades autorizadas</option>
                        {authorizedUnitsList.map((u) => (
                          <option key={u.id} value={u.id}>
                            {u.name}
                          </option>
                        ))}
                      </Select>
                    )}
                  </Field>
                )}

                <Field label="Setor" style={{ minWidth: 175 }}>
                  {(id) => (
                    <Select
                      id={id}
                      value={filterSectorId}
                      onChange={(e) => {
                        setFilterSectorId(e.target.value);
                        setCurrentPage(1);
                      }}
                    >
                      <option value="">Todos os setores</option>
                      {sortSectorsPtBr(db.sectors || []).map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                    </Select>
                  )}
                </Field>

                <Field label="Situação funcional" style={{ minWidth: 175 }}>
                  {(id) => (
                    <Select
                      id={id}
                      value={filterStatus}
                      onChange={(e) => {
                        setFilterStatus(e.target.value);
                        setCurrentPage(1);
                      }}
                    >
                      <option value="">Todas as situações</option>
                      {Object.entries(EMPLOYMENT_STATUS_META).map(([code, meta]) => (
                        <option key={code} value={code}>
                          {meta.label}
                        </option>
                      ))}
                    </Select>
                  )}
                </Field>
              </>
            }
            activeFilterCount={activeFilterCount}
            onClearFilters={() => {
              setSearchEmp("");
              setFilterUnitId(selectedUnitId || "ALL");
              setFilterSectorId("");
              setFilterStatus("");
              setCurrentPage(1);
            }}
            rightSlot={
              <PopoverMenu
                align="right"
                trigger={({ toggle }) => (
                  <Button variant="secondary" size="md" icon="sliders" onClick={toggle}>
                    Colunas
                  </Button>
                )}
                items={OPTIONAL_COLUMNS.map((col) => ({
                  id: col.key,
                  icon: visibleCols[col.key] ? "check" : "plus",
                  label: `${visibleCols[col.key] ? "Ocultar" : "Exibir"} ${col.label.toLowerCase()}`,
                  onClick: () =>
                    setVisibleCols((prev) => ({ ...prev, [col.key]: !prev[col.key] })),
                }))}
              />
            }
          />

          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              flexWrap: "wrap",
              gap: 8,
              fontSize: "var(--erp-text-xs)",
              color: "var(--erp-ink-muted)",
            }}
          >
            <span>
              {totalItems === 0
                ? "Nenhum colaborador encontrado"
                : `Exibindo ${pageStartIdx + 1}–${Math.min(pageStartIdx + pageSize, totalItems)} de ${totalItems} colaborador(es)`}
            </span>
            {totalItems > 25 && (
              <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <span>Por página:</span>
                <select
                  aria-label="Registros por página"
                  className="erp-select erp-select--sm"
                  style={{ width: 72 }}
                  value={pageSize}
                  onChange={(e) => {
                    setPageSize(Number(e.target.value));
                    setCurrentPage(1);
                  }}
                >
                  <option value={25}>25</option>
                  <option value={50}>50</option>
                  <option value={100}>100</option>
                </select>
              </div>
            )}
          </div>

          <div className="erp-table-wrap">
            {totalItems === 0 ? (
              <EmptyState
                icon="people"
                title="Nenhum colaborador encontrado"
                description="Ajuste os filtros de busca ou cadastre um novo colaborador para esta unidade."
                action={
                  canManageContract && (
                    <Button variant="primary" icon="plus" onClick={() => setViewMode("create")}>
                      Cadastrar colaborador
                    </Button>
                  )
                }
              />
            ) : (
              <table className="erp-table">
                <thead>
                  <tr>
                    <th style={{ width: 112 }}>
                      {renderSortHeader("registrationCode", "Matrícula")}
                    </th>
                    <th style={{ minWidth: 230 }}>
                      {renderSortHeader("fullName", "Nome completo")}
                    </th>
                    <th>{renderSortHeader("unit", "Unidade")}</th>
                    <th>{renderSortHeader("sector", "Setor")}</th>
                    {visibleCols.role && <th>Cargo</th>}
                    {visibleCols.position && <th>Posto</th>}
                    {visibleCols.shift && <th>Jornada</th>}
                    {visibleCols.rule && <th>Regra</th>}
                    <th style={{ width: 108 }}>{renderSortHeader("hireDate", "Admissão")}</th>
                    <th style={{ width: 148 }}>
                      {renderSortHeader("status", "Situação funcional")}
                    </th>
                    <th style={{ width: 64, textAlign: "right" }}>Ações</th>
                  </tr>
                </thead>
                <tbody>
                  {pagedEmployees.map((row) => {
                    const { emp } = row;
                    const menuItems = [
                      {
                        id: "open_profile",
                        icon: "user",
                        label: "Abrir ficha individual",
                        onClick: () => openEmployeeDetail(emp.id),
                      },
                      ...(canManageUnavailability
                        ? [
                            {
                              id: "add_absence",
                              icon: "calendarClock",
                              label: "Registrar férias / afastamento",
                              onClick: () => {
                                setUnavEmpId(emp.id);
                                setSubTab("availability");
                              },
                            },
                          ]
                        : []),
                      ...(canAdminDelete
                        ? [
                            { separator: true },
                            {
                              id: "delete_emp",
                              icon: "trash",
                              label: "Excluir administrativamente...",
                              danger: true,
                              onClick: () => setEmpPendingDelete(emp),
                            },
                          ]
                        : []),
                    ];

                    return (
                      <tr key={emp.id}>
                        <td
                          style={{
                            fontFamily: "var(--erp-font-mono)",
                            fontSize: "var(--erp-text-xs)",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {emp.registrationCode}
                        </td>
                        <td>
                          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                            <button
                              type="button"
                              onClick={() => openEmployeeDetail(emp.id)}
                              style={{
                                border: "none",
                                background: "transparent",
                                padding: 0,
                                margin: 0,
                                font: "inherit",
                                fontWeight: 700,
                                color: "var(--erp-brand-blue)",
                                cursor: "pointer",
                                textAlign: "left",
                              }}
                            >
                              {emp.fullName}
                            </button>
                            {emp.isSharedRateio && (
                              <Badge tone="brand" style={{ fontSize: 10 }}>
                                Rateio: {formatRateioUnitsDisplay(emp.authorizedUnitIds, unitsById)}
                              </Badge>
                            )}
                          </div>
                        </td>
                        <td>{row.empUnitName}</td>
                        <td>{row.empSectorName}</td>
                        {visibleCols.role && <td>{row.empRoleName}</td>}
                        {visibleCols.position && <td>{row.empPosDisplay}</td>}
                        {visibleCols.shift && (
                          <td style={{ whiteSpace: "nowrap", fontSize: "var(--erp-text-xs)" }}>
                            {row.shiftLabel}
                          </td>
                        )}
                        {visibleCols.rule && <td>{row.ruleLabel}</td>}
                        <td style={{ whiteSpace: "nowrap" }}>{formatDateBR(emp.hireDate)}</td>
                        <td>
                          <Badge tone={row.statusMeta.tone} dot>
                            {row.statusMeta.label}
                          </Badge>
                        </td>
                        <td style={{ textAlign: "right" }}>
                          <PopoverMenu
                            align="right"
                            trigger={({ toggle }) => (
                              <IconButton
                                icon="more"
                                size="sm"
                                label={`Ações para ${emp.fullName}`}
                                onClick={toggle}
                              />
                            )}
                            items={menuItems}
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>

          {totalPages > 1 && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "flex-end",
                gap: 8,
              }}
            >
              <Button
                variant="secondary"
                size="sm"
                icon="chevronLeft"
                disabled={safePage <= 1}
                onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
              >
                Anterior
              </Button>
              <span style={{ fontSize: "var(--erp-text-xs)", color: "var(--erp-ink-secondary)" }}>
                Página {safePage} de {totalPages}
              </span>
              <Button
                variant="secondary"
                size="sm"
                iconRight="chevronRight"
                disabled={safePage >= totalPages}
                onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
              >
                Próxima
              </Button>
            </div>
          )}
        </>
      ) : (
        /* ABA DE FÉRIAS, AFASTAMENTOS E DISPONIBILIDADE */
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <PageHeader
            title="Férias e afastamentos"
            subtitle="O registro ou remoção de eventos recalcula automaticamente a situação funcional e preserva a titularidade do posto."
          />

          {canManageUnavailability && (
            <section className="erp-surface">
              <div className="erp-surface-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <h2 style={{ margin: 0, fontSize: "var(--erp-text-md)", fontWeight: 700 }}>
                  {editingUnavId
                    ? "Editar evento de férias ou afastamento"
                    : "Registrar férias, licença-maternidade, INSS ou aviso prévio"}
                </h2>

                <form
                  onSubmit={handleSaveUnavailability}
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))",
                    gap: 12,
                    alignItems: "end",
                  }}
                >
                  <Field label="Colaborador" required>
                    {(id) => (
                      <Select
                        id={id}
                        value={unitScopedEmployeesForAvailability.some((e) => e.id === unavEmpId) ? unavEmpId : unitScopedEmployeesForAvailability[0]?.id || ""}
                        onChange={(e) => setUnavEmpId(e.target.value)}
                      >
                        {unitScopedEmployeesForAvailability.map((e) => (
                          <option key={e.id} value={e.id}>
                            {e.fullName} ({e.registrationCode})
                          </option>
                        ))}
                      </Select>
                    )}
                  </Field>

                  <Field label="Tipo de evento" required>
                    {(id) => (
                      <Select
                        id={id}
                        value={unavType}
                        onChange={(e) => setUnavType(e.target.value)}
                      >
                        <option value="VACATION">Férias regulamentares</option>
                        <option value="MEDICAL_CERTIFICATE">Atestado médico</option>
                        <option value="SOCIAL_SECURITY_LEAVE">Afastamento previdenciário (INSS)</option>
                        <option value="MATERNITY_LEAVE">Licença-maternidade</option>
                        {canManageContract && (
                          <option value="NOTICE_PERIOD">Aviso prévio / Desligamento programado</option>
                        )}
                      </Select>
                    )}
                  </Field>

                  <Field label="Data de início" required>
                    {(id) => (
                      <TextInput
                        id={id}
                        type="date"
                        required
                        value={unavStart}
                        onChange={(e) => setUnavStart(e.target.value)}
                      />
                    )}
                  </Field>

                  <Field label="Data de término" required>
                    {(id) => (
                      <TextInput
                        id={id}
                        type="date"
                        required
                        value={unavEnd}
                        onChange={(e) => setUnavEnd(e.target.value)}
                      />
                    )}
                  </Field>

                  {unavType === "VACATION" && (
                    <Field label="Período aquisitivo (opcional)">
                      {(id) => (
                        <TextInput
                          id={id}
                          value={unavAccrualPeriod}
                          onChange={(e) => setUnavAccrualPeriod(e.target.value)}
                          placeholder="Ex.: 2025/2026"
                        />
                      )}
                    </Field>
                  )}

                  <Field label="Observações (sem dados clínicos sensíveis)">
                    {(id) => (
                      <TextInput
                        id={id}
                        value={unavNotes}
                        onChange={(e) => setUnavNotes(e.target.value)}
                        placeholder="Ex.: Referência administrativa / conferência DP"
                      />
                    )}
                  </Field>

                  <div style={{ display: "flex", gap: 8 }}>
                    <Button type="submit" variant="primary" icon="check">
                      {editingUnavId ? "Salvar alteração" : "Registrar evento"}
                    </Button>
                    {editingUnavId && (
                      <Button
                        variant="secondary"
                        onClick={() => {
                          setEditingUnavId(null);
                          setUnavNotes("");
                        }}
                      >
                        Cancelar
                      </Button>
                    )}
                  </div>
                </form>

                {unavFeedback.errors.length > 0 && (
                  <div style={{ padding: "8px 12px", borderRadius: 8, background: "#fef2f2", border: "1px solid #fecaca", color: "#991b1b", fontSize: 13 }}>
                    {unavFeedback.errors.map((err, i) => (
                      <div key={i}>{err.message}</div>
                    ))}
                  </div>
                )}
                {unavFeedback.warnings.length > 0 && (
                  <div style={{ padding: "8px 12px", borderRadius: 8, background: "#fffbeb", border: "1px solid #fde68a", color: "#92400e", fontSize: 13 }}>
                    {unavFeedback.warnings.map((w, i) => (
                      <div key={i}>{w.message}</div>
                    ))}
                  </div>
                )}
              </div>
            </section>
          )}

          <div className="erp-table-wrap">
            {unitScopedUnavailabilityEvents.length === 0 ? (
              <EmptyState
                icon="calendarClock"
                title="Nenhum evento registrado nesta unidade"
                description="Não há férias, licenças ou afastamentos programados para a unidade selecionada."
              />
            ) : (
              <table className="erp-table">
                <thead>
                  <tr>
                    <th>Colaborador</th>
                    <th>Tipo de evento</th>
                    <th>Período</th>
                    <th>Observações</th>
                    {canManageUnavailability && <th style={{ textAlign: "right" }}>Ações</th>}
                  </tr>
                </thead>
                <tbody>
                  {unitScopedUnavailabilityEvents.map((ev) => {
                    const emp = (db.employees || []).find((x) => x.id === ev.employeeId);
                    return (
                      <tr key={ev.id}>
                        <td style={{ fontWeight: 700 }}>{emp?.fullName || "Colaborador"}</td>
                        <td>
                          {UNAVAILABILITY_TYPE_LABELS[ev.eventType] || ev.eventType}
                          {ev.scheduleSyncStatus === "PENDING_SCHEDULE_REVISION" && (
                            <span style={{ marginLeft: 6 }}>
                              <Badge tone="warning">Pendente revisão da escala</Badge>
                            </span>
                          )}
                        </td>
                        <td>
                          {formatDateBR(ev.startDate)} até {formatDateBR(ev.endDate)}
                        </td>
                        <td style={{ color: "var(--erp-ink-secondary)" }}>{ev.notes || "—"}</td>
                        {canManageUnavailability && (
                          <td style={{ textAlign: "right" }}>
                            <div style={{ display: "inline-flex", gap: 4 }}>
                              <IconButton
                                icon="edit"
                                size="sm"
                                label="Editar evento"
                                onClick={() => {
                                  setEditingUnavId(ev.id);
                                  setUnavEmpId(ev.employeeId);
                                  setUnavType(ev.eventType);
                                  setUnavStart(ev.startDate);
                                  setUnavEnd(ev.endDate);
                                  setUnavNotes(ev.notes || "");
                                }}
                              />
                              <IconButton
                                icon="trash"
                                size="sm"
                                label="Excluir evento"
                                onClick={() => handleRemoveUnavailability(ev.id)}
                              />
                            </div>
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      {/* CONFIRMAÇÃO DE EXCLUSÃO ADMINISTRATIVA VIA MENU CONTEXTUAL */}
      <ConfirmDialog
        open={Boolean(empPendingDelete)}
        onClose={() => setEmpPendingDelete(null)}
        onConfirm={handleConfirmDeleteFromList}
        title={`Excluir colaborador — ${empPendingDelete?.fullName || ""}`}
        description={
          empPendingDelete
            ? `A exclusão administrativa remove o registro de ${empPendingDelete.fullName} e libera vagas vinculadas, mantendo a matrícula ${empPendingDelete.registrationCode} bloqueada contra reutilização.`
            : ""
        }
        confirmLabel="Confirmar exclusão"
        requirePhrase={empPendingDelete?.registrationCode || ""}
        danger
      />
    </div>
  );
}
