// =============================================================================
// FICHA INDIVIDUAL DO COLABORADOR (SUBSTITUI A ANTIGA CENTRAL DE GESTÃO)
// Página dedicada com cabeçalho corporativo e navegação em 5 abas:
//   1. Visão geral
//   2. Dados pessoais (LGPD — proteção backend por VIEW_EMPLOYEE_PII)
//   3. Vínculo profissional (promoções, transferências, rateio, desligamento)
//   4. Jornada e escala (jornada contratual, turno, regra, vigências, âncora)
//   5. Histórico funcional (linha do tempo cronológica unificada)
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
  Spinner,
} from "../../ui/index.jsx";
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
  formatPositionLocationLine,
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
  computeDynamicEmploymentStatus,
  createSequentialPositions,
} from "../../domain/scheduleEngine.js";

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

function InfoRow({ label, value }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
      <span style={{ fontSize: "var(--erp-text-xs)", color: "var(--erp-ink-muted)", fontWeight: 600 }}>
        {label}
      </span>
      <span style={{ fontSize: "var(--erp-text-sm)", color: "var(--erp-ink)", fontWeight: 600 }}>
        {value || "—"}
      </span>
    </div>
  );
}

export default function EmployeeDetailPage({
  db,
  employee,
  activeReferenceDate,
  availableUnits = [],
  canManageEmployees = false,
  canTransferEmployees = false,
  canManageUnavailability = false,
  canViewPii = false,
  canAdminDelete = false,
  supabaseClient = null,
  onMutateDb,
  onBack,
  onGoToAbsence,
  onNotify = null,
}) {
  const [activeTab, setActiveTab] = useState("overview"); // 'overview' | 'personal' | 'employment' | 'journey' | 'history'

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
  const currentRule = currentAlloc ? rulesById[currentAlloc.scheduleRuleId] : null;
  const mainUnitId = employee.homeUnitId || currentAlloc?.unitId || unitsList[0]?.id || "";
  const mainUnitName = resolveUnitName(mainUnitId, unitsById);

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

  // ---------------------------------------------------------------------------
  // ESTADO — DADOS PESSOAIS & CADASTRAIS (carregados sob demanda com RBAC)
  // ---------------------------------------------------------------------------
  const [piiLoading, setPiiLoading] = useState(false);
  const [piiError, setPiiError] = useState("");
  const [piiSaving, setPiiSaving] = useState(false);
  const [piiFormErrors, setPiiFormErrors] = useState({});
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
        if (data) {
          setPersonalForm({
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
          });
        } else {
          setPersonalForm(EMPTY_PERSONAL);
        }
      })
      .catch((err) => {
        if (active) setPiiError(err?.message || "Não foi possível carregar dados pessoais.");
      })
      .finally(() => {
        if (active) setPiiLoading(false);
      });
    return () => {
      active = false;
    };
  }, [activeTab, canViewPii, supabaseClient, employee.id, mainUnitId]);

  const handleSaveBasicAndPersonal = async (e) => {
    e.preventDefault();
    setPiiError("");
    const nextErrors = {};
    if (String(basicForm.fullName || "").trim().length < 3) {
      nextErrors.fullName = "Informe o nome completo (mínimo 3 caracteres).";
    }
    const piiCheck = validateEmployeePersonalData(personalForm);
    Object.assign(nextErrors, piiCheck.errors);

    if (Object.keys(nextErrors).length > 0) {
      setPiiFormErrors(nextErrors);
      return;
    }
    setPiiFormErrors({});
    setPiiSaving(true);
    try {
      if (supabaseClient && canViewPii) {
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

      onMutateDb({
        permission: "MANAGE_EMPLOYEES",
        module: "COLABORADORES",
        action: "ATUALIZAR_CADASTRO_COLABORADOR",
        entityType: "EMPLOYEE",
        entityId: employee.id,
        unitId: mainUnitId,
        summary: `Atualizados dados cadastrais de ${basicForm.fullName.trim().toUpperCase()} (${employee.registrationCode}).`,
        updater: (draft) => {
          const idx = draft.employees.findIndex((x) => x.id === employee.id);
          if (idx >= 0) {
            draft.employees[idx] = {
              ...draft.employees[idx],
              fullName: basicForm.fullName.trim().toUpperCase(),
              socialName: String(basicForm.socialName || "").trim() || null,
              contractType: basicForm.contractType || "CLT",
              externalRegistrationCode: String(basicForm.externalRegistrationCode || "").trim() || null,
              hireDate: basicForm.hireDate,
              notes: String(basicForm.notes || "").trim(),
            };
          }
        },
      });
    } catch (err) {
      const msg = err?.message || "Erro ao salvar dados pessoais.";
      setPiiError(msg);
      if (onNotify) onNotify(msg, "err");
    } finally {
      setPiiSaving(false);
    }
  };

  // ---------------------------------------------------------------------------
  // ESTADO — VÍNCULO PROFISSIONAL, RATEIO E DESLIGAMENTO
  // ---------------------------------------------------------------------------
  const [movMode, setMovMode] = useState("PROMOTION_TRANSFER"); // 'PROMOTION_TRANSFER' | 'CREATE_NEW_POS'
  const [movTargetUnitId, setMovTargetUnitId] = useState(mainUnitId);
  const [movPositionId, setMovPositionId] = useState("");
  const [movNewSectorId, setMovNewSectorId] = useState(() => currentAlloc?.sectorId || db.sectors?.[0]?.id || "");
  const [movNewRoleId, setMovNewRoleId] = useState(() => currentAlloc?.roleId || db.roles?.[0]?.id || "");
  const [movShiftId, setMovShiftId] = useState(() => currentAlloc?.workShiftId || db.workShifts?.[0]?.id || "");
  const [movRuleId, setMovRuleId] = useState(() => currentAlloc?.scheduleRuleId || db.scheduleRules?.[0]?.id || "");
  const [movStartDate, setMovStartDate] = useState(() => activeReferenceDate || new Date().toISOString().slice(0, 10));
  const [movReason, setMovReason] = useState("");
  const [movErrors, setMovErrors] = useState({});

  const vacantPositionsInTargetUnit = useMemo(() => {
    const occupiedIds = new Set(
      (db.allocations || [])
        .filter((a) => !a.endDate || a.endDate >= movStartDate)
        .map((a) => a.workPositionId)
    );
    return (db.workPositions || []).filter(
      (p) =>
        (!movTargetUnitId || p.unitId === movTargetUnitId) &&
        !occupiedIds.has(p.id) &&
        p.status !== "DEACTIVATED"
    );
  }, [db.allocations, db.workPositions, movTargetUnitId, movStartDate]);

  const handleExecuteProfessionalMovement = (e) => {
    e.preventDefault();
    const check = validateMovement({
      movType: movMode,
      targetUnitId: movTargetUnitId,
      targetPositionId: movPositionId,
      newSectorId: movNewSectorId,
      newRoleId: movNewRoleId,
      shiftId: movShiftId,
      ruleId: movRuleId,
      startDate: movStartDate,
      reason: movReason,
      employee,
      db,
    });
    if (!check.valid) {
      setMovErrors(check.errors);
      return;
    }
    setMovErrors({});

    const prevEndDate = addDaysISO(movStartDate, -1);
    onMutateDb({
      permission: "TRANSFER_EMPLOYEES",
      module: "COLABORADORES",
      action: "MOVIMENTACAO_PROMOCAO_GUIADA",
      entityType: "EMPLOYEE_ALLOCATION",
      entityId: employee.id,
      unitId: movTargetUnitId || mainUnitId,
      summary: `Movimentação profissional de ${employee.fullName} registrada com vigência em ${formatDateBR(movStartDate)}.`,
      updater: (draft) => {
        let targetPos = null;
        if (movMode === "CREATE_NEW_POS") {
          const roleObj = draft.roles.find((r) => r.id === movNewRoleId) || draft.roles[0];
          const existingForRole = draft.workPositions.filter(
            (p) => p.unitId === movTargetUnitId && p.roleId === roleObj.id && !p.isSharedRateio
          );
          const createdArr = createSequentialPositions({
            unitId: movTargetUnitId,
            sectorId: movNewSectorId,
            role: roleObj,
            quantity: 1,
            startNumber: existingForRole.length + 1,
            defaultShiftId: movShiftId,
            defaultRuleId: movRuleId,
            initialStatus: "FILLED",
          });
          targetPos = createdArr[0];
          draft.workPositions.push(targetPos);
        } else {
          targetPos = draft.workPositions.find((p) => p.id === movPositionId);
        }
        if (!targetPos) return;

        draft.allocations.forEach((a) => {
          if (a.employeeId === employee.id && (!a.endDate || a.endDate >= movStartDate)) {
            a.endDate = prevEndDate;
            if (a.workPositionId !== targetPos.id) {
              const oldPos = draft.workPositions.find((p) => p.id === a.workPositionId);
              if (oldPos) oldPos.status = "OPEN_AUTHORIZED";
            }
          }
        });

        draft.allocations.push({
          id: `ALLOC_${employee.id}_${Date.now()}`,
          employeeId: employee.id,
          workPositionId: targetPos.id,
          unitId: targetPos.unitId,
          sectorId: targetPos.sectorId,
          roleId: targetPos.roleId,
          workShiftId: movShiftId || targetPos.defaultShiftId,
          scheduleRuleId: movRuleId || targetPos.defaultRuleId,
          startDate: movStartDate,
          endDate: null,
          transferReason: movReason.trim(),
        });
        targetPos.status = "FILLED";

        const empTarget = draft.employees.find((x) => x.id === employee.id);
        if (empTarget && !empTarget.isSharedRateio) {
          empTarget.homeUnitId = targetPos.unitId;
          empTarget.authorizedUnitIds = [targetPos.unitId];
          empTarget.companyId = unitsById[targetPos.unitId]?.companyId || empTarget.companyId;
        }

        if (!draft.ruleAssignments) draft.ruleAssignments = [];
        draft.ruleAssignments.forEach((ra) => {
          if (ra.employeeId === employee.id && (!ra.effectiveTo || ra.effectiveTo >= movStartDate)) {
            ra.effectiveTo = prevEndDate;
          }
        });
        draft.ruleAssignments.push({
          id: `RA_${employee.id}_${Date.now()}`,
          employeeId: employee.id,
          ruleId: movRuleId || targetPos.defaultRuleId,
          effectiveFrom: movStartDate,
          effectiveTo: null,
          reason: movReason.trim(),
        });
      },
    });
    setMovReason("");
    setActiveTab("history");
  };

  // Rateio multiunidade
  const [rateioForm, setRateioForm] = useState(() => ({
    isSharedRateio: Boolean(employee.isSharedRateio),
    homeUnitId: mainUnitId,
    authorizedUnitIds: employee.authorizedUnitIds?.length ? employee.authorizedUnitIds : [mainUnitId].filter(Boolean),
    rateioScheduleByDow: employee.rateioScheduleByDow || null,
  }));

  const handleSaveRateio = (e) => {
    e.preventDefault();
    if (rateioForm.isSharedRateio && (!rateioForm.authorizedUnitIds || rateioForm.authorizedUnitIds.length === 0)) {
      if (onNotify) onNotify("Selecione ao menos uma unidade autorizada para o rateio.", "err");
      return;
    }
    onMutateDb({
      permission: "MANAGE_EMPLOYEES",
      module: "COLABORADORES",
      action: "ATUALIZAR_RATEIO_COLABORADOR",
      entityType: "EMPLOYEE",
      entityId: employee.id,
      unitId: rateioForm.homeUnitId || mainUnitId,
      summary: `Atualizada configuração de rateio multiunidade de ${employee.fullName}.`,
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
              : "Rateio multiunidade encerrado (lotação em unidade única)",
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
  };

  // Desligamento / Retorno (preserva colaborador e escalas históricas)
  const [terminateOpen, setTerminateOpen] = useState(false);
  const [termDate, setTermDate] = useState(() => activeReferenceDate || new Date().toISOString().slice(0, 10));
  const [noticeEndDate, setNoticeEndDate] = useState("");
  const [termReason, setTermReason] = useState("");

  const handleConfirmTermination = () => {
    if (!termDate) return;
    onMutateDb({
      permission: "MANAGE_EMPLOYEES",
      module: "COLABORADORES",
      action: "DESLIGAR_COLABORADOR",
      entityType: "EMPLOYEE",
      entityId: employee.id,
      unitId: mainUnitId,
      summary: `Desligamento registrado para ${employee.fullName} (${employee.registrationCode}) em ${formatDateBR(termDate)}.`,
      updater: (draft) => {
        const idx = draft.employees.findIndex((x) => x.id === employee.id);
        if (idx >= 0) {
          const updated = {
            ...draft.employees[idx],
            terminationDate: termDate,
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
        // Encerra alocação ativa na data do desligamento e libera o posto para nova contratação
        (draft.allocations || []).forEach((a) => {
          if (a.employeeId === employee.id && (!a.endDate || a.endDate > termDate)) {
            a.endDate = termDate;
            const pos = (draft.workPositions || []).find((p) => p.id === a.workPositionId);
            if (pos && pos.status === "FILLED") {
              pos.status = "OPEN_AUTHORIZED";
            }
          }
        });
      },
    });
    setTerminateOpen(false);
  };

  // ---------------------------------------------------------------------------
  // ESTADO — JORNADA E ESCALA (alteração no mesmo posto + data-âncora)
  // ---------------------------------------------------------------------------
  const [journeyShiftId, setJourneyShiftId] = useState(() => currentAlloc?.workShiftId || db.workShifts?.[0]?.id || "");
  const [journeyRuleId, setJourneyRuleId] = useState(() => currentAlloc?.scheduleRuleId || db.scheduleRules?.[0]?.id || "");
  const [journeyStartDate, setJourneyStartDate] = useState(() => activeReferenceDate || new Date().toISOString().slice(0, 10));
  const [journeyReason, setJourneyReason] = useState("");
  const [anchorRestInput, setAnchorRestInput] = useState(() => employee.anchorLastRestDate || "");

  const handleSaveJourneyChange = (e) => {
    e.preventDefault();
    if (!currentAlloc) {
      if (onNotify) onNotify("O colaborador não possui alocação vigente para alterar jornada.", "err");
      return;
    }
    if (!journeyStartDate || !journeyReason.trim()) {
      if (onNotify) onNotify("Informe a data de vigência e o motivo da alteração de jornada/regra.", "err");
      return;
    }
    const prevEndDate = addDaysISO(journeyStartDate, -1);
    onMutateDb({
      permission: "TRANSFER_EMPLOYEES",
      module: "COLABORADORES",
      action: "ALTERAR_JORNADA_ESCALA_COLABORADOR",
      entityType: "EMPLOYEE_ALLOCATION",
      entityId: employee.id,
      unitId: currentAlloc.unitId || mainUnitId,
      summary: `Atualizada jornada/regra de ${employee.fullName} a partir de ${formatDateBR(journeyStartDate)}.`,
      updater: (draft) => {
        draft.allocations.forEach((a) => {
          if (a.employeeId === employee.id && (!a.endDate || a.endDate >= journeyStartDate)) {
            a.endDate = prevEndDate;
          }
        });
        draft.allocations.push({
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
        });
        if (!draft.ruleAssignments) draft.ruleAssignments = [];
        draft.ruleAssignments.forEach((ra) => {
          if (ra.employeeId === employee.id && (!ra.effectiveTo || ra.effectiveTo >= journeyStartDate)) {
            ra.effectiveTo = prevEndDate;
          }
        });
        draft.ruleAssignments.push({
          id: `RA_${employee.id}_${Date.now()}`,
          employeeId: employee.id,
          ruleId: journeyRuleId,
          effectiveFrom: journeyStartDate,
          effectiveTo: null,
          reason: journeyReason.trim(),
        });
      },
    });
    setJourneyReason("");
    setActiveTab("history");
  };

  const handleSaveAnchorDate = (e) => {
    e.preventDefault();
    onMutateDb({
      permission: "MANAGE_EMPLOYEES",
      module: "COLABORADORES",
      action: "ATUALIZAR_ANCORA_CICLO_COLABORADOR",
      entityType: "EMPLOYEE",
      entityId: employee.id,
      unitId: mainUnitId,
      summary: `Atualizada data-âncora da última folga de ${employee.fullName}.`,
      updater: (draft) => {
        const idx = draft.employees.findIndex((x) => x.id === employee.id);
        if (idx >= 0) {
          draft.employees[idx].anchorLastRestDate = anchorRestInput || null;
        }
      },
    });
  };

  // ---------------------------------------------------------------------------
  // HISTÓRICO FUNCIONAL E EXCLUSÃO SEGURA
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
      permission: "MANAGE_EMPLOYEES",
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
    try {
      if (supabaseClient) {
        await ErpRepository.deleteEmployeePersonalData(supabaseClient, {
          employeeId: employee.id,
          unitId: mainUnitId,
        });
      }
      onMutateDb({
        permission: "MANAGE_EMPLOYEES",
        module: "COLABORADORES",
        action: "EXCLUIR_COLABORADOR",
        entityType: "EMPLOYEE",
        entityId: employee.id,
        unitId: mainUnitId,
        summary: `Exclusão administrativa do colaborador ${employee.fullName} (${employee.registrationCode}). Matrícula preservada sem reutilização.`,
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

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      {/* CABEÇALHO CORPORATIVO DA FICHA INDIVIDUAL */}
      <PageHeader
        title={employee.fullName}
        subtitle={`${employee.socialName ? `Nome social: ${employee.socialName} · ` : ""}Matrícula ${employee.registrationCode}${employee.externalRegistrationCode ? ` · Matrícula externa ${employee.externalRegistrationCode}` : ""} · Unidade principal: ${mainUnitName}`}
        meta={<Badge tone={statusMeta.tone} dot>{statusMeta.label}</Badge>}
        actions={
          <>
            <Button variant="secondary" icon="chevronLeft" onClick={onBack}>
              Voltar para colaboradores
            </Button>
            {canManageUnavailability && onGoToAbsence && (
              <Button variant="secondary" icon="calendarClock" onClick={() => onGoToAbsence(employee.id)}>
                Registrar afastamento
              </Button>
            )}
            {canManageEmployees && !employee.terminationDate && (
              <Button variant="secondary" onClick={() => setTerminateOpen(true)}>
                Desligar
              </Button>
            )}
            {canAdminDelete && (
              <Button variant="danger-outline" icon="trash" onClick={() => setEmpDeleteOpen(true)}>
                Excluir
              </Button>
            )}
          </>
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

      {/* 1. VISÃO GERAL */}
      {activeTab === "overview" && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))", gap: 16 }}>
          <section className="erp-surface">
            <div className="erp-surface-body" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <h2 style={{ margin: 0, fontSize: "var(--erp-text-md)", fontWeight: 700 }}>
                Resumo cadastral e contratual
              </h2>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
                <InfoRow label="Matrícula interna" value={employee.registrationCode} />
                <InfoRow label="Matrícula externa" value={employee.externalRegistrationCode || "Não informada"} />
                <InfoRow label="Data de admissão" value={formatDateBR(employee.hireDate)} />
                <InfoRow label="Tipo de contrato" value={resolveContractTypeLabel(employee.contractType)} />
                <InfoRow label="Situação funcional" value={statusMeta.label} />
                <InfoRow
                  label="Desligamento"
                  value={employee.terminationDate ? formatDateBR(employee.terminationDate) : "Vínculo ativo"}
                />
              </div>
              {employee.notes && <InfoRow label="Observações administrativas" value={employee.notes} />}
            </div>
          </section>

          <section className="erp-surface">
            <div className="erp-surface-body" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <h2 style={{ margin: 0, fontSize: "var(--erp-text-md)", fontWeight: 700 }}>
                Alocação organizacional e jornada vigente
              </h2>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
                <InfoRow
                  label="Empresa"
                  value={resolveCompanyName(employee.companyId || unitsById[mainUnitId]?.companyId, companiesById)}
                />
                <InfoRow label="Unidade principal" value={mainUnitName} />
                <InfoRow
                  label="Setor atual"
                  value={currentAlloc ? resolveSectorName(currentAlloc.sectorId, sectorsById) : "Sem alocação ativa"}
                />
                <InfoRow
                  label="Cargo"
                  value={
                    currentAlloc
                      ? resolveRoleName(currentAlloc.roleId || currentPos?.roleId, rolesById)
                      : "—"
                  }
                />
                <InfoRow
                  label="Posto ocupado"
                  value={currentPos ? formatPositionDisplay(currentPos, rolesById) : "Sem posto ativo"}
                />
                <InfoRow
                  label="Jornada e regra"
                  value={
                    currentShift
                      ? `${currentShift.name} (${currentShift.entryTime}–${currentShift.effectiveExitTime}) · ${currentRule?.code || "—"}`
                      : "—"
                  }
                />
              </div>
              {employee.isSharedRateio && (
                <Alert tone="info" title="Colaborador em regime de rateio multiunidade">
                  Unidades autorizadas: {formatRateioUnitsDisplay(employee.authorizedUnitIds, unitsById)}
                </Alert>
              )}
            </div>
          </section>
        </div>
      )}

      {/* 2. DADOS PESSOAIS */}
      {activeTab === "personal" && (
        <section className="erp-surface">
          <div className="erp-surface-body" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            {!canViewPii ? (
              <Alert tone="warning" title="Acesso restrito a dados pessoais (LGPD)">
                Seu perfil não possui a permissão de consulta a dados pessoais sensíveis (CPF, RG,
                data de nascimento, contato e endereço). Apenas dados operacionais estão disponíveis.
              </Alert>
            ) : piiLoading ? (
              <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "20px 0" }}>
                <Spinner size={16} />
                <span style={{ fontSize: "var(--erp-text-sm)", color: "var(--erp-ink-muted)" }}>
                  Carregando dados protegidos...
                </span>
              </div>
            ) : (
              <form onSubmit={handleSaveBasicAndPersonal} style={{ display: "flex", flexDirection: "column", gap: 18 }}>
                {piiError && (
                  <Alert tone="danger" title="Erro nos dados pessoais">
                    {piiError}
                  </Alert>
                )}

                <div>
                  <h3 style={{ margin: "0 0 10px", fontSize: "var(--erp-text-md)", fontWeight: 700 }}>
                    Identificação e contrato
                  </h3>
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))",
                      gap: 12,
                    }}
                  >
                    <Field label="Matrícula interna" hint="Permanente e não editável">
                      {() => <TextInput value={employee.registrationCode} disabled />}
                    </Field>
                    <Field label="Nome completo" required error={piiFormErrors.fullName}>
                      {(id) => (
                        <TextInput
                          id={id}
                          value={basicForm.fullName}
                          disabled={!canManageEmployees}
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
                          disabled={!canManageEmployees}
                          onChange={(e) => setBasicForm({ ...basicForm, socialName: e.target.value })}
                        />
                      )}
                    </Field>
                    <Field label="CPF" error={piiFormErrors.cpf}>
                      {(id) => (
                        <TextInput
                          id={id}
                          value={personalForm.cpf}
                          disabled={!canManageEmployees}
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
                          disabled={!canManageEmployees}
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
                          disabled={!canManageEmployees}
                          onChange={(e) => setPersonalForm({ ...personalForm, birthDate: e.target.value })}
                          invalid={Boolean(piiFormErrors.birthDate)}
                        />
                      )}
                    </Field>
                    <Field label="Tipo de contrato">
                      {(id) => (
                        <Select
                          id={id}
                          value={basicForm.contractType}
                          disabled={!canManageEmployees}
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
                    <Field label="Matrícula externa">
                      {(id) => (
                        <TextInput
                          id={id}
                          value={basicForm.externalRegistrationCode}
                          disabled={!canManageEmployees}
                          onChange={(e) =>
                            setBasicForm({ ...basicForm, externalRegistrationCode: e.target.value })
                          }
                        />
                      )}
                    </Field>
                    <Field label="Data de admissão">
                      {(id) => (
                        <TextInput
                          id={id}
                          type="date"
                          value={basicForm.hireDate}
                          disabled={!canManageEmployees}
                          onChange={(e) => setBasicForm({ ...basicForm, hireDate: e.target.value })}
                        />
                      )}
                    </Field>
                  </div>
                </div>

                <div>
                  <h3 style={{ margin: "0 0 10px", fontSize: "var(--erp-text-md)", fontWeight: 700 }}>
                    Contato e emergência
                  </h3>
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))",
                      gap: 12,
                    }}
                  >
                    <Field label="Telefone">
                      {(id) => (
                        <TextInput
                          id={id}
                          value={personalForm.phone}
                          disabled={!canManageEmployees}
                          onChange={(e) =>
                            setPersonalForm({ ...personalForm, phone: formatPhone(e.target.value) })
                          }
                        />
                      )}
                    </Field>
                    <Field label="E-mail pessoal" error={piiFormErrors.personalEmail}>
                      {(id) => (
                        <TextInput
                          id={id}
                          type="email"
                          value={personalForm.personalEmail}
                          disabled={!canManageEmployees}
                          onChange={(e) =>
                            setPersonalForm({ ...personalForm, personalEmail: e.target.value })
                          }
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
                          disabled={!canManageEmployees}
                          onChange={(e) =>
                            setPersonalForm({ ...personalForm, corporateEmail: e.target.value })
                          }
                          invalid={Boolean(piiFormErrors.corporateEmail)}
                        />
                      )}
                    </Field>
                    <Field label="Contato de emergência (nome)">
                      {(id) => (
                        <TextInput
                          id={id}
                          value={personalForm.emergencyContact.name}
                          disabled={!canManageEmployees}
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
                          disabled={!canManageEmployees}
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
                          disabled={!canManageEmployees}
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
                </div>

                <div>
                  <h3 style={{ margin: "0 0 10px", fontSize: "var(--erp-text-md)", fontWeight: 700 }}>
                    Endereço
                  </h3>
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))",
                      gap: 12,
                    }}
                  >
                    <Field label="CEP" error={piiFormErrors.zipCode}>
                      {(id) => (
                        <TextInput
                          id={id}
                          value={personalForm.address.zipCode}
                          disabled={!canManageEmployees}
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
                    <Field label="Logradouro">
                      {(id) => (
                        <TextInput
                          id={id}
                          value={personalForm.address.street}
                          disabled={!canManageEmployees}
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
                          disabled={!canManageEmployees}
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
                          disabled={!canManageEmployees}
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
                          disabled={!canManageEmployees}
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
                          disabled={!canManageEmployees}
                          onChange={(e) =>
                            setPersonalForm({
                              ...personalForm,
                              address: { ...personalForm.address, city: e.target.value },
                            })
                          }
                        />
                      )}
                    </Field>
                    <Field label="Estado">
                      {(id) => (
                        <Select
                          id={id}
                          value={personalForm.address.state}
                          disabled={!canManageEmployees}
                          onChange={(e) =>
                            setPersonalForm({
                              ...personalForm,
                              address: { ...personalForm.address, state: e.target.value },
                            })
                          }
                        >
                          <option value="">Selecione...</option>
                          {BR_STATES.map((uf) => (
                            <option key={uf} value={uf}>
                              {uf}
                            </option>
                          ))}
                        </Select>
                      )}
                    </Field>
                  </div>
                </div>

                <Field label="Observações administrativas">
                  {(id) => (
                    <textarea
                      id={id}
                      rows={2}
                      className="erp-textarea"
                      disabled={!canManageEmployees}
                      value={basicForm.notes}
                      onChange={(e) => setBasicForm({ ...basicForm, notes: e.target.value })}
                    />
                  )}
                </Field>

                {canManageEmployees && (
                  <div style={{ display: "flex", justifyContent: "flex-end" }}>
                    <Button type="submit" variant="primary" icon="check" loading={piiSaving}>
                      Salvar alterações cadastrais
                    </Button>
                  </div>
                )}
              </form>
            )}
          </div>
        </section>
      )}

      {/* 3. VÍNCULO PROFISSIONAL */}
      {activeTab === "employment" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <section className="erp-surface">
            <div className="erp-surface-body" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                <div>
                  <h2 style={{ margin: 0, fontSize: "var(--erp-text-md)", fontWeight: 700 }}>
                    Alocação vigente
                  </h2>
                  {currentPos ? (
                    <div style={{ marginTop: 4 }}>
                      <div style={{ fontSize: "var(--erp-text-sm)", fontWeight: 700, color: "var(--erp-ink)" }}>
                        {formatPositionDisplay(currentPos, rolesById)}
                      </div>
                      <div style={{ fontSize: "var(--erp-text-xs)", color: "var(--erp-ink-muted)" }}>
                        {formatPositionLocationLine(currentPos, unitsById, sectorsById)} · Desde{" "}
                        {formatDateBR(currentAlloc?.startDate)}
                      </div>
                    </div>
                  ) : (
                    <div style={{ fontSize: "var(--erp-text-sm)", color: "var(--erp-ink-muted)", marginTop: 4 }}>
                      Sem posto ativo no momento.
                    </div>
                  )}
                </div>
              </div>

              {canTransferEmployees && (
                <form
                  onSubmit={handleExecuteProfessionalMovement}
                  style={{
                    borderTop: "1px solid var(--erp-border)",
                    paddingTop: 14,
                    display: "flex",
                    flexDirection: "column",
                    gap: 12,
                  }}
                >
                  <h3 style={{ margin: 0, fontSize: "var(--erp-text-sm)", fontWeight: 700 }}>
                    Registrar transferência, promoção ou mudança de posto
                  </h3>

                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
                      gap: 12,
                    }}
                  >
                    <Field label="Modalidade da movimentação">
                      {(id) => (
                        <Select id={id} value={movMode} onChange={(e) => setMovMode(e.target.value)}>
                          <option value="PROMOTION_TRANSFER">
                            Promover ou transferir para posto vago existente
                          </option>
                          <option value="CREATE_NEW_POS">
                            Promover ou transferir criando novo posto autorizado
                          </option>
                        </Select>
                      )}
                    </Field>

                    <Field label="Unidade de destino" error={movErrors.targetUnitId}>
                      {(id) => (
                        <Select
                          id={id}
                          value={movTargetUnitId}
                          onChange={(e) => {
                            setMovTargetUnitId(e.target.value);
                            setMovPositionId("");
                          }}
                          invalid={Boolean(movErrors.targetUnitId)}
                        >
                          {unitsList.map((u) => (
                            <option key={u.id} value={u.id}>
                              {u.name}
                            </option>
                          ))}
                        </Select>
                      )}
                    </Field>

                    {movMode === "PROMOTION_TRANSFER" ? (
                      <Field
                        label={`Posto vago de destino (${vacantPositionsInTargetUnit.length})`}
                        error={movErrors.targetPositionId}
                      >
                        {(id) => (
                          <Select
                            id={id}
                            value={movPositionId}
                            onChange={(e) => {
                              const pId = e.target.value;
                              setMovPositionId(pId);
                              const p = positionsById[pId];
                              if (p?.defaultShiftId) setMovShiftId(p.defaultShiftId);
                              if (p?.defaultRuleId) setMovRuleId(p.defaultRuleId);
                            }}
                            invalid={Boolean(movErrors.targetPositionId)}
                          >
                            <option value="">Selecione o posto...</option>
                            {vacantPositionsInTargetUnit.map((p) => (
                              <option key={p.id} value={p.id}>
                                {formatPositionDisplay(p, rolesById)} — {resolveSectorName(p.sectorId, sectorsById)}
                              </option>
                            ))}
                          </Select>
                        )}
                      </Field>
                    ) : (
                      <>
                        <Field label="Setor de destino" error={movErrors.newSectorId}>
                          {(id) => (
                            <Select
                              id={id}
                              value={movNewSectorId}
                              onChange={(e) => setMovNewSectorId(e.target.value)}
                              invalid={Boolean(movErrors.newSectorId)}
                            >
                              {(db.sectors || []).map((s) => (
                                <option key={s.id} value={s.id}>
                                  {s.name}
                                </option>
                              ))}
                            </Select>
                          )}
                        </Field>
                        <Field label="Cargo / função de destino" error={movErrors.newRoleId}>
                          {(id) => (
                            <Select
                              id={id}
                              value={movNewRoleId}
                              onChange={(e) => setMovNewRoleId(e.target.value)}
                              invalid={Boolean(movErrors.newRoleId)}
                            >
                              {(db.roles || []).map((r) => (
                                <option key={r.id} value={r.id}>
                                  {r.name}
                                </option>
                              ))}
                            </Select>
                          )}
                        </Field>
                      </>
                    )}

                    <Field label="Jornada contratual" error={movErrors.shiftId}>
                      {(id) => (
                        <Select id={id} value={movShiftId} onChange={(e) => setMovShiftId(e.target.value)}>
                          {(db.workShifts || []).map((sh) => (
                            <option key={sh.id} value={sh.id}>
                              {sh.name} ({sh.entryTime}–{sh.effectiveExitTime})
                            </option>
                          ))}
                        </Select>
                      )}
                    </Field>

                    <Field label="Regra de escala" error={movErrors.ruleId}>
                      {(id) => (
                        <Select id={id} value={movRuleId} onChange={(e) => setMovRuleId(e.target.value)}>
                          {(db.scheduleRules || []).map((rl) => (
                            <option key={rl.id} value={rl.id}>
                              {rl.code} — {rl.name}
                            </option>
                          ))}
                        </Select>
                      )}
                    </Field>

                    <Field label="Início da vigência" required error={movErrors.startDate}>
                      {(id) => (
                        <TextInput
                          id={id}
                          type="date"
                          value={movStartDate}
                          onChange={(e) => setMovStartDate(e.target.value)}
                          invalid={Boolean(movErrors.startDate)}
                        />
                      )}
                    </Field>

                    <Field label="Motivo / justificativa" required error={movErrors.reason}>
                      {(id) => (
                        <TextInput
                          id={id}
                          value={movReason}
                          onChange={(e) => setMovReason(e.target.value)}
                          placeholder="Ex.: Promoção para liderança de setor"
                          invalid={Boolean(movErrors.reason)}
                        />
                      )}
                    </Field>
                  </div>

                  <div style={{ display: "flex", justifyContent: "flex-end" }}>
                    <Button type="submit" variant="primary" icon="swap">
                      Confirmar movimentação preservando histórico
                    </Button>
                  </div>
                </form>
              )}
            </div>
          </section>

          {/* Rateio multiunidade */}
          <section className="erp-surface">
            <div className="erp-surface-body" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <h2 style={{ margin: 0, fontSize: "var(--erp-text-md)", fontWeight: 700 }}>
                Rateio multiunidade
              </h2>
              <p style={{ margin: 0, fontSize: "var(--erp-text-xs)", color: "var(--erp-ink-muted)" }}>
                Define as unidades em que o colaborador compartilhado consta na operação. A distribuição semanal abaixo é informativa e não bloqueia a escala mensal.
              </p>

              <form onSubmit={handleSaveRateio} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <div style={{ display: "flex", gap: 18, alignItems: "flex-end", flexWrap: "wrap" }}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: "var(--erp-text-sm)", fontWeight: 600 }}>
                    <input
                      type="checkbox"
                      disabled={!canManageEmployees}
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
                        disabled={!canManageEmployees}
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
                              disabled={!canManageEmployees}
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
                                    disabled={!canManageEmployees}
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
                                    disabled={!canManageEmployees}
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

                {canManageEmployees && (
                  <div style={{ display: "flex", justifyContent: "flex-end" }}>
                    <Button type="submit" variant="primary" icon="check">
                      Salvar configuração de rateio
                    </Button>
                  </div>
                )}
              </form>
            </div>
          </section>
        </div>
      )}

      {/* 4. JORNADA E ESCALA */}
      {activeTab === "journey" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <section className="erp-surface">
            <div className="erp-surface-body" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <h2 style={{ margin: 0, fontSize: "var(--erp-text-md)", fontWeight: 700 }}>
                Jornada contratual, turno e regra de escala
              </h2>

              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 12 }}>
                <InfoRow
                  label="Jornada vigente"
                  value={
                    currentShift
                      ? `${currentShift.name} (${currentShift.entryTime}–${currentShift.effectiveExitTime})`
                      : "Não definida"
                  }
                />
                <InfoRow label="Turno" value={currentShift?.shiftPeriod || "—"} />
                <InfoRow
                  label="Regra de escala vigente"
                  value={currentRule ? `${currentRule.code} — ${currentRule.name}` : "Não definida"}
                />
                <InfoRow label="Vigência atual desde" value={formatDateBR(currentAlloc?.startDate)} />
              </div>

              {canTransferEmployees && (
                <form
                  onSubmit={handleSaveJourneyChange}
                  style={{
                    borderTop: "1px solid var(--erp-border)",
                    paddingTop: 14,
                    display: "flex",
                    flexDirection: "column",
                    gap: 12,
                  }}
                >
                  <h3 style={{ margin: 0, fontSize: "var(--erp-text-sm)", fontWeight: 700 }}>
                    Alterar jornada ou regra de escala mantendo o posto atual
                  </h3>
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))",
                      gap: 12,
                    }}
                  >
                    <Field label="Nova jornada contratual">
                      {(id) => (
                        <Select
                          id={id}
                          value={journeyShiftId}
                          onChange={(e) => setJourneyShiftId(e.target.value)}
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
                          onChange={(e) => setJourneyRuleId(e.target.value)}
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
                          onChange={(e) => setJourneyStartDate(e.target.value)}
                        />
                      )}
                    </Field>
                    <Field label="Motivo da alteração" required>
                      {(id) => (
                        <TextInput
                          id={id}
                          value={journeyReason}
                          onChange={(e) => setJourneyReason(e.target.value)}
                          placeholder="Ex.: Mudança de turno operacional"
                        />
                      )}
                    </Field>
                  </div>
                  <div style={{ display: "flex", justifyContent: "flex-end" }}>
                    <Button type="submit" variant="primary" icon="clock">
                      Aplicar alteração com vigência
                    </Button>
                  </div>
                </form>
              )}
            </div>
          </section>

          <section className="erp-surface">
            <div className="erp-surface-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <h2 style={{ margin: 0, fontSize: "var(--erp-text-md)", fontWeight: 700 }}>
                Data-âncora de continuidade de ciclo
              </h2>
              <form
                onSubmit={handleSaveAnchorDate}
                style={{ display: "flex", alignItems: "flex-end", gap: 12, flexWrap: "wrap" }}
              >
                <Field
                  label="Data-âncora da última folga"
                  hint="Utilizada como referência inicial para regras rotativas (ex.: 5x1)."
                  style={{ minWidth: 260 }}
                >
                  {(id) => (
                    <TextInput
                      id={id}
                      type="date"
                      disabled={!canManageEmployees}
                      value={anchorRestInput}
                      onChange={(e) => setAnchorRestInput(e.target.value)}
                    />
                  )}
                </Field>
                {canManageEmployees && (
                  <Button type="submit" variant="secondary" icon="check">
                    Atualizar data-âncora
                  </Button>
                )}
              </form>
            </div>
          </section>
        </div>
      )}

      {/* 5. HISTÓRICO FUNCIONAL */}
      {activeTab === "history" && (
        <section className="erp-surface">
          <div className="erp-surface-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <h2 style={{ margin: 0, fontSize: "var(--erp-text-md)", fontWeight: 700 }}>
              Histórico funcional cronológico
            </h2>

            {timeline.length === 0 ? (
              <div style={{ fontSize: "var(--erp-text-sm)", color: "var(--erp-ink-muted)" }}>
                Nenhuma movimentação registrada até o momento.
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                {timeline.map((item) => (
                  <div
                    key={item.id}
                    style={{
                      border: "1px solid var(--erp-border)",
                      borderLeft: item.isActive
                        ? "3px solid var(--erp-brand-blue)"
                        : "3px solid var(--erp-border-strong)",
                      borderRadius: "var(--erp-radius-md)",
                      padding: "12px 14px",
                      background: item.isActive ? "var(--erp-surface)" : "var(--erp-surface-subtle)",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "flex-start",
                      gap: 12,
                    }}
                  >
                    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <Badge tone={item.isActive ? "brand" : "neutral"}>{item.category}</Badge>
                        <span style={{ fontSize: "var(--erp-text-xs)", fontWeight: 600, color: "var(--erp-ink-muted)" }}>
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
                        <div style={{ fontSize: "var(--erp-text-xs)", color: "var(--erp-ink-muted)" }}>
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
                        Remover registro
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>
      )}

      {/* DIÁLOGO DE DESLIGAMENTO (PRESERVA HISTÓRICO E ESCALAS) */}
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
          <Field label="Fim do aviso prévio (opcional)">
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

      {/* CONFIRMAÇÃO DE EXCLUSÃO SEGURA DE ALOCAÇÃO */}
      <ConfirmDialog
        open={Boolean(allocToDelete)}
        onClose={() => setAllocToDelete(null)}
        onConfirm={handleConfirmDeleteAllocation}
        title="Remover registro de alocação"
        description="A remoção é bloqueada caso seja a única alocação do colaborador ou envolva competência já publicada."
        confirmLabel="Remover"
        danger
      />

      {/* CONFIRMAÇÃO DE EXCLUSÃO ADMINISTRATIVA DO COLABORADOR */}
      <ConfirmDialog
        open={empDeleteOpen}
        onClose={() => setEmpDeleteOpen(false)}
        onConfirm={handleConfirmDeleteEmployee}
        title={`Excluir colaborador — ${employee.fullName}`}
        description={`A exclusão administrativa remove o registro de ${employee.fullName} e libera vagas abertas, mas mantém a matrícula ${employee.registrationCode} bloqueada para evitar reutilização.`}
        confirmLabel="Confirmar exclusão administrativa"
        requirePhrase={employee.registrationCode}
        danger
      />
    </div>
  );
}
