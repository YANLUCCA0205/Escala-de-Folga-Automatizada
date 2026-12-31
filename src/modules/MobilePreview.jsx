import {useState} from "react";
import MobileSchedule from "./MobileSchedule.jsx";

export default function MobilePreview({db,units,initialUnit,initialMonth,initialRole,permissions,enabled,close}){
  const [role,setRole]=useState(initialRole);
  const [unitId,setUnit]=useState(initialUnit);
  const [month,setMonth]=useState(initialMonth);
  const [chosen,choose]=useState("");
  const [employee,pick]=useState("");
  const unit=units.some(u=>u.id===unitId)?unitId:units[0]?.id;
  const leader=role==="SECTOR_LEADER";
  const rows=(db.dailyEntriesByMonth[month]||[]).filter(e=>e.unitId===unit);
  const sectors=db.sectors.filter(s=>rows.some(e=>e.sectorId===s.id));
  const sector=sectors.find(s=>s.id===chosen)?.id || sectors[0]?.id;
  const ids=new Set(rows.filter(e=>e.sectorId===sector).map(e=>e.employeeId));
  const people=db.employees.filter(e=>ids.has(e.id));
  const linked=people.find(e=>e.id===employee);
  const user={role,permissions:permissions[role],name:leader?"Líder de Setor":linked?.fullName,
    authorizedSectors:sector?[{unitId:unit,sectorId:sector}]:[],linkedEmployeeId:leader?null:linked?.id};
  const toolbar=<div className="umSimulation">
    <div className="umRow"><b>Simulação · {leader?"Líder de Setor":"Colaborador"}</b>
      <button onClick={close}>Voltar ao Master</button></div>
    <p>Os dados são reais. Nenhum pedido será enviado ao RH.</p>
    {leader && !enabled && <p>Trocas desativadas pelo RH. Aqui você pode testar o fluxo.</p>}
    <div className="umRow">
      <select aria-label="Perfil simulado" value={role} onChange={e=>setRole(e.target.value)}>
        <option value="SECTOR_LEADER">Líder de Setor</option><option value="EMPLOYEE">Colaborador</option>
      </select>
      <input type="month" aria-label="Mês da simulação" value={month} onChange={e=>{if(e.target.value)setMonth(e.target.value);}}/>
    </div>
    <select aria-label="Setor simulado" value={sector||""} onChange={e=>{choose(e.target.value);pick("");}}>
      {!sector && <option value="">Sem escala neste mês</option>}
      {sectors.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}
    </select>
    {!leader && <select aria-label="Colaborador simulado" value={linked?.id||""} onChange={e=>pick(e.target.value)}>
      <option value="">Selecione o colaborador</option>
      {people.map(e=><option key={e.id} value={e.id}>{e.fullName}</option>)}
    </select>}
  </div>;
  return <MobileSchedule key={role} db={db} units={units} user={user} scope={leader?"SECTOR":"SELF"}
    unit={unit} setUnit={id=>{setUnit(id);choose("");pick("");}} month={month} setMonth={setMonth}
    simulation={toolbar} logout={close} menu={[]} swapsEnabled={leader} submitSwap={async()=>{}}/>;
}