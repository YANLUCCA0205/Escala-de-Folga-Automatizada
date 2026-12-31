import { useState } from "react";
import { currentISODate } from "../domain/scheduleEngine.js";
import { states,stepMonth } from "../domain/competenceStatus.js";
import { mobileMonth } from "../domain/mobileSchedule.js";
import "./mobileSchedule.css";
import TeamMonth,{Calendar} from "./TeamMonth.jsx";
import Proposal from "./Proposal.jsx";
import Inbox from "./Inbox.jsx";
import MobileSwap from "./MobileSwap.jsx";
import Icon from "../ui/Icon.jsx";


export default function MobileSchedule({db,user,scope,units,unit,setUnit,month,setMonth,exit,logout,menu,submitSwap,swapsEnabled=false,lab=false,inbox,previewApp,simulation}) {
  const [page,go]=useState(simulation && user.role==="SECTOR_LEADER"?1:0);
  const [picked,pick]=useState("");
  const [selected,filter]=useState("");
  const today=currentISODate();
  const date=picked.startsWith(month)?picked:today.startsWith(month)?today:month+"-01";
  const choose=d=>{pick(d);if (!d.startsWith(month)) setMonth(d.slice(0,7));};
  const {self,team,status,entries}=mobileMonth(db,unit,month,user,scope);
  const sector=entries.some(e=>e.sectorId===selected)?selected:"";
  const people=new Map(db.employees.map(e=>[e.id,e.fullName]));
  const sectors=db.sectors.filter(s=>entries.some(e=>e.sectorId===s.id));
  const leader=team && user.role==="SECTOR_LEADER" && user.permissions.includes("SUGGEST_SCHEDULE_SWAP");
  const title=team?"Escala da equipe":"Minha escala";
  return <div className="unionMobile">
    <header><img src="/uniao-coracao.svg" alt="União"/><select aria-label="Loja" value={unit} onChange={e=>{filter("");setUnit(e.target.value)}}>
      {units.map(u=><option key={u.id} value={u.id}>{u.name || u.code}</option>)}</select>
      {inbox && <Inbox {...inbox} open={item=>{
        if(item.unitId && item.yearMonth){go(0);filter("");pick("");}
        inbox.open?.(item);
      }}/>}</header>
    {simulation}
    {page===0 && team && <>
      <div className="umRow"><h1>{title}</h1><button onClick={()=>choose(today)}>Hoje</button></div>
      <div className="umRow">
        <button aria-label="Mês anterior" onClick={()=>choose(stepMonth(month,-1)+"-01")}><Icon name="chevronLeft"/></button>
        <input type="month" aria-label="Competência" value={month} onChange={e=>{if(/^\d{4}-\d{2}$/.test(e.target.value))choose(e.target.value+"-01");}}/>
        <button aria-label="Próximo mês" onClick={()=>choose(stepMonth(month,1)+"-01")}><Icon name="chevronRight"/></button>
      </div>
      {team && <select aria-label="Setor" value={sector} onChange={e=>filter(e.target.value)}>
        <option value="">Todos os setores</option>{sectors.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}</select>}
      <b>{states[status][0]}</b>
      <TeamMonth key={unit+month} {...{db,unit,user,scope,month,entries,date,sector,people}}/>
    </>}
    {page===0 && !team && (self ? <div className="twDialog">
      <Calendar key={unit+month+self.id} {...{db,unit,user,scope}} person={{id:self.id,name:self.fullName}} initial={date} inline/>
    </div> : <p>{simulation?"Escolha um colaborador para ver o calendário.":"Conta sem colaborador vinculado"}</p>)}
    {page===3 && leader && swapsEnabled && submitSwap && <MobileSwap simulation={!!simulation} key={unit+month+JSON.stringify(user.authorizedSectors)} {...{db,entries,unit,month,submitSwap,status,user,scope,lab}} back={()=>go(1)}/>}
    {(page===3 || (page===4 && !lab)) && (!leader || !swapsEnabled || !submitSwap) && <p>Trocas indisponíveis.</p>}
    {page===4 && leader && (lab || swapsEnabled) && <Proposal simulation={!!simulation} key={unit+month+JSON.stringify(user.authorizedSectors)} {...{db,unit,month,entries,submitSwap,status,lab}} back={()=>go(1)}/>}
    {page===1 && <><h1>Menu</h1><button onClick={()=>go(0)}>{title}</button>
      {previewApp && user.role==="MASTER" && <>
        <h3>Simular acesso no app</h3>
        <button onClick={()=>previewApp("SECTOR_LEADER")}>Ver app como Líder<Icon name="eye"/></button>
        <button onClick={()=>previewApp("EMPLOYEE")}>Ver app como Colaborador<Icon name="eye"/></button>
      </>}
      {leader && (swapsEnabled && submitSwap ? <button onClick={()=>go(3)}>Solicitar troca de folgas<Icon name="swap"/></button> : <p>Trocas desativadas pelo RH.</p>)}
      {leader && (lab || swapsEnabled) && <button onClick={()=>go(4)}>Sugerir escala<Icon name="edit"/></button>}
      {menu.length>0 && <h3>ERP completo</h3>}{menu.map(m=><button key={m.id} onClick={()=>exit(m.id)}>{m.label}<Icon name="chevronRight"/></button>)}</>}
    {page===2 && <><h1>Perfil</h1><section><b>{user.fullName || self?.fullName || user.name}</b><small>{user.email}</small></section>
      {menu.some(m=>m.id==="my_profile_info") && <button onClick={()=>exit("my_profile_info")}>Meus dados cadastrais</button>}
      {team && menu.length>0 && <button onClick={()=>exit("schedules")}>Abrir ERP completo</button>}
      <button onClick={logout}>{simulation?"Voltar ao Master":"Sair da conta"}<Icon name="logout"/></button></>}
    <nav>{["Escala",...(team?["Menu"]:[]),"Perfil"].map((label,i)=><button key={label} aria-current={(label==="Perfil"?2:i)===page?"page":undefined}
      onClick={()=>{go(label==="Perfil"?2:i);document.querySelector(".unionMobile")?.scrollTo(0,0);}}><Icon name={label==="Perfil"?"user":["calendar","layers"][i]} size={21}/>{label}</button>)}</nav>
  </div>;
}