import { useMemo, useState } from "react";
import { addDaysISO, currentISODate, FAIXAS_ALMOCO_DOMINGO, listDatesInYearMonth } from "../domain/scheduleEngine.js";
import { calendarDescription } from "../domain/calendarVisuals.js";
import { competenceStatus, states } from "../domain/competenceStatus.js";
import { coverage, referenceDay, staffing, vacationAgenda } from "../domain/dashboardMetrics.js";
import CompetencePicker from "../ui/CompetencePicker.jsx";
import Icon from "../ui/Icon.jsx";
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

const weekday = date => ["Dom","Seg","Ter","Qua","Qui","Sex","Sáb"][new Date(date+"T12:00:00").getDay()];

function Week({days,sectors,open,action}) {
  const max = Math.max(1,...days.map(d=>d.scheduled || 0));
  return <section>
    <div className="rh-title"><h2>Equipe escalada</h2><button className="rh-link" onClick={open}>Ver mês <Icon name="chevronRight" size={14}/></button></div>
    <p>{short(days[0].date)} a {short(days[6].date)} · Pessoas por dia</p>
    <div className="rh-chart">{days.map(d=>
      <div key={d.date} className={d.conflicts || d.critical ? "risk" : d.closed ? "closed" : ""}>
        <div className="rh-track">
          <b>{d.closed ? "Fech." : display(d.scheduled)}</b>
          <i style={{height:(d.scheduled || 0)/max*75+"%"}}/>
        </div>
        {action("schedules",<>{weekday(d.date)} {short(d.date)}</>,{
          month:d.date.slice(0,7),day:d.date,sector:sectors[d.cells.findIndex(c=>c?.deficit)]?.id
        })}
        <small>{d.conflicts ? "Conflito" : d.critical ? d.critical+" abaixo" : d.closed ? "Fechado" : d.scheduled == null ? d.evaluated ? "Parcial" : "Sem dados" : "OK"}</small>
      </div>)}</div>
    <p>“Abaixo” indica quantos setores ficaram abaixo do mínimo. Traços indicam dados insuficientes.</p>
  </section>;
}

function Matrix({days,sectors,action}) {
  const [onlyRisk,setOnlyRisk] = useState(false);
  const critical = days.filter(d=>d.critical);
  const known = days.some(d=>d.evaluated);
  const conflicts = days.filter(d=>d.conflicts);
  const visible = sectors.map((s,i)=>({...s,i})).filter(s=>!onlyRisk || days.some(d=>d.cells[s.i]?.deficit));
  return <section>
    <div className="rh-title"><h2>Cobertura por setor</h2>
      <label><input type="checkbox" checked={onlyRisk} onChange={e=>setOnlyRisk(e.target.checked)}/> Só setores com déficit</label>
    </div>
    <div className="rh-stats">{[
      [critical.length,"dias críticos"],[critical.reduce((n,d)=>n+d.critical,0),"ocorrências por setor"],
      [critical.reduce((n,d)=>n+d.deficit,0),"pessoas-dia em falta"]
    ].map(([value,label])=><span key={label}><b>{known ? value : "—"}</b> {label}</span>)}</div>
    <p>Escalados / mínimo cadastrado · Meio expediente conta uma pessoa. No domingo especial vale a demanda do evento e L indica liderança.</p>
    <p>Fech. indica loja ou setor fechado. O traço indica dados insuficientes. {days.some(d=>d.unknown) && "Totais parciais."}</p>
    {conflicts.length>0 && <p className="rh-alert">Trabalho registrado em fechamento · {conflicts.map(d=>short(d.date)).join(", ")}</p>}
    {!visible.length ? <p>{onlyRisk ? "Nenhum déficit confirmado." : "Sem setores configurados."}</p> :
    <div className="rh-scroll"><table>
      <thead><tr><th>Setor</th>{days.map(d=><th key={d.date} title={states[d.status][0]}>{weekday(d.date)}<br/>{short(d.date)}</th>)}</tr></thead>
      <tbody>{visible.map(({id,name,i})=><tr key={id}><th>{name}</th>
        {days.map(({date,cells})=>{
          const c=cells[i];
          return <td key={date} className={c?.closed ? "rh-off" : c?.deficit ? "rh-alert" : c ? "rh-ok" : ""}>
            {c?.closed ? "Fech." : !c ? "—" : action("schedules",(c.leader?"L ":"")+c.working+"/"+c.min+(c.deficit?" !":""),{day:date,sector:id,month:date.slice(0,7)})}
          </td>;
        })}</tr>)}
        {[["Folgas","rest"],["Meio expediente","half"]].map(([label,key]) =>
          <tr key={key}><th>{label}</th>{days.map(d => <td key={d.date}>{display(d[key])}</td>)}</tr>)}
      </tbody>
    </table></div>}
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
  const data = useMemo(() => staffing(db,unit,date,units),[db,unit,date,units]);
  const week = useMemo(() => coverage(db,unit,dates),[db,unit,dates]);
  const agenda = useMemo(() => vacationAgenda(db,unit,dates),[db,unit,dates]);
  const monthly = useMemo(() => tab === 2 ? coverage(db,unit,listDatesInYearMonth(month)) : null,[db,unit,month,tab]);
  const stores = useMemo(() => units.map(u => ({...u, ...(u.id === unit ? data : staffing(db,u.id,date,units)).total})),[db,units,date,unit,data]);
  const current = db.units.find(u => u.id === unit);
  if (!unit || !current) return <p>Selecione uma unidade autorizada.</p>;
  const status = competenceStatus(db,unit,month);
  const can = id => destinations.includes(id) && (id !== "schedules" || canSchedule);
  const action = (id,label,context) => can(id)
    ? <button className="rh-link" onClick={() => onNavigate(id,context)}>{label}</button> : label;
  const {total} = data;
  const checks = total.unclear + data.missingDates + data.unlinked.length + data.duplicates;
  const day = week.days.find(d => d.date === date);
  const pending = (swaps || []).filter(r => r.unit_id === unit && r.year_month === month);
  const events = week.days.filter(d => d.event && (!d.event.sundayRest || d.event.description) && (d.event.specialSunday || d.event.description || d.event.dayType !== "NORMAL"));
  const name = current.name || current.code;
  const metrics = [
    ["Colaboradores ativos",data.active,"employees","Unidade de origem"],
    ["Vagas autorizadas",total.authorized,"positions","Postos próprios",{status:"OPEN_AUTHORIZED"}],
    ["Em férias",data.vacations,"vacations","Na data selecionada"],
    ["Setores abaixo do mínimo",(day.conflicts || day.unknown) && !day.critical ? null : day.critical,"schedules",day.conflicts ? "Conferir fechamento" : day.closed ? "Loja fechada" : day.critical == null ? "Sem avaliação" : day.cells.includes(null) ? "Avaliação parcial" : "Na data selecionada",
      {day:date,sector:week.sectors[day.cells.findIndex(c => c?.deficit)]?.id}],
  ];
  const pendingPanel = (canSchedule || can("swap_center")) && <section>
    <h2>Acompanhamento</h2>
    {checks>0 && <div className="rh-line"><button className="rh-link" onClick={()=>setTab(1)}>Conferir vínculos e postos</button><strong>{checks}</strong></div>}
    <div className="rh-line"><button className="rh-link" onClick={()=>setTab(1)}>Vagas autorizadas</button><strong>{total.authorized}</strong></div>
    {canSchedule && <div className="rh-line">{action("schedules","Escala mensal")}<strong>{({NONE:"Construir",DRAFT:"Validar",VALIDATED:"Publicar",PUBLISHED:"Publicada",IMPACTED_BY_PAST_CHANGE:"Revisar"})[status] || "Sem informação"}</strong></div>}
    {can("swap_center") && <div className="rh-line">{["PENDING","IN_REVIEW"].map(status =>
        <span key={status}>{action("swap_center",status === "PENDING" ? "Trocas pendentes" : "Em análise",{unit,month,status})} <strong>{swaps ? pending.filter(r => r.status === status).length : "—"}</strong></span>)}</div>}
  </section>;
  const calendar = <section><h2>Agenda · {short(dates[0])} a {short(dates[6])}</h2>
    {agenda.map(d => <div className="rh-line" key={d.date}>{action("vacations",short(d.date),{month:d.date.slice(0,7)})}
      <span>{d.starts} inícios de férias · {d.returns} retornos previstos</span></div>)}
    {agenda.length > 0 && <p>Retorno previsto após férias. A próxima jornada depende da escala.</p>}
    {events.map(d => <div key={d.date} className="rh-line">{action("calendar",short(d.date),{month:d.date.slice(0,7)})}<b>{d.event.specialSunday ? "Domingo especial · 07h às 12h" : calendarDescription(d.event)}</b></div>)}
    {!agenda.length && !events.length && <p>Sem eventos registrados no intervalo.</p>}
  </section>;
  return <div className="rh">
    <div className="rh-head">
      <div><h1><Icon name="people" size={24}/> Painel do RH</h1><p>{name} · {date === today ? "Hoje" : date < today ? "Referência histórica" : "Projeção"}{canSchedule && " · "+states[status][0]}</p></div>
      <CompetencePicker db={db} unitId={unit} value={month} showStatus={canSchedule}
        onChange={next => {setPicked("");setSelectedYearMonth(next);}}/>
      <label>Referência <input type="date" className="erp-input" min={month+"-01"} max={listDatesInYearMonth(month).at(-1)}
        value={date} onChange={e => {if (e.target.validity.valid) setPicked(e.target.value);}}/></label>
    </div>
    <Tabs items={tabs} activeId={tab} onChange={setTab} ariaLabel="Visões do RH"/>
    {date !== today && <p>Vínculos e alocações na data. Estrutura, lotação de origem e autorização das vagas refletem o cadastro atual.</p>}
    {tab === 0 && <>
      <div className="rh-metrics">{metrics.map(([label,n,id,hint,context],i)=>{
        const Card=can(id)?"button":"div";
        return <Card key={label} className={"rh-kpi tone-"+(i===3 && (n || day.conflicts) ? "risk" : i)}
          onClick={can(id)?()=>onNavigate(id,context):undefined}>
          <span><Icon name={["people","briefcase","calendar","layers"][i]} size={18}/></span>
          <b>{label}</b><strong>{display(n)}</strong><small>{hint}</small>
        </Card>;
      })}</div>
      <div className="rh-cols">
        <Week {...week} action={action} open={()=>setTab(2)}/>
        <section><h2>Ocupação por unidade</h2><p>Postos próprios preenchidos / planejados</p>
          {stores.map(u=><Bar key={u.id} name={u.name || u.code} data={u}/>)}</section>
        {pendingPanel}{calendar}
      </div>
    </>}
    {monthly && <Matrix key={unit+month} {...monthly} action={action}/>}
    {tab === 1 && <>
      <div className="rh-cols"><section><h2>Postos preenchidos / planejados</h2>
        <Bar name="Próprios" data={total}/><Bar name="Rateados" data={{filled:total.sharedFilled,planned:total.shared}}/>
        <p>Férias, folgas e afastamentos preservam o vínculo com o posto. Rateados não entram no total próprio.</p>
      </section><section><h2>Vagas próprias</h2>
        {[["Autorizadas","authorized","OPEN_AUTHORIZED"],["Congeladas","frozen","FROZEN"],["Não autorizadas","unauthorized","OPEN_UNPLANNED"]].map(([label,key,status]) =>
          <div key={key} className="rh-line">{action("positions",label,{status})}<strong>{total[key]}</strong></div>)}
      </section></div>
      <section><h2>Conferência do quadro</h2>
        <b>{data.active} ativos na origem · {data.sharedPeople} com rateio · {total.filled} postos próprios ocupados</b>
        <p>Ativos contam pessoas na loja de origem. A ocupação conta postos com alocação vigente, inclusive de outras origens.</p>
        <p>{data.unlinked.length} ativos sem posto confirmado · {data.duplicates} pessoas em vários postos · {data.missingDates} sem admissão · {total.unclear} postos a conferir</p>
        {data.issues.map((r,i)=><p key={i}>{db.sectors.find(s=>s.id===r.sector)?.name} · {r.post} · {r.reason}</p>)}
      </section>
      <section><h2>Ocupação por setor</h2><div className="rh-scroll"><table>
        <thead><tr>{["Setor","Próprios","Rateados","Autorizadas","Congeladas","Não autorizadas","Ocupação própria"].map(x => <th key={x}>{x}</th>)}</tr></thead>
        <tbody>{[...data.sectors,["total",total]].map(([id,r]) => <tr key={id}>
          <th>{id === "total" ? "TOTAL CONSOLIDADO — "+name : db.sectors.find(s => s.id === id)?.name || "Sem setor"}</th>
          <td>{r.filled}/{r.planned}</td><td>{r.sharedFilled}/{r.shared}</td><td>{r.authorized}</td><td>{r.frozen}</td><td>{r.unauthorized}</td>
          <td>{!!r.planned && <progress aria-label="Ocupação" max={r.planned} value={r.filled}/>} {r.planned ? (100*r.filled/r.planned).toFixed(1).replace(".",",")+"%" : "—"}</td></tr>)}</tbody>
      </table></div></section>
      <section><h2>Movimentação · 01/{month.slice(5)} a {short(date)}</h2>
        {data.hired} admissões · {data.departed} desligamentos
        <p>Tempo de abertura, evolução do quadro e rotatividade dependem de histórico validado.</p>
      </section>
    </>}
    {monthly && <>
      <div className="rh-cols">{pendingPanel}{calendar}</div>
      <section><h2>Disponibilidade · {short(date)}</h2>
        {data.vacations} em férias · {data.leave} afastados · {display(day.rest)} folgas previstas
      </section>
      {monthly.days.some(d=>d.lunches) && <section><h2>Intervalos de domingos e feriados</h2>
        <div className="rh-scroll"><table><thead><tr><th>Dia</th>{Object.values(FAIXAS_ALMOCO_DOMINGO).map(f => <th key={f.codigo}>{f.horario}</th>)}</tr></thead>
        <tbody>{monthly.days.filter(d => d.lunches).map(d => <tr key={d.date}><th>{short(d.date)}</th>{d.lunches.map((n,i) => <td key={i}>{display(n)}</td>)}</tr>)}</tbody></table></div>
      </section>}
      <button className="rh-link" aria-expanded={report} onClick={() => setReport(!report)}>{report ? "Fechar análise" : "Analisar por período, função e turno"}</button>
      {report && <PeriodReport key={month} db={db} selectedUnitId={unit} selectedYearMonth={month} activeRefDate={date} nominal={can("employees") && canSchedule}/>}
    </>}
  </div>;
}
