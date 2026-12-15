// =============================================================================
// MINHAS SOLICITAÇÕES DE TROCA DE FOLGAS (MANAGER e SECTOR_LEADER)
// Acompanhamento de solicitações enviadas ao RH sem modificar escalas diretamente.
// =============================================================================

import { useState, useEffect, useCallback, useMemo } from "react";
import { ErpRepository } from "../services/erpRepository.js";
import {
  PageHeader,
  Tabs,
  Button,
  Badge,
  Alert,
  EmptyState,
  Spinner,
} from "../ui/index.jsx";

const STATUS_META = {
  PENDING: { label: "Pendente", tone: "warning" },
  IN_REVIEW: { label: "Em análise pelo RH", tone: "info" },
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

export default function MySwapRequestsModule({
  db,
  swapSuggestionsEnabled = false,
  supabaseClient = null,
  onNavigate = null,
  onNotify = null,
}) {
  const [requests, setRequests] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [statusTab, setStatusTab] = useState("ALL");

  const unitsById = useMemo(
    () => Object.fromEntries((db?.units || []).map((u) => [u.id, u])),
    [db?.units]
  );

  const loadMyRequests = useCallback(async () => {
    if (!supabaseClient) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError("");
    try {
      const rows = await ErpRepository.listSwapRequests(supabaseClient);
      setRequests(rows);
    } catch (err) {
      const msg = err?.message || "Não foi possível carregar suas solicitações.";
      setLoadError(msg);
      onNotify?.(msg, "err");
    } finally {
      setLoading(false);
    }
  }, [supabaseClient, onNotify]);

  useEffect(() => {
    Promise.resolve().then(() => {
      loadMyRequests();
    });
  }, [loadMyRequests]);

  const counts = useMemo(() => {
    const c = { ALL: requests.length, PENDING: 0, IN_REVIEW: 0, APPROVED: 0, REJECTED: 0, CLOSED_NO_CHANGE: 0 };
    for (const r of requests) {
      if (c[r.status] !== undefined) c[r.status] += 1;
    }
    return c;
  }, [requests]);

  const filtered = useMemo(() => {
    if (statusTab === "ALL") return requests;
    return requests.filter((r) => r.status === statusTab);
  }, [requests, statusTab]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <PageHeader
        title="Minhas Solicitações"
        subtitle="Acompanhamento das sugestões de troca de folga encaminhadas ao RH."
        meta={
          <Badge tone="neutral">{requests.length} solicitação(ões)</Badge>
        }
        actions={
          <>
            <Button variant="secondary" icon="refresh" onClick={loadMyRequests} disabled={loading}>
              Atualizar
            </Button>
            {onNavigate && swapSuggestionsEnabled && (
              <Button variant="primary" icon="calendar" onClick={() => onNavigate("schedules")}>
                Ir para escalas
              </Button>
            )}
          </>
        }
      />

      {!swapSuggestionsEnabled && (
        <Alert tone="info" title="Novas sugestões temporariamente desabilitadas">
          A Diretoria de RH mantém desabilitado o envio de novas sugestões de troca de folgas.
          Suas solicitações históricas permanecem disponíveis abaixo para consulta.
        </Alert>
      )}

      {loadError && <Alert tone="danger">{loadError}</Alert>}

      <Tabs
        items={[
          { id: "ALL", label: "Todas", badge: counts.ALL },
          { id: "PENDING", label: "Pendentes", badge: counts.PENDING },
          { id: "IN_REVIEW", label: "Em análise", badge: counts.IN_REVIEW },
          { id: "APPROVED", label: "Aprovadas", badge: counts.APPROVED },
          { id: "REJECTED", label: "Recusadas", badge: counts.REJECTED },
          { id: "CLOSED_NO_CHANGE", label: "Encerradas", badge: counts.CLOSED_NO_CHANGE },
        ]}
        activeId={statusTab}
        onChange={setStatusTab}
        ariaLabel="Status das minhas solicitações"
      />

      {loading ? (
        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: 24 }}>
          <Spinner size={18} />
          <span style={{ fontSize: 13 }}>Carregando suas solicitações...</span>
        </div>
      ) : filtered.length === 0 ? (
        <EmptyState
          icon="swap"
          title="Nenhuma solicitação encontrada"
          description={
            swapSuggestionsEnabled
              ? "Quando habilitada, utilize a grade da escala mensal para encaminhar uma sugestão de troca ao RH."
              : "Não há solicitações registradas no momento."
          }
        />
      ) : (
        <div className="erp-table-wrap">
          <table className="erp-table">
            <thead>
              <tr>
                <th>Competência / Unidade</th>
                <th>Colaboradores e datas propostas</th>
                <th>Motivo informado</th>
                <th>Status</th>
                <th>Retorno do RH</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((req) => {
                const stMeta = STATUS_META[req.status] || { label: req.status, tone: "neutral" };
                return (
                  <tr key={req.id}>
                    <td>
                      <div style={{ fontWeight: 700 }}>{req.year_month}</div>
                      <div style={{ fontSize: 12, color: "var(--erp-ink-muted)" }}>
                        {unitsById[req.unit_id]?.name || req.unit_id}
                      </div>
                      <div style={{ fontSize: 11, color: "var(--erp-ink-muted)" }}>
                        {new Date(req.created_at).toLocaleString("pt-BR")}
                      </div>
                    </td>
                    <td>
                      <div style={{ fontSize: 12.5 }}>
                        <strong>{req.target_employee_name}</strong>: folga {fmtDateBR(req.target_rest_date)} → {fmtDateBR(req.candidate_rest_date)}
                      </div>
                      <div style={{ fontSize: 12.5, marginTop: 2 }}>
                        <strong>{req.candidate_employee_name}</strong>: folga {fmtDateBR(req.candidate_rest_date)} → {fmtDateBR(req.target_rest_date)}
                      </div>
                    </td>
                    <td style={{ maxWidth: 280, fontSize: 12.5 }}>{req.reason}</td>
                    <td>
                      <Badge tone={stMeta.tone}>{stMeta.label}</Badge>
                    </td>
                    <td style={{ fontSize: 12.5 }}>
                      {req.decision_notes || req.closed_reason ? (
                        <div>
                          <div>{req.decision_notes || req.closed_reason}</div>
                          {req.reviewed_by_name && (
                            <div style={{ fontSize: 11, color: "var(--erp-ink-muted)", marginTop: 2 }}>
                              {req.reviewed_by_name}
                              {req.decided_at ? ` · ${new Date(req.decided_at).toLocaleString("pt-BR")}` : ""}
                            </div>
                          )}
                        </div>
                      ) : (
                        <span style={{ color: "var(--erp-ink-muted)" }}>Aguardando análise do RH</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
