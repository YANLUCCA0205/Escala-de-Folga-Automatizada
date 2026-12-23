import { useMemo, useState } from "react";
import { computeFlexiblePeriodAnalytics, listDatesInYearMonth, FAIXAS_ALMOCO_DOMINGO } from "../domain/scheduleEngine.js";
import { createUniaoModuleUi } from "../theme/uniaoTheme.js";
import { sortSectorsPtBr } from "../domain/sectorSort.js";

export default function PeriodReport({ db, selectedUnitId, selectedYearMonth, activeRefDate, nominal }) {
  // Modo de Período Flexível da Inteligência Analítica (Seções 23 e 24)
  const [periodMode, setPeriodMode] = useState("MONTH"); // 'DAY' | 'WEEK' | 'FORTNIGHT' | 'MONTH' | 'CUSTOM'
  const [selectedDayDate, setSelectedDayDate] = useState(() => activeRefDate);
  const [queryWeekNum, setQueryWeekNum] = useState(2); // 1..5 (inclui dias 29..31!)
  const [queryFortnight, setQueryFortnight] = useState(1); // 1 (01-15) | 2 (16-fim)
  const [customStartDate, setCustomStartDate] = useState(() => `${selectedYearMonth}-01`);
  const [customEndDate, setCustomEndDate] = useState(() => listDatesInYearMonth(selectedYearMonth).at(-1));

  // Filtros dimensionais da Inteligência Analítica
  const [querySectorId, setQuerySectorId] = useState("ALL");
  const [queryRoleId, setQueryRoleId] = useState("ALL");
  const [queryShiftPeriod, setQueryShiftPeriod] = useState("ALL");
  const [showDrilldownRecords, setShowDrilldownRecords] = useState(false);
  const sectorsById = useMemo(
    () => Object.fromEntries(db.sectors.map((s) => [s.id, s])),
    [db.sectors]
  );
  const rolesById = useMemo(
    () => Object.fromEntries(db.roles.map((r) => [r.id, r])),
    [db.roles]
  );
  const shiftsById = useMemo(
    () => Object.fromEntries(db.workShifts.map((s) => [s.id, s])),
    [db.workShifts]
  );
  // 2. Resolução do Intervalo [startDate, endDate] conforme o Modo de Período escolhido
  const resolvedPeriodRange = useMemo(() => {
    const datesInMonth = listDatesInYearMonth(selectedYearMonth);
    const lastDayStr = datesInMonth[datesInMonth.length - 1];

    if (periodMode === "DAY") {
      const d = selectedDayDate.startsWith(selectedYearMonth)
        ? selectedDayDate
        : activeRefDate;
      return { startDate: d, endDate: d, label: `Dia Específico (${d.split("-").reverse().join("/")})` };
    }
    if (periodMode === "WEEK") {
      if (queryWeekNum === 1) {
        return { startDate: `${selectedYearMonth}-01`, endDate: `${selectedYearMonth}-07`, label: `1ª Semana (01 a 07/${selectedYearMonth.slice(5, 7)})` };
      }
      if (queryWeekNum === 2) {
        return { startDate: `${selectedYearMonth}-08`, endDate: `${selectedYearMonth}-14`, label: `2ª Semana (08 a 14/${selectedYearMonth.slice(5, 7)})` };
      }
      if (queryWeekNum === 3) {
        return { startDate: `${selectedYearMonth}-15`, endDate: `${selectedYearMonth}-21`, label: `3ª Semana (15 a 21/${selectedYearMonth.slice(5, 7)})` };
      }
      if (queryWeekNum === 4) {
        return { startDate: `${selectedYearMonth}-22`, endDate: `${selectedYearMonth}-28`, label: `4ª Semana (22 a 28/${selectedYearMonth.slice(5, 7)})` };
      }
      const start29 = datesInMonth.find((d) => d.endsWith("-29")) || lastDayStr;
      return {
        startDate: start29,
        endDate: lastDayStr,
        label: `5ª Semana / Fim do Mês (${start29.slice(8, 10)} a ${lastDayStr.slice(8, 10)}/${selectedYearMonth.slice(5, 7)})`,
      };
    }
    if (periodMode === "FORTNIGHT") {
      if (queryFortnight === 1) {
        return {
          startDate: `${selectedYearMonth}-01`,
          endDate: `${selectedYearMonth}-15`,
          label: `1ª Quinzena (01 a 15/${selectedYearMonth.slice(5, 7)})`,
        };
      }
      return {
        startDate: `${selectedYearMonth}-16`,
        endDate: lastDayStr,
        label: `2ª Quinzena (16 a ${lastDayStr.slice(8, 10)}/${selectedYearMonth.slice(5, 7)})`,
      };
    }
    if (periodMode === "MONTH") {
      return {
        startDate: `${selectedYearMonth}-01`,
        endDate: lastDayStr,
        label: `Mês Completo (${selectedYearMonth})`,
      };
    }
    // CUSTOM
    const s = customStartDate <= customEndDate ? customStartDate : customEndDate;
    const e = customEndDate >= customStartDate ? customEndDate : customStartDate;
    return {
      startDate: s,
      endDate: e,
      label: `Intervalo Personalizado (${s.split("-").reverse().join("/")} até ${e.split("-").reverse().join("/")})`,
    };
  }, [
    periodMode,
    selectedYearMonth,
    selectedDayDate,
    activeRefDate,
    queryWeekNum,
    queryFortnight,
    customStartDate,
    customEndDate,
  ]);

  // 3. Motor Analítico de Período Flexível
  const flexAnalytics = useMemo(
    () =>
      computeFlexiblePeriodAnalytics({
        unitId: selectedUnitId,
        startDate: resolvedPeriodRange.startDate,
        endDate: resolvedPeriodRange.endDate,
        sectorFilter: querySectorId,
        roleFilter: queryRoleId,
        shiftPeriodFilter: queryShiftPeriod,
        dailyEntriesByMonth: Object.fromEntries(Object.entries(db.dailyEntriesByMonth).map(([key,rows]) => [key,rows.filter(e => e.unitId === selectedUnitId)])),
        employees: db.employees,
        allocations: db.allocations,
        workPositions: db.workPositions,
        sectorsById,
        unitSectors: db.unitSectors,
        rolesById,
        shiftsById,
        marketCalendarDays: db.marketCalendarDays,
      }),
    [
      selectedUnitId,
      resolvedPeriodRange,
      querySectorId,
      queryRoleId,
      queryShiftPeriod,
      db.dailyEntriesByMonth,
      db.employees,
      db.allocations,
      db.workPositions,
      sectorsById,
      db.unitSectors,
      rolesById,
      shiftsById,
      db.marketCalendarDays,
    ]
  );
  const { uniqueEmployees, personDays, records } = flexAnalytics;
  const recordedDates = new Set(records.map(r => r.workDate));
  return <section>
    <h2>Análise por período</h2>
    <div>

          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {[
              ["DAY", "Dia Específico"],
              ["WEEK", "Semana (1ª a 5ª)"],
              ["FORTNIGHT", "Quinzena (1ª / 2ª)"],
              ["MONTH", "Mês Inteiro"],
              ["CUSTOM", "Intervalo Personalizado"],
            ].map(([m, lbl]) => (
              <button
                key={m}
                onClick={() => setPeriodMode(m)}
                style={periodMode === m ? ui.pillActive : ui.pill}
              >
                {lbl}
              </button>
            ))}
          </div>
        </div>

        {/* Barra de Parâmetros do Período + Filtros de Setor, Função e Turno */}
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: 10,
            alignItems: "end",
            background: "var(--erp-surface-subtle)",
            border: "1px solid #e2e8f0",
            borderRadius: 8,
            padding: "12px 14px",
            marginBottom: 14,
          }}
        >
          {periodMode === "DAY" && (
            <div>
              <label style={ui.label}>Dia da Consulta</label>
              <input
                type="date"
                value={selectedDayDate}
                onChange={(e) => e.target.value && setSelectedDayDate(e.target.value)}
                style={ui.input}
              />
            </div>
          )}

          {periodMode === "WEEK" && (
            <div>
              <label style={ui.label}>Semana de {selectedYearMonth}</label>
              <select
                value={queryWeekNum}
                onChange={(e) => setQueryWeekNum(Number(e.target.value))}
                style={ui.select}
              >
                <option value={1}>1ª Semana (Dias 01 a 07)</option>
                <option value={2}>2ª Semana (Dias 08 a 14)</option>
                <option value={3}>3ª Semana (Dias 15 a 21)</option>
                <option value={4}>4ª Semana (Dias 22 a 28)</option>
                <option value={5}>5ª Semana / Final do Mês (Dias 29 a 30/31)</option>
              </select>
            </div>
          )}

          {periodMode === "FORTNIGHT" && (
            <div>
              <label style={ui.label}>Quinzena de {selectedYearMonth}</label>
              <select
                value={queryFortnight}
                onChange={(e) => setQueryFortnight(Number(e.target.value))}
                style={ui.select}
              >
                <option value={1}>1ª Quinzena (Dias 01 a 15)</option>
                <option value={2}>2ª Quinzena (Dias 16 ao fim do mês)</option>
              </select>
            </div>
          )}

          {periodMode === "CUSTOM" && (
            <>
              <div>
                <label style={ui.label}>Data Inicial (De)</label>
                <input
                  type="date"
                  value={customStartDate}
                  onChange={(e) => e.target.value && setCustomStartDate(e.target.value)}
                  style={ui.input}
                />
              </div>
              <div>
                <label style={ui.label}>Data Final (Até)</label>
                <input
                  type="date"
                  value={customEndDate}
                  onChange={(e) => e.target.value && setCustomEndDate(e.target.value)}
                  style={ui.input}
                />
              </div>
            </>
          )}

          <div>
            <label style={ui.label}>Filtrar Setor</label>
            <select
              value={querySectorId}
              onChange={(e) => setQuerySectorId(e.target.value)}
              style={ui.select}
            >
              <option value="ALL">Todos os Setores</option>
              {sortSectorsPtBr(db.sectors).map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label style={ui.label}>Filtrar Função</label>
            <select
              value={queryRoleId}
              onChange={(e) => setQueryRoleId(e.target.value)}
              style={ui.select}
            >
              <option value="ALL">Todas as Funções</option>
              {db.roles.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label style={ui.label}>Filtrar Turno</label>
            <select
              value={queryShiftPeriod}
              onChange={(e) => setQueryShiftPeriod(e.target.value)}
              style={ui.select}
            >
              <option value="ALL">Todos os Turnos</option>
              <option value="MANHÃ">MANHÃ</option>
              <option value="TARDE">TARDE</option>
            </select>
          </div>
        </div>

    <p>{resolvedPeriodRange.label} · Apenas dias com registros entram nos totais.</p>
    {records.length ? <>
      <div className="rh-line"><strong>Trabalho previsto</strong>{uniqueEmployees.working} pessoas · {personDays.working} diárias, incluindo {personDays.halfDay} parciais</div>
      <div className="rh-line"><strong>Folgas, abonos e fechamentos</strong>{uniqueEmployees.resting} pessoas · {personDays.resting} diárias</div>
      <div className="rh-line"><strong>Férias</strong>{uniqueEmployees.onVacation} pessoas · {personDays.onVacation} diárias</div>
      <div className="rh-line"><strong>Licenças LM e INSS</strong>{uniqueEmployees.onLeave} pessoas · {personDays.onLeave} diárias</div>
      <details>
        <summary>Distribuição diária</summary>
        <div className="rh-scroll"><table><thead><tr>{["Data","Escalados","Meio expediente","Descanso ou fechamento","Férias","Licenças"].map(h => <th key={h}>{h}</th>)}</tr></thead>
          <tbody>{flexAnalytics.dailyTimeline.map(d => <tr key={d.workDate}>
            <th>{d.workDate.split("-").reverse().join("/")}</th>
            {recordedDates.has(d.workDate) ? [d.workingCount,d.halfDayCount,d.restCount,d.vacationCount,d.leaveCount].map((v,i) => <td key={i}>{v}</td>) : <td colSpan={5}>Sem registros</td>}
          </tr>)}</tbody></table></div>
      </details>
      {nominal && <>

          <button
            onClick={() => setShowDrilldownRecords((p) => !p)}
            style={ui.btnSecondary}
          >
            {showDrilldownRecords
              ? "▲ Ocultar Registros Nominais do Período"
              : `▼ Inspecionar Registros Nominais do Período (${flexAnalytics.records.length} lançamentos)`}

          </button>
        {showDrilldownRecords && (
          <div style={{ marginTop: 12, maxHeight: 300, overflowY: "auto", border: "1px solid #e2e8f0", borderRadius: 8 }}>
            <table style={ui.table}>
              <thead>
                <tr style={{ background: "var(--uniao-table-header-bg, #2B5690)", color: "#fff" }}>
                  <th style={ui.th}>Data</th>
                  <th style={{ ...ui.th, textAlign: "left" }}>Colaborador</th>
                  <th style={{ ...ui.th, textAlign: "left" }}>Setor / Função</th>
                  <th style={ui.th}>Turno</th>
                  <th style={ui.th}>Status</th>
                  <th style={ui.th}>Almoço Dom/Fer</th>
                </tr>
              </thead>
              <tbody>
                {flexAnalytics.records.map((r, idx) => (
                  <tr key={`${r.employeeId}_${r.workDate}_${idx}`} style={{ borderBottom: "1px solid #e2e8f0" }}>
                    <td style={{ ...ui.td, textAlign: "center", fontWeight: 700 }}>
                      {r.workDate.split("-").reverse().join("/")}
                    </td>
                    <td style={{ ...ui.td, fontWeight: 700 }}>{r.employeeName}</td>
                    <td style={{ ...ui.td, fontSize: 11 }}>
                      {r.sectorName} · <span style={{ color: "#64748b" }}>{r.roleName}</span>
                    </td>
                    <td style={{ ...ui.td, textAlign: "center", fontSize: 11 }}>{r.shiftPeriod}</td>
                    <td style={{ ...ui.td, textAlign: "center", fontWeight: 800 }}>{r.status}</td>
                    <td style={{ ...ui.td, textAlign: "center", fontSize: 11 }}>
                      {r.lunchSlot ? FAIXAS_ALMOCO_DOMINGO[r.lunchSlot]?.curto : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

      </>}
    </> : <p>Sem lançamentos para os filtros escolhidos.</p>}
  </section>;
}


const ui = createUniaoModuleUi({
  label: {
    fontSize: 12,
    marginBottom: 3,
  },
  input: {
    padding: "5px 10px",
  },
  th: {
    border: "1px solid #3A69A8",
  },
});
