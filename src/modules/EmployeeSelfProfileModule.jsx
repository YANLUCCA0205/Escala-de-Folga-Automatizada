// =============================================================================
// MEU PERFIL E INFORMAÇÕES PESSOAIS (Exclusivo perfil EMPLOYEE — escopo SELF)
// Exibe apenas os dados funcionais e pessoais do próprio colaborador vinculado.
// =============================================================================

import { useState, useEffect, useMemo } from "react";
import { ErpRepository } from "../services/erpRepository.js";
import { getActiveAllocationOnDate, formatShiftScheduleDisplay } from "../domain/scheduleEngine.js";
import { PageHeader, Badge, Alert, Spinner } from "../ui/index.jsx";

function Panel({ title, subtitle, children }) {
  return (
    <section className="erp-surface" style={{ overflow: "hidden" }}>
      {title && (
        <div
          style={{
            padding: "10px 14px",
            borderBottom: "1px solid var(--erp-border)",
            background: "var(--erp-surface-subtle)",
          }}
        >
          <div style={{ fontSize: "var(--erp-text-sm)", fontWeight: 700, color: "var(--erp-ink)" }}>
            {title}
          </div>
          {subtitle && (
            <div style={{ fontSize: "var(--erp-text-xs)", color: "var(--erp-ink-muted)", marginTop: 1 }}>
              {subtitle}
            </div>
          )}
        </div>
      )}
      <div style={{ padding: "12px 14px" }}>{children}</div>
    </section>
  );
}

function fmtDateBR(iso) {
  if (!iso || typeof iso !== "string") return "—";
  const parts = iso.slice(0, 10).split("-");
  if (parts.length !== 3) return iso;
  return `${parts[2]}/${parts[1]}/${parts[0]}`;
}

export default function EmployeeSelfProfileModule({
  db,
  currentUser,
  selectedYearMonth,
  supabaseClient = null,
}) {
  const [piiData, setPiiData] = useState(null);
  const [loadingPii, setLoadingPii] = useState(false);

  const employee = useMemo(() => {
    const linkedId = currentUser?.linkedEmployeeId;
    if (linkedId) {
      return (db?.employees || []).find((e) => e.id === linkedId) || null;
    }
    return (db?.employees || [])[0] || null;
  }, [db?.employees, currentUser?.linkedEmployeeId]);

  const unit = useMemo(
    () => (db?.units || []).find((u) => u.id === employee?.homeUnitId) || null,
    [db?.units, employee?.homeUnitId]
  );

  const allocation = useMemo(() => {
    if (!employee) return null;
    const refDate = `${selectedYearMonth || new Date().toISOString().slice(0, 7)}-01`;
    return (
      getActiveAllocationOnDate(db?.allocations || [], employee.id, refDate) ||
      (db?.allocations || []).find((a) => a.employeeId === employee.id) ||
      null
    );
  }, [db?.allocations, employee, selectedYearMonth]);

  const sector = useMemo(
    () => (db?.sectors || []).find((s) => s.id === allocation?.sectorId) || null,
    [db?.sectors, allocation?.sectorId]
  );
  const roleObj = useMemo(
    () => (db?.roles || []).find((r) => r.id === allocation?.roleId) || null,
    [db?.roles, allocation?.roleId]
  );
  const shiftObj = useMemo(
    () => (db?.workShifts || []).find((s) => s.id === allocation?.workShiftId) || null,
    [db?.workShifts, allocation?.workShiftId]
  );
  const ruleObj = useMemo(
    () => (db?.scheduleRules || []).find((r) => r.id === allocation?.scheduleRuleId) || null,
    [db?.scheduleRules, allocation?.scheduleRuleId]
  );

  useEffect(() => {
    if (!employee || !supabaseClient) return;
    let active = true;
    Promise.resolve()
      .then(() => {
        if (!active) return null;
        setLoadingPii(true);
        return ErpRepository.getEmployeePersonalData(supabaseClient, {
          employeeId: employee.id,
          unitId: employee.homeUnitId,
        });
      })
      .then((res) => {
        if (active) setPiiData(res);
      })
      .catch(() => {})
      .finally(() => {
        if (active) setLoadingPii(false);
      });
    return () => {
      active = false;
    };
  }, [employee, supabaseClient]);

  if (!employee) {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        <PageHeader title="Meus Dados" subtitle="Consulta individual do colaborador." />
        <Alert tone="warning" title="Vínculo individual não localizado">
          Sua conta ainda não possui colaborador vinculado. Solicite ao MASTER ou ao RH a revisão do vínculo cadastral.
        </Alert>
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <PageHeader
        title="Meus Dados"
        subtitle="Informações individuais do seu vínculo, turno contratual e cadastro pessoal."
        meta={<Badge tone="neutral">{employee.registrationCode}</Badge>}
      />

      <Panel title="Vínculo funcional e escala" subtitle="Dados do posto, unidade, setor e jornada contratual.">
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 12 }}>
          <InfoBox label="Nome completo" value={employee.fullName} />
          <InfoBox label="Matrícula interna" value={employee.registrationCode} />
          <InfoBox label="Unidade" value={unit?.name || employee.homeUnitId || "—"} />
          <InfoBox label="Setor" value={sector?.name || "—"} />
          <InfoBox label="Função / Cargo" value={roleObj?.name || "—"} />
          <InfoBox
            label="Jornada contratual"
            value={shiftObj ? formatShiftScheduleDisplay(shiftObj).fullText : "—"}
          />
          <InfoBox
            label="Regra de escala"
            value={ruleObj ? `${ruleObj.code} — ${ruleObj.name}` : "—"}
          />
          <InfoBox label="Data de admissão" value={fmtDateBR(employee.hireDate)} />
        </div>
      </Panel>

      <Panel title="Informações pessoais cadastradas" subtitle="Consulta restrita ao colaborador autenticado.">
        {loadingPii ? (
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Spinner size={16} />
            <span style={{ fontSize: 13 }}>Carregando suas informações...</span>
          </div>
        ) : !piiData ? (
          <div style={{ fontSize: 13, color: "var(--erp-ink-muted)" }}>
            Não há dados pessoais complementares registrados para exibição. Para atualizações cadastrais, procure o DP/RH.
          </div>
        ) : (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 12 }}>
            <InfoBox label="CPF" value={piiData.cpf || "—"} />
            <InfoBox label="Data de nascimento" value={fmtDateBR(piiData.birthDate)} />
            <InfoBox label="Telefone" value={piiData.phone || "—"} />
            <InfoBox label="E-mail corporativo" value={piiData.corporateEmail || "—"} />
            <InfoBox label="E-mail pessoal" value={piiData.personalEmail || "—"} />
            <InfoBox
              label="Cidade / UF"
              value={
                piiData.address?.city
                  ? `${piiData.address.city}${piiData.address.state ? `/${piiData.address.state}` : ""}`
                  : "—"
              }
            />
          </div>
        )}
      </Panel>
    </div>
  );
}

function InfoBox({ label, value }) {
  return (
    <div style={{ padding: "8px 10px", borderRadius: 6, background: "var(--erp-surface-subtle)", border: "1px solid var(--erp-border)" }}>
      <div style={{ fontSize: 11, fontWeight: 700, color: "var(--erp-ink-muted)", textTransform: "uppercase" }}>
        {label}
      </div>
      <div style={{ fontSize: 13, fontWeight: 600, marginTop: 2 }}>{value}</div>
    </div>
  );
}
