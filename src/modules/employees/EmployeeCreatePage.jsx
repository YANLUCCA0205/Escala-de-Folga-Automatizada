// =============================================================================
// PÁGINA DEDICADA — CADASTRO PROGRESSIVO DE COLABORADOR (5 ETAPAS)
// Etapas: 1. Identificação · 2. Dados contratuais · 3. Alocação e jornada ·
// 4. Dados complementares (opcionais) · 5. Revisão e confirmação transacional.
// =============================================================================

import { useState, useMemo, useRef } from "react";
import {
  PageHeader,
  Button,
  Field,
  TextInput,
  Select,
  Alert,
  Badge,
  Accordion,
  ConfirmDialog,
  Icon,
} from "../../ui/index.jsx";
import { positionCanAccept, inheritedCellsForMonth } from "../../domain/positionContinuity.js";
import { ErpRepository } from "../../services/erpRepository.js";
import {
  BR_STATES,
  CONTRACT_TYPES,
  EMPLOYMENT_STATUS_META,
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
  validateEmployeeCreation,
  validateEmployeePersonalData,
} from "../../domain/employeeDomain.js";
import {
  calculateShiftMetrics,
  createSequentialPositions,
  DIAS_SEMANA_CURTO,
  normalizeScheduleRule,
} from "../../domain/scheduleEngine.js";

const STEPS = [
  { id: "identificacao", short: "Identificação", label: "1. Identificação" },
  { id: "contratual", short: "Dados contratuais", label: "2. Dados contratuais" },
  { id: "alocacao", short: "Alocação e jornada", label: "3. Alocação e jornada" },
  { id: "complementares", short: "Complementares", label: "4. Dados complementares" },
  { id: "revisao", short: "Revisão", label: "5. Revisão" },
];

const ERROR_STEP_MAP = {
  fullName: 0,
  socialName: 0,
  cpf: 0,
  rg: 0,
  birthDate: 0,
  hireDate: 1,
  contractType: 1,
  externalRegistrationCode: 1,
  initialStatus: 1,
  companyId: 2,
  unitId: 2,
  sectorId: 2,
  roleId: 2,
  workPositionId: 2,
  workShiftId: 2,
  scheduleRuleId: 2,
  effectiveStartDate: 2,
  anchorLastRestDate: 2,
  phone: 3,
  personalEmail: 3,
  corporateEmail: 3,
  zipCode: 3,
};

function ReviewItem({ label, value }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
      <span style={{ fontSize: 11, color: "var(--erp-ink-muted)", fontWeight: 600 }}>
        {label}
      </span>
      <span
        style={{
          fontSize: "var(--erp-text-sm)",
          color: "var(--erp-ink)",
          fontWeight: 600,
          wordBreak: "break-word",
        }}
      >
        {value || "—"}
      </span>
    </div>
  );
}

function ReviewSection({ title, stepIndex, onEdit, children }) {
  return (
    <div
      style={{
        border: "1px solid var(--erp-border)",
        borderRadius: "var(--erp-radius-md)",
        background: "var(--erp-surface)",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          padding: "10px 14px",
          background: "var(--erp-surface-subtle)",
          borderBottom: "1px solid var(--erp-border)",
        }}
      >
        <strong style={{ fontSize: "var(--erp-text-sm)", color: "var(--erp-ink)" }}>
          {title}
        </strong>
        <Button type="button" variant="ghost" size="sm" icon="edit" onClick={() => onEdit(stepIndex)}>
          Alterar
        </Button>
      </div>
      <div
        style={{
          padding: 14,
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
          gap: 12,
        }}
      >
        {children}
      </div>
    </div>
  );
}

export default function EmployeeCreatePage({
  db,
  selectedUnitId,
  availableUnits = [],
  canEditPii = true,
  canCreatePositions = true,
  canManageContract = true,
  canEditSchedule = false,
  supabaseClient = null,
  onMutateDb,
  onCancel,
  onCreated,
  onNotify = null,
}) {
  const [todayIso] = useState(() => new Date().toISOString().slice(0, 10));

  const unitsList = useMemo(
    () => (availableUnits.length > 0 ? availableUnits : (db.units || []).filter((u) => u.active !== false)),
    [availableUnits, db.units]
  );

  const initialUnitId = useMemo(() => {
    if (selectedUnitId && unitsList.some((u) => u.id === selectedUnitId)) return selectedUnitId;
    return unitsList[0]?.id || "";
  }, [selectedUnitId, unitsList]);

  const initialUnitObj = unitsList.find((u) => u.id === initialUnitId);

  const unitsById = useMemo(
    () => Object.fromEntries((db.units || []).map((u) => [u.id, u])),
    [db.units]
  );
  const companiesById = useMemo(
    () => Object.fromEntries((db.companies || []).map((c) => [c.id, c])),
    [db.companies]
  );
  const sectorsById = useMemo(
    () => Object.fromEntries((db.sectors || []).map((s) => [s.id, s])),
    [db.sectors]
  );
  const rolesById = useMemo(
    () => Object.fromEntries((db.roles || []).map((r) => [r.id, r])),
    [db.roles]
  );
  const shiftsById = useMemo(
    () => Object.fromEntries((db.workShifts || []).map((s) => [s.id, s])),
    [db.workShifts]
  );
  const rulesById = useMemo(
    () => Object.fromEntries((db.scheduleRules || []).map((r) => [r.id, r])),
    [db.scheduleRules]
  );

  const [step, setStep] = useState(0);
  const [maxVisitedStep, setMaxVisitedStep] = useState(0);
  const [effectiveStartTouched, setEffectiveStartTouched] = useState(false);
  const [confirmCancelOpen, setConfirmCancelOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [errors, setErrors] = useState({});
  const submittingRef = useRef(false);

  const [form, setForm] = useState(() => ({
    fullName: "",
    socialName: "",
    hireDate: todayIso,
    contractType: "CLT",
    externalRegistrationCode: "",
    initialStatus: "ACTIVE",
    companyId: initialUnitObj?.companyId || db.companies?.[0]?.id || "",
    unitId: initialUnitId,
    sectorId: "",
    roleId: "",
    allocationMode: "EXISTING_POSITION",
    workPositionId: "",
    isSharedRateio: false,
    authorizedUnitIds: initialUnitId ? [initialUnitId] : [],
    workShiftId: db.workShifts?.[0]?.id || "",
    scheduleRuleId: db.scheduleRules?.[0]?.id || "",
    effectiveStartDate: todayIso,
    anchorLastRestDate: "",
    notes: "",
  }));

  const [personalData, setPersonalData] = useState({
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
  });

  const unitsForCompany = useMemo(() => {
    if (!form.companyId) return unitsList;
    const filtered = unitsList.filter((u) => !u.companyId || u.companyId === form.companyId);
    return filtered.length > 0 ? filtered : unitsList;
  }, [unitsList, form.companyId]);

  const sectorsForUnit = useMemo(
    () =>
      (db.sectors || []).filter(
        (s) => s.active !== false && (!s.unitId || !form.unitId || s.unitId === form.unitId)
      ),
    [db.sectors, form.unitId]
  );

  const vacantPositions = useMemo(() => {
    const effDate = form.effectiveStartDate || form.hireDate || todayIso;
    return (db.workPositions || []).filter((p) => {
      if (!positionCanAccept(db,p.id,effDate) || ["DEACTIVATED","FROZEN"].includes(p.status)) return false;
      const unitMatches =
        !form.unitId ||
        p.unitId === form.unitId ||
        (p.isSharedRateio &&
          (!Array.isArray(p.authorizedUnitIds) ||
            p.authorizedUnitIds.length === 0 ||
            p.authorizedUnitIds.includes(form.unitId)));
      if (!unitMatches) return false;
      if (form.sectorId && p.sectorId !== form.sectorId) return false;
      if (form.roleId && p.roleId !== form.roleId) return false;
      return true;
    });
  }, [db, form.unitId, form.sectorId, form.roleId, form.effectiveStartDate, form.hireDate, todayIso]);

  const selectedPos = useMemo(
    () => (db.workPositions || []).find((p) => p.id === form.workPositionId) || null,
    [db.workPositions, form.workPositionId]
  );
  const selectedShift = shiftsById[form.workShiftId] || null;
  const selectedRule = rulesById[form.scheduleRuleId] || null;

  const shiftMetrics = useMemo(
    () => (selectedShift ? calculateShiftMetrics(selectedShift) : null),
    [selectedShift]
  );

  const normalizedRule = useMemo(
    () => (selectedRule ? normalizeScheduleRule(selectedRule) : null),
    [selectedRule]
  );

  const needsAnchorDate = useMemo(() => {
    if (!normalizedRule) return false;
    return (
      (!Array.isArray(normalizedRule.fixedRestDows) || normalizedRule.fixedRestDows.length === 0) &&
      Number(normalizedRule.workDaysInCycle || 0) > 0
    );
  }, [normalizedRule]);

  const hasAddressInput = Boolean(
    personalData.address.zipCode ||
      personalData.address.street ||
      personalData.address.number ||
      personalData.address.complement ||
      personalData.address.neighborhood ||
      personalData.address.city ||
      personalData.address.state
  );

  const hasEmergencyInput = Boolean(
    personalData.emergencyContact.name ||
      personalData.emergencyContact.phone ||
      personalData.emergencyContact.relationship
  );

  const hasAnyPersonalInput = () => {
    if (
      personalData.cpf ||
      personalData.rg ||
      personalData.birthDate ||
      personalData.phone ||
      personalData.personalEmail ||
      personalData.corporateEmail
    ) {
      return true;
    }
    return hasEmergencyInput || hasAddressInput;
  };

  const isDirty = Boolean(
    form.fullName.trim() ||
      form.socialName.trim() ||
      form.externalRegistrationCode.trim() ||
      form.sectorId ||
      form.roleId ||
      form.workPositionId ||
      form.notes.trim() ||
      form.isSharedRateio ||
      form.anchorLastRestDate ||
      form.hireDate !== todayIso ||
      hasAnyPersonalInput()
  );

  const clearErrorKeys = (keys) => {
    setErrors((prev) => {
      let changed = false;
      const next = { ...prev };
      keys.forEach((k) => {
        if (next[k]) {
          delete next[k];
          changed = true;
        }
      });
      return changed ? next : prev;
    });
  };

  const setField = (key, value) => {
    setForm((prev) => {
      const next = { ...prev, [key]: value };
      if (key === "hireDate" && !effectiveStartTouched) {
        next.effectiveStartDate = value;
      }
      return next;
    });
    if (key === "effectiveStartDate") setEffectiveStartTouched(true);
    clearErrorKeys([key]);
    setSubmitError("");
  };

  const setPiiField = (key, value) => {
    setPersonalData((prev) => ({ ...prev, [key]: value }));
    clearErrorKeys([key]);
    setSubmitError("");
  };

  const handleSelectCompany = (nextCompanyId) => {
    const filteredUnits = unitsList.filter(
      (u) => !nextCompanyId || !u.companyId || u.companyId === nextCompanyId
    );
    const currentUnitStillValid = filteredUnits.some((u) => u.id === form.unitId);
    const nextUnitId = currentUnitStillValid ? form.unitId : filteredUnits[0]?.id || form.unitId;
    setForm((prev) => ({
      ...prev,
      companyId: nextCompanyId,
      unitId: nextUnitId,
      workPositionId: currentUnitStillValid ? prev.workPositionId : "",
      authorizedUnitIds: prev.isSharedRateio
        ? Array.from(new Set([nextUnitId, ...(prev.authorizedUnitIds || [])].filter(Boolean)))
        : [nextUnitId].filter(Boolean),
    }));
    clearErrorKeys(["companyId", "unitId", "workPositionId"]);
  };

  const handleSelectUnit = (nextUnitId) => {
    const uObj = unitsList.find((u) => u.id === nextUnitId);
    setForm((prev) => ({
      ...prev,
      unitId: nextUnitId,
      companyId: uObj?.companyId || prev.companyId,
      workPositionId: "",
      authorizedUnitIds: prev.isSharedRateio
        ? Array.from(new Set([nextUnitId, ...(prev.authorizedUnitIds || [])].filter(Boolean)))
        : [nextUnitId].filter(Boolean),
    }));
    clearErrorKeys(["unitId", "workPositionId"]);
  };

  const handleSelectPosition = (posId) => {
    const pos = (db.workPositions || []).find((p) => p.id === posId);
    setForm((prev) => ({
      ...prev,
      workPositionId: posId,
      sectorId: pos?.sectorId || prev.sectorId,
      roleId: pos?.roleId || prev.roleId,
      workShiftId: pos?.defaultShiftId || prev.workShiftId,
      scheduleRuleId: pos?.defaultRuleId || prev.scheduleRuleId,
      isSharedRateio: pos?.isSharedRateio ? true : prev.isSharedRateio,
      authorizedUnitIds: pos?.isSharedRateio
        ? pos.authorizedUnitIds?.length
          ? pos.authorizedUnitIds
          : unitsList.map((u) => u.id)
        : prev.authorizedUnitIds,
    }));
    clearErrorKeys(["workPositionId", "sectorId", "roleId", "workShiftId", "scheduleRuleId"]);
  };

  const validateFullWizard = () => {
    let nextErrors = {};
    if (form.allocationMode === "NEW_POSITION") {
      if (!form.sectorId) nextErrors.sectorId = "Selecione o setor para o novo posto.";
      if (!form.roleId) nextErrors.roleId = "Selecione o cargo para o novo posto.";
      const baseRes = validateEmployeeCreation({
        form: { ...form, workPositionId: db.workPositions?.[0]?.id || "TMP" },
        personalData,
        db: {
          ...db,
          workPositions: [
            ...(db.workPositions || []),
            {
              id: "TMP",
              unitId: form.unitId,
              sectorId: form.sectorId,
              roleId: form.roleId,
            },
          ],
        },
      });
      nextErrors = { ...baseRes.errors, ...nextErrors };
      delete nextErrors.workPositionId;
    } else {
      const res = validateEmployeeCreation({ form, personalData, db });
      nextErrors = res.errors;
    }
    return nextErrors;
  };

  const validateSingleStep = (targetStep) => {
    const stepErrors = {};
    const cleanName = String(form.fullName || "").trim();
    const piiRes = validateEmployeePersonalData(personalData);

    if (targetStep === 0) {
      if (cleanName.length < 3) {
        stepErrors.fullName = "Informe o nome completo do colaborador (mínimo 3 caracteres).";
      }
      if (piiRes.errors.cpf) stepErrors.cpf = piiRes.errors.cpf;
      if (piiRes.errors.birthDate) stepErrors.birthDate = piiRes.errors.birthDate;
      return stepErrors;
    }

    if (targetStep === 1) {
      const fullRes = validateFullWizard();
      if (fullRes.hireDate) stepErrors.hireDate = fullRes.hireDate;
      if (fullRes.externalRegistrationCode) {
        stepErrors.externalRegistrationCode = fullRes.externalRegistrationCode;
      }
      return stepErrors;
    }

    if (targetStep === 2) {
      const fullRes = validateFullWizard();
      const step3Keys = [
        "companyId",
        "unitId",
        "sectorId",
        "roleId",
        "workPositionId",
        "workShiftId",
        "scheduleRuleId",
        "effectiveStartDate",
        "anchorLastRestDate",
        "fullName",
      ];
      step3Keys.forEach((k) => {
        if (fullRes[k]) stepErrors[k] = fullRes[k];
      });
      return stepErrors;
    }

    if (targetStep === 3) {
      ["personalEmail", "corporateEmail", "zipCode"].forEach((k) => {
        if (piiRes.errors[k]) stepErrors[k] = piiRes.errors[k];
      });
      return stepErrors;
    }

    return validateFullWizard();
  };

  const handleNextStep = () => {
    const stepErrs = validateSingleStep(step);
    if (Object.keys(stepErrs).length > 0) {
      setErrors((prev) => ({ ...prev, ...stepErrs }));
      if (stepErrs.fullName && step === 2) {
        setSubmitError(stepErrs.fullName);
      } else {
        setSubmitError("Revise os campos destacados antes de avançar.");
      }
      return;
    }
    setSubmitError("");
    const next = Math.min(STEPS.length - 1, step + 1);
    setStep(next);
    setMaxVisitedStep((prev) => Math.max(prev, next));
  };

  const handlePrevStep = () => {
    setSubmitError("");
    setStep((prev) => Math.max(0, prev - 1));
  };

  const handleJumpToStep = (target) => {
    if (submitting || target === step) return;
    if (target < step) {
      setSubmitError("");
      setStep(target);
      return;
    }
    // Avançar pela barra só é permitido se a etapa atual (e intermediárias) estiverem válidas
    for (let s = step; s < target; s += 1) {
      const stepErrs = validateSingleStep(s);
      if (Object.keys(stepErrs).length > 0) {
        setErrors((prev) => ({ ...prev, ...stepErrs }));
        setStep(s);
        setSubmitError("Conclua os campos obrigatórios desta etapa antes de avançar.");
        return;
      }
    }
    setSubmitError("");
    setStep(target);
    setMaxVisitedStep((prev) => Math.max(prev, target));
  };

  const requestCancel = () => {
    if (submitting) return;
    if (isDirty) {
      setConfirmCancelOpen(true);
      return;
    }
    if (onCancel) onCancel();
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (submittingRef.current || submitting) return;
    setSubmitError("");

    const nextErrors = validateFullWizard();
    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      const firstKey = Object.keys(nextErrors)[0];
      const errStep = ERROR_STEP_MAP[firstKey] ?? 0;
      setStep(errStep);
      setSubmitError("Revise os campos destacados antes de concluir o cadastro.");
      return;
    }

    submittingRef.current = true;
    setSubmitting(true);

    const empId = `EMP_${Date.now()}_${Math.random().toString(36).slice(2, 6).toUpperCase()}`;

    try {
      if (form.allocationMode === "NEW_POSITION" && !canCreatePositions) {
        throw new Error("Seu perfil não possui permissão para criar novos postos de trabalho.");
      }

      // 1. Aloca matrícula interna automática no backend
      let regCode = "";
      if (supabaseClient) {
        regCode = await ErpRepository.allocateEmployeeRegistration(supabaseClient, {
          employeeId: empId,
          unitId: form.unitId,
        });
      } else {
        const used = new Set((db.employees || []).map((x) => x.registrationCode));
        let seq = 10001 + (db.employees || []).length;
        while (used.has(`MAT-${String(seq).padStart(5, "0")}`)) seq += 1;
        regCode = `MAT-${String(seq).padStart(5, "0")}`;
      }

      const personalDataPayload =
        canEditPii && hasAnyPersonalInput()
          ? {
              employeeId: empId,
              unitId: form.unitId,
              isNew: true,
              cpf: personalData.cpf,
              rg: personalData.rg,
              birthDate: personalData.birthDate,
              phone: personalData.phone,
              personalEmail: personalData.personalEmail,
              corporateEmail: personalData.corporateEmail,
              emergencyContact: personalData.emergencyContact,
              address: personalData.address,
            }
          : null;

      // 2. Persiste atômicamente (PII LGPD + colaborador + alocação + regra) via erp_admit_employee_atomic
      const cleanExternal = String(form.externalRegistrationCode || "").trim();
      const effStart = form.effectiveStartDate || form.hireDate;
      const pickedPos =
        form.allocationMode === "EXISTING_POSITION"
          ? (db.workPositions || []).find((p) => p.id === form.workPositionId)
          : null;

      const isRateio = Boolean(form.isSharedRateio || pickedPos?.isSharedRateio);
      const authUnits = isRateio
        ? Array.from(
            new Set(
              [
                form.unitId,
                ...(form.authorizedUnitIds || []),
                ...(pickedPos?.authorizedUnitIds || []),
              ].filter(Boolean)
            )
          )
        : [form.unitId].filter(Boolean);

      await onMutateDb({
        permission: canManageContract ? "MANAGE_EMPLOYEES_CONTRACT" : "MANAGE_EMPLOYEES_BASIC",
        module: "COLABORADORES",
        action: "ADMITIR_COLABORADOR",
        entityType: "EMPLOYEE",
        entityId: empId,
        unitId: form.unitId,
        atomicMode: supabaseClient ? "admit" : null,
        personalData: personalDataPayload,
        summary: `Admitido colaborador ${form.fullName.trim().toUpperCase()} (${regCode}) na unidade ${resolveUnitName(form.unitId, unitsById)}.`,
        updater: (draft) => {
          let targetPos = pickedPos
            ? draft.workPositions.find((p) => p.id === pickedPos.id)
            : null;

          if (form.allocationMode === "NEW_POSITION") {
            const roleObj = draft.roles.find((r) => r.id === form.roleId) || draft.roles[0];
            const existingForRole = draft.workPositions.filter(
              (p) => p.unitId === form.unitId && p.roleId === roleObj.id && !p.isSharedRateio
            );
            const createdArr = createSequentialPositions({
              unitId: form.unitId,
              sectorId: form.sectorId,
              role: roleObj,
              quantity: 1,
              startNumber: existingForRole.length + 1,
              defaultShiftId: form.workShiftId,
              defaultRuleId: form.scheduleRuleId,
              initialStatus: "FILLED",
            });
            targetPos = createdArr[0];
            draft.workPositions.push(targetPos);
          }

          if (!targetPos) {
            throw new Error("O posto selecionado não está mais disponível para alocação.");
          }

          const newEmp = {
            id: empId,
            registrationCode: regCode,
            externalRegistrationCode: cleanExternal || null,
            fullName: form.fullName.trim().toUpperCase(),
            socialName: String(form.socialName || "").trim() || null,
            contractType: form.contractType || "CLT",
            companyId: form.companyId || unitsById[form.unitId]?.companyId || null,
            homeUnitId: form.unitId,
            isSharedRateio: isRateio,
            authorizedUnitIds: authUnits,
            rateioScheduleByDow: null,
            hireDate: form.hireDate,
            terminationDate: null,
            noticePeriodEndDate: null,
            employmentStatus: form.initialStatus || "ACTIVE",
            anchorLastRestDate: form.anchorLastRestDate || null,
            anchorCycleOffset: 0,
            notes: String(form.notes || "").trim(),
            functionalEvents: [
              {
                id: `FE_${empId}_ADM`,
                effectiveDate: form.hireDate,
                category: "Admissão",
                title: `Cadastro e admissão como ${formatPositionDisplay(targetPos, rolesById)}`,
                locationLabel: `${resolveUnitName(targetPos.unitId, unitsById)} · ${resolveSectorName(targetPos.sectorId, sectorsById)}`,
                details: [
                  cleanExternal ? `Matrícula externa: ${cleanExternal}` : null,
                  isRateio ? `Rateio configurado: ${formatRateioUnitsDisplay(authUnits, unitsById)}` : null,
                ].filter(Boolean),
              },
            ],
          };

          const newAlloc = {
            id: `ALLOC_${empId}_01`,
            employeeId: empId,
            workPositionId: targetPos.id,
            unitId: targetPos.unitId,
            sectorId: targetPos.sectorId,
            roleId: targetPos.roleId,
            workShiftId: form.workShiftId,
            scheduleRuleId: form.scheduleRuleId,
            startDate: effStart,
            endDate: null,
            transferReason: "Admissão / Alocação Inicial",
          };

          if (!positionCanAccept(draft,targetPos.id,effStart) || ["FROZEN","DEACTIVATED"].includes(targetPos.status)) {
            throw new Error("O posto já está ocupado, reservado ou congelado na vigência informada.");
          }
          if ((draft.allocations || []).some(a=>a.workPositionId===targetPos.id && (!a.endDate || a.endDate>=effStart))) {
            throw new Error("Existe alocação histórica ainda aberta. Na ficha do antigo titular, utilize Regularizar desligamento antes da admissão.");
          }
          draft.employees.push(newEmp);
          draft.allocations.push(newAlloc);
          if (!draft.ruleAssignments) draft.ruleAssignments = [];
          draft.ruleAssignments.push({
            id: `RA_${empId}_01`,
            employeeId: empId,
            unitId: targetPos.unitId,
            ruleId: form.scheduleRuleId,
            effectiveFrom: effStart,
            effectiveTo: null,
            reason: "Admissão / Alocação Inicial",
          });
          targetPos.status = "FILLED";
          if (canEditSchedule) {
            for (const header of draft.monthlySchedules || []) {
              if (header.unitId !== targetPos.unitId || header.yearMonth < effStart.slice(0,7)) continue;
              if (header.status === "PUBLISHED") throw new Error("Reabra a escala publicada para alocar o substituto.");
              const inherited = inheritedCellsForMonth({draft,employee:newEmp,yearMonth:header.yearMonth,rulesById});
              if (!inherited.size) continue;
              const entries = draft.dailyEntriesByMonth[header.yearMonth] || [];
              draft.dailyEntriesByMonth[header.yearMonth] = [...entries.filter(e=>!(e.employeeId===newEmp.id && inherited.has(e.workDate))), ...inherited.values()];
              header.status = "DRAFT"; delete header.validatedEntriesHash;
            }
          }
        },
      });

      if (onCreated) onCreated(empId);
    } catch (err) {
      const msg = err?.message || "Não foi possível concluir o cadastro do colaborador.";
      setSubmitError(msg);
      if (onNotify) onNotify(msg, "err");
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const statusLabel =
    EMPLOYMENT_STATUS_META[form.initialStatus]?.label || "Ativo";
  const effectiveAuthUnits = form.isSharedRateio
    ? Array.from(new Set([form.unitId, ...(form.authorizedUnitIds || [])].filter(Boolean)))
    : [form.unitId].filter(Boolean);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <style>{`
        .emp-wizard-grid {
          display: grid;
          grid-template-columns: repeat(12, minmax(0, 1fr));
          gap: 14px;
          align-items: start;
        }
        @media (max-width: 820px) {
          .emp-wizard-grid > * {
            grid-column: 1 / -1 !important;
          }
        }
      `}</style>

      <PageHeader
        title="Cadastrar colaborador"
        subtitle={`Etapa ${step + 1} de ${STEPS.length} — ${STEPS[step].short}. Campos marcados com * são obrigatórios.`}
        meta={<Badge tone="brand">Etapa {step + 1} de {STEPS.length}</Badge>}
        actions={
          <Button variant="secondary" icon="chevronLeft" onClick={requestCancel} disabled={submitting}>
            Voltar para colaboradores
          </Button>
        }
      />

      {/* Stepper progressivo */}
      <nav
        aria-label="Etapas do cadastro"
        className="erp-surface"
        style={{
          padding: "10px 14px",
          display: "flex",
          flexWrap: "wrap",
          gap: 8,
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, flex: 1 }}>
          {STEPS.map((st, idx) => {
            const isCurrent = idx === step;
            const isCompleted = idx < step;
            const canClick = !submitting && (idx <= maxVisitedStep || idx === step + 1);
            return (
              <button
                key={st.id}
                type="button"
                disabled={!canClick}
                onClick={() => handleJumpToStep(idx)}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  padding: "6px 12px",
                  borderRadius: "var(--erp-radius-sm)",
                  border: isCurrent
                    ? "1px solid var(--erp-brand-600)"
                    : "1px solid var(--erp-border)",
                  background: isCurrent
                    ? "var(--erp-brand-50)"
                    : isCompleted
                      ? "var(--erp-surface-subtle)"
                      : "var(--erp-surface)",
                  color: isCurrent
                    ? "var(--erp-brand-700)"
                    : isCompleted
                      ? "var(--erp-ink)"
                      : "var(--erp-ink-muted)",
                  fontSize: "var(--erp-text-xs)",
                  fontWeight: isCurrent ? 700 : 600,
                  cursor: canClick ? "pointer" : "default",
                  opacity: canClick ? 1 : 0.65,
                }}
              >
                {isCompleted ? (
                  <Icon name="check" size={13} style={{ color: "var(--erp-success-600)" }} />
                ) : null}
                <span>{st.label}</span>
              </button>
            );
          })}
        </div>
      </nav>

      {submitError && (
        <Alert tone="danger" title="Atenção no cadastro">
          {submitError}
        </Alert>
      )}

      <form onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", gap: 16 }} noValidate>
        {/* ETAPA 1 — IDENTIFICAÇÃO */}
        {step === 0 && (
          <section className="erp-surface" style={{ overflow: "hidden" }}>
            <div
              style={{
                padding: "12px 18px",
                borderBottom: "1px solid var(--erp-border)",
                background: "var(--erp-surface-subtle)",
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
              }}
            >
              <div>
                <h2 style={{ margin: 0, fontSize: "var(--erp-text-md)", fontWeight: 700 }}>
                  1. Identificação
                </h2>
                <p style={{ margin: "2px 0 0", fontSize: "var(--erp-text-xs)", color: "var(--erp-ink-muted)" }}>
                  Dados civis e documentos básicos. Os demais campos desta etapa além do nome são opcionais.
                </p>
              </div>
              <Badge tone="neutral">Matrícula interna automática ao confirmar</Badge>
            </div>

            <div className="erp-surface-body" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <div className="emp-wizard-grid">
                <div style={{ gridColumn: "span 7" }}>
                  <Field label="Nome completo" htmlFor="emp-fullname" required error={errors.fullName}>
                    {({ id, invalid }) => (
                      <TextInput
                        id={id}
                        invalid={invalid}
                        placeholder="Nome civil completo sem abreviações"
                        value={form.fullName}
                        onChange={(e) => setField("fullName", e.target.value)}
                      />
                    )}
                  </Field>
                </div>
                <div style={{ gridColumn: "span 5" }}>
                  <Field label="Nome social" htmlFor="emp-socialname" error={errors.socialName}>
                    {({ id }) => (
                      <TextInput
                        id={id}
                        placeholder="Como o colaborador prefere ser chamado"
                        value={form.socialName}
                        onChange={(e) => setField("socialName", e.target.value)}
                      />
                    )}
                  </Field>
                </div>

                <div style={{ gridColumn: "span 4" }}>
                  <Field label="CPF" htmlFor="emp-cpf" error={errors.cpf} hint={!canEditPii ? "Restrito (LGPD)" : undefined}>
                    {({ id, invalid }) => (
                      <TextInput
                        id={id}
                        invalid={invalid}
                        placeholder="000.000.000-00"
                        maxLength={14}
                        disabled={!canEditPii}
                        value={personalData.cpf}
                        onChange={(e) => setPiiField("cpf", formatCpf(e.target.value))}
                      />
                    )}
                  </Field>
                </div>
                <div style={{ gridColumn: "span 4" }}>
                  <Field label="RG" htmlFor="emp-rg" error={errors.rg}>
                    {({ id }) => (
                      <TextInput
                        id={id}
                        placeholder="Documento de identidade"
                        disabled={!canEditPii}
                        value={personalData.rg}
                        onChange={(e) => setPiiField("rg", e.target.value)}
                      />
                    )}
                  </Field>
                </div>
                <div style={{ gridColumn: "span 4" }}>
                  <Field label="Data de nascimento" htmlFor="emp-birthdate" error={errors.birthDate}>
                    {({ id, invalid }) => (
                      <TextInput
                        id={id}
                        type="date"
                        invalid={invalid}
                        disabled={!canEditPii}
                        value={personalData.birthDate}
                        onChange={(e) => setPiiField("birthDate", e.target.value)}
                      />
                    )}
                  </Field>
                </div>
              </div>

              <div
                style={{
                  padding: "9px 12px",
                  borderRadius: "var(--erp-radius-sm)",
                  background: "var(--erp-surface-subtle)",
                  border: "1px solid var(--erp-border)",
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  fontSize: "var(--erp-text-xs)",
                  color: "var(--erp-ink-muted)",
                }}
              >
                <Icon name="lock" size={14} style={{ color: "var(--erp-brand-600)", flexShrink: 0 }} />
                <span>
                  A matrícula interna definitiva (MAT-XXXXX) é alocada automaticamente pelo servidor ao concluir o cadastro, evitando duplicidades. Dados pessoais seguem proteção LGPD.
                </span>
              </div>
            </div>
          </section>
        )}

        {/* ETAPA 2 — DADOS CONTRATUAIS */}
        {step === 1 && (
          <section className="erp-surface" style={{ overflow: "hidden" }}>
            <div
              style={{
                padding: "12px 18px",
                borderBottom: "1px solid var(--erp-border)",
                background: "var(--erp-surface-subtle)",
              }}
            >
              <h2 style={{ margin: 0, fontSize: "var(--erp-text-md)", fontWeight: 700 }}>
                2. Dados contratuais
              </h2>
              <p style={{ margin: "2px 0 0", fontSize: "var(--erp-text-xs)", color: "var(--erp-ink-muted)" }}>
                Data de admissão, regime de contratação e referência opcional de folha/ERP.
              </p>
            </div>

            <div className="erp-surface-body">
              <div className="emp-wizard-grid">
                <div style={{ gridColumn: "span 4" }}>
                  <Field label="Data de admissão" htmlFor="emp-hiredate" required error={errors.hireDate}>
                    {({ id, invalid }) => (
                      <TextInput
                        id={id}
                        type="date"
                        invalid={invalid}
                        value={form.hireDate}
                        onChange={(e) => setField("hireDate", e.target.value)}
                      />
                    )}
                  </Field>
                </div>

                <div style={{ gridColumn: "span 8" }}>
                  <Field label="Tipo de contrato" htmlFor="emp-contract" required error={errors.contractType}>
                    {({ id }) => (
                      <Select
                        id={id}
                        value={form.contractType}
                        onChange={(e) => setField("contractType", e.target.value)}
                      >
                        {CONTRACT_TYPES.map((c) => (
                          <option key={c.code} value={c.code}>
                            {c.label}
                          </option>
                        ))}
                      </Select>
                    )}
                  </Field>
                </div>

                <div style={{ gridColumn: "span 6" }}>
                  <Field label="Situação funcional inicial" htmlFor="emp-status" required>
                    {({ id }) => (
                      <Select
                        id={id}
                        value={form.initialStatus}
                        onChange={(e) => setField("initialStatus", e.target.value)}
                      >
                        <option value="ACTIVE">Ativo</option>
                        <option value="ON_LEAVE">Afastado</option>
                      </Select>
                    )}
                  </Field>
                </div>

                <div style={{ gridColumn: "span 6" }}>
                  <Field
                    label="Matrícula externa (ERP / DP)"
                    htmlFor="emp-extreg"
                    error={errors.externalRegistrationCode}
                    hint="Código usado em sistemas externos de folha ou ponto."
                  >
                    {({ id, invalid }) => (
                      <TextInput
                        id={id}
                        invalid={invalid}
                        placeholder="Ex.: DP-40219"
                        value={form.externalRegistrationCode}
                        onChange={(e) => setField("externalRegistrationCode", e.target.value)}
                      />
                    )}
                  </Field>
                </div>
              </div>
            </div>
          </section>
        )}

        {/* ETAPA 3 — ALOCAÇÃO E JORNADA */}
        {step === 2 && (
          <section className="erp-surface" style={{ overflow: "hidden" }}>
            <div
              style={{
                padding: "12px 18px",
                borderBottom: "1px solid var(--erp-border)",
                background: "var(--erp-surface-subtle)",
              }}
            >
              <h2 style={{ margin: 0, fontSize: "var(--erp-text-md)", fontWeight: 700 }}>
                3. Alocação e jornada de trabalho
              </h2>
              <p style={{ margin: "2px 0 0", fontSize: "var(--erp-text-xs)", color: "var(--erp-ink-muted)" }}>
                Selecione a unidade, o posto operacional (ou crie um novo) e defina jornada e regra de escala.
              </p>
            </div>

            <div className="erp-surface-body" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <div className="emp-wizard-grid">
                <div style={{ gridColumn: "span 4" }}>
                  <Field label="Empresa" htmlFor="emp-company" required error={errors.companyId}>
                    {({ id }) => (
                      <Select
                        id={id}
                        value={form.companyId}
                        onChange={(e) => handleSelectCompany(e.target.value)}
                      >
                        {(db.companies || []).map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}
                          </option>
                        ))}
                      </Select>
                    )}
                  </Field>
                </div>

                <div style={{ gridColumn: "span 4" }}>
                  <Field label="Unidade principal" htmlFor="emp-unit" required error={errors.unitId}>
                    {({ id, invalid }) => (
                      <Select
                        id={id}
                        invalid={invalid}
                        value={form.unitId}
                        onChange={(e) => handleSelectUnit(e.target.value)}
                      >
                        {unitsForCompany.map((u) => (
                          <option key={u.id} value={u.id}>
                            {u.name}
                          </option>
                        ))}
                      </Select>
                    )}
                  </Field>
                </div>

                <div style={{ gridColumn: "span 4" }}>
                  <Field
                    label="Setor"
                    htmlFor="emp-sector"
                    required={form.allocationMode === "NEW_POSITION"}
                    error={errors.sectorId}
                  >
                    {({ id, invalid }) => (
                      <Select
                        id={id}
                        invalid={invalid}
                        value={form.sectorId}
                        onChange={(e) => {
                          setField("sectorId", e.target.value);
                          setField("workPositionId", "");
                        }}
                      >
                        <option value="">
                          {form.allocationMode === "NEW_POSITION" ? "Selecione o setor..." : "Todos os setores"}
                        </option>
                        {sectorsForUnit.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name}
                          </option>
                        ))}
                      </Select>
                    )}
                  </Field>
                </div>

                <div style={{ gridColumn: "span 4" }}>
                  <Field label="Forma de alocação inicial" htmlFor="emp-allocmode" required>
                    {({ id }) => (
                      <Select
                        id={id}
                        value={form.allocationMode}
                        onChange={(e) => {
                          setField("allocationMode", e.target.value);
                          setField("workPositionId", "");
                        }}
                      >
                        <option value="EXISTING_POSITION">
                          Posto vago ({vacantPositions.length} disponíveis)
                        </option>
                        {canCreatePositions && (
                          <option value="NEW_POSITION">Criar novo posto operacional</option>
                        )}
                      </Select>
                    )}
                  </Field>
                </div>

                {form.allocationMode === "EXISTING_POSITION" ? (
                  <div style={{ gridColumn: "span 8" }}>
                    <Field
                      label="Posto / vaga operacional"
                      htmlFor="emp-position"
                      required
                      error={errors.workPositionId}
                      hint={
                        vacantPositions.length === 0
                          ? "Nenhum posto vago com esses filtros. Limpe o filtro de setor ou alterne para Criar novo posto."
                          : "Ao escolher um posto, setor, cargo, jornada e regra são preenchidos automaticamente."
                      }
                    >
                      {({ id, invalid }) => (
                        <Select
                          id={id}
                          invalid={invalid}
                          value={form.workPositionId}
                          onChange={(e) => handleSelectPosition(e.target.value)}
                        >
                          <option value="">Selecione um posto vago...</option>
                          {vacantPositions.map((p) => (
                            <option key={p.id} value={p.id}>
                              {formatPositionDisplay(p, rolesById)} · {resolveSectorName(p.sectorId, sectorsById)}
                            </option>
                          ))}
                        </Select>
                      )}
                    </Field>
                  </div>
                ) : (
                  <div style={{ gridColumn: "span 8" }}>
                    <Field label="Cargo do novo posto" htmlFor="emp-role" required error={errors.roleId}>
                      {({ id, invalid }) => (
                        <Select
                          id={id}
                          invalid={invalid}
                          value={form.roleId}
                          onChange={(e) => setField("roleId", e.target.value)}
                        >
                          <option value="">Selecione o cargo...</option>
                          {(db.roles || [])
                            .filter((r) => r.active !== false)
                            .map((r) => (
                              <option key={r.id} value={r.id}>
                                {r.name}
                              </option>
                            ))}
                        </Select>
                      )}
                    </Field>
                  </div>
                )}

                <div style={{ gridColumn: "span 6" }}>
                  <Field label="Jornada contratual" htmlFor="emp-shift" required error={errors.workShiftId}>
                    {({ id, invalid }) => (
                      <Select
                        id={id}
                        invalid={invalid}
                        value={form.workShiftId}
                        onChange={(e) => setField("workShiftId", e.target.value)}
                      >
                        <option value="">Selecione a jornada...</option>
                        {(db.workShifts || []).map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name} ({s.entryTime}–{s.effectiveExitTime || s.exitBaseTime})
                          </option>
                        ))}
                      </Select>
                    )}
                  </Field>
                </div>

                <div style={{ gridColumn: "span 3" }}>
                  <Field label="Turno (derivado)" hint="Definido pela jornada escolhida.">
                    {() => (
                      <div
                        style={{
                          minHeight: "var(--erp-control-md)",
                          padding: "0 11px",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          borderRadius: "var(--erp-radius-sm)",
                          border: "1px solid var(--erp-border)",
                          background: "var(--erp-surface-subtle)",
                          fontSize: "var(--erp-text-sm)",
                          color: "var(--erp-ink)",
                          fontWeight: 600,
                        }}
                      >
                        <span>{selectedShift?.shiftPeriod || selectedShift?.period || "Conforme jornada"}</span>
                        {shiftMetrics ? (
                          <span style={{ fontSize: 11, color: "var(--erp-ink-muted)" }}>
                            {selectedShift?.contractDailyWorkload || shiftMetrics.derivedBaseFormatted} efetivas
                          </span>
                        ) : null}
                      </div>
                    )}
                  </Field>
                </div>

                <div style={{ gridColumn: "span 3" }}>
                  <Field
                    label="Início da vigência"
                    htmlFor="emp-effstart"
                    required
                    error={errors.effectiveStartDate}
                  >
                    {({ id, invalid }) => (
                      <TextInput
                        id={id}
                        type="date"
                        invalid={invalid}
                        value={form.effectiveStartDate}
                        onChange={(e) => setField("effectiveStartDate", e.target.value)}
                      />
                    )}
                  </Field>
                </div>

                <div style={{ gridColumn: needsAnchorDate ? "span 8" : "span 12" }}>
                  <Field label="Regra de escala" htmlFor="emp-rule" required error={errors.scheduleRuleId}>
                    {({ id, invalid }) => (
                      <Select
                        id={id}
                        invalid={invalid}
                        value={form.scheduleRuleId}
                        onChange={(e) => setField("scheduleRuleId", e.target.value)}
                      >
                        <option value="">Selecione a regra de escala...</option>
                        {(db.scheduleRules || []).map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.name}
                          </option>
                        ))}
                      </Select>
                    )}
                  </Field>
                </div>

                {needsAnchorDate && (
                  <div style={{ gridColumn: "span 4" }}>
                    <Field
                      label="Data-âncora da última folga"
                      htmlFor="emp-anchor"
                      error={errors.anchorLastRestDate}
                      hint="Referência inicial do ciclo rotativo."
                    >
                      {({ id, invalid }) => (
                        <TextInput
                          id={id}
                          type="date"
                          invalid={invalid}
                          value={form.anchorLastRestDate}
                          onChange={(e) => setField("anchorLastRestDate", e.target.value)}
                        />
                      )}
                    </Field>
                  </div>
                )}
              </div>

              {selectedRule && normalizedRule && (
                <div
                  style={{
                    padding: "9px 12px",
                    borderRadius: "var(--erp-radius-sm)",
                    background: "var(--erp-surface-subtle)",
                    border: "1px solid var(--erp-border)",
                    display: "flex",
                    flexWrap: "wrap",
                    gap: 10,
                    alignItems: "center",
                    fontSize: "var(--erp-text-xs)",
                    color: "var(--erp-ink-secondary)",
                  }}
                >
                  <Badge tone="brand">{selectedRule.name}</Badge>
                  {Array.isArray(normalizedRule.fixedRestDows) && normalizedRule.fixedRestDows.length > 0 ? (
                    <span>
                      Folgas fixas:{" "}
                      <strong>
                        {normalizedRule.fixedRestDows.map((d) => DIAS_SEMANA_CURTO[d] || d).join(", ")}
                      </strong>
                    </span>
                  ) : null}
                  {normalizedRule.workDaysInCycle > 0 ? (
                    <span>
                      Ciclo:{" "}
                      <strong>
                        {normalizedRule.workDaysInCycle}×{normalizedRule.restDaysInCycle || 1}
                      </strong>
                    </span>
                  ) : null}
                </div>
              )}

              {(unitsList.length > 1 || selectedPos?.isSharedRateio) && (
                <div
                  style={{
                    padding: 12,
                    borderRadius: "var(--erp-radius-md)",
                    border: "1px solid var(--erp-border)",
                    background: "var(--erp-surface-subtle)",
                  }}
                >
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
                      checked={Boolean(form.isSharedRateio || selectedPos?.isSharedRateio)}
                      disabled={Boolean(selectedPos?.isSharedRateio)}
                      onChange={(e) => setField("isSharedRateio", e.target.checked)}
                    />
                    Ativar rateio multiunidade para este colaborador
                  </label>
                  {(form.isSharedRateio || selectedPos?.isSharedRateio) && (
                    <div style={{ marginTop: 10, display: "flex", flexWrap: "wrap", gap: 10 }}>
                      {unitsList.map((u) => {
                        const checked =
                          u.id === form.unitId || (form.authorizedUnitIds || []).includes(u.id);
                        return (
                          <label
                            key={u.id}
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 6,
                              padding: "4px 10px",
                              borderRadius: "var(--erp-radius-sm)",
                              border: "1px solid var(--erp-border)",
                              background: "var(--erp-surface)",
                              fontSize: "var(--erp-text-xs)",
                              cursor: u.id === form.unitId ? "not-allowed" : "pointer",
                            }}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={u.id === form.unitId || Boolean(selectedPos?.isSharedRateio)}
                              onChange={(e) => {
                                const next = e.target.checked
                                  ? Array.from(new Set([...(form.authorizedUnitIds || []), u.id]))
                                  : (form.authorizedUnitIds || []).filter((id) => id !== u.id);
                                setField("authorizedUnitIds", next);
                              }}
                            />
                            <span>
                              {u.name}
                              {u.id === form.unitId ? " (principal)" : ""}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          </section>
        )}

        {/* ETAPA 4 — DADOS COMPLEMENTARES (OPCIONAIS) */}
        {step === 3 && (
          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <section className="erp-surface" style={{ overflow: "hidden" }}>
              <div
                style={{
                  padding: "12px 18px",
                  borderBottom: "1px solid var(--erp-border)",
                  background: "var(--erp-surface-subtle)",
                }}
              >
                <h2 style={{ margin: 0, fontSize: "var(--erp-text-md)", fontWeight: 700 }}>
                  4. Dados complementares
                </h2>
                <p style={{ margin: "2px 0 0", fontSize: "var(--erp-text-xs)", color: "var(--erp-ink-muted)" }}>
                  Contatos, observações, endereço e contato de emergência. Todos os campos abaixo são opcionais e podem ser preenchidos depois na ficha individual.
                </p>
              </div>

              <div className="erp-surface-body">
                {!canEditPii && (
                  <Alert tone="warning" title="Dados pessoais restritos (LGPD)" style={{ marginBottom: 12 }}>
                    Seu perfil não possui permissão para cadastrar dados pessoais protegidos (telefone, e-mail, endereço e contato de emergência). Apenas observações operacionais estão liberadas.
                  </Alert>
                )}
                <div className="emp-wizard-grid">
                  <div style={{ gridColumn: "span 4" }}>
                    <Field label="Telefone / WhatsApp" htmlFor="emp-phone" error={errors.phone}>
                      {({ id }) => (
                        <TextInput
                          id={id}
                          placeholder="(00) 00000-0000"
                          maxLength={15}
                          disabled={!canEditPii}
                          value={personalData.phone}
                          onChange={(e) => setPiiField("phone", formatPhone(e.target.value))}
                        />
                      )}
                    </Field>
                  </div>

                  <div style={{ gridColumn: "span 4" }}>
                    <Field label="E-mail corporativo" htmlFor="emp-corpemail" error={errors.corporateEmail}>
                      {({ id, invalid }) => (
                        <TextInput
                          id={id}
                          type="email"
                          invalid={invalid}
                          placeholder="nome@empresa.com.br"
                          disabled={!canEditPii}
                          value={personalData.corporateEmail}
                          onChange={(e) => setPiiField("corporateEmail", e.target.value)}
                        />
                      )}
                    </Field>
                  </div>

                  <div style={{ gridColumn: "span 4" }}>
                    <Field label="E-mail pessoal" htmlFor="emp-persmail" error={errors.personalEmail}>
                      {({ id, invalid }) => (
                        <TextInput
                          id={id}
                          type="email"
                          invalid={invalid}
                          placeholder="nome@email.com"
                          disabled={!canEditPii}
                          value={personalData.personalEmail}
                          onChange={(e) => setPiiField("personalEmail", e.target.value)}
                        />
                      )}
                    </Field>
                  </div>

                  <div style={{ gridColumn: "span 12" }}>
                    <Field label="Observações administrativas" htmlFor="emp-notes">
                      {({ id }) => (
                        <textarea
                          id={id}
                          className="erp-input"
                          rows={3}
                          style={{ height: "auto", padding: "8px 10px", resize: "vertical" }}
                          placeholder="Anotações pertinentes à gestão operacional..."
                          value={form.notes}
                          onChange={(e) => setField("notes", e.target.value)}
                        />
                      )}
                    </Field>
                  </div>
                </div>
              </div>
            </section>

            {canEditPii && (
              <>
            <Accordion
              title="Endereço residencial"
              badge={hasAddressInput ? "Preenchido" : undefined}
              defaultOpen={hasAddressInput}
            >
              <div className="emp-wizard-grid">
                <div style={{ gridColumn: "span 3" }}>
                  <Field label="CEP" htmlFor="emp-cep" error={errors.zipCode}>
                    {({ id, invalid }) => (
                      <TextInput
                        id={id}
                        invalid={invalid}
                        placeholder="00000-000"
                        maxLength={9}
                        value={personalData.address.zipCode}
                        onChange={(e) => {
                          setPersonalData((p) => ({
                            ...p,
                            address: { ...p.address, zipCode: formatCep(e.target.value) },
                          }));
                          clearErrorKeys(["zipCode"]);
                        }}
                      />
                    )}
                  </Field>
                </div>

                <div style={{ gridColumn: "span 7" }}>
                  <Field label="Logradouro" htmlFor="emp-street">
                    {({ id }) => (
                      <TextInput
                        id={id}
                        placeholder="Rua, avenida, alameda..."
                        value={personalData.address.street}
                        onChange={(e) =>
                          setPersonalData((p) => ({
                            ...p,
                            address: { ...p.address, street: e.target.value },
                          }))
                        }
                      />
                    )}
                  </Field>
                </div>

                <div style={{ gridColumn: "span 2" }}>
                  <Field label="Número" htmlFor="emp-number">
                    {({ id }) => (
                      <TextInput
                        id={id}
                        placeholder="S/N"
                        value={personalData.address.number}
                        onChange={(e) =>
                          setPersonalData((p) => ({
                            ...p,
                            address: { ...p.address, number: e.target.value },
                          }))
                        }
                      />
                    )}
                  </Field>
                </div>

                <div style={{ gridColumn: "span 5" }}>
                  <Field label="Complemento" htmlFor="emp-complement">
                    {({ id }) => (
                      <TextInput
                        id={id}
                        placeholder="Apto, bloco, fundos..."
                        value={personalData.address.complement}
                        onChange={(e) =>
                          setPersonalData((p) => ({
                            ...p,
                            address: { ...p.address, complement: e.target.value },
                          }))
                        }
                      />
                    )}
                  </Field>
                </div>

                <div style={{ gridColumn: "span 7" }}>
                  <Field label="Bairro" htmlFor="emp-neighborhood">
                    {({ id }) => (
                      <TextInput
                        id={id}
                        value={personalData.address.neighborhood}
                        onChange={(e) =>
                          setPersonalData((p) => ({
                            ...p,
                            address: { ...p.address, neighborhood: e.target.value },
                          }))
                        }
                      />
                    )}
                  </Field>
                </div>

                <div style={{ gridColumn: "span 8" }}>
                  <Field label="Cidade" htmlFor="emp-city">
                    {({ id }) => (
                      <TextInput
                        id={id}
                        value={personalData.address.city}
                        onChange={(e) =>
                          setPersonalData((p) => ({
                            ...p,
                            address: { ...p.address, city: e.target.value },
                          }))
                        }
                      />
                    )}
                  </Field>
                </div>

                <div style={{ gridColumn: "span 4" }}>
                  <Field label="Estado (UF)" htmlFor="emp-state">
                    {({ id }) => (
                      <Select
                        id={id}
                        value={personalData.address.state}
                        onChange={(e) =>
                          setPersonalData((p) => ({
                            ...p,
                            address: { ...p.address, state: e.target.value },
                          }))
                        }
                      >
                        <option value="">UF...</option>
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
            </Accordion>

            <Accordion
              title="Contato de emergência"
              badge={hasEmergencyInput ? "Preenchido" : undefined}
              defaultOpen={hasEmergencyInput}
            >
              <div className="emp-wizard-grid">
                <div style={{ gridColumn: "span 5" }}>
                  <Field label="Nome do contato" htmlFor="emp-em-name">
                    {({ id }) => (
                      <TextInput
                        id={id}
                        placeholder="Nome completo"
                        value={personalData.emergencyContact.name}
                        onChange={(e) =>
                          setPersonalData((p) => ({
                            ...p,
                            emergencyContact: { ...p.emergencyContact, name: e.target.value },
                          }))
                        }
                      />
                    )}
                  </Field>
                </div>

                <div style={{ gridColumn: "span 3" }}>
                  <Field label="Parentesco / relação" htmlFor="emp-em-rel">
                    {({ id }) => (
                      <TextInput
                        id={id}
                        placeholder="Cônjuge, mãe, amigo..."
                        value={personalData.emergencyContact.relationship}
                        onChange={(e) =>
                          setPersonalData((p) => ({
                            ...p,
                            emergencyContact: { ...p.emergencyContact, relationship: e.target.value },
                          }))
                        }
                      />
                    )}
                  </Field>
                </div>

                <div style={{ gridColumn: "span 4" }}>
                  <Field label="Telefone de emergência" htmlFor="emp-em-phone">
                    {({ id }) => (
                      <TextInput
                        id={id}
                        placeholder="(00) 00000-0000"
                        maxLength={15}
                        value={personalData.emergencyContact.phone}
                        onChange={(e) =>
                          setPersonalData((p) => ({
                            ...p,
                            emergencyContact: {
                              ...p.emergencyContact,
                              phone: formatPhone(e.target.value),
                            },
                          }))
                        }
                      />
                    )}
                  </Field>
                </div>
              </div>
            </Accordion>
              </>
            )}
          </div>
        )}

        {/* ETAPA 5 — REVISÃO */}
        {step === 4 && (
          <section className="erp-surface" style={{ overflow: "hidden" }}>
            <div
              style={{
                padding: "12px 18px",
                borderBottom: "1px solid var(--erp-border)",
                background: "var(--erp-surface-subtle)",
              }}
            >
              <h2 style={{ margin: 0, fontSize: "var(--erp-text-md)", fontWeight: 700 }}>
                5. Revisão e confirmação
              </h2>
              <p style={{ margin: "2px 0 0", fontSize: "var(--erp-text-xs)", color: "var(--erp-ink-muted)" }}>
                Confira os dados antes de gerar a matrícula permanente e efetivar a admissão.
              </p>
            </div>

            <div className="erp-surface-body" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <ReviewSection title="1. Identificação" stepIndex={0} onEdit={setStep}>
                <ReviewItem label="Nome completo" value={form.fullName.trim().toUpperCase()} />
                <ReviewItem label="Nome social" value={form.socialName} />
                <ReviewItem label="CPF" value={personalData.cpf} />
                <ReviewItem label="RG" value={personalData.rg} />
                <ReviewItem label="Nascimento" value={formatDateBR(personalData.birthDate)} />
                <ReviewItem label="Matrícula interna" value="Gerada automaticamente ao confirmar" />
              </ReviewSection>

              <ReviewSection title="2. Dados contratuais" stepIndex={1} onEdit={setStep}>
                <ReviewItem label="Admissão" value={formatDateBR(form.hireDate)} />
                <ReviewItem label="Contrato" value={resolveContractTypeLabel(form.contractType)} />
                <ReviewItem label="Situação inicial" value={statusLabel} />
                <ReviewItem label="Matrícula externa" value={form.externalRegistrationCode} />
              </ReviewSection>

              <ReviewSection title="3. Alocação e jornada" stepIndex={2} onEdit={setStep}>
                <ReviewItem label="Empresa" value={resolveCompanyName(form.companyId, companiesById)} />
                <ReviewItem label="Unidade principal" value={resolveUnitName(form.unitId, unitsById)} />
                <ReviewItem
                  label="Setor"
                  value={resolveSectorName(selectedPos?.sectorId || form.sectorId, sectorsById)}
                />
                <ReviewItem
                  label="Cargo / Posto"
                  value={
                    form.allocationMode === "NEW_POSITION"
                      ? `Novo posto — ${resolveRoleName(form.roleId, rolesById)}`
                      : selectedPos
                        ? formatPositionDisplay(selectedPos, rolesById)
                        : "—"
                  }
                />
                <ReviewItem
                  label="Jornada"
                  value={
                    selectedShift
                      ? `${selectedShift.name} (${selectedShift.entryTime}–${selectedShift.effectiveExitTime || selectedShift.exitBaseTime})`
                      : "—"
                  }
                />
                <ReviewItem
                  label="Regra de escala"
                  value={selectedRule ? selectedRule.name : "—"}
                />
                <ReviewItem label="Início da vigência" value={formatDateBR(form.effectiveStartDate || form.hireDate)} />
                {(form.isSharedRateio || selectedPos?.isSharedRateio) && (
                  <ReviewItem
                    label="Rateio multiunidade"
                    value={formatRateioUnitsDisplay(effectiveAuthUnits, unitsById)}
                  />
                )}
              </ReviewSection>

              <ReviewSection title="4. Dados complementares" stepIndex={3} onEdit={setStep}>
                <ReviewItem label="Telefone" value={personalData.phone} />
                <ReviewItem label="E-mail corporativo" value={personalData.corporateEmail} />
                <ReviewItem label="E-mail pessoal" value={personalData.personalEmail} />
                <ReviewItem
                  label="Endereço residencial"
                  value={hasAddressInput ? "Informado (protegido por LGPD)" : "Não informado"}
                />
                <ReviewItem
                  label="Contato de emergência"
                  value={
                    hasEmergencyInput
                      ? personalData.emergencyContact.name || "Informado"
                      : "Não informado"
                  }
                />
                <ReviewItem label="Observações" value={form.notes} />
              </ReviewSection>
            </div>
          </section>
        )}

        {/* Rodapé de navegação */}
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 10,
            paddingTop: 6,
          }}
        >
          <div>
            <Button type="button" variant="ghost" onClick={requestCancel} disabled={submitting}>
              Cancelar
            </Button>
          </div>

          <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
            {step > 0 && (
              <Button
                type="button"
                variant="secondary"
                icon="chevronLeft"
                onClick={handlePrevStep}
                disabled={submitting}
              >
                Voltar
              </Button>
            )}

            {step < STEPS.length - 1 ? (
              <Button
                type="button"
                variant="primary"
                onClick={handleNextStep}
                disabled={submitting}
              >
                {step === 3 ? "Revisar cadastro" : "Continuar"}
              </Button>
            ) : (
              <Button type="submit" variant="primary" icon="check" loading={submitting} disabled={submitting}>
                Cadastrar colaborador
              </Button>
            )}
          </div>
        </div>
      </form>

      <ConfirmDialog
        open={confirmCancelOpen}
        onClose={() => setConfirmCancelOpen(false)}
        onConfirm={() => {
          setConfirmCancelOpen(false);
          if (onCancel) onCancel();
        }}
        title="Descartar cadastro em andamento?"
        description="As informações preenchidas ainda não foram salvas no sistema. Deseja realmente sair desta tela?"
        confirmLabel="Descartar e voltar"
        danger
      />
    </div>
  );
}
