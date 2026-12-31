import { useState } from "react";
import { currentISODate, addDaysISO, getDayOfWeekISO, listDatesInYearMonth } from "../domain/scheduleEngine.js";
import { states } from "../domain/competenceStatus.js";
import { entryInfo, mobileMonth } from "../domain/mobileSchedule.js";
import Icon from "../ui/Icon.jsx";
import "./mobileSchedule.css";

const weekday = d=>["Dom","Seg","Ter","Qua","Qui","Sex","Sáb"][getDayOfWeekISO(d)];
const short = d=>d.slice(5).split("-").reverse().join("/");

export default function MobileSchedule({db,user,scope,units,unit,setUnit,month,setMonth,exit,logout,menu}) {
  const [page,go]=useState(0);
  const [picked,pick]=useState("");
  const [selected,filter]=useState("");
  const today=currentISODate();
  const date=picked.startsWith(month)?picked:today.startsWith(month)?today:month+"-01";
  const choose=d=>{pick(d);if (!d.startsWith(month)) setMonth(d.slice(0,7));};
  const {self,team,status,entries}=mobileMonth(db,unit,month,user,scope);
  const start=addDaysISO(date,-getDayOfWeekISO(date));
  const week=Array.from({length:7},(_,i)=>addDaysISO(start,i));
  const sector=entries.some(e=>e.sectorId===selected)?selected:"";
  const rows=entries.filter(e=>e.workDate===date && (!team || !sector || e.sectorId===sector));
  const working=rows.filter(e=>["T","MEIO_EXP"].includes(e.status));
  const people=new Map(db.employees.map(e=>[e.id,e.fullName]));
  const sectors=db.sectors.filter(s=>entries.some(e=>e.sectorId===s.id));
  const ownDay=d=>entryInfo(db,entries.find(e=>e.workDate===d));
  const accessible=team?["PUBLISHED","VALIDATED","DRAFT"].includes(status):status==="PUBLISHED";
  const title=team?"Escala da equipe":"Minha escala";
  return <div className="unionMobile">
    <header><img src="/uniao-coracao.svg" alt="União"/><select aria-label="Loja" value={unit} onChange={e=>{filter("");setUnit(e.target.value)}}>
      {units.map(u=><option key={u.id} value={u.id}>{u.name || u.code}</option>)}</select></header>
    {page===0 && <>
      <div className="umRow"><h1>{title}</h1><button onClick={()=>choose(today)}>Hoje</button></div>
      <div className="umRow">
        <button aria-label="Semana anterior" onClick={()=>choose(addDaysISO(date,-7))}><Icon name="chevronLeft"/></button>
        <input type="month" aria-label="Competência" value={month} onChange={e=>{if(/^\d{4}-\d{2}$/.test(e.target.value))choose(e.target.value+"-01");}}/>
        <button aria-label="Próxima semana" onClick={()=>choose(addDaysISO(date,7))}><Icon name="chevronRight"/></button>
      </div>
      <div className="umWeek">{week.map(d=><button key={d} aria-label={short(d)} aria-pressed={d===date} onClick={()=>choose(d)}>
        {weekday(d)}<b>{d.slice(-2)}</b></button>)}</div>
      {team && <select aria-label="Setor" value={sector} onChange={e=>filter(e.target.value)}>
        <option value="">Todos os setores</option>{sectors.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}</select>}
      <article>
        <div className="umRow"><b>{weekday(date)} · {short(date)}</b><small>{team || accessible ? states[status][0] : "Sem publicação"}</small></div>
        <h2>{!team && !self ? "Conta sem colaborador vinculado" : !accessible ? team?"Escala indisponível":"Aguardando publicação do RH" :
          team ? rows.length ? new Set(working.map(e=>e.employeeId)).size+" em trabalho" : "Sem lançamentos" : ownDay(date)}</h2>
        {!team && self && <span>{self.fullName}</span>}
        {team && accessible && <span>{rows.length} lançamentos no dia</span>}
      </article>
      {menu.some(m=>m.id==="my_swap_requests") && <button onClick={()=>exit("my_swap_requests")}>Minhas solicitações de troca<Icon name="swap"/></button>}
      {team && rows.map(e=><section key={e.id || e.employeeId+e.sectorId}><b>{people.get(e.employeeId)||"Colaborador"}</b>
        <small>{sectors.find(s=>s.id===e.sectorId)?.name}</small>{entryInfo(db,e)}</section>)}
      {!team && self && accessible && <><h3>Dias do mês</h3>{listDatesInYearMonth(month).map(d=>
        <button className="umDay" key={d} aria-pressed={date===d} onClick={()=>{choose(d);document.querySelector(".unionMobile")?.scrollTo(0,0);}}>
          <b>{weekday(d)} {short(d)}</b><span>{ownDay(d)}</span></button>)}</>}
    </>}
    {page===1 && <><h1>Menu</h1><button onClick={()=>go(0)}>{title}</button>
      <h3>ERP completo</h3>{menu.map(m=><button key={m.id} onClick={()=>exit(m.id)}>{m.label}<Icon name="chevronRight"/></button>)}</>}
    {page===2 && <><h1>Perfil</h1><section><b>{user.fullName || self?.fullName || user.name}</b><small>{user.email}</small></section>
      {menu.some(m=>m.id==="my_profile_info") && <button onClick={()=>exit("my_profile_info")}>Meus dados cadastrais</button>}
      <button onClick={()=>exit("schedules")}>Abrir ERP completo</button>
      <button onClick={logout}>Sair da conta<Icon name="logout"/></button></>}
    <nav>{["Escala","Menu","Perfil"].map((label,i)=><button key={label} aria-current={i===page?"page":undefined}
      onClick={()=>{go(i);document.querySelector(".unionMobile")?.scrollTo(0,0);}}><Icon name={["calendar","layers","user"][i]} size={21}/>{label}</button>)}</nav>
  </div>;
}