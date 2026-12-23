// =============================================================================
// CENTRAL DE SUGESTÕES DE TROCA DE FOLGAS (RH e Diretoria de RH)
// - Configuração administrativa "Permitir sugestões de troca de folgas"
//   controlada exclusivamente pela Diretoria de RH (HR_DIRECTOR)
// - Análise comparativa (escala original vs proposta) + revalidação ao vivo
// - Aprovação transacional com verificação de concorrência, revisão e status
// =============================================================================

import { useState, useEffect, useCallback, useMemo } from "react";
import {
  ErpRepository,
  hasPermission,
  ROLE_METADATA,
} from "../services/erpRepository.js";
import { updateSystemSetting } from "../services/authService.js";
import { partitionKey } from "../services/partitionCodec.js";
import {
  getNextYearMonth,
  evaluateBilateralRestSwap,
  validateMonthlyScheduleChecklist,
  computeEmployeeRotationRanks,
} from "../domain/scheduleEngine.js";
import {
  PageHeader,
  Tabs,
  Button,
  Badge,
  Alert,
  Field,
  TextInput,
  Dialog,
  EmptyState,
  Spinner,
} from "../ui/index.jsx";

function Panel({ title, subtitle, action, children }) {
  return (
    <section
      className="erp-surface"
      style={{ overflow: "hidden" }}
    >
      {(title || action) && (
        <div
          style={{
            padding: "10px 14px",
            borderBottom: "1px solid var(--erp-border)",
            background: "var(--erp-surface-subtle)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            flexWrap: "wrap",
          }}
        >
          <div>
            {title && (
              <div style={{ fontSize: "var(--erp-text-sm)", fontWeight: 700, color: "var(--erp-ink)" }}>
                {title}
              </div>
            )}
            {subtitle && (
              <div style={{ fontSize: "var(--erp-text-xs)", color: "var(--erp-ink-muted)", marginTop: 1 }}>
                {subtitle}
              </div>
            )}
          </div>
          {action && <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>{action}</div>}
        </div>
      )}
      <div style={{ padding: "12px 14px" }}>{children}</div>
    </section>
  );
}

const SWAP_STATUS_META = {
  PENDING: { label: "Pendente", tone: "warning" },
  IN_REVIEW: { label: "Em análise", tone: "info" },
  APPROVED: { label: "Aprovada", tone: "success" },
  REJECTED: { label: "Recusada", tone: "danger" },
  CLOSED_NO_CHANGE: { label: "Encerrada sem alteração", tone: "neutral" },
};

function fmtDateBR(iso) {
  if (!iso || typeof iso !== "string") return "—";
  const parts = iso.slice(0, 10).split("-");
  if (parts.length !== 3) return iso;
  return `${parts[2]}/${parts[1]}/${parts[0]}`;
}

export default function SwapRequestsCenterModule({
  initialScope,
  db,
  currentUser,
  effectiveRole = null,
  permissions = [],
  settings = {},
  onSettingsUpdated = null,
  supabaseClient = null,
  onReloadDatabase = null,
  onRefreshNotifications = null,
  onSelectUnitAndMonth = null,
  onNotify = null,
}) {
  const [allRequests, setRequests] = useState([]);
  const [scope, setScope] = useState(initialScope);
  const requests = useMemo(() => scope ? allRequests.filter(r =>
    r.unit_id === scope.unit && r.year_month === scope.month) : allRequests, [scope, allRequests]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [statusTab, setStatusTab] = useState(initialScope?.status || "PENDING");
  const [selectedReqId, setSelectedReqId] = useState(null);

  const [togglingSetting, setTogglingSetting] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [decisionNotes, setDecisionNotes] = useState("");
  const [rejectModalOpen, setRejectModalOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState("");
  const [actionError, setActionError] = useState("");

  const roleCode = effectiveRole || currentUser?.role || "HR";
  const canToggleFeature =
    roleCode === "HR_DIRECTOR" && hasPermission(permissions, "TOGGLE_SWAP_SUGGESTIONS");
  const canReview = hasPermission(permissions, "REVIEW_SCHEDULE_SWAPS");
  const swapFeatureEnabled = settings?.allow_swap_suggestions === true;

  const unitsById = useMemo(
    () => Object.fromEntries((db?.units || []).map((u) => [u.id, u])),
    [db?.units]
  );
  const sectorsById = useMemo(
    () => Object.fromEntries((db?.sectors || []).map((s) => [s.id, s])),
    [db?.sectors]
  );
  const rulesById = useMemo(
    () => Object.fromEntries((db?.scheduleRules || []).map((r) => [r.id, r])),
    [db?.scheduleRules]
  );
  const shiftsById = useMemo(
    () => Object.fromEntries((db?.workShifts || []).map((s) => [s.id, s])),
    [db?.workShifts]
  );
  const employeesById = useMemo(
    () => Object.fromEntries((db?.employees || []).map((e) => [e.id, e])),
    [db?.employees]
  );

  const loadRequests = useCallback(async () => {
    if (!supabaseClient) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError("");
    try {
      const rows = await ErpRepository.listSwapRequests(supabaseClient);
      setRequests(rows);
      setSelectedReqId((prev) => {
        if (prev && rows.some((r) => r.id === prev)) return prev;
        const firstPending = rows.find((r) => r.status === "PENDING" || r.status === "IN_REVIEW");
        return firstPending?.id || rows[0]?.id || null;
      });
    } catch (err) {
      setLoadError(err?.message || "Não foi possível carregar as solicitações de troca.");
    } finally {
      setLoading(false);
    }
  }, [supabaseClient]);

  useEffect(() => {
    Promise.resolve().then(() => {
      loadRequests();
    });
  }, [loadRequests]);

  const countsByStatus = useMemo(() => {
    const counts = {
      ALL: requests.length,
      PENDING: 0,
      IN_REVIEW: 0,
      APPROVED: 0,
      REJECTED: 0,
      CLOSED_NO_CHANGE: 0,
    };
    for (const r of requests) {
      if (counts[r.status] !== undefined) counts[r.status] += 1;
    }
    return counts;
  }, [requests]);

  const filteredRequests = useMemo(() => {
    if (statusTab === "ALL") return requests;
    return requests.filter((r) => r.status === statusTab);
  }, [requests, statusTab]);

  const selectedReq = useMemo(
    () =>
      filteredRequests.find((r) => r.id === selectedReqId) ||
      (!scope && requests.find((r) => r.id === selectedReqId)) ||
      filteredRequests[0] ||
      null,
    [filteredRequests, requests, selectedReqId, scope]
  );

  // Avaliação comparativa ao vivo contra a grade atual em memória
  const liveEvaluation = useMemo(() => {
    if (!selectedReq || !db) return null;
    const tEmp = employeesById[selectedReq.target_employee_id];
    const cEmp = employeesById[selectedReq.candidate_employee_id];
    if (!tEmp || !cEmp) return null;

    const unitId = selectedReq.unit_id;
    const ym = selectedReq.year_month;
    const nextYm = getNextYearMonth(ym);
    const monthEntries = (db.dailyEntriesByMonth?.[ym] || []).filter(
      (e) => !e.unitId || e.unitId === unitId
    );
    const nextEntries = (db.dailyEntriesByMonth?.[nextYm] || []).filter(
      (e) => !e.unitId || e.unitId === unitId
    );
    const marketCalByDate = Object.fromEntries(
      (db.marketCalendarDays || [])
        .filter((c) => !c.unitId || c.unitId === unitId)
        .map((c) => [c.calendarDate, c])
    );
    const rotRanks = computeEmployeeRotationRanks({
      employees: db.employees || [],
      allocations: db.allocations || [],
      workPositions: db.workPositions || [],
      ruleAssignments: db.ruleAssignments || [],
      rulesById,
      unitId,
      yearMonth: ym,
    });
    const cycleStatesByEmpId = Object.fromEntries(
      (db.cycleStates || []).filter((cs) => cs.yearMonth === ym).map((cs) => [cs.employeeId, cs])
    );

    const swapEval = evaluateBilateralRestSwap({
      targetEmp: tEmp,
      targetRestDate: String(selectedReq.target_rest_date).slice(0, 10),
      candidateEmp: cEmp,
      candidateRestDate: String(selectedReq.candidate_rest_date).slice(0, 10),
      monthEntries,
      nextYearMonth: nextYm,
      nextMonthEntries: nextEntries,
      allocations: db.allocations || [],
      ruleAssignments: db.ruleAssignments || [],
      rulesById,
      shiftsById,
      unavailabilityEvents: db.unavailabilityEvents || [],
      marketCalendarByDate: marketCalByDate,
      rotationRankByEmpId: rotRanks,
      cycleStatesByEmpId,
    });

    const checklist = validateMonthlyScheduleChecklist({
      unitId,
      yearMonth: ym,
      employees: db.employees || [],
      allocations: db.allocations || [],
      ruleAssignments: db.ruleAssignments || [],
      rulesById,
      shiftsById,
      sectorsById,
      unitSectors: db.unitSectors || [],
      unavailabilityEvents: db.unavailabilityEvents || [],
      marketCalendarByDate: marketCalByDate,
      monthEntries: swapEval.updatedMonthEntries || monthEntries,
      prevMonthEntries: [],
      cycleStates: db.cycleStates || [],
    });

    return {
      swapEval,
      checklist,
    };
  }, [selectedReq, db, employeesById, rulesById, shiftsById, sectorsById]);

  const handleToggleSwapFeature = async () => {
    if (!canToggleFeature || !supabaseClient) return;
    setTogglingSetting(true);
    try {
      const nextValue = !swapFeatureEnabled;
      const res = await updateSystemSetting(
        "allow_swap_suggestions",
        nextValue,
        settings?.maintenance_message || "",
        supabaseClient
      );
      if (!res?.ok) {
        throw new Error(res?.error || "Não foi possível atualizar a configuração.");
      }
      onSettingsUpdated?.({ ...(settings || {}), allow_swap_suggestions: nextValue });
      onNotify?.(
        nextValue
          ? 'Funcionalidade "Permitir sugestões de troca de folgas" HABILITADA para gerentes e líderes.'
          : 'Funcionalidade "Permitir sugestões de troca de folgas" DESABILITADA (histórico preservado).',
        "ok"
      );
    } catch (err) {
      onNotify?.(err?.message || "Apenas a Diretoria de RH pode alterar esta configuração.", "err");
    } finally {
      setTogglingSetting(false);
    }
  };

  const handleStartReview = async (req) => {
    if (!canReview || !supabaseClient || !req) return;
    setActionBusy(true);
    setActionError("");
    try {
      await ErpRepository.startSwapReview(supabaseClient, req.id);
      await loadRequests();
      await onRefreshNotifications?.();
      onNotify?.("Solicitação marcada como Em análise.", "ok");
    } catch (err) {
      setActionError(err?.message || "Erro ao iniciar análise.");
    } finally {
      setActionBusy(false);
    }
  };

  const handleReject = async (e) => {
    e.preventDefault();
    if (!canReview || !supabaseClient || !selectedReq) return;
    if (rejectReason.trim().length < 5) {
      setActionError("Informe uma justificativa com pelo menos 5 caracteres para recusar.");
      return;
    }
    setActionBusy(true);
    setActionError("");
    try {
      await ErpRepository.rejectSwapRequest(supabaseClient, selectedReq.id, rejectReason.trim());
      setRejectModalOpen(false);
      setRejectReason("");
      await loadRequests();
      await onRefreshNotifications?.();
      onNotify?.("Solicitação recusada e solicitante notificado.", "ok");
    } catch (err) {
      setActionError(err?.message || "Falha ao recusar solicitação.");
    } finally {
      setActionBusy(false);
    }
  };

  const handleApprove = async () => {
    if (!canReview || !supabaseClient || !selectedReq) return;
    setActionBusy(true);
    setActionError("");
    try {
      // Recarrega o estado autorizado direto do servidor para garantir revisão exata e revalidação sem dados obsoletos
      const fresh = await ErpRepository.loadAuthorizedDatabase(supabaseClient);
      const unitId = selectedReq.unit_id;
      const ym = selectedReq.year_month;
      const schedPartKey = partitionKey(unitId, "schedule", ym);
      const schedPart = fresh.partitionsMap.get(schedPartKey);
      const expectedRevision = fresh.revisionsByKey.get(schedPartKey) || 0;

      if (!schedPart) {
        throw new Error("A partição desta escala mensal não foi localizada no servidor.");
      }
      if (schedPart.monthlySchedule?.status === "PUBLISHED") {
        throw new Error("A escala correspondente já foi publicada oficialmente e não pode ser alterada.");
      }

      const freshEmployees = Object.fromEntries((fresh.db.employees || []).map((e) => [e.id, e]));
      const tEmp = freshEmployees[selectedReq.target_employee_id];
      const cEmp = freshEmployees[selectedReq.candidate_employee_id];
      if (!tEmp || !cEmp) {
        throw new Error("Um dos colaboradores envolvidos não está mais disponível nesta unidade.");
      }

      const freshRulesById = Object.fromEntries(
        (fresh.db.scheduleRules || []).map((r) => [r.id, r])
      );
      const freshShiftsById = Object.fromEntries(
        (fresh.db.workShifts || []).map((s) => [s.id, s])
      );
      const freshSectorsById = Object.fromEntries(
        (fresh.db.sectors || []).map((s) => [s.id, s])
      );
      const nextYm = getNextYearMonth(ym);
      const partEntries = Array.isArray(schedPart.entries) ? schedPart.entries : [];
      const nextEntries = (fresh.db.dailyEntriesByMonth?.[nextYm] || []).filter(
        (e) => !e.unitId || e.unitId === unitId
      );
      const marketCalByDate = Object.fromEntries(
        (fresh.db.marketCalendarDays || [])
          .filter((c) => !c.unitId || c.unitId === unitId)
          .map((c) => [c.calendarDate, c])
      );
      const rotRanks = computeEmployeeRotationRanks({
        employees: fresh.db.employees || [],
        allocations: fresh.db.allocations || [],
        workPositions: fresh.db.workPositions || [],
        ruleAssignments: fresh.db.ruleAssignments || [],
        rulesById: freshRulesById,
        unitId,
        yearMonth: ym,
      });
      const cycleStatesByEmpId = Object.fromEntries(
        (schedPart.cycleStates || [])
          .filter((cs) => cs.yearMonth === ym)
          .map((cs) => [cs.employeeId, cs])
      );

      const evalSwap = evaluateBilateralRestSwap({
        targetEmp: tEmp,
        targetRestDate: String(selectedReq.target_rest_date).slice(0, 10),
        candidateEmp: cEmp,
        candidateRestDate: String(selectedReq.candidate_rest_date).slice(0, 10),
        monthEntries: partEntries,
        nextYearMonth: nextYm,
        nextMonthEntries: nextEntries,
        allocations: fresh.db.allocations || [],
        ruleAssignments: fresh.db.ruleAssignments || [],
        rulesById: freshRulesById,
        shiftsById: freshShiftsById,
        unavailabilityEvents: fresh.db.unavailabilityEvents || [],
        marketCalendarByDate: marketCalByDate,
        rotationRankByEmpId: rotRanks,
        cycleStatesByEmpId,
      });

      if (!evalSwap.allowed) {
        throw new Error(
          evalSwap.blockedReason ||
            "A troca sugerida viola as restrições operacionais ou de descanso da escala."
        );
      }

      const checklistAfter = validateMonthlyScheduleChecklist({
        unitId,
        yearMonth: ym,
        employees: fresh.db.employees || [],
        allocations: fresh.db.allocations || [],
        ruleAssignments: fresh.db.ruleAssignments || [],
        rulesById: freshRulesById,
        shiftsById: freshShiftsById,
        sectorsById: freshSectorsById,
        unitSectors: fresh.db.unitSectors || [],
        unavailabilityEvents: fresh.db.unavailabilityEvents || [],
        marketCalendarByDate: marketCalByDate,
        monthEntries: evalSwap.updatedMonthEntries,
        prevMonthEntries: [],
        cycleStates: schedPart.cycleStates || [],
      });

      if ((checklistAfter.blockingErrors || []).length > 0) {
        const firstErr = checklistAfter.blockingErrors[0];
        throw new Error(
          `Aprovação bloqueada após revalidação da escala: ${firstErr?.message || firstErr?.title || "conflito operacional"}`
        );
      }

      const updatedScheduleData = {
        monthlySchedule: schedPart.monthlySchedule || {
          id: `MS_${unitId}_${ym}`,
          unitId,
          yearMonth: ym,
          status: "DRAFT",
          versionNumber: 1,
        },
        entries: evalSwap.updatedMonthEntries,
        cycleStates: schedPart.cycleStates || [],
      };

      await ErpRepository.approveSwapRequest(supabaseClient, {
        requestId: selectedReq.id,
        updatedScheduleData,
        expectedRevision,
        decisionNotes: decisionNotes.trim() || null,
        allowRevalidated: Boolean(selectedReq.is_stale),
      });

      setDecisionNotes("");
      await loadRequests();
      await onReloadDatabase?.();
      onNotify?.("Solicitação aprovada e escala atualizada transacionalmente.", "ok");
    } catch (err) {
      const msg = err?.message || "Não foi possível aprovar a solicitação de troca.";
      setActionError(msg);
      onNotify?.(msg, "err");
    } finally {
      setActionBusy(false);
    }
  };

  const tabItems = [
    { id: "PENDING", label: "Pendentes", badge: countsByStatus.PENDING },
    { id: "IN_REVIEW", label: "Em análise", badge: countsByStatus.IN_REVIEW },
    { id: "APPROVED", label: "Aprovadas", badge: countsByStatus.APPROVED },
    { id: "REJECTED", label: "Recusadas", badge: countsByStatus.REJECTED },
    { id: "CLOSED_NO_CHANGE", label: "Encerradas", badge: countsByStatus.CLOSED_NO_CHANGE },
    { id: "ALL", label: "Histórico completo", badge: countsByStatus.ALL },
  ];

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <PageHeader
        title="Central de sugestões de troca de folgas"
        subtitle="Análise, comparação original versus proposta e aprovação exclusiva pelo RH sobre escalas."
        meta={
          <Badge tone={swapFeatureEnabled ? "success" : "neutral"}>
            {swapFeatureEnabled
              ? "Sugestões habilitadas"
              : "Sugestões desabilitadas (padrão)"}
          </Badge>
        }
        actions={
          <Button variant="secondary" icon="refresh" onClick={loadRequests} disabled={loading}>
            Atualizar
          </Button>
        }
      />

      {/* Configuração persistente: Permitir sugestões de troca de folgas (exclusiva da Diretoria de RH) */}
      <Panel
        title="Permitir sugestões de troca de folgas"
        subtitle={
          canToggleFeature
            ? "Controle administrativo exclusivo da Diretoria de RH para habilitar ou suspender novas solicitações de gerentes e líderes."
            : "Configuração controlada exclusivamente pela Diretoria de RH. O histórico existente permanece preservado."
        }
        action={
          canToggleFeature ? (
            <Button
              variant={swapFeatureEnabled ? "secondary" : "primary"}
              size="sm"
              icon={swapFeatureEnabled ? "lock" : "check"}
              loading={togglingSetting}
              onClick={handleToggleSwapFeature}
            >
              {swapFeatureEnabled ? "Desabilitar sugestões" : "Habilitar sugestões"}
            </Button>
          ) : (
            <Badge tone={swapFeatureEnabled ? "success" : "neutral"}>
              {swapFeatureEnabled ? "Habilitada pela Diretoria de RH" : "Desabilitada pela Diretoria de RH"}
            </Badge>
          )
        }
      >
        <div style={{ fontSize: 12.5, color: "var(--erp-ink-secondary)" }}>
          {swapFeatureEnabled
            ? "Gerentes de Loja e Líderes de Setor podem encaminhar sugestões de troca diretamente pela grade de escalas. Nenhuma alteração ocorre antes da aprovação do RH."
            : "Enquanto desabilitada, gerentes e líderes não visualizam ferramentas de solicitação e novas criações ficam bloqueadas na API, preservando o histórico para consulta e auditoria."}
        </div>
      </Panel>

      {loadError && <Alert tone="danger">{loadError}</Alert>}

      {scope && <div>Filtro do painel · {db.units.find(u => u.id === scope.unit)?.name} · {scope.month}{" "}
        <button className="erp-btn" onClick={() => setScope(null)}>Limpar filtro</button></div>}
      <Tabs
        items={tabItems}
        activeId={statusTab}
        onChange={setStatusTab}
        ariaLabel="Filtro por status das solicitações"
      />

      {loading ? (
        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: 24 }}>
          <Spinner size={18} />
          <span style={{ fontSize: 13 }}>Carregando solicitações...</span>
        </div>
      ) : filteredRequests.length === 0 ? (
        <EmptyState
          icon="swap"
          title="Nenhuma solicitação nesta categoria"
          description="As sugestões encaminhadas por gerentes e líderes aparecerão aqui para análise do RH."
        />
      ) : (
        <div style={{ display: "grid", gridTemplateColumns: "minmax(300px, 0.95fr) minmax(360px, 1.35fr)", gap: 14, alignItems: "start" }}>
          <div className="erp-surface" style={{ padding: 10, display: "flex", flexDirection: "column", gap: 8, maxHeight: 620, overflowY: "auto" }}>
            {filteredRequests.map((req) => {
              const stMeta = SWAP_STATUS_META[req.status] || { label: req.status, tone: "neutral" };
              const isSelected = selectedReq?.id === req.id;
              const unitName = unitsById[req.unit_id]?.name || req.unit_id;
              return (
                <button
                  key={req.id}
                  type="button"
                  onClick={() => {
                    setSelectedReqId(req.id);
                    setActionError("");
                  }}
                  style={{
                    textAlign: "left",
                    padding: "10px 12px",
                    borderRadius: 8,
                    border: isSelected ? "2px solid var(--erp-brand-blue)" : "1px solid var(--erp-border)",
                    background: isSelected ? "var(--erp-surface-subtle)" : "var(--erp-surface)",
                    cursor: "pointer",
                    display: "flex",
                    flexDirection: "column",
                    gap: 4,
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 6, alignItems: "center" }}>
                    <strong style={{ fontSize: 13 }}>{unitName} · {req.year_month}</strong>
                    <Badge tone={stMeta.tone}>{stMeta.label}</Badge>
                  </div>
                  <div style={{ fontSize: 12.5, fontWeight: 600 }}>
                    {req.target_employee_name} ({fmtDateBR(req.target_rest_date)}) x {req.candidate_employee_name} ({fmtDateBR(req.candidate_rest_date)})
                  </div>
                  <div style={{ fontSize: 11.5, color: "var(--erp-ink-muted)" }}>
                    Solicitante: {req.requester_name} ({ROLE_METADATA[req.requester_role]?.shortLabel || req.requester_role})
                  </div>
                </button>
              );
            })}
          </div>

          {selectedReq && (
            <Panel
              title="Detalhes e comparação na escala"
              subtitle={`Versão #${selectedReq.schedule_version} · Solicitada em ${new Date(selectedReq.created_at).toLocaleString("pt-BR")}`}
              action={
                onSelectUnitAndMonth && (
                  <Button
                    variant="secondary"
                    size="sm"
                    icon="calendar"
                    onClick={() => onSelectUnitAndMonth(selectedReq.unit_id, selectedReq.year_month)}
                  >
                    Consultar escala
                  </Button>
                )
              }
            >
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                {actionError && <Alert tone="danger">{actionError}</Alert>}

                {selectedReq.current_schedule_status === "PUBLISHED" &&
                  (selectedReq.status === "PENDING" || selectedReq.status === "IN_REVIEW") && (
                    <Alert tone="warning" title="Escala já publicada oficialmente">
                      Esta escala já foi publicada e bloqueada contra alterações.
                    </Alert>
                  )}

                {selectedReq.is_stale &&
                  (selectedReq.status === "PENDING" || selectedReq.status === "IN_REVIEW") && (
                    <Alert tone="warning" title="Escala modificada após a solicitação">
                      A revisão da escala mudou desde o envio (v{selectedReq.schedule_revision} → v{selectedReq.current_schedule_revision}). A aprovação executará a revalidação ao vivo.
                    </Alert>
                  )}

                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, fontSize: 12.5 }}>
                  <div>
                    <div style={{ fontSize: 11, color: "var(--erp-ink-muted)", fontWeight: 700 }}>UNIDADE / SETOR</div>
                    <div>
                      <strong>{unitsById[selectedReq.unit_id]?.name || selectedReq.unit_id}</strong>
                      {" · "}
                      {sectorsById[selectedReq.target_sector_id]?.name || selectedReq.target_sector_id}
                    </div>
                  </div>
                  <div>
                    <div style={{ fontSize: 11, color: "var(--erp-ink-muted)", fontWeight: 700 }}>SOLICITANTE</div>
                    <div>
                      <strong>{selectedReq.requester_name}</strong> ({ROLE_METADATA[selectedReq.requester_role]?.label || selectedReq.requester_role})
                    </div>
                  </div>
                </div>

                <div style={{ border: "1px solid var(--erp-border)", borderRadius: 8, padding: 10, background: "var(--erp-surface-subtle)" }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: "var(--erp-ink-muted)", marginBottom: 4 }}>
                    MOTIVO DA SOLICITAÇÃO
                  </div>
                  <div style={{ fontSize: 13 }}>{selectedReq.reason}</div>
                </div>

                {/* Comparação Original vs Proposta */}
                <div className="erp-table-wrap">
                  <table className="erp-table">
                    <thead>
                      <tr>
                        <th>Colaborador</th>
                        <th>Escala original</th>
                        <th>Escala proposta</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr>
                        <td style={{ fontWeight: 600 }}>{selectedReq.target_employee_name}</td>
                        <td>
                          Folga em <strong>{fmtDateBR(selectedReq.target_rest_date)}</strong> · Trabalho em {fmtDateBR(selectedReq.candidate_rest_date)}
                        </td>
                        <td>
                          Folga em <strong>{fmtDateBR(selectedReq.candidate_rest_date)}</strong> · Trabalho em {fmtDateBR(selectedReq.target_rest_date)}
                        </td>
                      </tr>
                      <tr>
                        <td style={{ fontWeight: 600 }}>{selectedReq.candidate_employee_name}</td>
                        <td>
                          Folga em <strong>{fmtDateBR(selectedReq.candidate_rest_date)}</strong> · Trabalho em {fmtDateBR(selectedReq.target_rest_date)}
                        </td>
                        <td>
                          Folga em <strong>{fmtDateBR(selectedReq.target_rest_date)}</strong> · Trabalho em {fmtDateBR(selectedReq.candidate_rest_date)}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>

                {liveEvaluation && (
                  <Alert
                    tone={
                      liveEvaluation.swapEval?.allowed &&
                      (liveEvaluation.checklist?.blockingErrors || []).length === 0
                        ? "info"
                        : "danger"
                    }
                    title="Impacto previsto na escala (simulação ao vivo)"
                  >
                    {!liveEvaluation.swapEval?.allowed ? (
                      <div>{liveEvaluation.swapEval.blockedReason}</div>
                    ) : (liveEvaluation.checklist?.blockingErrors || []).length > 0 ? (
                      <div>{liveEvaluation.checklist.blockingErrors[0]?.message}</div>
                    ) : (
                      <div>
                        Nenhuma violação estrutural detectada no checklist da competência.
                        {liveEvaluation.swapEval?.hasShiftPeriodMismatch &&
                          ` Turnos distintos: ${liveEvaluation.swapEval.targetShiftPeriod} x ${liveEvaluation.swapEval.candidateShiftPeriod}.`}
                      </div>
                    )}
                  </Alert>
                )}

                {selectedReq.decision_notes && (
                  <Alert tone="neutral" title="Observações da decisão do RH">
                    {selectedReq.decision_notes}
                  </Alert>
                )}

                {selectedReq.closed_reason && (
                  <Alert tone="neutral" title="Motivo do encerramento automático">
                    {selectedReq.closed_reason}
                  </Alert>
                )}

                {canReview && (selectedReq.status === "PENDING" || selectedReq.status === "IN_REVIEW") && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 10, paddingTop: 6, borderTop: "1px solid var(--erp-border)" }}>
                    <Field label="Observações sobre a decisão (opcional na aprovação)">
                      {(id) => (
                        <TextInput
                          id={id}
                          value={decisionNotes}
                          onChange={(e) => setDecisionNotes(e.target.value)}
                          placeholder="Registro de análise do RH para auditoria..."
                        />
                      )}
                    </Field>
                    <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 }}>
                      {selectedReq.status === "PENDING" && (
                        <Button
                          variant="secondary"
                          icon="clock"
                          loading={actionBusy}
                          onClick={() => handleStartReview(selectedReq)}
                        >
                          Iniciar análise
                        </Button>
                      )}
                      <Button
                        variant="danger"
                        icon="x"
                        disabled={actionBusy}
                        onClick={() => {
                          setActionError("");
                          setRejectReason("");
                          setRejectModalOpen(true);
                        }}
                      >
                        Recusar solicitação
                      </Button>
                      <Button
                        variant="primary"
                        icon="check"
                        loading={actionBusy}
                        disabled={selectedReq.current_schedule_status === "PUBLISHED"}
                        onClick={handleApprove}
                      >
                        Aprovar e aplicar na escala
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            </Panel>
          )}
        </div>
      )}

      <Dialog
        open={rejectModalOpen}
        onClose={() => !actionBusy && setRejectModalOpen(false)}
        title="Recusar solicitação de troca de folgas"
        size="md"
        footer={
          <>
            <Button variant="secondary" onClick={() => setRejectModalOpen(false)} disabled={actionBusy}>
              Cancelar
            </Button>
            <Button variant="danger" onClick={handleReject} loading={actionBusy}>
              Confirmar recusa
            </Button>
          </>
        }
      >
        <form onSubmit={handleReject} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <p style={{ margin: 0, fontSize: 13, color: "var(--erp-ink-secondary)" }}>
            A justificativa da recusa será registrada em auditoria e exibida ao solicitante na seção Minhas Solicitações.
          </p>
          <Field label="Justificativa obrigatória da recusa" required>
            {(id) => (
              <textarea
                id={id}
                rows={3}
                className="erp-textarea"
                value={rejectReason}
                onChange={(e) => setRejectReason(e.target.value)}
                placeholder="Explique o motivo da recusa (mínimo 5 caracteres)..."
                required
              />
            )}
          </Field>
        </form>
      </Dialog>
    </div>
  );
}
