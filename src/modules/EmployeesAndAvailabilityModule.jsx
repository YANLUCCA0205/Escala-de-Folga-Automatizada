// =============================================================================
// GESTÃO DE COLABORADORES, FICHA INDIVIDUAL E FÉRIAS / AFASTAMENTOS
// Interface corporativa padronizada (Design System União ERP), sem emojis,
// sem exposição de códigos técnicos e com separação clara entre listagem,
// cadastro em página dedicada e ficha individual do colaborador.
// =============================================================================

import { useState, useMemo } from "react";
import {
  computeDynamicEmploymentStatus,
} from "../domain/scheduleEngine.js";
import {
  EMPLOYMENT_STATUS_META,
  formatDateBR,
  formatRateioUnitsDisplay,
  resolveSectorName,
  resolveUnitName,
} from "../domain/employeeDomain.js";
import { ErpRepository, hasPermission } from "../services/erpRepository.js";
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
} from "../ui/index.jsx";
import EmployeeCreatePage from "./employees/EmployeeCreatePage.jsx";
import EmployeeDetailPage from "./employees/EmployeeDetailPage.jsx";

const UNAVAILABILITY_TYPE_LABELS = {
  VACATION: "Férias regulamentares",
  MATERNITY_LEAVE: "Licença-maternidade",
  MEDICAL_LEAVE: "Afastamento previdenciário (INSS)",
  NOTICE_PERIOD: "Aviso prévio",
};

export default function EmployeesAndAvailabilityModule({
  db,
  selectedUnitId,
  selectedYearMonth,
  initialTab = "employees",
  currentUser = null,
  permissions = null,
  availableUnits = null,
  supabaseClient = null,
  onMutateDb,
  onNotify = null,
}) {
  const activeReferenceDate = selectedYearMonth
    ? `${selectedYearMonth}-01`
    : new Date().toISOString().slice(0, 10);

  // Permissões efetivas (mantém compatibilidade com testes SSR isolados quando permissions=null)
  const effectivePerms = useMemo(() => {
    if (Array.isArray(permissions)) return permissions;
    if (currentUser?.permissions) return currentUser.permissions;
    return [
      "VIEW_BI",
      "MANAGE_EMPLOYEES",
      "VIEW_EMPLOYEE_PII",
      "TRANSFER_EMPLOYEES",
      "MANAGE_UNAVAILABILITY",
    ];
  }, [permissions, currentUser]);

  const canManageEmployees = hasPermission(effectivePerms, "MANAGE_EMPLOYEES");
  const canTransferEmployees = hasPermission(effectivePerms, "TRANSFER_EMPLOYEES");
  const canManageUnavailability = hasPermission(effectivePerms, "MANAGE_UNAVAILABILITY");
  const canViewPii = hasPermission(effectivePerms, "VIEW_EMPLOYEE_PII");
  const canAdminDelete =
    currentUser?.role === "MASTER" ||
    currentUser?.role === "ADMIN" ||
    (!currentUser && canManageEmployees);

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

  const [subTab, setSubTab] = useState(
    initialTab === "unavailability" ? "availability" : "employees"
  );

  // Subviews dedicadas: 'list' | 'create' | 'detail'
  const [viewMode, setViewMode] = useState("list");
  const [detailEmpId, setDetailEmpId] = useState(null);

  // Filtros da listagem
  const [searchEmp, setSearchEmp] = useState("");
  const [filterUnitId, setFilterUnitId] = useState(() => selectedUnitId || "");
  const [filterSectorId, setFilterSectorId] = useState("");
  const [filterStatus, setFilterStatus] = useState("");

  // Exclusão administrativa rápida a partir do menu contextual
  const [empPendingDelete, setEmpPendingDelete] = useState(null);

  // Estado para Registro e Edição de Férias / Afastamento
  const [editingUnavId, setEditingUnavId] = useState(null);
  const [unavEmpId, setUnavEmpId] = useState(db.employees?.[0]?.id || "");
  const [unavType, setUnavType] = useState("VACATION");
  const [unavStart, setUnavStart] = useState(`${selectedYearMonth || "2026-11"}-01`);
  const [unavEnd, setUnavEnd] = useState(`${selectedYearMonth || "2026-11"}-30`);
  const [unavNotes, setUnavNotes] = useState("");

  const activeUnitFilter = filterUnitId === "ALL" ? "" : filterUnitId || selectedUnitId || "";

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

  // Listagem filtrada respeitando permissões, unidades autorizadas, setor e situação funcional
  const filteredEmployees = useMemo(() => {
    const q = searchEmp.trim().toLowerCase();

    return (db.employees || [])
      .filter((emp) => {
        // Isolamento por unidades autorizadas do operador
        if (currentUser && currentUser.role !== "MASTER" && authorizedUnitIdsSet.size > 0) {
          const empTouchesAuthorized =
            authorizedUnitIdsSet.has(emp.homeUnitId) ||
            (emp.authorizedUnitIds || []).some((uid) => authorizedUnitIdsSet.has(uid)) ||
            (db.allocations || []).some(
              (a) => a.employeeId === emp.id && authorizedUnitIdsSet.has(a.unitId)
            );
          if (!empTouchesAuthorized) return false;
        }

        // Filtro por unidade selecionada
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

        // Filtro por setor vigente
        const curAlloc = currentAllocByEmpId.get(emp.id);
        if (filterSectorId && curAlloc?.sectorId !== filterSectorId) {
          return false;
        }

        // Filtro por situação funcional dinâmica
        if (filterStatus) {
          const dyn = computeDynamicEmploymentStatus({
            employee: emp,
            unavailabilityEvents: db.unavailabilityEvents || [],
            referenceDate: activeReferenceDate,
          });
          if (dyn !== filterStatus) return false;
        }

        // Pesquisa por nome ou matrícula
        if (q) {
          const matchName = String(emp.fullName || "").toLowerCase().includes(q);
          const matchSocial = String(emp.socialName || "").toLowerCase().includes(q);
          const matchReg = String(emp.registrationCode || "").toLowerCase().includes(q);
          const matchExt = String(emp.externalRegistrationCode || "").toLowerCase().includes(q);
          if (!matchName && !matchSocial && !matchReg && !matchExt) return false;
        }

        return true;
      })
      .sort((a, b) => String(a.fullName || "").localeCompare(String(b.fullName || "")));
  }, [
    db.employees,
    db.allocations,
    db.unavailabilityEvents,
    currentUser,
    authorizedUnitIdsSet,
    activeUnitFilter,
    rateioPositionEmpIdsForUnit,
    currentAllocByEmpId,
    filterSectorId,
    filterStatus,
    searchEmp,
    activeReferenceDate,
  ]);

  const detailEmployee = useMemo(
    () => (db.employees || []).find((e) => e.id === detailEmpId) || null,
    [db.employees, detailEmpId]
  );

  const openEmployeeDetail = (empId) => {
    setDetailEmpId(empId);
    setViewMode("detail");
    setSubTab("employees");
  };

  // Exclusão administrativa pelo menu contextual
  const handleConfirmDeleteFromList = async () => {
    const emp = empPendingDelete;
    if (!emp) return;
    try {
      if (supabaseClient) {
        await ErpRepository.deleteEmployeePersonalData(supabaseClient, {
          employeeId: emp.id,
          unitId: emp.homeUnitId || selectedUnitId,
        });
      }
      onMutateDb({
        permission: "MANAGE_EMPLOYEES",
        module: "COLABORADORES",
        action: "EXCLUIR_COLABORADOR",
        entityType: "EMPLOYEE",
        entityId: emp.id,
        unitId: emp.homeUnitId || selectedUnitId,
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

  // Registrar ou editar férias / afastamento (preserva recálculo dinâmico de status)
  const handleSaveUnavailability = (e) => {
    e.preventDefault();
    if (!unavEmpId || !unavStart || !unavEnd || unavStart > unavEnd) return;
    const emp = (db.employees || []).find((x) => x.id === unavEmpId);

    onMutateDb({
      permission: "MANAGE_UNAVAILABILITY",
      module: "DISPONIBILIDADE_FERIAS",
      action: editingUnavId ? "EDITAR_INDISPONIBILIDADE" : "REGISTRAR_INDISPONIBILIDADE",
      entityType: "UNAVAILABILITY_EVENT",
      entityId: editingUnavId || `${unavEmpId}_${unavStart}`,
      unitId: emp?.homeUnitId || selectedUnitId,
      summary: `${editingUnavId ? "Atualizado" : "Registrado"} evento ${UNAVAILABILITY_TYPE_LABELS[unavType] || unavType} para ${emp?.fullName} (${formatDateBR(unavStart)} até ${formatDateBR(unavEnd)}).`,
      updater: (draft) => {
        if (editingUnavId) {
          const idx = draft.unavailabilityEvents.findIndex((x) => x.id === editingUnavId);
          if (idx >= 0) {
            draft.unavailabilityEvents[idx] = {
              ...draft.unavailabilityEvents[idx],
              employeeId: unavEmpId,
              eventType: unavType,
              startDate: unavStart,
              endDate: unavEnd,
              notes: unavNotes || "",
            };
          }
        } else {
          draft.unavailabilityEvents.push({
            id: `UNAV_${unavEmpId}_${Date.now()}`,
            employeeId: unavEmpId,
            eventType: unavType,
            startDate: unavStart,
            endDate: unavEnd,
            cycleBehavior: "RESET_ON_RETURN",
            notes: unavNotes || "",
          });
        }

        draft.employees.forEach((empItem) => {
          if (unavType === "NOTICE_PERIOD" && empItem.id === unavEmpId) {
            empItem.noticePeriodEndDate = unavEnd;
            empItem.terminationDate = unavEnd;
          }
          empItem.employmentStatus = computeDynamicEmploymentStatus({
            employee: empItem,
            unavailabilityEvents: draft.unavailabilityEvents,
            referenceDate: activeReferenceDate,
          });
        });
      },
    });

    setEditingUnavId(null);
    setUnavNotes("");
  };

  const handleRemoveUnavailability = (evId) => {
    const targetEv = (db.unavailabilityEvents || []).find((x) => x.id === evId);
    const emp = (db.employees || []).find((x) => x.id === targetEv?.employeeId);

    onMutateDb({
      permission: "MANAGE_UNAVAILABILITY",
      module: "DISPONIBILIDADE_FERIAS",
      action: "EXCLUIR_INDISPONIBILIDADE",
      entityType: "UNAVAILABILITY_EVENT",
      entityId: evId,
      unitId: emp?.homeUnitId || selectedUnitId,
      summary: `Excluído evento de indisponibilidade de ${emp?.fullName || "colaborador"} e recalculado status funcional.`,
      updater: (draft) => {
        draft.unavailabilityEvents = draft.unavailabilityEvents.filter((x) => x.id !== evId);
        draft.employees.forEach((empItem) => {
          if (targetEv?.eventType === "NOTICE_PERIOD" && empItem.id === targetEv.employeeId) {
            empItem.noticePeriodEndDate = null;
            empItem.terminationDate = null;
          }
          empItem.employmentStatus = computeDynamicEmploymentStatus({
            employee: empItem,
            unavailabilityEvents: draft.unavailabilityEvents,
            referenceDate: activeReferenceDate,
          });
        });
      },
    });
  };

  // Subview dedicada: Página de Cadastro
  if (subTab === "employees" && viewMode === "create") {
    return (
      <EmployeeCreatePage
        db={db}
        selectedUnitId={selectedUnitId}
        availableUnits={authorizedUnitsList}
        activeReferenceDate={activeReferenceDate}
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
        canManageEmployees={canManageEmployees}
        canTransferEmployees={canTransferEmployees}
        canManageUnavailability={canManageUnavailability}
        canViewPii={canViewPii}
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
    (filterUnitId && filterUnitId !== selectedUnitId ? 1 : 0) +
    (filterSectorId ? 1 : 0) +
    (filterStatus ? 1 : 0);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <Tabs
        ariaLabel="Seções de gestão de pessoas"
        activeId={subTab}
        onChange={(id) => {
          setSubTab(id);
          setViewMode("list");
        }}
        items={[
          { id: "employees", label: "Colaboradores", icon: "people", badge: filteredEmployees.length },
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
                <Button
                  variant="primary"
                  icon="plus"
                  onClick={() => setViewMode("create")}
                >
                  Cadastrar colaborador
                </Button>
              )
            }
          />

          <FilterBar
            primaryFilters={
              <>
                <SearchInput
                  value={searchEmp}
                  onChange={setSearchEmp}
                  onClear={() => setSearchEmp("")}
                  placeholder="Pesquisar por nome ou matrícula..."
                  style={{ minWidth: 260 }}
                />

                {authorizedUnitsList.length > 1 && (
                  <Field label="Unidade" style={{ minWidth: 200 }}>
                    {(id) => (
                      <Select
                        id={id}
                        value={filterUnitId || selectedUnitId || "ALL"}
                        onChange={(e) => setFilterUnitId(e.target.value)}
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

                <Field label="Setor" style={{ minWidth: 180 }}>
                  {(id) => (
                    <Select
                      id={id}
                      value={filterSectorId}
                      onChange={(e) => setFilterSectorId(e.target.value)}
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

                <Field label="Situação funcional" style={{ minWidth: 180 }}>
                  {(id) => (
                    <Select
                      id={id}
                      value={filterStatus}
                      onChange={(e) => setFilterStatus(e.target.value)}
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
              setFilterUnitId(selectedUnitId || "");
              setFilterSectorId("");
              setFilterStatus("");
            }}
          />

          <div className="erp-table-wrap">
            {filteredEmployees.length === 0 ? (
              <EmptyState
                icon="people"
                title="Nenhum colaborador encontrado"
                description="Ajuste os filtros de busca ou cadastre um novo colaborador para esta unidade."
                action={
                  canManageEmployees && (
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
                    <th>Nome completo</th>
                    <th>Matrícula</th>
                    <th>Unidade</th>
                    <th>Setor</th>
                    <th>Admissão</th>
                    <th>Situação funcional</th>
                    <th style={{ textAlign: "right" }}>Ações</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredEmployees.map((emp) => {
                    const currentAlloc = currentAllocByEmpId.get(emp.id);
                    const empUnitId = currentAlloc?.unitId || emp.homeUnitId || selectedUnitId;
                    const empUnitName = resolveUnitName(empUnitId, unitsById);
                    const empSectorName = currentAlloc?.sectorId
                      ? resolveSectorName(currentAlloc.sectorId, sectorsById)
                      : "Sem alocação ativa";
                    const dynStatus = computeDynamicEmploymentStatus({
                      employee: emp,
                      unavailabilityEvents: db.unavailabilityEvents || [],
                      referenceDate: activeReferenceDate,
                    });
                    const statusMeta =
                      EMPLOYMENT_STATUS_META[dynStatus] || EMPLOYMENT_STATUS_META.ACTIVE;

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
                              <Badge
                                tone="brand"
                                style={{ fontSize: 10 }}
                              >
                                Rateio: {formatRateioUnitsDisplay(emp.authorizedUnitIds, unitsById)}
                              </Badge>
                            )}
                          </div>
                        </td>
                        <td style={{ fontFamily: "var(--erp-font-mono)", fontSize: "var(--erp-text-xs)" }}>
                          {emp.registrationCode}
                        </td>
                        <td>{empUnitName}</td>
                        <td>{empSectorName}</td>
                        <td>{formatDateBR(emp.hireDate)}</td>
                        <td>
                          <Badge tone={statusMeta.tone} dot>
                            {statusMeta.label}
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
        </>
      ) : (
        /* ABA DE FÉRIAS, AFASTAMENTOS E DISPONIBILIDADE */
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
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
                        value={unavEmpId}
                        onChange={(e) => setUnavEmpId(e.target.value)}
                      >
                        {(db.employees || []).map((e) => (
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
                        <option value="MATERNITY_LEAVE">Licença-maternidade</option>
                        <option value="MEDICAL_LEAVE">Afastamento previdenciário (INSS)</option>
                        <option value="NOTICE_PERIOD">Aviso prévio / Desligamento programado</option>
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

                  <Field label="Observações">
                    {(id) => (
                      <TextInput
                        id={id}
                        value={unavNotes}
                        onChange={(e) => setUnavNotes(e.target.value)}
                        placeholder="Ex.: Período aquisitivo 2025/2026"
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
              </div>
            </section>
          )}

          <div className="erp-table-wrap">
            {(db.unavailabilityEvents || []).length === 0 ? (
              <EmptyState
                icon="calendarClock"
                title="Nenhum evento registrado"
                description="Não há férias, licenças ou afastamentos programados no momento."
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
                  {(db.unavailabilityEvents || []).map((ev) => {
                    const emp = (db.employees || []).find((x) => x.id === ev.employeeId);
                    return (
                      <tr key={ev.id}>
                        <td style={{ fontWeight: 700 }}>{emp?.fullName || "Colaborador"}</td>
                        <td>{UNAVAILABILITY_TYPE_LABELS[ev.eventType] || ev.eventType}</td>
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
