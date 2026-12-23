import { useMemo, useState } from "react";
import { addDaysISO, currentISODate, FAIXAS_ALMOCO_DOMINGO, listDatesInYearMonth } from "../domain/scheduleEngine.js";
import { calendarDescription } from "../domain/calendarVisuals.js";
import { competenceStatus, states } from "../domain/competenceStatus.js";
import { coverage, referenceDay, staffing, vacationAgenda } from "../domain/dashboardMetrics.js";
import CompetencePicker from "../ui/CompetencePicker.jsx";
import { Tabs } from "../ui/index.jsx";
import PeriodReport from "./PeriodReport.jsx";
import "./dashboard.css";

const tabs = ["Visão geral do RH", "Quadro de pessoal", "Planejamento e cobertura"].map((label,id) => ({label,id}));
const short = date => date.slice(5).split("-").reverse().join("/");
const display = n => n ?? "—";

function Bar({name, data}) {
  const {planned,filled} = data;
  return <div className="rh-bar">
    <div className="rh-line"><span>{name}</span><strong>{filled} / {planned} · {planned ? (filled/planned).toLocaleString("pt-BR",{style:"percent",maximumFractionDigits:1}) : "Sem base"}</strong></div>
    <progress aria-label={name} max={planned || 1} value={filled}/>
  </div>;
}

function Matrix({days,sectors,action,planning}) {
  const critical = days.filter(d => d.critical);
  const occurrences = critical.reduce((n,d) => n+d.critical,0);
  const deficit = critical.flatMap(d => d.cells).reduce((n,c) => n+(c?.deficit || 0),0);
  const partial = days.some(d => !d.closed && d.cells.some(c => !c));
  if (!sectors.length) return <section><h2>Cobertura prevista</h2>Sem setores configurados para avaliação.</section>;
  return <section>
    <h2>Cobertura prevista · {short(days[0].date)} a {short(days.at(-1).date)}</h2>
    <p>Escalados / mínimo por setor · O meio expediente conta como uma pessoa.</p>
    <div className="rh-scroll"><table>
      <thead><tr><th>Setor</th>{days.map(d => <th key={d.date} title={states[d.status][0]}>{short(d.date)}</th>)}</tr></thead>
      <tbody>{sectors.map((s,i) => <tr key={s.id}><th>{s.name}</th>
        {days.map(({date,cells,closed,status}) => {
          const c = cells[i];
          return <td key={date} className={c?.deficit ? "rh-alert" : ""} title={closed ? "Fechado" : states[status][0]}>
            {c ? action("schedules",c.working + "/" + c.min + (c.deficit ? " !" : ""),{day:date,sector:s.id,month:date.slice(0,7)})
              : closed ? "Fech." : "—"}
          </td>;
        })}</tr>)}
        {planning && [["Folgas","rest"],["Meio expediente","half"]].map(([label,key]) =>
          <tr key={key}><th>{label}</th>{days.map(d => <td key={d.date}>{display(d[key])}</td>)}</tr>)}
      </tbody>
    </table></div>
    <p>{days.some(d => d.critical !== null) ? <strong>{critical.length} dias críticos · {occurrences} ocorrências · {deficit} pessoas-dia em falta</strong> : "Sem cobertura avaliável no período."}</p>
    {partial && <p>Resultado parcial. Traços indicam escala, lançamentos ou mínimo indisponíveis.</p>}
  </section>;
}

export default function DashboardAndBiModule({db, selectedUnitId: unit, selectedYearMonth: month, setSelectedYearMonth,
  units = [], destinations = [], swaps = [], canSchedule = false, onNavigate}) {
  const [tab,setTab] = useState(0);
  const [picked,setPicked] = useState("");
  const [report,setReport] = useState(false);
  const today = currentISODate();
  const date = picked.startsWith(month) ? picked : referenceDay(month,today);
  const historical = month < today.slice(0,7);
  const dates = useMemo(() => Array.from({length:7},(_,i) => addDaysISO(date,i-(historical ? 6 : 0))),[date,historical]);
  const data = useMemo(() => staffing(db,unit,date),[db,unit,date]);
  const week = useMemo(() => coverage(db,unit,dates),[db,unit,dates]);
  const agenda = useMemo(() => vacationAgenda(db,unit,dates),[db,unit,dates]);
  const monthly = useMemo(() => tab === 2 ? coverage(db,unit,listDatesInYearMonth(month)) : null,[db,unit,month,tab]);
  const stores = useMemo(() => units.map(u => ({...u, ...(u.id === unit ? data : staffing(db,u.id,date)).total})),[db,units,date,unit,data]);
  const current = db.units.find(u => u.id === unit);
  if (!unit || !current) return <p>Selecione uma unidade autorizada.</p>;
  const status = competenceStatus(db,unit,month);
  const can = id => destinations.includes(id) && (id !== "schedules" || canSchedule);
  const action = (id,label,context) => can(id)
    ? <button className="rh-link" onClick={() => onNavigate(id,context)}>{label}</button> : label;
  const {total} = data;
  const day = week.days.find(d => d.date === date);
  const pending = (swaps || []).filter(r => r.unit_id === unit && r.year_month === month);
  const events = week.days.filter(d => d.event && (d.event.description || d.event.dayType !== "NORMAL"));
  const name = current.name || current.code;
  const metrics = [
    ["Colaboradores ativos",data.active,"employees","Unidade de origem"],
    ["Vagas autorizadas",total.authorized,"positions","Postos próprios",{status:"OPEN_AUTHORIZED"}],
    ["Em férias",data.vacations,"vacations","Na data selecionada"],
    ["Setores abaixo do mínimo",day.critical,"schedules",day.closed ? "Loja fechada" : day.critical == null ? "Sem avaliação" : day.cells.includes(null) ? "Avaliação parcial" : "Na data selecionada",
      {day:date,sector:week.sectors[day.cells.findIndex(c => c?.deficit)]?.id}],
  ];
  const pendingPanel = (canSchedule || can("swap_center")) && <section>
    <h2>Pendências da competência</h2>
    {canSchedule && <div className="rh-line">{action("schedules","Escala mensal")}<strong>{({NONE:"Construir",DRAFT:"Validar",VALIDATED:"Publicar",PUBLISHED:"Publicada",IMPACTED_BY_PAST_CHANGE:"Revisar"})[status] || "Sem informação"}</strong></div>}
    {can("swap_center") && <div className="rh-line">{["PENDING","IN_REVIEW"].map(status =>
        <span key={status}>{action("swap_center",status === "PENDING" ? "Trocas pendentes" : "Em análise",{unit,month,status})} <strong>{swaps ? pending.filter(r => r.status === status).length : "—"}</strong></span>)}</div>}
  </section>;
  const calendar = <section><h2>Agenda · {short(dates[0])} a {short(dates[6])}</h2>
    {agenda.map(d => <div className="rh-line" key={d.date}>{action("vacations",short(d.date),{month:d.date.slice(0,7)})}
      <span>{d.starts} inícios de férias · {d.returns} retornos previstos</span></div>)}
    {agenda.length > 0 && <p>Retorno previsto após férias. A próxima jornada depende da escala.</p>}
    {events.map(d => <div key={d.date} className="rh-line">{action("calendar",short(d.date),{month:d.date.slice(0,7)})}<b>{calendarDescription(d.event)}</b></div>)}
    {!agenda.length && !events.length && <p>Sem eventos registrados no intervalo.</p>}
  </section>;
  return <div className="rh">
    <div className="rh-head">
      <div><h1>Painel do RH</h1><p>{name} · {date === today ? "Hoje" : date < today ? "Referência histórica" : "Projeção"}{canSchedule && " · "+states[status][0]}</p></div>
      <CompetencePicker db={db} unitId={unit} value={month} showStatus={canSchedule}
        onChange={next => {setPicked("");setSelectedYearMonth(next);}}/>
      <label>Referência <input type="date" className="erp-input" min={month+"-01"} max={listDatesInYearMonth(month).at(-1)}
        value={date} onChange={e => {if (e.target.validity.valid) setPicked(e.target.value);}}/></label>
    </div>
    <Tabs items={tabs} activeId={tab} onChange={setTab} ariaLabel="Visões do RH"/>
    {date !== today && <p>Vínculos e alocações na data. Estrutura, lotação de origem e autorização das vagas refletem o cadastro atual.</p>}
    {(data.missingDates > 0 || total.unclear > 0) && <p>Conferir cadastro · {data.missingDates} sem admissão e {total.unclear} postos sem classificação segura.</p>}
    {tab === 0 && <section className="rh-metrics">{metrics.map(([label,n,id,hint,context]) =>
      <div key={label}>{action(id,label,context)}<strong>{display(n)}</strong><small>{hint}</small></div>)}</section>}
    {tab !== 1 && <div className={tab === 0 ? "rh-cols" : ""}>
      <div><Matrix {...(monthly || week)} action={action} planning={tab === 2}/>
        {tab === 0 && <section><h2>Ocupação por unidade · postos próprios</h2>
          {stores.map(u => <Bar key={u.id} name={u.name || u.code} data={u}/>)}</section>}
      </div>
      <div className={tab === 2 ? "rh-cols" : ""}>{pendingPanel}{calendar}</div>
    </div>}
    {tab === 1 && <>
      <div className="rh-cols"><section><h2>Postos preenchidos / planejados</h2>
        <Bar name="Próprios" data={total}/><Bar name="Rateados" data={{filled:total.sharedFilled,planned:total.shared}}/>
        <p>Férias, folgas e afastamentos preservam o vínculo com o posto. Rateados não entram no total próprio.</p>
      </section><section><h2>Vagas próprias</h2>
        {[["Autorizadas","authorized","OPEN_AUTHORIZED"],["Congeladas","frozen","FROZEN"],["Não autorizadas","unauthorized","OPEN_UNPLANNED"]].map(([label,key,status]) =>
          <div key={key} className="rh-line">{action("positions",label,{status})}<strong>{total[key]}</strong></div>)}
      </section></div>
      <section><h2>Ocupação por setor</h2><div className="rh-scroll"><table>
        <thead><tr>{["Setor","Próprios","Rateados","Autorizadas","Congeladas","Não autorizadas","Ocupação própria"].map(x => <th key={x}>{x}</th>)}</tr></thead>
        <tbody>{[...data.sectors,["total",total]].map(([id,r]) => <tr key={id}>
          <th>{id === "total" ? "TOTAL CONSOLIDADO — "+name : db.sectors.find(s => s.id === id)?.name || "Sem setor"}</th>
          <td>{r.filled}/{r.planned}</td><td>{r.sharedFilled}/{r.shared}</td><td>{r.authorized}</td><td>{r.frozen}</td><td>{r.unauthorized}</td>
          <td>{r.planned ? (100*r.filled/r.planned).toFixed(1).replace(".",",")+"%" : "—"}</td></tr>)}</tbody>
      </table></div></section>
      <section><h2>Movimentação · 01/{month.slice(5)} a {short(date)}</h2>
        {data.hired} admissões · {data.departed} desligamentos
        <p>Tempo de abertura, evolução do quadro e rotatividade dependem de histórico validado.</p>
      </section>
    </>}
    {monthly && <>
      <section><h2>Disponibilidade · {short(date)}</h2>
        {data.vacations} em férias · {data.leave} afastados · {display(day.rest)} folgas previstas
      </section>
      <section><h2>Intervalos de domingos e feriados</h2>
        <div className="rh-scroll"><table><thead><tr><th>Dia</th>{Object.values(FAIXAS_ALMOCO_DOMINGO).map(f => <th key={f.codigo}>{f.horario}</th>)}</tr></thead>
        <tbody>{monthly.days.filter(d => d.lunches).map(d => <tr key={d.date}><th>{short(d.date)}</th>{d.lunches.map((n,i) => <td key={i}>{display(n)}</td>)}</tr>)}</tbody></table></div>
      </section>
      <button className="rh-link" aria-expanded={report} onClick={() => setReport(!report)}>{report ? "Fechar análise" : "Analisar por período, função e turno"}</button>
      {report && <PeriodReport key={month} db={db} selectedUnitId={unit} selectedYearMonth={month} activeRefDate={date} nominal={can("employees") && canSchedule}/>}
    </>}
  </div>;
}
