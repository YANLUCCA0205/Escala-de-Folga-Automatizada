// =============================================================================
// FICHA INDIVIDUAL DO COLABORADOR — UX CONSULTA PRIMEIRO E EDIÇÃO SOB DEMANDA
// Cabeçalho compacto, Visão geral consolidada, Vínculo profissional com
// revisão Atual -> Novo, Jornada e escala hierarquizadas, Dados pessoais (LGPD)
// e Histórico funcional cronológico com nomes organizacionais legíveis.
// =============================================================================

import { useState, useEffect, useMemo } from "react";
import {
  PageHeader,
  Tabs,
  Button,
  Badge,
  Field,
  TextInput,
  Select,
  Alert,
  ConfirmDialog,
  PopoverMenu,
  Spinner,
} from "../../ui/index.jsx";
import { reconcileTerminationAllocations, positionCanAccept } from "../../domain/positionContinuity.js";
import { ErpRepository } from "../../services/erpRepository.js";
import {
  BR_STATES,
  CONTRACT_TYPES,
  EMPLOYMENT_STATUS_META,
  buildEmployeeFunctionalTimeline,
  canDeleteAllocationSafely,
  formatCep,
  formatCpf,
  formatDateBR,
  formatPhone,
  formatPositionDisplay,
  formatRateioUnitsDisplay,
  resolveCompanyName,
  resolveContractTypeLabel,
  resolveRoleName,
  resolveSectorName,
  resolveUnitName,
  validateEmployeePersonalData,
  validateMovement,
} from "../../domain/employeeDomain.js";
import {
  addDaysISO,
  calculateShiftMetrics,
  computeDynamicEmploymentStatus,
  createSequentialPositions,
  DIAS_SEMANA_CURTO,
  normalizeScheduleRule,
} from "../../domain/scheduleEngine.js";
import {
  applyOpenEndedEffectiveEntry,
  validateContractDateChange,
} from "../../domain/businessRulesValidator.js";

const DOW_LABELS = [
  ["1", "Segunda-feira"],
  ["2", "Terça-feira"],
  ["3", "Quarta-feira"],
  ["4", "Quinta-feira"],
  ["5", "Sexta-feira"],
  ["6", "Sábado"],
  ["0", "Domingo"],
];

const EMPTY_PERSONAL = {
  cpf: "",
  rg: "",
  birthDate: "",
  phone: "",
  personalEmail: "",
  corporateEmail: "",
  emergencyContact: { name: "", phone: "", relationship: "" },
  address: {
    zipCode: "",
    street: "",
    number: "",
    complement: "",
    neighborhood: "",
    city: "",
    state: "",
  },
};

function InfoItem({ label, value, strong = false }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
      <span style={{ fontSize: 11, color: "var(--erp-ink-muted)", fontWeight: 600 }}>
        {label}
      </span>
      <span
        style={{
          fontSize: strong ? "var(--erp-text-md)" : "var(--erp-text-sm)",
          color: "var(--erp-ink)",
          fontWeight: strong ? 700 : 600,
          wordBreak: "break-word",
        }}
      >
        {value || "—"}
      </span>
    </div>
  );
}

function Panel({ title, subtitle, action, highlight = false, children }) {
  return (
    <section
      className="erp-surface"
      style={
        highlight
          ? { borderColor: "var(--erp-brand-blue-border)" }
          : undefined
      }
    >
      <div
        style={{
          padding: "10px 14px",
          borderBottom: "1px solid var(--erp-border)",
          background: highlight ? "var(--erp-brand-blue-soft)" : "var(--erp-surface-subtle)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          flexWrap: "wrap",
        }}
      >
        <div>
          <h2
            style={{
              margin: 0,
              fontSize: "var(--erp-text-md)",
              fontWeight: 700,
              color: highlight ? "var(--erp-brand-blue-deep)" : "var(--erp-ink)",
            }}
          >
            {title}
          </h2>
          {subtitle && (
            <div style={{ fontSize: 11, color: "var(--erp-ink-muted)", marginTop: 1 }}>
              {subtitle}
            </div>
          )}
        </div>
        {action && <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>{action}</div>}
      </div>
      <div style={{ padding: "12px 14px" }}>{children}</div>
    </section>
  );
}

export default function EmployeeDetailPage({
  db,
  employee,
  activeReferenceDate,
  availableUnits = [],
  canManageEmployees = false,
  canManageContract = false,
  canEditSchedule = false,
  canTransferEmployees = false,
  canAssignRules = false,
  canCreatePositions = false,
  canManageUnavailability = false,
  canViewPii = false,
  canEditPii = false,
  canAdminDelete = false,
  initialTab = "overview",
  supabaseClient = null,
  onMutateDb,
  onBack,
  onGoToAbsence,
  onNotify = null,
}) {
  const [activeTab, setActiveTab] = useState(initialTab);

  const companiesById = useMemo(
    () => Object.fromEntries((db.companies || []).map((c) => [c.id, c])),
    [db.companies]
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

  const unitsList = useMemo(
    () => (availableUnits.length > 0 ? availableUnits : (db.units || []).filter((u) => u.active !== false)),
    [availableUnits, db.units]
  );

  const empAllocs = useMemo(
    () =>
      (db.allocations || [])
        .filter((a) => a.employeeId === employee.id)
        .sort((a, b) => b.startDate.localeCompare(a.startDate)),
    [db.allocations, employee.id]
  );
  const currentAlloc = empAllocs.find((a) => !a.endDate) || empAllocs[0] || null;
  const currentPos = currentAlloc ? positionsById[currentAlloc.workPositionId] : null;
  const currentShift = currentAlloc ? shiftsById[currentAlloc.workShiftId] : null;
  const currentRuleRaw = currentAlloc ? rulesById[currentAlloc.scheduleRuleId] : null;
  const currentRule = useMemo(
    () => (currentRuleRaw ? normalizeScheduleRule(currentRuleRaw) : null),
    [currentRuleRaw]
  );
  const currentShiftMetrics = useMemo(
    () => (currentShift ? calculateShiftMetrics(currentShift) : null),
    [currentShift]
  );

  const mainUnitId = employee.homeUnitId || currentAlloc?.unitId || unitsList[0]?.id || "";
  const mainUnitName = resolveUnitName(mainUnitId, unitsById);
  const companyName = resolveCompanyName(
    employee.companyId || unitsById[mainUnitId]?.companyId,
    companiesById
  );

  const currentRuleStartDate = useMemo(() => {
    const activeRa = (db.ruleAssignments || [])
      .filter((ra) => ra.employeeId === employee.id && !ra.effectiveTo)
      .sort((a, b) => String(b.effectiveFrom || "").localeCompare(String(a.effectiveFrom || "")))[0];
    return activeRa?.effectiveFrom || currentAlloc?.startDate || employee.hireDate;
  }, [db.ruleAssignments, employee.id, employee.hireDate, currentAlloc]);

  const dynStatus = useMemo(
    () =>
      computeDynamicEmploymentStatus({
        employee,
        unavailabilityEvents: db.unavailabilityEvents || [],
        referenceDate: activeReferenceDate,
      }),
    [employee, db.unavailabilityEvents, activeReferenceDate]
  );
  const statusMeta = EMPLOYMENT_STATUS_META[dynStatus] || EMPLOYMENT_STATUS_META.ACTIVE;

  const activeAbsenceEvent = useMemo(
    () =>
      (db.unavailabilityEvents || []).find(
        (ev) =>
          ev.employeeId === employee.id &&
          ev.startDate <= activeReferenceDate &&
          ev.endDate >= activeReferenceDate
      ) || null,
    [db.unavailabilityEvents, employee.id, activeReferenceDate]
  );

  // ---------------------------------------------------------------------------
  // DADOS PESSOAIS PROTEGIDOS (consulta primeiro + edição sob demanda)
  // ---------------------------------------------------------------------------
  const [piiLoading, setPiiLoading] = useState(false);
  const [piiLoadedOnce, setPiiLoadedOnce] = useState(false);
  const [piiError, setPiiError] = useState("");
  const [piiSaving, setPiiSaving] = useState(false);
  const [isEditingBasic, setIsEditingBasic] = useState(false);
  const [basicSaving, setBasicSaving] = useState(false);
  const [basicError, setBasicError] = useState("");
  const [isEditingPii, setIsEditingPii] = useState(false);
  const [piiFormErrors, setPiiFormErrors] = useState({});
  const [personalData, setPersonalData] = useState(EMPTY_PERSONAL);
  const [personalForm, setPersonalForm] = useState(EMPTY_PERSONAL);
  const [basicForm, setBasicForm] = useState(() => ({
    fullName: employee.fullName || "",
    socialName: employee.socialName || "",
    contractType: employee.contractType || "CLT",
    externalRegistrationCode: employee.externalRegistrationCode || "",
    hireDate: employee.hireDate || "",
    notes: employee.notes || "",
  }));

  useEffect(() => {
    if (activeTab !== "personal" || !canViewPii || !supabaseClient) return;
    let active = true;
    Promise.resolve()
      .then(() => {
        if (!active) return null;
        setPiiLoading(true);
        setPiiError("");
        return ErpRepository.getEmployeePersonalData(supabaseClient, {
          employeeId: employee.id,
          unitId: mainUnitId,
        });
      })
      .then((data) => {
        if (!active) return;
        const normalized = data
          ? {
              cpf: data.cpf || "",
              rg: data.rg || "",
              birthDate: data.birthDate || "",
              phone: data.phone || "",
              personalEmail: data.personalEmail || "",
              corporateEmail: data.corporateEmail || "",
              emergencyContact: {
                name: data.emergencyContact?.name || "",
                phone: data.emergencyContact?.phone || "",
                relationship: data.emergencyContact?.relationship || "",
              },
              address: {
                zipCode: data.address?.zipCode || "",
                street: data.address?.street || "",
                number: data.address?.number || "",
                complement: data.address?.complement || "",
                neighborhood: data.address?.neighborhood || "",
                city: data.address?.city || "",
                state: data.address?.state || "",
              },
            }
          : EMPTY_PERSONAL;
        setPersonalData(normalized);
        setPersonalForm(normalized);
        setPiiLoadedOnce(true);
      })
      .catch((err) => {
        if (active) setPiiError(err?.message || "Não foi possível carregar os dados pessoais.");
      })
      .finally(() => {
        if (active) setPiiLoading(false);
      });
    return () => {
      active = false;
    };
  }, [activeTab, canViewPii, supabaseClient, employee.id, mainUnitId]);

  const handleSaveBasicData = async (e) => {
    e.preventDefault();
    setBasicError("");
    if (String(basicForm.fullName || "").trim().length < 3) {
      setPiiFormErrors((prev) => ({
        ...prev,
        fullName: "Informe o nome completo (mínimo 3 caracteres).",
      }));
      return;
    }
    setPiiFormErrors((prev) => {
      const next = { ...prev };
      delete next.fullName;
      return next;
    });
    setBasicSaving(true);
    try {
      await onMutateDb({
        permission: canManageEmployees ? "MANAGE_EMPLOYEES_BASIC" : "MANAGE_EMPLOYEES_CONTRACT",
        module: "COLABORADORES",
        action: "ATUALIZAR_CADASTRO_BASICO_COLABORADOR",
        entityType: "EMPLOYEE",
        entityId: employee.id,
        unitId: mainUnitId,
        summary: `Dados cadastrais básicos de ${basicForm.fullName.trim().toUpperCase()} atualizados.`,
        updater: (draft) => {
          const idx = draft.employees.findIndex((x) => x.id === employee.id);
          if (idx >= 0) {
            const cur = draft.employees[idx];
            draft.employees[idx] = {
              ...cur,
              fullName: basicForm.fullName.trim().toUpperCase(),
              socialName: String(basicForm.socialName || "").trim() || null,
              externalRegistrationCode: String(basicForm.externalRegistrationCode || "").trim() || null,
              contractType: canManageContract ? (basicForm.contractType || "CLT") : cur.contractType,
              hireDate: canManageContract ? basicForm.hireDate : cur.hireDate,
              notes: String(basicForm.notes || "").trim(),
            };
          }
        },
      });
      setIsEditingBasic(false);
    } catch (err) {
      const msg = err?.message || "Erro ao salvar dados cadastrais básicos.";
      setBasicError(msg);
      if (onNotify) onNotify(msg, "err");
    } finally {
      setBasicSaving(false);
    }
  };

  const handleSaveBasicAndPersonal = async (e) => {
    e.preventDefault();
    if (!canEditPii) return;
    setPiiError("");
    const piiCheck = validateEmployeePersonalData(personalForm);
    if (Object.keys(piiCheck.errors).length > 0) {
      setPiiFormErrors(piiCheck.errors);
      return;
    }
    setPiiFormErrors({});
    setPiiSaving(true);
    try {
      if (supabaseClient && canViewPii && canEditPii) {
        await ErpRepository.upsertEmployeePersonalData(supabaseClient, {
          employeeId: employee.id,
          unitId: mainUnitId,
          isNew: false,
          cpf: personalForm.cpf,
          rg: personalForm.rg,
          birthDate: personalForm.birthDate,
          phone: personalForm.phone,
          personalEmail: personalForm.personalEmail,
          corporateEmail: personalForm.corporateEmail,
          emergencyContact: personalForm.emergencyContact,
          address: personalForm.address,
        });
      }
      setPersonalData(personalForm);
      setIsEditingPii(false);
      if (onNotify) onNotify("Dados pessoais protegidos atualizados.", "ok");
    } catch (err) {
      const msg = err?.message || "Erro ao salvar dados pessoais.";
      setPiiError(msg);
      if (onNotify) onNotify(msg, "err");
    } finally {
      setPiiSaving(false);
    }
  };

  // ---------------------------------------------------------------------------
  // VÍNCULO PROFISSIONAL — CONSULTA PRIMEIRO + MOVIMENTAÇÃO & RATEIO SOB DEMANDA
  // ---------------------------------------------------------------------------
  const [movFormOpen, setMovFormOpen] = useState(false);
  const [movPurpose, setMovPurpose] = useState("PROMOTION"); // 'PROMOTION' | 'TRANSFER' | 'POSITION' | 'COMBINED'
  const [movMode, setMovMode] = useState("PROMOTION_TRANSFER"); // 'PROMOTION_TRANSFER' | 'CREATE_NEW_POS'
  const [movTargetUnitId, setMovTargetUnitId] = useState(mainUnitId);
  const [movSectorFilterId, setMovSectorFilterId] = useState(() => currentAlloc?.sectorId || "");
  const [movRoleFilterId, setMovRoleFilterId] = useState(() => currentAlloc?.roleId || "");
  const [movPositionId, setMovPositionId] = useState("");
  const [movNewSectorId, setMovNewSectorId] = useState(() => currentAlloc?.sectorId || db.sectors?.[0]?.id || "");
  const [movNewRoleId, setMovNewRoleId] = useState(() => currentAlloc?.roleId || db.roles?.[0]?.id || "");
  const [movChangeJourney, setMovChangeJourney] = useState(false);
  const [movShiftId, setMovShiftId] = useState(() => currentAlloc?.workShiftId || db.workShifts?.[0]?.id || "");
  const [movRuleId, setMovRuleId] = useState(() => currentAlloc?.scheduleRuleId || db.scheduleRules?.[0]?.id || "");
  const [movStartDate, setMovStartDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [movReason, setMovReason] = useState("");
  const [movErrors, setMovErrors] = useState({});
  const [movReviewOpen, setMovReviewOpen] = useState(false);

  const effectiveMovUnitId = movPurpose === "PROMOTION" || movPurpose === "POSITION" ? mainUnitId : movTargetUnitId;

  const vacantPositionsFiltered = useMemo(() => {
    return (db.workPositions || []).filter((p) => {
      if (!positionCanAccept(db, p.id, movStartDate) || ["DEACTIVATED", "FROZEN"].includes(p.status)) return false;
      if (effectiveMovUnitId && p.unitId !== effectiveMovUnitId) return false;
      if (movSectorFilterId && p.sectorId !== movSectorFilterId) return false;
      if (movRoleFilterId && p.roleId !== movRoleFilterId) return false;
      return true;
    });
  }, [db, effectiveMovUnitId, movSectorFilterId, movRoleFilterId, movStartDate]);

  const effectiveMovShiftId = movChangeJourney
    ? movShiftId
    : currentAlloc?.workShiftId || db.workShifts?.[0]?.id || "";
  const effectiveMovRuleId = movChangeJourney
    ? movRuleId
    : currentAlloc?.scheduleRuleId || db.scheduleRules?.[0]?.id || "";

  const handleOpenMovementForm = () => {
    setMovPurpose("PROMOTION");
    setMovMode("PROMOTION_TRANSFER");
    setMovTargetUnitId(mainUnitId);
    setMovSectorFilterId(currentAlloc?.sectorId || "");
    setMovRoleFilterId("");
    setMovPositionId("");
    setMovNewSectorId(currentAlloc?.sectorId || db.sectors?.[0]?.id || "");
    setMovNewRoleId(currentAlloc?.roleId || db.roles?.[0]?.id || "");
    setMovChangeJourney(false);
    setMovShiftId(currentAlloc?.workShiftId || db.workShifts?.[0]?.id || "");
    setMovRuleId(currentAlloc?.scheduleRuleId || db.scheduleRules?.[0]?.id || "");
    setMovStartDate(new Date().toISOString().slice(0, 10));
    setMovReason("");
    setMovErrors({});
    setMovReviewOpen(false);
    setMovFormOpen(true);
  };

  const handlePreviewMovement = (e) => {
    e.preventDefault();
    const check = validateMovement({
      movType: movMode,
      targetUnitId: effectiveMovUnitId,
      targetPositionId: movPositionId,
      newSectorId: movNewSectorId,
      newRoleId: movNewRoleId,
      shiftId: effectiveMovShiftId,
      ruleId: effectiveMovRuleId,
      startDate: movStartDate,
      reason: movReason,
      employee,
      db,
    });
    if (!check.valid) {
      setMovErrors(check.errors);
      setMovReviewOpen(false);
      return;
    }
    setMovErrors({});
    setMovReviewOpen(true);
  };

  const handleConfirmMovement = async () => {
    if (movMode === "CREATE_NEW_POS" && !canCreatePositions) {
      if (onNotify) onNotify("Seu perfil não possui permissão para criar novos postos.", "err");
      return;
    }
    const movVal = validateContractDateChange({
      employee,
      targetDate: movStartDate,
      allocations: db.allocations || [],
      monthlySchedules: db.monthlySchedules || [],
      kind: "TRANSFER",
      targetUnitId: effectiveMovUnitId || mainUnitId,
    });
    if (!movVal.ok) {
      if (onNotify) onNotify(movVal.errors[0]?.message || "Movimentação bloqueada.", "err");
      return;
    }
    try {
      await onMutateDb({
        permission: "TRANSFER_EMPLOYEES",
        module: "COLABORADORES",
        action: "MOVIMENTACAO_PROMOCAO_GUIADA",
        entityType: "EMPLOYEE_ALLOCATION",
        entityId: employee.id,
        unitId: effectiveMovUnitId || mainUnitId,
        summary: `Movimentação funcional de ${employee.fullName} registrada com vigência em ${formatDateBR(movStartDate)}.`,
        updater: (draft) => {
          let targetPos = null;
          if (movMode === "CREATE_NEW_POS") {
            const roleObj = draft.roles.find((r) => r.id === movNewRoleId) || draft.roles[0];
            const existingForRole = draft.workPositions.filter(
              (p) => p.unitId === effectiveMovUnitId && p.roleId === roleObj.id && !p.isSharedRateio
            );
            const createdArr = createSequentialPositions({
              unitId: effectiveMovUnitId,
              sectorId: movNewSectorId,
              role: roleObj,
              quantity: 1,
              startNumber: existingForRole.length + 1,
              defaultShiftId: effectiveMovShiftId,
              defaultRuleId: effectiveMovRuleId,
              initialStatus: "FILLED",
            });
            targetPos = createdArr[0];
            draft.workPositions.push(targetPos);
          } else {
            targetPos = draft.workPositions.find((p) => p.id === movPositionId);
          }
          if (!targetPos) return;

          const allocResult = applyOpenEndedEffectiveEntry(draft.allocations, {
            employeeId: employee.id,
            startDate: movStartDate,
            startKey: "startDate",
            endKey: "endDate",
            newEntry: {
              id: `ALLOC_${employee.id}_${Date.now()}`,
              employeeId: employee.id,
              workPositionId: targetPos.id,
              unitId: targetPos.unitId,
              sectorId: targetPos.sectorId,
              roleId: targetPos.roleId,
              workShiftId: effectiveMovShiftId || targetPos.defaultShiftId,
              scheduleRuleId: effectiveMovRuleId || targetPos.defaultRuleId,
              startDate: movStartDate,
              endDate: null,
              transferReason: movReason.trim(),
            },
          });
          for (const prevAlloc of [...allocResult.closed, ...allocResult.replaced]) {
            if (prevAlloc.workPositionId !== targetPos.id) {
              const oldPos = draft.workPositions.find((p) => p.id === prevAlloc.workPositionId);
              if (oldPos) oldPos.status = "OPEN_AUTHORIZED";
            }
          }
          draft.allocations = allocResult.records;
          targetPos.status = "FILLED";

          const empTarget = draft.employees.find((x) => x.id === employee.id);
          if (empTarget && !empTarget.isSharedRateio) {
            empTarget.homeUnitId = targetPos.unitId;
            empTarget.authorizedUnitIds = [targetPos.unitId];
            empTarget.companyId = unitsById[targetPos.unitId]?.companyId || empTarget.companyId;
          }

          if (movChangeJourney || !currentAlloc) {
            const raResult = applyOpenEndedEffectiveEntry(draft.ruleAssignments || [], {
              employeeId: employee.id,
              startDate: movStartDate,
              startKey: "effectiveFrom",
              endKey: "effectiveTo",
              newEntry: {
                id: `RA_${employee.id}_${Date.now()}`,
                employeeId: employee.id,
                unitId: targetPos.unitId,
                ruleId: effectiveMovRuleId || targetPos.defaultRuleId,
                effectiveFrom: movStartDate,
                effectiveTo: null,
                reason: movReason.trim(),
              },
            });
            draft.ruleAssignments = raResult.records;
          }
        },
      });
      setMovFormOpen(false);
      setMovReviewOpen(false);
      setActiveTab("history");
    } catch (err) {
      if (onNotify) onNotify(err?.message || "Erro ao registrar movimentação.", "err");
    }
  };

  // Rateio multiunidade (resumo primeiro + formulário sob demanda)
  const [rateioFormOpen, setRateioFormOpen] = useState(false);
  const [rateioForm, setRateioForm] = useState(() => ({
    isSharedRateio: Boolean(employee.isSharedRateio),
    homeUnitId: mainUnitId,
    authorizedUnitIds: employee.authorizedUnitIds?.length ? employee.authorizedUnitIds : [mainUnitId].filter(Boolean),
    rateioScheduleByDow: employee.rateioScheduleByDow || null,
  }));

  const handleSaveRateio = async (e) => {
    e.preventDefault();
    if (rateioForm.isSharedRateio && (!rateioForm.authorizedUnitIds || rateioForm.authorizedUnitIds.length === 0)) {
      if (onNotify) onNotify("Selecione ao menos uma unidade autorizada para o rateio.", "err");
      return;
    }
    try {
      await onMutateDb({
        permission: "MANAGE_EMPLOYEES_CONTRACT",
        module: "COLABORADORES",
        action: "ATUALIZAR_RATEIO_COLABORADOR",
        entityType: "EMPLOYEE",
        entityId: employee.id,
        unitId: rateioForm.homeUnitId || mainUnitId,
        summary: `Configuração de rateio de ${employee.fullName} atualizada.`,
        updater: (draft) => {
          const idx = draft.employees.findIndex((x) => x.id === employee.id);
          if (idx >= 0) {
            const cur = draft.employees[idx];
            const nextAuthUnits = rateioForm.isSharedRateio
              ? Array.from(new Set([rateioForm.homeUnitId, ...(rateioForm.authorizedUnitIds || [])].filter(Boolean)))
              : [rateioForm.homeUnitId].filter(Boolean);
            const events = Array.isArray(cur.functionalEvents) ? [...cur.functionalEvents] : [];
            events.push({
              id: `FE_RAT_${Date.now()}`,
              effectiveDate: activeReferenceDate,
              category: "Rateio multiunidade",
              title: rateioForm.isSharedRateio
                ? `Rateio atualizado para ${formatRateioUnitsDisplay(nextAuthUnits, unitsById)}`
                : "Rateio multiunidade encerrado (lotação exclusiva)",
              locationLabel: resolveUnitName(rateioForm.homeUnitId, unitsById),
              details: [],
            });
            draft.employees[idx] = {
              ...cur,
              isSharedRateio: Boolean(rateioForm.isSharedRateio),
              homeUnitId: rateioForm.homeUnitId,
              authorizedUnitIds: nextAuthUnits,
              rateioScheduleByDow: rateioForm.isSharedRateio ? rateioForm.rateioScheduleByDow : null,
              functionalEvents: events,
            };
          }
        },
      });
      setRateioFormOpen(false);
    } catch (err) {
      if (onNotify) onNotify(err?.message || "Erro ao atualizar rateio.", "err");
    }
  };

  // Desligamento
  const [terminateOpen, setTerminateOpen] = useState(false);
  const [termDate, setTermDate] = useState(() => employee.terminationDate || new Date().toISOString().slice(0, 10));
  const [noticeEndDate, setNoticeEndDate] = useState(employee.noticePeriodEndDate || "");
  const [termReason, setTermReason] = useState(employee.terminationReason || "");

  const handleConfirmTermination = async () => {
    if (!termDate) return;
    const termVal = validateContractDateChange({
      employee,
      targetDate: termDate,
      noticeEndDate: noticeEndDate || null,
      allocations: db.allocations || [],
      monthlySchedules: db.monthlySchedules || [],
      kind: "TERMINATION",
    });
    if (!termVal.ok) {
      if (onNotify) onNotify(termVal.errors[0]?.message || "Desligamento bloqueado.", "err");
      return;
    }
    const todayISO = new Date().toISOString().slice(0, 10);
    try {
    await onMutateDb({
      permission: "MANAGE_EMPLOYEES_CONTRACT",
      module: "COLABORADORES",
      action: "DESLIGAR_COLABORADOR",
      entityType: "EMPLOYEE",
      entityId: employee.id,
      unitId: mainUnitId,
      summary: `Desligamento registrado para ${employee.fullName} em ${formatDateBR(termDate)}.`,
      updater: (draft) => {
        const idx = draft.employees.findIndex((x) => x.id === employee.id);
        if (idx >= 0) {
          const updated = {
            ...draft.employees[idx],
            terminationDate: termDate,
            terminationSource: "ADMIN",
            noticePeriodEndDate: noticeEndDate || null,
            terminationReason: termReason.trim() || "Desligamento registrado",
          };
          updated.employmentStatus = computeDynamicEmploymentStatus({
            employee: updated,
            unavailabilityEvents: draft.unavailabilityEvents,
            referenceDate: activeReferenceDate,
          });
          draft.employees[idx] = updated;
        }
        const target = draft.employees.find(x => x.id === employee.id);
        reconcileTerminationAllocations(draft, target, { today: todayISO, canEditSchedule });
      },
    });
    setTerminateOpen(false);
    } catch (err) {
      onNotify?.(err?.message || "Não foi possível registrar o desligamento.", "err");
    }
  };

  // ---------------------------------------------------------------------------
  // JORNADA E ESCALA — CONSULTA PRIMEIRO + EDIÇÃO SOB DEMANDA + ÂNCORA TÉCNICA
  // ---------------------------------------------------------------------------
  const [journeyFormOpen, setJourneyFormOpen] = useState(false);
  const [journeyReviewOpen, setJourneyReviewOpen] = useState(false);
  const [journeyShiftId, setJourneyShiftId] = useState(() => currentAlloc?.workShiftId || db.workShifts?.[0]?.id || "");
  const [journeyRuleId, setJourneyRuleId] = useState(() => currentAlloc?.scheduleRuleId || db.scheduleRules?.[0]?.id || "");
  const [journeyStartDate, setJourneyStartDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [journeyReason, setJourneyReason] = useState("");
  const [anchorEditOpen, setAnchorEditOpen] = useState(false);
  const [anchorRestInput, setAnchorRestInput] = useState(() => employee.anchorLastRestDate || "");

  const isAnchorRelevant = Boolean(
    employee.anchorLastRestDate ||
      !currentRule ||
      currentRule.ruleType === "5X1" ||
      (currentRule.fixedRestDows || []).length === 0
  );

  const handlePreviewJourney = (e) => {
    e.preventDefault();
    if (!currentAlloc) {
      if (onNotify) onNotify("O colaborador não possui alocação vigente para alterar jornada.", "err");
      return;
    }
    if (!journeyStartDate || !journeyReason.trim()) {
      if (onNotify) onNotify("Informe a data de vigência e o motivo da alteração.", "err");
      return;
    }
    setJourneyReviewOpen(true);
  };

  const handleConfirmJourneyChange = async () => {
    try {
      await onMutateDb({
        permission: "ASSIGN_EMPLOYEE_RULES",
        module: "COLABORADORES",
        action: "ALTERAR_JORNADA_ESCALA_COLABORADOR",
        entityType: "EMPLOYEE_ALLOCATION",
        entityId: employee.id,
        unitId: currentAlloc.unitId || mainUnitId,
        summary: `Jornada/regra de ${employee.fullName} atualizada a partir de ${formatDateBR(journeyStartDate)}.`,
        updater: (draft) => {
          const allocResult = applyOpenEndedEffectiveEntry(draft.allocations, {
            employeeId: employee.id,
            startDate: journeyStartDate,
            startKey: "startDate",
            endKey: "endDate",
            newEntry: {
              id: `ALLOC_${employee.id}_${Date.now()}`,
              employeeId: employee.id,
              workPositionId: currentAlloc.workPositionId,
              unitId: currentAlloc.unitId,
              sectorId: currentAlloc.sectorId,
              roleId: currentAlloc.roleId,
              workShiftId: journeyShiftId,
              scheduleRuleId: journeyRuleId,
              startDate: journeyStartDate,
              endDate: null,
              transferReason: journeyReason.trim(),
            },
          });
          draft.allocations = allocResult.records;

          const raResult = applyOpenEndedEffectiveEntry(draft.ruleAssignments || [], {
            employeeId: employee.id,
            startDate: journeyStartDate,
            startKey: "effectiveFrom",
            endKey: "effectiveTo",
            newEntry: {
              id: `RA_${employee.id}_${Date.now()}`,
              employeeId: employee.id,
              unitId: currentAlloc.unitId || mainUnitId,
              ruleId: journeyRuleId,
              effectiveFrom: journeyStartDate,
              effectiveTo: null,
              reason: journeyReason.trim(),
            },
          });
          draft.ruleAssignments = raResult.records;
        },
      });
      setJourneyReason("");
      setJourneyFormOpen(false);
      setJourneyReviewOpen(false);
      setActiveTab("history");
    } catch (err) {
      if (onNotify) onNotify(err?.message || "Erro ao atualizar jornada/regra.", "err");
    }
  };

  const handleSaveAnchorDate = async (e) => {
    e.preventDefault();
    try {
      await onMutateDb({
        permission: "ASSIGN_EMPLOYEE_RULES",
        module: "COLABORADORES",
        action: "ATUALIZAR_ANCORA_CICLO_COLABORADOR",
      entityType: "EMPLOYEE",
      entityId: employee.id,
      unitId: mainUnitId,
      summary: `Data-âncora da última folga de ${employee.fullName} atualizada.`,
      updater: (draft) => {
        const idx = draft.employees.findIndex((x) => x.id === employee.id);
        if (idx >= 0) {
          draft.employees[idx].anchorLastRestDate = anchorRestInput || null;
        }
      },
    });
    setAnchorEditOpen(false);
    } catch (err) {
      if (onNotify) onNotify(err?.message || "Erro ao salvar data-âncora.", "err");
    }
  };

  // ---------------------------------------------------------------------------
  // HISTÓRICO FUNCIONAL & EXCLUSÃO
  // ---------------------------------------------------------------------------
  const timeline = useMemo(
    () =>
      buildEmployeeFunctionalTimeline({
        employee,
        allocations: db.allocations || [],
        unavailabilityEvents: db.unavailabilityEvents || [],
        ruleAssignments: db.ruleAssignments || [],
        unitsById,
        sectorsById,
        rolesById,
        positionsById,
        shiftsById,
        rulesById,
      }),
    [employee, db.allocations, db.unavailabilityEvents, db.ruleAssignments, unitsById, sectorsById, rolesById, positionsById, shiftsById, rulesById]
  );

  const [allocToDelete, setAllocToDelete] = useState(null);
  const [empDeleteOpen, setEmpDeleteOpen] = useState(false);

  const handleConfirmDeleteAllocation = () => {
    if (!allocToDelete) return;
    const safety = canDeleteAllocationSafely({
      alloc: allocToDelete,
      employeeAllocs: empAllocs,
      monthlySchedules: db.monthlySchedules || [],
    });
    if (!safety.allowed) {
      if (onNotify) onNotify(safety.reason, "err");
      setAllocToDelete(null);
      return;
    }
    onMutateDb({
      permission: "MANAGE_EMPLOYEES_CONTRACT",
      module: "COLABORADORES",
      action: "EXCLUIR_ALOCACAO_COLABORADOR",
      entityType: "EMPLOYEE_ALLOCATION",
      entityId: allocToDelete.id,
      unitId: allocToDelete.unitId || mainUnitId,
      summary: `Removido registro de alocação de ${employee.fullName} (${formatDateBR(allocToDelete.startDate)}).`,
      updater: (draft) => {
        draft.allocations = (draft.allocations || []).filter((a) => a.id !== allocToDelete.id);
        const pos = (draft.workPositions || []).find((p) => p.id === allocToDelete.workPositionId);
        if (pos && pos.status === "FILLED") {
          const stillOccupied = (draft.allocations || []).some(
            (a) => a.workPositionId === pos.id && !a.endDate
          );
          if (!stillOccupied) pos.status = "OPEN_AUTHORIZED";
        }
      },
    });
    setAllocToDelete(null);
  };

  const handleConfirmDeleteEmployee = async () => {
    const publishedHit = (db.monthlySchedules || []).find(
      (ms) =>
        ms.status === "PUBLISHED" &&
        (db.dailyEntriesByMonth?.[ms.yearMonth] || []).some(
          (e) => e.employeeId === employee.id && (!e.unitId || e.unitId === ms.unitId)
        )
    );
    if (publishedHit) {
      if (onNotify) {
        onNotify(
          `Não é permitido excluir fisicamente ${employee.fullName}: há histórico em escala PUBLICADA (${publishedHit.unitId}/${publishedHit.yearMonth}). Utilize o fluxo de Desligamento.`,
          "err"
        );
      }
      setEmpDeleteOpen(false);
      return;
    }
    try {
      await onMutateDb({
        permission: "DELETE_EMPLOYEES",
        module: "COLABORADORES",
        action: "EXCLUIR_COLABORADOR",
        entityType: "EMPLOYEE",
        entityId: employee.id,
        unitId: mainUnitId,
        atomicMode: supabaseClient ? "delete" : null,
        summary: `Exclusão administrativa de ${employee.fullName} (${employee.registrationCode}). Matrícula bloqueada contra reutilização.`,
        updater: (draft) => {
          const occupiedPosIds = new Set(
            (draft.allocations || [])
              .filter((a) => a.employeeId === employee.id && !a.endDate)
              .map((a) => a.workPositionId)
          );
          draft.employees = (draft.employees || []).filter((x) => x.id !== employee.id);
          draft.allocations = (draft.allocations || []).filter((a) => a.employeeId !== employee.id);
          draft.unavailabilityEvents = (draft.unavailabilityEvents || []).filter(
            (ev) => ev.employeeId !== employee.id
          );
          draft.ruleAssignments = (draft.ruleAssignments || []).filter(
            (ra) => ra.employeeId !== employee.id
          );
          draft.cycleStates = (draft.cycleStates || []).filter((cs) => cs.employeeId !== employee.id);

          Object.keys(draft.dailyEntriesByMonth || {}).forEach((ym) => {
            draft.dailyEntriesByMonth[ym] = (draft.dailyEntriesByMonth[ym] || []).filter(
              (e) => e.employeeId !== employee.id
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
      setEmpDeleteOpen(false);
      onBack();
    } catch (err) {
      if (onNotify) onNotify(err?.message || "Não foi possível excluir o colaborador.", "err");
      setEmpDeleteOpen(false);
    }
  };

  // Ações administrativas secundárias agrupadas em PopoverMenu (Seção 7)
  const headerMenuItems = [
    ...(canManageUnavailability && onGoToAbsence
      ? [
          {
            id: "add_absence",
            icon: "calendarClock",
            label: "Registrar férias ou afastamento",
            onClick: () => onGoToAbsence(employee.id),
          },
        ]
      : []),
    ...(canManageContract && (!employee.terminationDate || (db.allocations || []).some(a => a.employeeId === employee.id && (!a.endDate || a.endDate > employee.terminationDate)) || Object.values(db.dailyEntriesByMonth || {}).some(entries => entries.some(e => e.employeeId===employee.id && e.workDate>employee.terminationDate && e.status!=="DEM")))
      ? [
          {
            id: "terminate",
            icon: "alert",
            label: employee.terminationDate ? "Regularizar desligamento..." : "Registrar desligamento...",
            onClick: () => setTerminateOpen(true),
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
            onClick: () => setEmpDeleteOpen(true),
          },
        ]
      : []),
  ];

  const hasAddress = Object.values(personalData.address || {}).some((v) => String(v || "").trim() !== "");
  const hasEmergency = Object.values(personalData.emergencyContact || {}).some(
    (v) => String(v || "").trim() !== ""
  );

  const selectedMovPos =
    movMode === "PROMOTION_TRANSFER"
      ? positionsById[movPositionId] || null
      : null;
  const selectedMovShift = shiftsById[effectiveMovShiftId] || null;
  const selectedMovRule = rulesById[effectiveMovRuleId] || null;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      {/* CABEÇALHO COMPACTO E NAVEGAÇÃO (Seção 7) */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <Button variant="tertiary" size="sm" icon="chevronLeft" onClick={onBack}>
          Colaboradores
        </Button>
      </div>

      <PageHeader
        title={employee.fullName}
        subtitle={`${employee.socialName ? `Nome social: ${employee.socialName} · ` : ""}Unidade principal: ${mainUnitName}`}
        meta={
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <Badge tone="neutral" style={{ fontFamily: "var(--erp-font-mono)" }}>
              {employee.registrationCode}
            </Badge>
            <Badge tone={statusMeta.tone} dot>
              {statusMeta.label}
            </Badge>
          </div>
        }
        actions={
          headerMenuItems.length > 0 && (
            <PopoverMenu
              align="right"
              trigger={({ toggle }) => (
                <Button variant="secondary" size="sm" icon="more" onClick={toggle}>
                  Ações
                </Button>
              )}
              items={headerMenuItems}
            />
          )
        }
      />

      <Tabs
        ariaLabel="Seções da ficha do colaborador"
        activeId={activeTab}
        onChange={setActiveTab}
        items={[
          { id: "overview", label: "Visão geral", icon: "user" },
          { id: "personal", label: "Dados pessoais", icon: "shield" },
          { id: "employment", label: "Vínculo profissional", icon: "briefcase" },
          { id: "journey", label: "Jornada e escala", icon: "clock" },
          { id: "history", label: "Histórico funcional", icon: "history", badge: timeline.length },
        ]}
      />

      {/* 1. VISÃO GERAL CONSOLIDADA (Seção 8) */}
      {activeTab === "overview" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))",
              gap: 12,
            }}
          >
            {/* ALOCAÇÃO VIGENTE (DESTAQUE) */}
            <Panel
              highlight
              title="Alocação vigente"
              subtitle={
                currentAlloc
                  ? `Em vigor desde ${formatDateBR(currentAlloc.startDate)}`
                  : "Colaborador sem posto ativo"
              }
            >
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
                <InfoItem
                  strong
                  label="Cargo"
                  value={
                    currentAlloc
                      ? resolveRoleName(currentAlloc.roleId || currentPos?.roleId, rolesById)
                      : "Sem cargo vigente"
                  }
                />
                <InfoItem
                  strong
                  label="Posto operacional"
                  value={currentPos ? formatPositionDisplay(currentPos, rolesById) : "Sem posto ativo"}
                />
                <InfoItem
                  label="Unidade"
                  value={currentAlloc ? resolveUnitName(currentAlloc.unitId, unitsById) : mainUnitName}
                />
                <InfoItem
                  label="Setor"
                  value={
                    currentAlloc
                      ? resolveSectorName(currentAlloc.sectorId, sectorsById)
                      : "Sem setor ativo"
                  }
                />
                <InfoItem label="Empresa" value={companyName} />
                <InfoItem
                  label="Regime de alocação"
                  value={
                    employee.isSharedRateio
                      ? `Compartilhado (${formatRateioUnitsDisplay(employee.authorizedUnitIds, unitsById)})`
                      : "Exclusivo da unidade"
                  }
                />
              </div>
            </Panel>

            {/* JORNADA E REGRA DE ESCALA VIGENTES (DESTAQUE) */}
            <Panel
              highlight
              title="Jornada e regra de escala vigentes"
              subtitle={`Regra vigente desde ${formatDateBR(currentRuleStartDate)}`}
            >
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
                <InfoItem
                  strong
                  label="Jornada contratual"
                  value={currentShift ? currentShift.name : "Não definida"}
                />
                <InfoItem
                  strong
                  label="Carga horária efetiva"
                  value={
                    currentShiftMetrics
                      ? `${currentShift.contractDailyWorkload || currentShiftMetrics.derivedBaseFormatted} (${currentShift.shiftPeriod || "Turno"})`
                      : "—"
                  }
                />
                <InfoItem
                  label="Horário (entrada – saída)"
                  value={
                    currentShift
                      ? `${currentShift.entryTime} às ${currentShift.effectiveExitTime || currentShift.exitBaseTime}`
                      : "—"
                  }
                />
                <InfoItem
                  label="Intervalo cadastrado"
                  value={
                    currentShift?.breakStart && currentShift?.breakEnd
                      ? `${currentShift.breakStart} às ${currentShift.breakEnd} (${currentShiftMetrics?.breakDurationFormatted || ""})`
                      : "Sem intervalo informado"
                  }
                />
                <InfoItem
                  strong
                  label="Regra de escala"
                  value={currentRule ? `${currentRule.code} — ${currentRule.name}` : "Não definida"}
                />
                <InfoItem
                  label="Ciclo / parâmetros"
                  value={
                    currentRule
                      ? `${currentRule.ruleType} (${currentRule.workDaysInCycle} trab. × ${currentRule.restDaysInCycle} folga · máx. ${currentRule.maxConsecutiveWorkDays} consec.)`
                      : "—"
                  }
                />
              </div>
            </Panel>
          </div>

          {/* IDENTIFICAÇÃO CONTRATUAL E INFORMAÇÕES COMPLEMENTARES */}
          <Panel title="Dados contratuais e informações complementares">
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
                gap: 12,
              }}
            >
              <InfoItem label="Data de admissão" value={formatDateBR(employee.hireDate)} />
              <InfoItem label="Tipo de contrato" value={resolveContractTypeLabel(employee.contractType)} />
              {employee.externalRegistrationCode && (
                <InfoItem label="Matrícula externa (ERP / DP)" value={employee.externalRegistrationCode} />
              )}
              {employee.notes && <InfoItem label="Observações administrativas" value={employee.notes} />}
              {activeAbsenceEvent && (
                <InfoItem
                  label="Afastamento / férias em curso"
                  value={`${statusMeta.label} (${formatDateBR(activeAbsenceEvent.startDate)} a ${formatDateBR(activeAbsenceEvent.endDate)})`}
                />
              )}
              {employee.terminationDate && (
                <InfoItem
                  label="Desligamento registrado"
                  value={`${formatDateBR(employee.terminationDate)}${
                    employee.terminationReason ? ` · ${employee.terminationReason}` : ""
                  }`}
                />
              )}
            </div>
          </Panel>
        </div>
      )}

      {/* 2. DADOS CADASTRAIS BÁSICOS + DADOS PESSOAIS PROTEGIDOS (LGPD — INC-05) */}
      {activeTab === "personal" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <Panel
            title="Dados cadastrais básicos"
            subtitle="Identificação nominal e vínculo administrativo no cadastro do colaborador."
            action={
              (canManageEmployees || canManageContract) &&
              !isEditingBasic && (
                <Button
                  variant="secondary"
                  size="sm"
                  icon="edit"
                  onClick={() => setIsEditingBasic(true)}
                >
                  Editar cadastro básico
                </Button>
              )
            }
          >
            {isEditingBasic ? (
              <form onSubmit={handleSaveBasicData} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                {basicError && (
                  <Alert tone="danger" title="Não foi possível salvar os dados básicos">
                    {basicError}
                  </Alert>
                )}
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))",
                    gap: 10,
                  }}
                >
                  <Field label="Nome completo" required error={piiFormErrors.fullName} style={{ gridColumn: "span 2" }}>
                    {(id) => (
                      <TextInput
                        id={id}
                        value={basicForm.fullName}
                        onChange={(e) => setBasicForm({ ...basicForm, fullName: e.target.value })}
                        invalid={Boolean(piiFormErrors.fullName)}
                      />
                    )}
                  </Field>
                  <Field label="Nome social">
                    {(id) => (
                      <TextInput
                        id={id}
                        value={basicForm.socialName}
                        onChange={(e) => setBasicForm({ ...basicForm, socialName: e.target.value })}
                      />
                    )}
                  </Field>
                  <Field label="Matrícula externa">
                    {(id) => (
                      <TextInput
                        id={id}
                        value={basicForm.externalRegistrationCode}
                        onChange={(e) =>
                          setBasicForm({ ...basicForm, externalRegistrationCode: e.target.value })
                        }
                      />
                    )}
                  </Field>
                  <Field label="Tipo de contrato" hint={!canManageContract ? "Exclusivo DP / RH" : undefined}>
                    {(id) => (
                      <Select
                        id={id}
                        disabled={!canManageContract}
                        value={basicForm.contractType}
                        onChange={(e) => setBasicForm({ ...basicForm, contractType: e.target.value })}
                      >
                        {CONTRACT_TYPES.map((ct) => (
                          <option key={ct.code} value={ct.code}>
                            {ct.label}
                          </option>
                        ))}
                      </Select>
                    )}
                  </Field>
                  <Field label="Data de admissão" hint={!canManageContract ? "Exclusivo DP / RH" : undefined}>
                    {(id) => (
                      <TextInput
                        id={id}
                        type="date"
                        disabled={!canManageContract}
                        value={basicForm.hireDate}
                        onChange={(e) => setBasicForm({ ...basicForm, hireDate: e.target.value })}
                      />
                    )}
                  </Field>
                </div>
                <Field label="Observações administrativas">
                  {(id) => (
                    <textarea
                      id={id}
                      rows={2}
                      className="erp-textarea"
                      value={basicForm.notes}
                      onChange={(e) => setBasicForm({ ...basicForm, notes: e.target.value })}
                    />
                  )}
                </Field>
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                  <Button variant="secondary" onClick={() => setIsEditingBasic(false)}>
                    Cancelar
                  </Button>
                  <Button type="submit" variant="primary" icon="check" loading={basicSaving}>
                    Salvar dados básicos
                  </Button>
                </div>
              </form>
            ) : (
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 10 }}>
                <InfoItem label="Nome completo" value={employee.fullName} />
                <InfoItem label="Nome social" value={employee.socialName || "Não informado"} />
                <InfoItem label="Matrícula interna" value={employee.registrationCode} />
                <InfoItem label="Matrícula externa" value={employee.externalRegistrationCode || "Não informada"} />
                <InfoItem label="Tipo de contrato" value={CONTRACT_TYPES.find((c) => c.code === employee.contractType)?.label || employee.contractType || "CLT"} />
                <InfoItem label="Data de admissão" value={formatDateBR(employee.hireDate)} />
                <InfoItem label="Observações administrativas" value={employee.notes || "Sem observações"} />
              </div>
            )}
          </Panel>

          {!canViewPii ? (
            <Alert tone="warning" title="Acesso restrito a dados pessoais protegidos (LGPD)">
              Seu perfil não possui a permissão de consulta a dados pessoais protegidos (CPF, RG,
              data de nascimento, contato e endereço). Apenas os dados cadastrais básicos, vínculo e
              escala permanecem acessíveis.
            </Alert>
          ) : piiLoading ? (
            <Panel title="Dados pessoais protegidos">
              <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 0" }}>
                <Spinner size={16} />
                <span style={{ fontSize: "var(--erp-text-sm)", color: "var(--erp-ink-muted)" }}>
                  Carregando dados pessoais protegidos...
                </span>
              </div>
            </Panel>
          ) : isEditingPii && canEditPii ? (
            <Panel
              title="Editar dados pessoais protegidos"
              subtitle="Alterações cadastrais simples não geram movimentação profissional."
              action={
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setPersonalForm(personalData);
                    setPiiFormErrors({});
                    setIsEditingPii(false);
                  }}
                >
                  Cancelar
                </Button>
              }
            >
              <form onSubmit={handleSaveBasicAndPersonal} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                {piiError && (
                  <Alert tone="danger" title="Não foi possível concluir a operação">
                    {piiError}
                  </Alert>
                )}

                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))",
                    gap: 10,
                  }}
                >
                  <Field label="CPF" error={piiFormErrors.cpf}>
                    {(id) => (
                      <TextInput
                        id={id}
                        value={personalForm.cpf}
                        onChange={(e) => setPersonalForm({ ...personalForm, cpf: formatCpf(e.target.value) })}
                        placeholder="000.000.000-00"
                        invalid={Boolean(piiFormErrors.cpf)}
                      />
                    )}
                  </Field>
                  <Field label="RG">
                    {(id) => (
                      <TextInput
                        id={id}
                        value={personalForm.rg}
                        onChange={(e) => setPersonalForm({ ...personalForm, rg: e.target.value })}
                      />
                    )}
                  </Field>
                  <Field label="Data de nascimento" error={piiFormErrors.birthDate}>
                    {(id) => (
                      <TextInput
                        id={id}
                        type="date"
                        value={personalForm.birthDate}
                        onChange={(e) => setPersonalForm({ ...personalForm, birthDate: e.target.value })}
                        invalid={Boolean(piiFormErrors.birthDate)}
                      />
                    )}
                  </Field>
                </div>

                <div
                  style={{
                    borderTop: "1px solid var(--erp-border)",
                    paddingTop: 12,
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))",
                    gap: 10,
                  }}
                >
                  <Field label="Telefone">
                    {(id) => (
                      <TextInput
                        id={id}
                        value={personalForm.phone}
                        onChange={(e) => setPersonalForm({ ...personalForm, phone: formatPhone(e.target.value) })}
                      />
                    )}
                  </Field>
                  <Field label="E-mail pessoal" error={piiFormErrors.personalEmail}>
                    {(id) => (
                      <TextInput
                        id={id}
                        type="email"
                        value={personalForm.personalEmail}
                        onChange={(e) => setPersonalForm({ ...personalForm, personalEmail: e.target.value })}
                        invalid={Boolean(piiFormErrors.personalEmail)}
                      />
                    )}
                  </Field>
                  <Field label="E-mail corporativo" error={piiFormErrors.corporateEmail}>
                    {(id) => (
                      <TextInput
                        id={id}
                        type="email"
                        value={personalForm.corporateEmail}
                        onChange={(e) => setPersonalForm({ ...personalForm, corporateEmail: e.target.value })}
                        invalid={Boolean(piiFormErrors.corporateEmail)}
                      />
                    )}
                  </Field>
                </div>

                <div
                  style={{
                    borderTop: "1px solid var(--erp-border)",
                    paddingTop: 12,
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))",
                    gap: 10,
                  }}
                >
                  <Field label="CEP" error={piiFormErrors.zipCode}>
                    {(id) => (
                      <TextInput
                        id={id}
                        value={personalForm.address.zipCode}
                        onChange={(e) =>
                          setPersonalForm({
                            ...personalForm,
                            address: { ...personalForm.address, zipCode: formatCep(e.target.value) },
                          })
                        }
                        invalid={Boolean(piiFormErrors.zipCode)}
                      />
                    )}
                  </Field>
                  <Field label="Logradouro" style={{ gridColumn: "span 2" }}>
                    {(id) => (
                      <TextInput
                        id={id}
                        value={personalForm.address.street}
                        onChange={(e) =>
                          setPersonalForm({
                            ...personalForm,
                            address: { ...personalForm.address, street: e.target.value },
                          })
                        }
                      />
                    )}
                  </Field>
                  <Field label="Número">
                    {(id) => (
                      <TextInput
                        id={id}
                        value={personalForm.address.number}
                        onChange={(e) =>
                          setPersonalForm({
                            ...personalForm,
                            address: { ...personalForm.address, number: e.target.value },
                          })
                        }
                      />
                    )}
                  </Field>
                  <Field label="Complemento">
                    {(id) => (
                      <TextInput
                        id={id}
                        value={personalForm.address.complement}
                        onChange={(e) =>
                          setPersonalForm({
                            ...personalForm,
                            address: { ...personalForm.address, complement: e.target.value },
                          })
                        }
                      />
                    )}
                  </Field>
                  <Field label="Bairro">
                    {(id) => (
                      <TextInput
                        id={id}
                        value={personalForm.address.neighborhood}
                        onChange={(e) =>
                          setPersonalForm({
                            ...personalForm,
                            address: { ...personalForm.address, neighborhood: e.target.value },
                          })
                        }
                      />
                    )}
                  </Field>
                  <Field label="Cidade">
                    {(id) => (
                      <TextInput
                        id={id}
                        value={personalForm.address.city}
                        onChange={(e) =>
                          setPersonalForm({
                            ...personalForm,
                            address: { ...personalForm.address, city: e.target.value },
                          })
                        }
                      />
                    )}
                  </Field>
                  <Field label="UF">
                    {(id) => (
                      <Select
                        id={id}
                        value={personalForm.address.state}
                        onChange={(e) =>
                          setPersonalForm({
                            ...personalForm,
                            address: { ...personalForm.address, state: e.target.value },
                          })
                        }
                      >
                        <option value="">UF</option>
                        {BR_STATES.map((uf) => (
                          <option key={uf} value={uf}>
                            {uf}
                          </option>
                        ))}
                      </Select>
                    )}
                  </Field>
                </div>

                <div
                  style={{
                    borderTop: "1px solid var(--erp-border)",
                    paddingTop: 12,
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))",
                    gap: 10,
                  }}
                >
                  <Field label="Contato de emergência (nome)">
                    {(id) => (
                      <TextInput
                        id={id}
                        value={personalForm.emergencyContact.name}
                        onChange={(e) =>
                          setPersonalForm({
                            ...personalForm,
                            emergencyContact: { ...personalForm.emergencyContact, name: e.target.value },
                          })
                        }
                      />
                    )}
                  </Field>
                  <Field label="Telefone de emergência">
                    {(id) => (
                      <TextInput
                        id={id}
                        value={personalForm.emergencyContact.phone}
                        onChange={(e) =>
                          setPersonalForm({
                            ...personalForm,
                            emergencyContact: {
                              ...personalForm.emergencyContact,
                              phone: formatPhone(e.target.value),
                            },
                          })
                        }
                      />
                    )}
                  </Field>
                  <Field label="Parentesco">
                    {(id) => (
                      <TextInput
                        id={id}
                        value={personalForm.emergencyContact.relationship}
                        onChange={(e) =>
                          setPersonalForm({
                            ...personalForm,
                            emergencyContact: {
                              ...personalForm.emergencyContact,
                              relationship: e.target.value,
                            },
                          })
                        }
                      />
                    )}
                  </Field>
                </div>

                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                  <Button
                    variant="secondary"
                    onClick={() => {
                      setPersonalForm(personalData);
                      setIsEditingPii(false);
                    }}
                  >
                    Cancelar
                  </Button>
                  <Button type="submit" variant="primary" icon="check" loading={piiSaving}>
                    Salvar dados pessoais protegidos
                  </Button>
                </div>
              </form>
            </Panel>
          ) : (
            <Panel
              title="Dados pessoais protegidos"
              subtitle="Acesso controlado conforme permissões administrativas e isolamento organizacional."
              action={
                canEditPii && (
                  <Button
                    variant="primary"
                    size="sm"
                    icon="edit"
                    onClick={() => setIsEditingPii(true)}
                  >
                    {piiLoadedOnce && !personalData.cpf && !personalData.phone
                      ? "Complementar cadastro"
                      : "Editar dados pessoais"}
                  </Button>
                )
              }
            >
              {piiError && (
                <Alert tone="danger" title="Não foi possível consultar os dados protegidos" style={{ marginBottom: 12 }}>
                  {piiError}
                </Alert>
              )}

              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
                  gap: 14,
                }}
              >
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ fontSize: 12, fontWeight: 700, color: "var(--erp-ink-secondary)" }}>
                    Identificação civil
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                    <InfoItem label="CPF" value={personalData.cpf || "Não informado"} />
                    <InfoItem label="RG" value={personalData.rg || "Não informado"} />
                    <InfoItem
                      label="Data de nascimento"
                      value={personalData.birthDate ? formatDateBR(personalData.birthDate) : "Não informada"}
                    />
                    <InfoItem label="Nome social" value={employee.socialName || "Não informado"} />
                  </div>
                </div>

                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ fontSize: 12, fontWeight: 700, color: "var(--erp-ink-secondary)" }}>
                    Contato
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                    <InfoItem label="Telefone" value={personalData.phone || "Não informado"} />
                    <InfoItem label="E-mail pessoal" value={personalData.personalEmail || "Não informado"} />
                    <InfoItem label="E-mail corporativo" value={personalData.corporateEmail || "Não informado"} />
                  </div>
                </div>

                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ fontSize: 12, fontWeight: 700, color: "var(--erp-ink-secondary)" }}>
                    Endereço residencial
                  </div>
                  {hasAddress ? (
                    <div style={{ fontSize: "var(--erp-text-sm)", color: "var(--erp-ink)", fontWeight: 600 }}>
                      {[
                        [personalData.address.street, personalData.address.number].filter(Boolean).join(", "),
                        personalData.address.complement,
                        personalData.address.neighborhood,
                        [personalData.address.city, personalData.address.state].filter(Boolean).join("/"),
                        personalData.address.zipCode ? `CEP ${personalData.address.zipCode}` : "",
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </div>
                  ) : (
                    <div style={{ fontSize: "var(--erp-text-sm)", color: "var(--erp-ink-muted)" }}>
                      Endereço não informado.
                    </div>
                  )}
                </div>

                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ fontSize: 12, fontWeight: 700, color: "var(--erp-ink-secondary)" }}>
                    Contato de emergência
                  </div>
                  {hasEmergency ? (
                    <div style={{ fontSize: "var(--erp-text-sm)", color: "var(--erp-ink)", fontWeight: 600 }}>
                      {[
                        personalData.emergencyContact.name,
                        personalData.emergencyContact.relationship
                          ? `(${personalData.emergencyContact.relationship})`
                          : "",
                        personalData.emergencyContact.phone,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </div>
                  ) : (
                    <div style={{ fontSize: "var(--erp-text-sm)", color: "var(--erp-ink-muted)" }}>
                      Nenhum contato de emergência cadastrado.
                    </div>
                  )}
                </div>
              </div>
            </Panel>
          )}
        </div>
      )}

      {/* 3. VÍNCULO PROFISSIONAL (Consulta primeiro + edição sob demanda — Seção 9) */}
      {activeTab === "employment" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <Panel
            highlight
            title="Alocação vigente"
            subtitle={
              currentAlloc
                ? `Vigência desde ${formatDateBR(currentAlloc.startDate)}`
                : "Sem alocação ativa"
            }
            action={
              canTransferEmployees &&
              !movFormOpen && (
                <Button variant="primary" size="sm" icon="swap" onClick={handleOpenMovementForm}>
                  Registrar movimentação
                </Button>
              )
            }
          >
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
                gap: 12,
              }}
            >
              <InfoItem label="Empresa" value={companyName} />
              <InfoItem
                label="Unidade"
                value={currentAlloc ? resolveUnitName(currentAlloc.unitId, unitsById) : mainUnitName}
              />
              <InfoItem
                label="Setor"
                value={
                  currentAlloc
                    ? resolveSectorName(currentAlloc.sectorId, sectorsById)
                    : "Sem setor ativo"
                }
              />
              <InfoItem
                strong
                label="Cargo"
                value={
                  currentAlloc
                    ? resolveRoleName(currentAlloc.roleId || currentPos?.roleId, rolesById)
                    : "—"
                }
              />
              <InfoItem
                strong
                label="Posto"
                value={currentPos ? formatPositionDisplay(currentPos, rolesById) : "Sem posto ativo"}
              />
              <InfoItem
                label="Regime de alocação"
                value={
                  employee.isSharedRateio
                    ? `Compartilhado (${formatRateioUnitsDisplay(employee.authorizedUnitIds, unitsById)})`
                    : "Alocação exclusiva"
                }
              />
            </div>

            {movFormOpen && canTransferEmployees && (
              <form
                onSubmit={handlePreviewMovement}
                style={{
                  marginTop: 14,
                  paddingTop: 14,
                  borderTop: "1px solid var(--erp-border)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 12,
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <h3 style={{ margin: 0, fontSize: "var(--erp-text-sm)", fontWeight: 700 }}>
                    Nova movimentação profissional
                  </h3>
                  <Button
                    variant="tertiary"
                    size="sm"
                    onClick={() => {
                      setMovFormOpen(false);
                      setMovReviewOpen(false);
                    }}
                  >
                    Cancelar
                  </Button>
                </div>

                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))",
                    gap: 10,
                  }}
                >
                  <Field label="Finalidade">
                    {(id) => (
                      <Select
                        id={id}
                        value={movPurpose}
                        onChange={(e) => {
                          setMovPurpose(e.target.value);
                          setMovPositionId("");
                          setMovReviewOpen(false);
                        }}
                      >
                        <option value="PROMOTION">Promoção ou alteração de cargo</option>
                        <option value="TRANSFER">Transferência entre unidades</option>
                        <option value="POSITION">Mudança de setor ou posto</option>
                        <option value="COMBINED">Movimentação combinada</option>
                      </Select>
                    )}
                  </Field>

                  {(movPurpose === "TRANSFER" || movPurpose === "COMBINED") && (
                    <Field label="Unidade de destino" error={movErrors.targetUnitId}>
                      {(id) => (
                        <Select
                          id={id}
                          value={movTargetUnitId}
                          onChange={(e) => {
                            setMovTargetUnitId(e.target.value);
                            setMovPositionId("");
                            setMovReviewOpen(false);
                          }}
                        >
                          {unitsList.map((u) => (
                            <option key={u.id} value={u.id}>
                              {u.name}
                            </option>
                          ))}
                        </Select>
                      )}
                    </Field>
                  )}

                  <Field label="Origem do posto">
                    {(id) => (
                      <Select
                        id={id}
                        value={movMode}
                        onChange={(e) => {
                          setMovMode(e.target.value);
                          setMovReviewOpen(false);
                        }}
                      >
                        <option value="PROMOTION_TRANSFER">
                          Posto vago disponível ({vacantPositionsFiltered.length})
                        </option>
                        {canCreatePositions && (
                          <option value="CREATE_NEW_POS">Criar novo posto autorizado</option>
                        )}
                      </Select>
                    )}
                  </Field>
                </div>

                {movMode === "PROMOTION_TRANSFER" ? (
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))",
                      gap: 10,
                    }}
                  >
                    <Field label="Filtrar por setor">
                      {(id) => (
                        <Select
                          id={id}
                          value={movSectorFilterId}
                          onChange={(e) => {
                            setMovSectorFilterId(e.target.value);
                            setMovPositionId("");
                          }}
                        >
                          <option value="">Todos os setores</option>
                          {(db.sectors || []).map((s) => (
                            <option key={s.id} value={s.id}>
                              {s.name}
                            </option>
                          ))}
                        </Select>
                      )}
                    </Field>

                    <Field label="Filtrar por cargo">
                      {(id) => (
                        <Select
                          id={id}
                          value={movRoleFilterId}
                          onChange={(e) => {
                            setMovRoleFilterId(e.target.value);
                            setMovPositionId("");
                          }}
                        >
                          <option value="">Todos os cargos</option>
                          {(db.roles || []).map((r) => (
                            <option key={r.id} value={r.id}>
                              {r.name}
                            </option>
                          ))}
                        </Select>
                      )}
                    </Field>

                    <Field
                      label="Posto de destino"
                      required
                      error={movErrors.targetPositionId}
                      style={{ gridColumn: "span 2" }}
                    >
                      {(id) => (
                        <Select
                          id={id}
                          value={movPositionId}
                          onChange={(e) => {
                            const pId = e.target.value;
                            setMovPositionId(pId);
                            setMovReviewOpen(false);
                          }}
                          invalid={Boolean(movErrors.targetPositionId)}
                        >
                          <option value="">Selecione o posto disponível...</option>
                          {vacantPositionsFiltered.map((p) => (
                            <option key={p.id} value={p.id}>
                              {formatPositionDisplay(p, rolesById)} — {resolveSectorName(p.sectorId, sectorsById)}
                            </option>
                          ))}
                        </Select>
                      )}
                    </Field>
                  </div>
                ) : (
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))",
                      gap: 10,
                    }}
                  >
                    <Field label="Setor do novo posto" required error={movErrors.newSectorId}>
                      {(id) => (
                        <Select
                          id={id}
                          value={movNewSectorId}
                          onChange={(e) => setMovNewSectorId(e.target.value)}
                        >
                          {(db.sectors || []).map((s) => (
                            <option key={s.id} value={s.id}>
                              {s.name}
                            </option>
                          ))}
                        </Select>
                      )}
                    </Field>
                    <Field label="Cargo do novo posto" required error={movErrors.newRoleId}>
                      {(id) => (
                        <Select
                          id={id}
                          value={movNewRoleId}
                          onChange={(e) => setMovNewRoleId(e.target.value)}
                        >
                          {(db.roles || []).map((r) => (
                            <option key={r.id} value={r.id}>
                              {r.name}
                            </option>
                          ))}
                        </Select>
                      )}
                    </Field>
                  </div>
                )}

                {(canAssignRules || canTransferEmployees) && (
                  <label
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 8,
                      fontSize: "var(--erp-text-sm)",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={movChangeJourney}
                      onChange={(e) => {
                        setMovChangeJourney(e.target.checked);
                        setMovReviewOpen(false);
                      }}
                    />
                    <span>Alterar também jornada ou regra de escala nesta movimentação (opcional)</span>
                  </label>
                )}

                {movChangeJourney && (
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
                      gap: 10,
                    }}
                  >
                    <Field label="Nova jornada contratual">
                      {(id) => (
                        <Select
                          id={id}
                          value={movShiftId}
                          onChange={(e) => setMovShiftId(e.target.value)}
                        >
                          {(db.workShifts || []).map((sh) => (
                            <option key={sh.id} value={sh.id}>
                              {sh.name} ({sh.entryTime}–{sh.effectiveExitTime})
                            </option>
                          ))}
                        </Select>
                      )}
                    </Field>
                    <Field label="Nova regra de escala">
                      {(id) => (
                        <Select
                          id={id}
                          value={movRuleId}
                          onChange={(e) => setMovRuleId(e.target.value)}
                        >
                          {(db.scheduleRules || []).map((rl) => (
                            <option key={rl.id} value={rl.id}>
                              {rl.code} — {rl.name}
                            </option>
                          ))}
                        </Select>
                      )}
                    </Field>
                  </div>
                )}

                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "180px 1fr",
                    gap: 10,
                    alignItems: "start",
                  }}
                >
                  <Field label="Início da vigência" required error={movErrors.startDate}>
                    {(id) => (
                      <TextInput
                        id={id}
                        type="date"
                        value={movStartDate}
                        onChange={(e) => {
                          setMovStartDate(e.target.value);
                          setMovReviewOpen(false);
                        }}
                        invalid={Boolean(movErrors.startDate)}
                      />
                    )}
                  </Field>
                  <Field label="Justificativa / motivo" required error={movErrors.reason}>
                    {(id) => (
                      <textarea
                        id={id}
                        rows={2}
                        className="erp-textarea"
                        value={movReason}
                        onChange={(e) => {
                          setMovReason(e.target.value);
                          setMovReviewOpen(false);
                        }}
                        placeholder="Descreva o motivo para registro no histórico funcional..."
                      />
                    )}
                  </Field>
                </div>

                {movReviewOpen && (
                  <div
                    style={{
                      padding: "12px 14px",
                      borderRadius: "var(--erp-radius-md)",
                      border: "1px solid var(--erp-brand-blue-border)",
                      background: "var(--erp-brand-blue-soft)",
                      display: "flex",
                      flexDirection: "column",
                      gap: 8,
                    }}
                  >
                    <div style={{ fontSize: "var(--erp-text-sm)", fontWeight: 700, color: "var(--erp-brand-blue-deep)" }}>
                      Revisão da movimentação (Atual → Novo)
                    </div>
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10, fontSize: "var(--erp-text-xs)" }}>
                      <div>
                        <strong>Atual:</strong>{" "}
                        {currentPos ? formatPositionDisplay(currentPos, rolesById) : "Sem posto"} ·{" "}
                        {currentAlloc ? resolveUnitName(currentAlloc.unitId, unitsById) : mainUnitName} ·{" "}
                        {currentAlloc ? resolveSectorName(currentAlloc.sectorId, sectorsById) : "—"}
                      </div>
                      <div>
                        <strong>Novo ({formatDateBR(movStartDate)}):</strong>{" "}
                        {movMode === "CREATE_NEW_POS"
                          ? `${resolveRoleName(movNewRoleId, rolesById)} (Novo posto)`
                          : selectedMovPos
                            ? formatPositionDisplay(selectedMovPos, rolesById)
                            : "—"}
                        {" · "}
                        {resolveUnitName(effectiveMovUnitId, unitsById)} ·{" "}
                        {movMode === "CREATE_NEW_POS"
                          ? resolveSectorName(movNewSectorId, sectorsById)
                          : selectedMovPos
                            ? resolveSectorName(selectedMovPos.sectorId, sectorsById)
                            : "—"}
                      </div>
                    </div>
                    <div style={{ fontSize: "var(--erp-text-xs)", color: "var(--erp-ink-secondary)" }}>
                      Jornada: <strong>{selectedMovShift?.name || "—"}</strong> · Regra:{" "}
                      <strong>{selectedMovRule?.code || "—"}</strong> ·{" "}
                      {(() => {
                        const willReplaceAlloc = empAllocs.some(
                          (a) => (!a.endDate || a.endDate >= movStartDate) && a.startDate >= movStartDate
                        );
                        const willReplaceRa =
                          (movChangeJourney || !currentAlloc) &&
                          (db.ruleAssignments || []).some(
                            (ra) =>
                              ra.employeeId === employee.id &&
                              (!ra.effectiveTo || ra.effectiveTo >= movStartDate) &&
                              ra.effectiveFrom >= movStartDate
                          );
                        if (willReplaceAlloc || willReplaceRa) {
                          return (
                            <>
                              Vigência existente em ou após{" "}
                              <strong>{formatDateBR(movStartDate)}</strong> será substituída por este lançamento.
                            </>
                          );
                        }
                        return (
                          <>
                            Histórico anterior encerrado em{" "}
                            <strong>{formatDateBR(addDaysISO(movStartDate, -1))}</strong>.
                          </>
                        );
                      })()}
                    </div>
                    <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                      <Button variant="secondary" size="sm" onClick={() => setMovReviewOpen(false)}>
                        Ajustar
                      </Button>
                      <Button variant="primary" size="sm" icon="check" onClick={handleConfirmMovement}>
                        Confirmar movimentação
                      </Button>
                    </div>
                  </div>
                )}

                {!movReviewOpen && (
                  <div style={{ display: "flex", justifyContent: "flex-end" }}>
                    <Button type="submit" variant="primary" icon="swap">
                      Revisar movimentação
                    </Button>
                  </div>
                )}
              </form>
            )}
          </Panel>

          {/* RATEIO MULTIUNIDADE (Resumo primeiro + configuração sob demanda) */}
          <Panel
            title="Rateio multiunidade"
            subtitle={
              employee.isSharedRateio
                ? "Colaborador compartilhado entre unidades autorizadas"
                : "Regime de lotação"
            }
            action={
              canManageContract &&
              !rateioFormOpen && (
                <Button variant="secondary" size="sm" icon="sliders" onClick={() => setRateioFormOpen(true)}>
                  Configurar rateio
                </Button>
              )
            }
          >
            {!rateioFormOpen ? (
              employee.isSharedRateio ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <div style={{ fontSize: "var(--erp-text-sm)", fontWeight: 600 }}>
                    Unidades compartilhadas:{" "}
                    <strong>{formatRateioUnitsDisplay(employee.authorizedUnitIds, unitsById)}</strong>
                  </div>
                  <div style={{ fontSize: "var(--erp-text-xs)", color: "var(--erp-ink-muted)" }}>
                    Unidade administrativa principal: {mainUnitName}. A agenda semanal de rateio é informativa e preserva a presença do colaborador nas escalas das unidades autorizadas.
                  </div>
                </div>
              ) : (
                <div style={{ fontSize: "var(--erp-text-sm)", color: "var(--erp-ink-secondary)" }}>
                  Alocação exclusiva em <strong>{mainUnitName}</strong> (rateio multiunidade desativado).
                </div>
              )
            ) : (
              <form onSubmit={handleSaveRateio} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <div style={{ display: "flex", gap: 18, alignItems: "flex-end", flexWrap: "wrap" }}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: "var(--erp-text-sm)", fontWeight: 600 }}>
                    <input
                      type="checkbox"
                      checked={rateioForm.isSharedRateio}
                      onChange={(e) =>
                        setRateioForm({ ...rateioForm, isSharedRateio: e.target.checked })
                      }
                    />
                    <span>Ativar regime de rateio entre unidades</span>
                  </label>

                  <Field label="Unidade principal" style={{ minWidth: 220 }}>
                    {(id) => (
                      <Select
                        id={id}
                        value={rateioForm.homeUnitId}
                        onChange={(e) =>
                          setRateioForm({ ...rateioForm, homeUnitId: e.target.value })
                        }
                      >
                        {unitsList.map((u) => (
                          <option key={u.id} value={u.id}>
                            {u.name}
                          </option>
                        ))}
                      </Select>
                    )}
                  </Field>
                </div>

                {rateioForm.isSharedRateio && (
                  <>
                    <div>
                      <div style={{ fontSize: "var(--erp-text-xs)", fontWeight: 600, color: "var(--erp-ink-secondary)", marginBottom: 6 }}>
                        Unidades autorizadas para atuação
                      </div>
                      <div style={{ display: "flex", gap: 14, flexWrap: "wrap" }}>
                        {unitsList.map((u) => (
                          <label
                            key={u.id}
                            style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: "var(--erp-text-sm)" }}
                          >
                            <input
                              type="checkbox"
                              checked={(rateioForm.authorizedUnitIds || []).includes(u.id)}
                              onChange={() => {
                                const cur = rateioForm.authorizedUnitIds || [];
                                const next = cur.includes(u.id)
                                  ? cur.filter((x) => x !== u.id)
                                  : [...cur, u.id];
                                setRateioForm({ ...rateioForm, authorizedUnitIds: next });
                              }}
                            />
                            <span>{u.name}</span>
                          </label>
                        ))}
                      </div>
                    </div>

                    <div className="erp-table-wrap">
                      <table className="erp-table">
                        <thead>
                          <tr>
                            <th>Dia da semana</th>
                            <th>Unidade prevista</th>
                            <th>Período</th>
                          </tr>
                        </thead>
                        <tbody>
                          {DOW_LABELS.map(([dowKey, dowName]) => {
                            const cfg = rateioForm.rateioScheduleByDow?.[dowKey] || {
                              unitId: rateioForm.homeUnitId || unitsList[0]?.id || "",
                              period: "INTEGRAL",
                            };
                            return (
                              <tr key={dowKey}>
                                <td style={{ fontWeight: 600 }}>{dowName}</td>
                                <td>
                                  <Select
                                    size="sm"
                                    value={cfg.unitId}
                                    onChange={(e) =>
                                      setRateioForm({
                                        ...rateioForm,
                                        rateioScheduleByDow: {
                                          ...rateioForm.rateioScheduleByDow,
                                          [dowKey]: { ...cfg, unitId: e.target.value },
                                        },
                                      })
                                    }
                                  >
                                    {unitsList.map((u) => (
                                      <option key={u.id} value={u.id}>
                                        {u.name}
                                      </option>
                                    ))}
                                    <option value="FOLGA">Descanso semanal (Folga)</option>
                                  </Select>
                                </td>
                                <td>
                                  <Select
                                    size="sm"
                                    value={cfg.period}
                                    onChange={(e) =>
                                      setRateioForm({
                                        ...rateioForm,
                                        rateioScheduleByDow: {
                                          ...rateioForm.rateioScheduleByDow,
                                          [dowKey]: { ...cfg, period: e.target.value },
                                        },
                                      })
                                    }
                                  >
                                    <option value="INTEGRAL">Dia integral</option>
                                    <option value="MANHÃ">Turno manhã</option>
                                    <option value="TARDE">Turno tarde</option>
                                    <option value="FOLGA">Folga</option>
                                  </Select>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </>
                )}

                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                  <Button variant="secondary" size="sm" onClick={() => setRateioFormOpen(false)}>
                    Cancelar
                  </Button>
                  <Button type="submit" variant="primary" size="sm" icon="check">
                    Salvar rateio
                  </Button>
                </div>
              </form>
            )}
          </Panel>
        </div>
      )}

      {/* 4. JORNADA E ESCALA (Seção 10) */}
      {activeTab === "journey" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(310px, 1fr))",
              gap: 12,
            }}
          >
            {/* JORNADA VIGENTE */}
            <Panel
              highlight
              title="Jornada contratual vigente"
              subtitle={`Vigência desde ${formatDateBR(currentAlloc?.startDate)}`}
            >
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
                <InfoItem strong label="Nome da jornada" value={currentShift?.name || "Não definida"} />
                <InfoItem
                  strong
                  label="Carga horária contratual"
                  value={
                    currentShiftMetrics
                      ? `${currentShift.contractDailyWorkload || currentShiftMetrics.derivedBaseFormatted} efetivas${
                          currentShiftMetrics.derivedExtensionMinutes > 0
                            ? ` (+${currentShiftMetrics.derivedExtensionFormatted} compl.)`
                            : ""
                        }`
                      : "—"
                  }
                />
                <InfoItem label="Turno" value={currentShift?.shiftPeriod || "—"} />
                <InfoItem
                  label="Horário de trabalho"
                  value={
                    currentShift
                      ? `${currentShift.entryTime} às ${currentShift.effectiveExitTime || currentShift.exitBaseTime}`
                      : "—"
                  }
                />
                <InfoItem
                  label="Intervalo intrajornada"
                  value={
                    currentShift?.breakStart && currentShift?.breakEnd
                      ? `${currentShift.breakStart} às ${currentShift.breakEnd} (${currentShiftMetrics?.breakDurationFormatted || ""})`
                      : "Não informado"
                  }
                />
              </div>
            </Panel>

            {/* REGRA DE ESCALA VIGENTE */}
            <Panel
              highlight
              title="Regra de escala vigente"
              subtitle={`Vigência desde ${formatDateBR(currentRuleStartDate)}`}
            >
              {currentRule ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                    <InfoItem strong label="Regra" value={`${currentRule.code} — ${currentRule.name}`} />
                    <InfoItem
                      label="Tipo de ciclo / motor"
                      value={`${currentRule.ruleType} (${currentRule.workDaysInCycle} trab. × ${currentRule.restDaysInCycle} folga)`}
                    />
                    <InfoItem
                      label="Limite consecutivo"
                      value={`Máximo ${currentRule.maxConsecutiveWorkDays} dias seguidos`}
                    />
                    <InfoItem
                      label="Almoço de domingo"
                      value={currentRule.requiresSundayLunchSlot ? "Atribuição automática (1 a 4)" : "Não exigido"}
                    />
                  </div>

                  {/* Representação clara de dias fixos vs elegíveis vs trabalho */}
                  <div>
                    <div style={{ fontSize: 11, fontWeight: 600, color: "var(--erp-ink-muted)", marginBottom: 4 }}>
                      Elegibilidade semanal definida pela regra
                    </div>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      {[1, 2, 3, 4, 5, 6, 0].map((dow) => {
                        const isFixed = (currentRule.fixedRestDows || []).includes(dow);
                        const isAllowed = (currentRule.allowedRestDows || []).includes(dow);
                        return (
                          <Badge
                            key={dow}
                            tone={isFixed ? "brand" : isAllowed ? "info" : "neutral"}
                          >
                            {DIAS_SEMANA_CURTO[dow]}:{" "}
                            {isFixed ? "Folga fixa" : isAllowed ? "Elegível" : "Trabalho"}
                          </Badge>
                        );
                      })}
                    </div>
                    <div style={{ fontSize: 11, color: "var(--erp-ink-muted)", marginTop: 4 }}>
                      Dias elegíveis indicam opções permitidas pela regra; a quantidade de folgas semanais segue o ciclo ({currentRule.restDaysInCycle} por semana/ciclo).
                    </div>
                  </div>
                </div>
              ) : (
                <div style={{ fontSize: "var(--erp-text-sm)", color: "var(--erp-ink-muted)" }}>
                  Nenhuma regra de escala vinculada à alocação vigente.
                </div>
              )}
            </Panel>
          </div>

          {/* ALTERAÇÃO SOB DEMANDA DE JORNADA OU REGRA */}
          {(canAssignRules || canTransferEmployees) && (
            <Panel
              title="Alteração de jornada ou regra de escala"
              subtitle="Preserva o posto atual e o histórico de vigências anteriores."
              action={
                !journeyFormOpen && (
                  <Button
                    variant="primary"
                    size="sm"
                    icon="clock"
                    onClick={() => {
                      setJourneyShiftId(currentAlloc?.workShiftId || db.workShifts?.[0]?.id || "");
                      setJourneyRuleId(currentAlloc?.scheduleRuleId || db.scheduleRules?.[0]?.id || "");
                      setJourneyStartDate(new Date().toISOString().slice(0, 10));
                      setJourneyReason("");
                      setJourneyReviewOpen(false);
                      setJourneyFormOpen(true);
                    }}
                  >
                    Alterar jornada ou regra
                  </Button>
                )
              }
            >
              {!journeyFormOpen ? (
                <div style={{ fontSize: "var(--erp-text-xs)", color: "var(--erp-ink-muted)" }}>
                  Acione &ldquo;Alterar jornada ou regra&rdquo; quando houver mudança de horário contratual ou transição de regra para este colaborador.
                </div>
              ) : (
                <form onSubmit={handlePreviewJourney} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))",
                      gap: 10,
                    }}
                  >
                    <Field label="Nova jornada contratual">
                      {(id) => (
                        <Select
                          id={id}
                          value={journeyShiftId}
                          onChange={(e) => {
                            setJourneyShiftId(e.target.value);
                            setJourneyReviewOpen(false);
                          }}
                        >
                          {(db.workShifts || []).map((sh) => (
                            <option key={sh.id} value={sh.id}>
                              {sh.name} ({sh.entryTime}–{sh.effectiveExitTime})
                            </option>
                          ))}
                        </Select>
                      )}
                    </Field>
                    <Field label="Nova regra de escala">
                      {(id) => (
                        <Select
                          id={id}
                          value={journeyRuleId}
                          onChange={(e) => {
                            setJourneyRuleId(e.target.value);
                            setJourneyReviewOpen(false);
                          }}
                        >
                          {(db.scheduleRules || []).map((rl) => (
                            <option key={rl.id} value={rl.id}>
                              {rl.code} — {rl.name}
                            </option>
                          ))}
                        </Select>
                      )}
                    </Field>
                    <Field label="Início da vigência" required>
                      {(id) => (
                        <TextInput
                          id={id}
                          type="date"
                          value={journeyStartDate}
                          onChange={(e) => {
                            setJourneyStartDate(e.target.value);
                            setJourneyReviewOpen(false);
                          }}
                        />
                      )}
                    </Field>
                  </div>

                  <Field label="Justificativa / motivo" required>
                    {(id) => (
                      <textarea
                        id={id}
                        rows={2}
                        className="erp-textarea"
                        value={journeyReason}
                        onChange={(e) => {
                          setJourneyReason(e.target.value);
                          setJourneyReviewOpen(false);
                        }}
                        placeholder="Informe o motivo da alteração de jornada ou regra..."
                      />
                    )}
                  </Field>

                  {journeyReviewOpen && (
                    <div
                      style={{
                        padding: "10px 12px",
                        borderRadius: "var(--erp-radius-md)",
                        border: "1px solid var(--erp-brand-blue-border)",
                        background: "var(--erp-brand-blue-soft)",
                        fontSize: "var(--erp-text-xs)",
                        display: "flex",
                        flexDirection: "column",
                        gap: 8,
                      }}
                    >
                      <div style={{ fontWeight: 700, color: "var(--erp-brand-blue-deep)" }}>
                        Revisão da alteração (a partir de {formatDateBR(journeyStartDate)})
                      </div>
                      <div>
                        <strong>Posto preservado:</strong>{" "}
                        {currentPos ? formatPositionDisplay(currentPos, rolesById) : "—"}
                      </div>
                      <div>
                        <strong>Jornada:</strong> {currentShift?.name || "—"} →{" "}
                        {shiftsById[journeyShiftId]?.name || "—"} · <strong>Regra:</strong>{" "}
                        {currentRule?.code || "—"} → {rulesById[journeyRuleId]?.code || "—"}
                      </div>
                      {(() => {
                        const replacedStarts = [
                          ...empAllocs
                            .filter((a) => (!a.endDate || a.endDate >= journeyStartDate) && a.startDate >= journeyStartDate)
                            .map((a) => a.startDate),
                          ...(db.ruleAssignments || [])
                            .filter(
                              (ra) =>
                                ra.employeeId === employee.id &&
                                (!ra.effectiveTo || ra.effectiveTo >= journeyStartDate) &&
                                ra.effectiveFrom >= journeyStartDate
                            )
                            .map((ra) => ra.effectiveFrom),
                        ].sort();
                        if (replacedStarts.length === 0) return null;
                        const hasFuture = replacedStarts.some((d) => d > journeyStartDate);
                        const distinctDates = Array.from(new Set(replacedStarts)).map(formatDateBR).join(", ");
                        return (
                          <div style={{ color: hasFuture ? "var(--erp-warning-ink, #92400e)" : "var(--erp-brand-blue-deep)" }}>
                            <strong>{hasFuture ? "Atenção:" : "Correção na mesma data:"}</strong>{" "}
                            {hasFuture
                              ? `A(s) vigência(s) lançada(s) em ${distinctDates} será(ão) substituída(s) por este novo registro.`
                              : `A vigência atual iniciada em ${distinctDates} será substituída por este novo registro, sem gerar datas invertidas.`}
                          </div>
                        );
                      })()}
                      <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                        <Button variant="secondary" size="sm" onClick={() => setJourneyReviewOpen(false)}>
                          Ajustar
                        </Button>
                        <Button variant="primary" size="sm" icon="check" onClick={handleConfirmJourneyChange}>
                          Confirmar alteração
                        </Button>
                      </div>
                    </div>
                  )}

                  <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        setJourneyFormOpen(false);
                        setJourneyReviewOpen(false);
                      }}
                    >
                      Cancelar
                    </Button>
                    {!journeyReviewOpen && (
                      <Button type="submit" variant="primary" size="sm" icon="clock">
                        Revisar alteração
                      </Button>
                    )}
                  </div>
                </form>
              )}
            </Panel>
          )}

          {/* CONTINUIDADE DO CICLO (DATA-ÂNCORA COMPLEMENTAR) */}
          {isAnchorRelevant && (
            <Panel
              title="Continuidade técnica de ciclo"
              subtitle="Utilizada como referência inicial para regras rotativas quando não há histórico anterior no sistema."
              action={
                (canAssignRules || canManageEmployees) &&
                !anchorEditOpen && (
                  <Button variant="secondary" size="sm" icon="edit" onClick={() => setAnchorEditOpen(true)}>
                    Editar data-âncora
                  </Button>
                )
              }
            >
              {!anchorEditOpen ? (
                <div style={{ fontSize: "var(--erp-text-sm)", color: "var(--erp-ink-secondary)" }}>
                  Data-âncora da última folga:{" "}
                  <strong>
                    {employee.anchorLastRestDate ? formatDateBR(employee.anchorLastRestDate) : "Não definida (automática pelo histórico)"}
                  </strong>
                </div>
              ) : (
                <form
                  onSubmit={handleSaveAnchorDate}
                  style={{ display: "flex", alignItems: "flex-end", gap: 10, flexWrap: "wrap" }}
                >
                  <Field label="Data-âncora da última folga" style={{ width: 220 }}>
                    {(id) => (
                      <TextInput
                        id={id}
                        type="date"
                        value={anchorRestInput}
                        onChange={(e) => setAnchorRestInput(e.target.value)}
                      />
                    )}
                  </Field>
                  <Button type="submit" variant="primary" size="sm" icon="check">
                    Salvar
                  </Button>
                  <Button variant="secondary" size="sm" onClick={() => setAnchorEditOpen(false)}>
                    Cancelar
                  </Button>
                </form>
              )}
            </Panel>
          )}
        </div>
      )}

      {/* 5. HISTÓRICO FUNCIONAL (Seção 13) */}
      {activeTab === "history" && (
        <Panel title="Histórico funcional cronológico" subtitle="Movimentações de vínculo, jornada, regra, rateio, afastamentos e desligamento.">
          {timeline.length === 0 ? (
            <div style={{ fontSize: "var(--erp-text-sm)", color: "var(--erp-ink-muted)" }}>
              Nenhuma movimentação registrada até o momento.
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {timeline.map((item) => (
                <div
                  key={item.id}
                  style={{
                    border: "1px solid var(--erp-border)",
                    borderLeft: item.isActive
                      ? "3px solid var(--erp-brand-blue)"
                      : "3px solid var(--erp-border-strong)",
                    borderRadius: "var(--erp-radius-md)",
                    padding: "10px 12px",
                    background: item.isActive ? "var(--erp-surface)" : "var(--erp-surface-subtle)",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "flex-start",
                    gap: 10,
                  }}
                >
                  <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <Badge tone={item.isActive ? "brand" : "neutral"}>{item.category}</Badge>
                      <span style={{ fontSize: 11, fontWeight: 600, color: "var(--erp-ink-muted)" }}>
                        {item.dateLabel}
                        {item.endDateLabel ? ` · até ${item.endDateLabel}` : ""}
                      </span>
                    </div>
                    <div style={{ fontSize: "var(--erp-text-sm)", fontWeight: 700, color: "var(--erp-ink)" }}>
                      {item.title}
                    </div>
                    <div style={{ fontSize: "var(--erp-text-xs)", color: "var(--erp-ink-secondary)" }}>
                      {item.locationLabel}
                    </div>
                    {item.details.length > 0 && (
                      <div style={{ fontSize: 11, color: "var(--erp-ink-muted)" }}>
                        {item.details.join(" · ")}
                      </div>
                    )}
                  </div>

                  {item.rawAlloc && canAdminDelete && (
                    <Button
                      variant="tertiary"
                      size="sm"
                      icon="trash"
                      onClick={() => setAllocToDelete(item.rawAlloc)}
                    >
                      Remover
                    </Button>
                  )}
                </div>
              ))}
            </div>
          )}
        </Panel>
      )}

      {/* DIÁLOGOS DE CONFIRMAÇÃO */}
      <ConfirmDialog
        open={terminateOpen}
        onClose={() => setTerminateOpen(false)}
        onConfirm={handleConfirmTermination}
        title={`Registrar desligamento — ${employee.fullName}`}
        description="O desligamento preserva integralmente o histórico funcional e as escalas anteriores, liberando o posto vigente para nova ocupação."
        confirmLabel="Confirmar desligamento"
        danger
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <Field label="Data de desligamento" required>
            {(id) => (
              <TextInput
                id={id}
                type="date"
                value={termDate}
                onChange={(e) => setTermDate(e.target.value)}
              />
            )}
          </Field>
          <Field label="Fim do aviso prévio">
            {(id) => (
              <TextInput
                id={id}
                type="date"
                value={noticeEndDate}
                onChange={(e) => setNoticeEndDate(e.target.value)}
              />
            )}
          </Field>
          <Field label="Motivo do desligamento">
            {(id) => (
              <TextInput
                id={id}
                value={termReason}
                onChange={(e) => setTermReason(e.target.value)}
                placeholder="Ex.: Pedido de demissão / Término de contrato"
              />
            )}
          </Field>
        </div>
      </ConfirmDialog>

      <ConfirmDialog
        open={Boolean(allocToDelete)}
        onClose={() => setAllocToDelete(null)}
        onConfirm={handleConfirmDeleteAllocation}
        title="Remover registro de alocação"
        description="A remoção é bloqueada caso seja a única alocação do colaborador ou envolva competência já publicada."
        confirmLabel="Remover"
        danger
      />

      <ConfirmDialog
        open={empDeleteOpen}
        onClose={() => setEmpDeleteOpen(false)}
        onConfirm={handleConfirmDeleteEmployee}
        title={`Excluir colaborador — ${employee.fullName}`}
        description={`A exclusão administrativa remove o registro de ${employee.fullName} e libera vagas abertas, mas mantém a matrícula ${employee.registrationCode} bloqueada para evitar reutilização.`}
        confirmLabel="Confirmar exclusão"
        requirePhrase={employee.registrationCode}
        danger
      />
    </div>
  );
}
