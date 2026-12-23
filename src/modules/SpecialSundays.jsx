import { useState } from "react";
import { getDayOfWeekISO, listDatesInYearMonth } from "../domain/scheduleEngine.js";
import { planMultiUnitCalendarSave, applyMultiUnitCalendarSaveToDraft } from "../domain/calendarVisuals.js";
import { leadershipSlot, eventDays, isMainStore, checkDemand, simulateSundays, applySundays, undoSundays } from "../domain/specialSunday.js";
import CompetencePicker from "../ui/CompetencePicker.jsx";
import "./specialSundays.css";

const short = date => date.slice(5).split("-").reverse().join("/");
const hours = n => Math.floor(n/60)+"h"+String(n%60).padStart(2,"0");

export function SundayCalendar({db,unit,initialMonth,profile,permissions,onMutateDb}) {
  const [month,setMonth] = useState(initialMonth);
  const [dates,setDates] = useState([]);
  const [targets,setTargets] = useState({});
  const [message,setMessage] = useState("");
  const [busy,setBusy] = useState(false);
  if (!isMainStore(db.units.find(u => u.id === unit))) return null;
  const sectors = db.sectors.filter(s => s.active !== false && db.workPositions.some(p =>
    p.unitId === unit && p.sectorId === s.id && p.status !== "DEACTIVATED"));
  const sundays = listDatesInYearMonth(month).filter(d => getDayOfWeekISO(d) === 0);
  const events = eventDays(db,unit,month);
  const demand = Object.fromEntries(Object.entries(targets).filter(([,v])=>v !== "").map(([k,v])=>[k,Number(v)]));
  function update(draft) {
    for (const date of dates) {
      checkDemand(draft,unit,date,demand);
      const existing = draft.marketCalendarDays.find(c => c.unitId === unit && c.calendarDate === date);
      if (existing && !existing.specialSunday) throw Error("Já existe outro evento em "+short(date)+". Revise o calendário.");
      if (existing?.updatedAt !== events.find(c => c.calendarDate === date)?.updatedAt) throw Error("Calendário alterado. Reabra a programação.");
      const plan = planMultiUnitCalendarSave({db:draft,profile,permissions,targetUnitIds:[unit],calendarDate:date,
        editingCalId:existing?.id,conflictMode:"OVERWRITE"});
      if (!plan.ok) throw Error(plan.errors[0]?.message || "Evento bloqueado.");
      if (plan.validatedDowngradeUnits.length) throw Error("Retorne a escala ao rascunho antes de programar os domingos.");
      const [entry] = applyMultiUnitCalendarSaveToDraft({draft,plan,calendarDate:date,dayType:"SUNDAY",
        openingMode:"HALF_DAY",description:"Domingo especial · 07h às 12h",halfDayClosingTime:"12:00",
        requiresLunchScale:false,editingCalId:existing?.id});
      entry.specialSunday = {...demand};
      entry.openingTime = "07:00";
    }
  }
  async function save() {
    setBusy(true);
    try {
      update(structuredClone(db));
      await onMutateDb({permission:"MANAGE_MARKET_CALENDAR",module:"CALENDARIO_MERCADO",action:"CONFIGURAR_DIA_ABERTURA",
        entityType:"MARKET_CALENDAR_DAY",entityId:unit+"_"+dates.join("_"),unitId:unit,yearMonth:month,
        summary:"Domingo especial 07h–12h · "+dates.join(", "),afterState:{dates,demand},updater:update});
      setMessage("Programação salva. Em Escalas mensais, construa o rascunho e simule a distribuição.");
      setDates([]);setTargets({});
    } catch (e) {setMessage(e.message);} finally {setBusy(false);}
  }
  return <details className="sunday-panel">
    <summary>Domingo especial · Loja 01 · 07h às 12h</summary>
    <div className="sun-row"><CompetencePicker value={month} db={db} unitId={unit} showStatus={false}
      onChange={m=>{setMonth(m);setDates([]);setTargets({});setMessage("");}}/>
      {sundays.map(d => {
        const existing = events.find(c=>c.calendarDate===d);
        return <label key={d}><input type="checkbox" checked={dates.includes(d)} onChange={e=>{
          if (!dates.length) setTargets(existing?.specialSunday || {});
          setDates(e.target.checked?[...dates,d]:dates.filter(x=>x!==d));setMessage("");
        }}/> {short(d)} {existing && "· programado"}</label>;
      })}</div>
    <p>Informe a quantidade por setor para cada domingo marcado. Em branco, o setor permanece fechado.
      Para editar uma data programada, selecione apenas ela. Salvar substitui as quantidades das datas marcadas.</p>
    <div className="sun-fields">{sectors.map(s=><label key={s.id}>{leadershipSlot(s) ? "Liderança · Caixa e Administrativo" : s.name}
      <input type="number" min="1" step="1" placeholder="—" value={targets[s.id] ?? ""}
        onChange={e=>setTargets({...targets,[s.id]:e.target.value})}/></label>)}</div>
    <div className="sun-row"><button disabled={busy || !dates.length} onClick={save}>Salvar programação</button>
      <span role="status">{message}</span></div>
  </details>;
}

export function SundayPlanning({db,unit,month,onMutateDb,allowed}) {
  const [preview,setPreview] = useState(null);
  const [message,setMessage] = useState("");
  const [busy,setBusy] = useState(false);
  const events = eventDays(db,unit,month);
  const rows = (db.dailyEntriesByMonth[month] || []).filter(r=>r.unitId===unit && r.specialSunday?.date===r.workDate);
  if (!events.length && !rows.length) return null;
  const canApply = allowed && db.monthlySchedules.some(h=>h.unitId===unit && h.yearMonth===month && h.status==="DRAFT");
  function simulate() {
    try {setPreview(simulateSundays(db,unit,month));setMessage("");}
    catch(e){setPreview(null);setMessage(e.message);}
  }
  async function commit(undo) {
    if (undo && !window.confirm("Restaurar as jornadas e folgas de todos os domingos especiais desta competência?")) return;
    setBusy(true);
    try {
      await onMutateDb({permission:"RECALCULATE_PROJECTIONS",module:"ESCALA_MENSAL",
        action:undo?"DESFAZER_DOMINGOS_ESPECIAIS":"APLICAR_DOMINGOS_ESPECIAIS",entityType:"MONTHLY_SCHEDULE",
        entityId:unit+"_"+month,unitId:unit,yearMonth:month,summary:(undo?"Desfeita":"Aplicada")+" distribuição de domingos · "+month,
        afterState:{dates:events.map(e=>e.calendarDate),distribution:undo?[]:preview.assignments.map(a=>({id:a.id,date:a.date,rest:a.rest,credit:a.credit,sector:a.sector,role:a.role,move:a.move,projected:a.projected}))},
        updater:draft=>undo?undoSundays(draft,unit,month):applySundays(draft,unit,month,preview)});
      setPreview(null);setMessage(undo?"Distribuição desfeita.":"Distribuição aplicada ao rascunho.");
    } catch(e){setMessage(e.message);} finally {setBusy(false);}
  }
  return <section className="sunday-panel no-print">
    <div className="sun-row"><strong>Domingos especiais · 07h às 12h</strong>{events.map(e=>short(e.calendarDate)).join(" · ")}
      {canApply && (rows.length ? <button disabled={busy} onClick={()=>commit(true)}>Desfazer distribuição</button> :
        <button onClick={simulate}>Simular distribuição</button>)}</div>
    {!canApply && !rows.length && <p>A distribuição exige um rascunho construído e permissão de recálculo.</p>}
    {preview?.assignments.some(a=>a.projected) && !rows.length &&
      <p>As folgas do mês seguinte serão reservadas e incluídas quando a escala for construída.</p>}
    {preview && !rows.length && <>
      {preview.summary.map(s=><div key={s.date+s.sector}>
        <p>{short(s.date)} · {s.name} · <b>{s.assigned} de {s.needed}</b> · {s.eligible} elegíveis</p>
        {s.assigned < s.needed && Object.entries(s.reasons).map(([reason,n])=>
          <small key={reason} style={{display:"block"}}>{reason} ({n})</small>)}
      </div>)}
      {preview.problems.map(x=><p key={x}>{x}</p>)}
      {!preview.complete && <p role="alert">Equipe insuficiente. Confira jornadas, cobertura, dias de folga permitidos e as escalas das semanas vizinhas. Nenhuma alteração aplicada.</p>}
    </>}
    {(preview || rows.length>0) && <p>DE · Domingo especial de 07h às 12h. FC · Folga compensatória. Abono calculado sobre a jornada contratual substituída.</p>}
    {(preview || rows.length>0) && <div className="sun-table"><table><thead><tr><th>Colaborador</th><th>Domingo</th><th>Folga</th><th>Abono RH</th></tr></thead>
      <tbody>{(rows.length ? rows.map(r=>({...r.specialSunday,id:r.employeeId,name:db.employees.find(e=>e.id===r.employeeId)?.fullName})) : preview.assignments)
        .map(a=><tr key={a.id+a.date}><td>{a.name}{a.role && <strong> · Liderança ({a.role})</strong>}</td><td>{short(a.date)}</td>
          <td>{short(a.rest)}{a.move && <small> · Folga de {short(a.move.from)} para {short(a.move.to)}</small>}</td><td>{hours(a.credit)}</td></tr>)}</tbody>
    </table></div>}
    {preview && !rows.length && <div className="sun-row"><button disabled={busy || !canApply || !preview.complete} onClick={()=>commit(false)}>Aplicar ao rascunho</button>
      <button onClick={()=>setPreview(null)}>Cancelar</button></div>}
    <span role="status">{message}</span>
  </section>;
}
