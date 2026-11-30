// =============================================================================
// PÁGINA DEDICADA — CADASTRO PROFISSIONAL DE COLABORADOR
// Organizada em 7 seções lógicas com distinção entre campos obrigatórios e opcionais,
// geração automática de matrícula no backend e proteção LGPD de dados pessoais.
// =============================================================================

import { useState, useMemo } from "react";
import {
  PageHeader,
  Button,
  Field,
  TextInput,
  Select,
  Alert,
  Badge,
  Icon,
} from "../../ui/index.jsx";
import { ErpRepository } from "../../services/erpRepository.js";
import {
  BR_STATES,
  CONTRACT_TYPES,
  formatCpf,
  formatCep,
  formatPhone,
  formatPositionDisplay,
  formatRateioUnitsDisplay,
  resolveSectorName,
  resolveUnitName,
  validateEmployeeCreation,
} from "../../domain/employeeDomain.js";
import { createSequentialPositions } from "../../domain/scheduleEngine.js";

function SectionCard({ title, subtitle, children }) {
  return (
    <section className="erp-surface" style={{ overflow: "hidden" }}>
      <div
        style={{
          padding: "12px 18px",
          borderBottom: "1px solid var(--erp-border)",
          background: "var(--erp-surface-subtle)",
        }}
      >
        <h2 style={{ margin: 0, fontSize: "var(--erp-text-md)", fontWeight: 700, color: "var(--erp-ink)" }}>
          {title}
        </h2>
        {subtitle && (
          <p style={{ margin: "2px 0 0", fontSize: "var(--erp-text-xs)", color: "var(--erp-ink-muted)" }}>
            {subtitle}
          </p>
        )}
      </div>
      <div className="erp-surface-body">{children}</div>
    </section>
  );
}

const GRID_STYLE = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
  gap: 14,
  alignItems: "start",
};

export default function EmployeeCreatePage({
  db,
  selectedUnitId,
  availableUnits = [],
  activeReferenceDate,
  supabaseClient = null,
  onMutateDb,
  onCancel,
  onCreated,
  onNotify = null,
}) {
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

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [errors, setErrors] = useState({});

  const [form, setForm] = useState(() => ({
    fullName: "",
    socialName: "",
    hireDate: activeReferenceDate || new Date().toISOString().slice(0, 10),
    contractType: "CLT",
    externalRegistrationCode: "",
    initialStatus: "ACTIVE",
    companyId: initialUnitObj?.companyId || db.companies?.[0]?.id || "",
    unitId: initialUnitId,
    sectorId: "",
    roleId: "",
    allocationMode: "EXISTING_POSITION", // 'EXISTING_POSITION' | 'NEW_POSITION'
    workPositionId: "",
    isSharedRateio: false,
    authorizedUnitIds: initialUnitId ? [initialUnitId] : [],
    workShiftId: db.workShifts?.[0]?.id || "",
    scheduleRuleId: db.scheduleRules?.[0]?.id || "",
    effectiveStartDate: activeReferenceDate || new Date().toISOString().slice(0, 10),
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

  // Unidades filtradas pela empresa selecionada
  const unitsForCompany = useMemo(() => {
    if (!form.companyId) return unitsList;
    const filtered = unitsList.filter((u) => !u.companyId || u.companyId === form.companyId);
    return filtered.length > 0 ? filtered : unitsList;
  }, [unitsList, form.companyId]);

  // Postos vagos na unidade selecionada (inclui postos compartilhados de rateio)
  const vacantPositions = useMemo(() => {
    const occupiedIds = new Set(
      (db.allocations || [])
        .filter((a) => !a.endDate || a.endDate >= (form.effectiveStartDate || form.hireDate))
        .map((a) => a.workPositionId)
    );
    return (db.workPositions || []).filter((p) => {
      if (occupiedIds.has(p.id) || p.status === "DEACTIVATED") return false;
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
  }, [db.allocations, db.workPositions, form.unitId, form.sectorId, form.roleId, form.effectiveStartDate, form.hireDate]);

  const selectedShift = shiftsById[form.workShiftId] || null;

  const setField = (key, value) => {
    setForm((prev) => ({ ...prev, [key]: value }));
    if (errors[key]) {
      setErrors((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  };

  const setPiiField = (key, value) => {
    setPersonalData((prev) => ({ ...prev, [key]: value }));
    if (errors[key]) {
      setErrors((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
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
    if (errors.workPositionId) {
      setErrors((prev) => {
        const next = { ...prev };
        delete next.workPositionId;
        return next;
      });
    }
  };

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
    if (
      Object.values(personalData.emergencyContact || {}).some((v) => String(v || "").trim() !== "")
    ) {
      return true;
    }
    if (Object.values(personalData.address || {}).some((v) => String(v || "").trim() !== "")) {
      return true;
    }
    return false;
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setSubmitError("");

    const validationForm = {
      ...form,
      // Quando o usuário escolhe criar novo posto inline, garante setor e cargo preenchidos
      workPositionId:
        form.allocationMode === "NEW_POSITION" ? "__PENDING_NEW__" : form.workPositionId,
    };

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
      const res = validateEmployeeCreation({ form: validationForm, personalData, db });
      nextErrors = res.errors;
    }

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      setSubmitError("Revise os campos destacados antes de concluir o cadastro.");
      return;
    }

    setSubmitting(true);
    try {
      const empId = `EMP_${Date.now()}_${Math.random().toString(36).slice(2, 6).toUpperCase()}`;

      // 1. Aloca matrícula interna automática no backend (única, permanente e protegida contra concorrência)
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

      // 2. Grava dados pessoais na tabela isolada (LGPD) antes de persistir o vínculo operacional
      if (supabaseClient && hasAnyPersonalInput()) {
        await ErpRepository.upsertEmployeePersonalData(supabaseClient, {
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
        });
      }

      const cleanExternal = String(form.externalRegistrationCode || "").trim();
      const effStart = form.effectiveStartDate || form.hireDate;
      const selectedPos =
        form.allocationMode === "EXISTING_POSITION"
          ? (db.workPositions || []).find((p) => p.id === form.workPositionId)
          : null;

      const isRateio = Boolean(form.isSharedRateio || selectedPos?.isSharedRateio);
      const authUnits = isRateio
        ? Array.from(
            new Set([
              form.unitId,
              ...(form.authorizedUnitIds || []),
              ...(selectedPos?.authorizedUnitIds || []),
            ].filter(Boolean))
          )
        : [form.unitId].filter(Boolean);

      onMutateDb({
        permission: "MANAGE_EMPLOYEES",
        module: "COLABORADORES",
        action: "ADMITIR_COLABORADOR",
        entityType: "EMPLOYEE",
        entityId: empId,
        unitId: form.unitId,
        summary: `Admitido colaborador ${form.fullName.trim().toUpperCase()} (${regCode}) na unidade ${resolveUnitName(form.unitId, unitsById)}.`,
        updater: (draft) => {
          let targetPos = selectedPos
            ? draft.workPositions.find((p) => p.id === selectedPos.id)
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

          if (!targetPos) return;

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

          draft.employees.push(newEmp);
          draft.allocations.push(newAlloc);
          if (!draft.ruleAssignments) draft.ruleAssignments = [];
          draft.ruleAssignments.push({
            id: `RA_${empId}_01`,
            employeeId: empId,
            ruleId: form.scheduleRuleId,
            effectiveFrom: effStart,
            effectiveTo: null,
            reason: "Admissão / Alocação Inicial",
          });
          targetPos.status = "FILLED";
        },
      });

      if (onCreated) onCreated(empId);
    } catch (err) {
      const msg = err?.message || "Não foi possível concluir o cadastro do colaborador.";
      setSubmitError(msg);
      if (onNotify) onNotify(msg, "err");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <PageHeader
        title="Cadastrar colaborador"
        subtitle="Preencha os dados cadastrais, contratuais, organizacionais e de jornada. Campos marcados com * são obrigatórios."
        meta={<Badge tone="brand">Matrícula interna automática</Badge>}
        actions={
          <Button variant="secondary" icon="chevronLeft" onClick={onCancel} disabled={submitting}>
            Voltar para colaboradores
          </Button>
        }
      />

      {submitError && (
        <Alert tone="danger" title="Não foi possível concluir o cadastro">
          {submitError}
        </Alert>
      )}

      <form onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", gap: 16 }} noValidate>
        {/* 1. IDENTIFICAÇÃO */}
        <SectionCard
          title="1. Identificação"
          subtitle="Identificação civil e registro interno permanente gerado automaticamente pelo sistema."
        >
          <div style={GRID_STYLE}>
            <Field
              label="Matrícula interna"
              hint="Gerada automaticamente no servidor ao salvar e não editável."
            >
              {() => (
                <div
                  style={{
                    height: "var(--erp-control-md)",
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    padding: "0 10px",
                    borderRadius: "var(--erp-radius-md)",
                    border: "1px dashed var(--erp-border-strong)",
                    background: "var(--erp-surface-subtle)",
                    fontSize: "var(--erp-text-xs)",
                    fontWeight: 600,
                    color: "var(--erp-ink-secondary)",
                  }}
                >
                  <Icon name="lock" size={14} />
                  <span>Geração automática (MAT-XXXXX)</span>
                </div>
              )}
            </Field>

            <Field label="Nome completo" required error={errors.fullName}>
              {(id) => (
                <TextInput
                  id={id}
                  value={form.fullName}
                  onChange={(e) => setField("fullName", e.target.value)}
                  placeholder="Nome completo conforme documento"
                  invalid={Boolean(errors.fullName)}
                />
              )}
            </Field>

            <Field label="Nome social" hint="Opcional">
              {(id) => (
                <TextInput
                  id={id}
                  value={form.socialName}
                  onChange={(e) => setField("socialName", e.target.value)}
                  placeholder="Se aplicável"
                />
              )}
            </Field>

            <Field label="CPF" hint="Opcional · Protegido por permissão" error={errors.cpf}>
              {(id) => (
                <TextInput
                  id={id}
                  value={personalData.cpf}
                  onChange={(e) => setPiiField("cpf", formatCpf(e.target.value))}
                  placeholder="000.000.000-00"
                  invalid={Boolean(errors.cpf)}
                />
              )}
            </Field>

            <Field label="RG" hint="Opcional · Protegido por permissão">
              {(id) => (
                <TextInput
                  id={id}
                  value={personalData.rg}
                  onChange={(e) => setPiiField("rg", e.target.value)}
                  placeholder="Número e órgão emissor"
                />
              )}
            </Field>

            <Field label="Data de nascimento" hint="Opcional" error={errors.birthDate}>
              {(id) => (
                <TextInput
                  id={id}
                  type="date"
                  value={personalData.birthDate}
                  onChange={(e) => setPiiField("birthDate", e.target.value)}
                  invalid={Boolean(errors.birthDate)}
                />
              )}
            </Field>
          </div>
        </SectionCard>

        {/* 2. CONTATO */}
        <SectionCard
          title="2. Contato"
          subtitle="Canais de comunicação e contato de emergência (opcionais e protegidos por controle de acesso)."
        >
          <div style={GRID_STYLE}>
            <Field label="Telefone">
              {(id) => (
                <TextInput
                  id={id}
                  value={personalData.phone}
                  onChange={(e) => setPiiField("phone", formatPhone(e.target.value))}
                  placeholder="(00) 00000-0000"
                />
              )}
            </Field>

            <Field label="E-mail pessoal" error={errors.personalEmail}>
              {(id) => (
                <TextInput
                  id={id}
                  type="email"
                  value={personalData.personalEmail}
                  onChange={(e) => setPiiField("personalEmail", e.target.value)}
                  placeholder="nome@exemplo.com"
                  invalid={Boolean(errors.personalEmail)}
                />
              )}
            </Field>

            <Field label="E-mail corporativo" error={errors.corporateEmail}>
              {(id) => (
                <TextInput
                  id={id}
                  type="email"
                  value={personalData.corporateEmail}
                  onChange={(e) => setPiiField("corporateEmail", e.target.value)}
                  placeholder="colaborador@empresa.com.br"
                  invalid={Boolean(errors.corporateEmail)}
                />
              )}
            </Field>

            <Field label="Contato de emergência (nome)" hint="Opcional">
              {(id) => (
                <TextInput
                  id={id}
                  value={personalData.emergencyContact.name}
                  onChange={(e) =>
                    setPiiField("emergencyContact", {
                      ...personalData.emergencyContact,
                      name: e.target.value,
                    })
                  }
                  placeholder="Nome do familiar ou responsável"
                />
              )}
            </Field>

            <Field label="Telefone de emergência" hint="Opcional">
              {(id) => (
                <TextInput
                  id={id}
                  value={personalData.emergencyContact.phone}
                  onChange={(e) =>
                    setPiiField("emergencyContact", {
                      ...personalData.emergencyContact,
                      phone: formatPhone(e.target.value),
                    })
                  }
                  placeholder="(00) 00000-0000"
                />
              )}
            </Field>

            <Field label="Parentesco / relação" hint="Opcional">
              {(id) => (
                <TextInput
                  id={id}
                  value={personalData.emergencyContact.relationship}
                  onChange={(e) =>
                    setPiiField("emergencyContact", {
                      ...personalData.emergencyContact,
                      relationship: e.target.value,
                    })
                  }
                  placeholder="Ex.: Cônjuge, Mãe, Irmão"
                />
              )}
            </Field>
          </div>
        </SectionCard>

        {/* 3. ENDEREÇO */}
        <SectionCard
          title="3. Endereço"
          subtitle="Endereço residencial do colaborador (opcional; pode ser complementado posteriormente)."
        >
          <div style={GRID_STYLE}>
            <Field label="CEP" error={errors.zipCode}>
              {(id) => (
                <TextInput
                  id={id}
                  value={personalData.address.zipCode}
                  onChange={(e) =>
                    setPiiField("address", {
                      ...personalData.address,
                      zipCode: formatCep(e.target.value),
                    })
                  }
                  placeholder="00000-000"
                  invalid={Boolean(errors.zipCode)}
                />
              )}
            </Field>

            <Field label="Logradouro">
              {(id) => (
                <TextInput
                  id={id}
                  value={personalData.address.street}
                  onChange={(e) =>
                    setPiiField("address", { ...personalData.address, street: e.target.value })
                  }
                  placeholder="Rua, Avenida, Travessa"
                />
              )}
            </Field>

            <Field label="Número">
              {(id) => (
                <TextInput
                  id={id}
                  value={personalData.address.number}
                  onChange={(e) =>
                    setPiiField("address", { ...personalData.address, number: e.target.value })
                  }
                  placeholder="Nº"
                />
              )}
            </Field>

            <Field label="Complemento">
              {(id) => (
                <TextInput
                  id={id}
                  value={personalData.address.complement}
                  onChange={(e) =>
                    setPiiField("address", { ...personalData.address, complement: e.target.value })
                  }
                  placeholder="Apartamento, bloco, casa"
                />
              )}
            </Field>

            <Field label="Bairro">
              {(id) => (
                <TextInput
                  id={id}
                  value={personalData.address.neighborhood}
                  onChange={(e) =>
                    setPiiField("address", { ...personalData.address, neighborhood: e.target.value })
                  }
                />
              )}
            </Field>

            <Field label="Cidade">
              {(id) => (
                <TextInput
                  id={id}
                  value={personalData.address.city}
                  onChange={(e) =>
                    setPiiField("address", { ...personalData.address, city: e.target.value })
                  }
                />
              )}
            </Field>

            <Field label="Estado">
              {(id) => (
                <Select
                  id={id}
                  value={personalData.address.state}
                  onChange={(e) =>
                    setPiiField("address", { ...personalData.address, state: e.target.value })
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
        </SectionCard>

        {/* 4. DADOS CONTRATUAIS */}
        <SectionCard
          title="4. Dados contratuais"
          subtitle="Informações de ingresso e vínculo contratual para controle operacional do Workforce."
        >
          <div style={GRID_STYLE}>
            <Field label="Data de admissão" required error={errors.hireDate}>
              {(id) => (
                <TextInput
                  id={id}
                  type="date"
                  value={form.hireDate}
                  onChange={(e) => {
                    const next = e.target.value;
                    setForm((prev) => ({
                      ...prev,
                      hireDate: next,
                      effectiveStartDate:
                        !prev.effectiveStartDate || prev.effectiveStartDate === prev.hireDate
                          ? next
                          : prev.effectiveStartDate,
                    }));
                  }}
                  invalid={Boolean(errors.hireDate)}
                />
              )}
            </Field>

            <Field label="Tipo de contrato">
              {(id) => (
                <Select
                  id={id}
                  value={form.contractType}
                  onChange={(e) => setField("contractType", e.target.value)}
                >
                  {CONTRACT_TYPES.map((ct) => (
                    <option key={ct.code} value={ct.code}>
                      {ct.label}
                    </option>
                  ))}
                </Select>
              )}
            </Field>

            <Field
              label="Matrícula externa (ERP / DP)"
              hint="Opcional · Identificador em sistema externo de pessoal"
              error={errors.externalRegistrationCode}
            >
              {(id) => (
                <TextInput
                  id={id}
                  value={form.externalRegistrationCode}
                  onChange={(e) => setField("externalRegistrationCode", e.target.value)}
                  placeholder="Ex.: DP-4021"
                  invalid={Boolean(errors.externalRegistrationCode)}
                />
              )}
            </Field>

            <Field label="Situação funcional inicial">
              {(id) => (
                <Select
                  id={id}
                  value={form.initialStatus}
                  onChange={(e) => setField("initialStatus", e.target.value)}
                >
                  <option value="ACTIVE">Ativo</option>
                </Select>
              )}
            </Field>
          </div>
        </SectionCard>

        {/* 5. DADOS ORGANIZACIONAIS */}
        <SectionCard
          title="5. Dados organizacionais"
          subtitle="Vínculo com empresa, unidade, setor, cargo, posto de alocação inicial e rateio multiunidade."
        >
          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <div style={GRID_STYLE}>
              <Field label="Empresa">
                {(id) => (
                  <Select
                    id={id}
                    value={form.companyId}
                    onChange={(e) => setField("companyId", e.target.value)}
                  >
                    {(db.companies || []).map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.tradeName || c.legalName}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>

              <Field label="Unidade principal" required error={errors.unitId}>
                {(id) => (
                  <Select
                    id={id}
                    value={form.unitId}
                    onChange={(e) => handleSelectUnit(e.target.value)}
                    invalid={Boolean(errors.unitId)}
                  >
                    <option value="">Selecione a unidade...</option>
                    {unitsForCompany.map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.name}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>

              <Field label="Setor" error={errors.sectorId}>
                {(id) => (
                  <Select
                    id={id}
                    value={form.sectorId}
                    onChange={(e) => {
                      setField("sectorId", e.target.value);
                      setField("workPositionId", "");
                    }}
                    invalid={Boolean(errors.sectorId)}
                  >
                    <option value="">
                      {form.allocationMode === "NEW_POSITION" ? "Selecione o setor..." : "Todos os setores"}
                    </option>
                    {(db.sectors || []).map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>

              <Field label="Cargo / função" error={errors.roleId}>
                {(id) => (
                  <Select
                    id={id}
                    value={form.roleId}
                    onChange={(e) => {
                      setField("roleId", e.target.value);
                      setField("workPositionId", "");
                    }}
                    invalid={Boolean(errors.roleId)}
                  >
                    <option value="">
                      {form.allocationMode === "NEW_POSITION" ? "Selecione o cargo..." : "Todos os cargos"}
                    </option>
                    {(db.roles || []).map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
            </div>

            <div style={GRID_STYLE}>
              <Field label="Forma de alocação inicial">
                {(id) => (
                  <Select
                    id={id}
                    value={form.allocationMode}
                    onChange={(e) => setField("allocationMode", e.target.value)}
                  >
                    <option value="EXISTING_POSITION">
                      Vincular a um posto / vaga disponível ({vacantPositions.length})
                    </option>
                    <option value="NEW_POSITION">
                      Criar novo posto operacional autorizado na unidade
                    </option>
                  </Select>
                )}
              </Field>

              {form.allocationMode === "EXISTING_POSITION" && (
                <Field
                  label="Posto / vaga disponível"
                  required
                  error={errors.workPositionId}
                >
                  {(id) => (
                    <Select
                      id={id}
                      value={form.workPositionId}
                      onChange={(e) => handleSelectPosition(e.target.value)}
                      invalid={Boolean(errors.workPositionId)}
                    >
                      <option value="">Selecione um posto vago...</option>
                      {vacantPositions.map((p) => (
                        <option key={p.id} value={p.id}>
                          {formatPositionDisplay(p, rolesById)} — {resolveSectorName(p.sectorId, sectorsById)}
                        </option>
                      ))}
                    </Select>
                  )}
                </Field>
              )}
            </div>

            <div
              style={{
                padding: "12px 14px",
                borderRadius: "var(--erp-radius-md)",
                border: "1px solid var(--erp-border)",
                background: "var(--erp-surface-subtle)",
                display: "flex",
                flexDirection: "column",
                gap: 10,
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
                  checked={form.isSharedRateio}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setForm((prev) => ({
                      ...prev,
                      isSharedRateio: checked,
                      authorizedUnitIds: checked
                        ? Array.from(new Set([prev.unitId, ...(prev.authorizedUnitIds || [])].filter(Boolean)))
                        : [prev.unitId].filter(Boolean),
                    }));
                  }}
                />
                <span>Colaborador em regime de rateio multiunidade</span>
              </label>

              {form.isSharedRateio && (
                <div>
                  <div style={{ fontSize: "var(--erp-text-xs)", color: "var(--erp-ink-secondary)", marginBottom: 6 }}>
                    Unidades autorizadas para atuação em rateio:
                  </div>
                  <div style={{ display: "flex", gap: 14, flexWrap: "wrap" }}>
                    {unitsList.map((u) => (
                      <label
                        key={u.id}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 6,
                          fontSize: "var(--erp-text-sm)",
                          cursor: "pointer",
                        }}
                      >
                        <input
                          type="checkbox"
                          checked={(form.authorizedUnitIds || []).includes(u.id)}
                          onChange={() => {
                            const cur = form.authorizedUnitIds || [];
                            const next = cur.includes(u.id)
                              ? cur.filter((x) => x !== u.id)
                              : [...cur, u.id];
                            setField("authorizedUnitIds", next);
                          }}
                        />
                        <span>{u.name}</span>
                      </label>
                    ))}
                  </div>
                  {errors.authorizedUnitIds && (
                    <div className="erp-field-error" style={{ marginTop: 4 }}>
                      {errors.authorizedUnitIds}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </SectionCard>

        {/* 6. JORNADA DE TRABALHO */}
        <SectionCard
          title="6. Jornada de trabalho"
          subtitle="Definição da jornada contratual, turno, regra de escala e início de vigência."
        >
          <div style={GRID_STYLE}>
            <Field label="Jornada contratual" required error={errors.workShiftId}>
              {(id) => (
                <Select
                  id={id}
                  value={form.workShiftId}
                  onChange={(e) => setField("workShiftId", e.target.value)}
                  invalid={Boolean(errors.workShiftId)}
                >
                  {(db.workShifts || []).map((sh) => (
                    <option key={sh.id} value={sh.id}>
                      {sh.name} ({sh.entryTime}–{sh.effectiveExitTime})
                    </option>
                  ))}
                </Select>
              )}
            </Field>

            <Field label="Turno" hint="Derivado da jornada contratual selecionada">
              {() => (
                <div
                  style={{
                    height: "var(--erp-control-md)",
                    display: "flex",
                    alignItems: "center",
                    padding: "0 10px",
                    borderRadius: "var(--erp-radius-md)",
                    border: "1px solid var(--erp-border)",
                    background: "var(--erp-surface-subtle)",
                    fontSize: "var(--erp-text-sm)",
                    fontWeight: 600,
                    color: "var(--erp-ink)",
                  }}
                >
                  {selectedShift ? `${selectedShift.shiftPeriod} (${selectedShift.entryTime} às ${selectedShift.effectiveExitTime})` : "—"}
                </div>
              )}
            </Field>

            <Field label="Regra de escala" required error={errors.scheduleRuleId}>
              {(id) => (
                <Select
                  id={id}
                  value={form.scheduleRuleId}
                  onChange={(e) => setField("scheduleRuleId", e.target.value)}
                  invalid={Boolean(errors.scheduleRuleId)}
                >
                  {(db.scheduleRules || []).map((rl) => (
                    <option key={rl.id} value={rl.id}>
                      {rl.code} — {rl.name}
                    </option>
                  ))}
                </Select>
              )}
            </Field>

            <Field label="Data de início da vigência" required error={errors.effectiveStartDate}>
              {(id) => (
                <TextInput
                  id={id}
                  type="date"
                  value={form.effectiveStartDate}
                  onChange={(e) => setField("effectiveStartDate", e.target.value)}
                  invalid={Boolean(errors.effectiveStartDate)}
                />
              )}
            </Field>

            <Field
              label="Data-âncora da última folga"
              hint="Opcional · Continuidade inicial de ciclos"
              error={errors.anchorLastRestDate}
            >
              {(id) => (
                <TextInput
                  id={id}
                  type="date"
                  value={form.anchorLastRestDate}
                  onChange={(e) => setField("anchorLastRestDate", e.target.value)}
                  invalid={Boolean(errors.anchorLastRestDate)}
                />
              )}
            </Field>
          </div>
        </SectionCard>

        {/* 7. INFORMAÇÕES COMPLEMENTARES */}
        <SectionCard
          title="7. Informações complementares"
          subtitle="Observações operacionais pertinentes ao acompanhamento do colaborador."
        >
          <Field label="Observações administrativas" hint="Opcional">
            {(id) => (
              <textarea
                id={id}
                rows={3}
                className="erp-textarea"
                value={form.notes}
                onChange={(e) => setField("notes", e.target.value)}
                placeholder="Anotações operacionais relevantes para a gestão de escalas e unidade..."
              />
            )}
          </Field>
        </SectionCard>

        <div
          style={{
            display: "flex",
            justifyContent: "flex-end",
            gap: 10,
            paddingTop: 4,
          }}
        >
          <Button variant="secondary" onClick={onCancel} disabled={submitting}>
            Cancelar
          </Button>
          <Button type="submit" variant="primary" icon="check" loading={submitting}>
            Concluir cadastro
          </Button>
        </div>
      </form>
    </div>
  );
}
