import {useState,useRef} from "react";
import {evaluateRequest,weekOf} from "../domain/mobileSwap.js";
import {Calendar} from "./TeamMonth.jsx";

const day=d=>d.slice(5).split("-").reverse().join("/");
export default function MobileSwap({db,unit,user,scope,month,entries,submitSwap,status,back,lab,simulation}){
  const [a,first]=useState(""),[b,second]=useState(""),[x,from]=useState(""),[y,to]=useState("");
  const [reason,edit]=useState(""),[error,fail]=useState(""),[busy,wait]=useState(false),[done,finish]=useState(false);
  const [type,setType]=useState("pair"),[which,setWhich]=useState("");
  const dialog=useRef(null);
  const pair=type==="pair";
  const names=new Map(db.employees.map(e=>[e.id,e.fullName]));
  const clean=entries.filter(e=>!e.specialSunday && !e.sundayMove && names.has(e.employeeId));
  const rest=clean.filter(e=>e.status==="F");
  const ids=list=>[...new Set(list.map(e=>e.employeeId))].sort((a,b)=>names.get(a).localeCompare(names.get(b)));
  const own=rest.filter(e=>e.employeeId===a);
  const source=own.find(e=>e.workDate===x);
  const work=clean.filter(e=>e.status==="T");
  const same=e=>source && e.workDate!==x && weekOf(e.workDate)===weekOf(x);
  const available=work.filter(e=>same(e) && e.employeeId===a && e.sectorId===source.sectorId);
  const choices=rest.filter(e=>same(e) && e.employeeId!==a && available.some(t=>t.workDate===e.workDate)
    && work.some(t=>t.employeeId===e.employeeId && t.sectorId===e.sectorId && t.workDate===x));
  const other=pair?choices.filter(e=>e.employeeId===b):available;
  const target=other.find(e=>e.workDate===y);
  const payload=target && {type,unitId:unit,yearMonth:month,targetEmployeeId:a,targetRestDate:x,targetSectorId:source.sectorId,
    candidateEmployeeId:pair?b:null,candidateRestDate:y,candidateSectorId:target.sectorId,reason:reason.trim()};
  const check=payload && evaluateRequest(db,payload);
  const validTargets=which==="to" ? other.map(e=>({date:e.workDate,check:evaluateRequest(db,{
    type,unitId:unit,yearMonth:month,targetEmployeeId:a,targetRestDate:x,targetSectorId:source.sectorId,
    candidateEmployeeId:pair?b:null,candidateRestDate:e.workDate,candidateSectorId:e.sectorId
  })})) : [];
  const validDates=validTargets.filter(t=>t.check.allowed).map(t=>t.date);
  const hint=which==="from"?"Selecione uma folga.":validDates.length?"Escolha um dos dias destacados na mesma semana.":
    "Nenhum dia compatível. "+(validTargets[0]?.check.blockedReason||"Confira a escala.");
  const field=(title,value,set,list)=><label>{title}<select required value={value} disabled={busy || !list.length} onChange={e=>{fail("");set(e.target.value);}}>
    <option value="">Selecione</option>{list.map(v=><option key={v} value={v}>{names.get(v)}</option>)}</select></label>;
  const dateField=(title,key,value,enabled)=><label>{title}<button type="button" className="pickDate" disabled={busy||!enabled}
    onClick={()=>{setWhich(key);dialog.current.showModal();}}>{value?day(value):"Abrir calendário"}</button></label>;
  const person=which==="from" || !pair?a:b;
  function choose(d){
    fail("");
    if(which==="from"){from(d);second("");to("");}else to(d);
    dialog.current.close();
  }
  async function send(e){
    e.preventDefault();
    if(!check?.allowed || busy || reason.trim().length<10)return;
    wait(true);
    try{if(!simulation)await submitSwap(payload);finish(true);}catch(err){fail(err.message);}finally{wait(false);}
  }
  return <div className="tmSwap"><button onClick={back} disabled={busy}>‹ Menu</button><h1>Troca de folgas</h1>
    {done ? <section role="status">{simulation?"Simulação concluída. Nenhum pedido foi enviado.":"Solicitação enviada ao RH. A escala permanece igual até a aprovação."}</section> :
      !["DRAFT","VALIDATED"].includes(status) ? <p>Escolha uma escala em elaboração ou validada. Escalas publicadas não aceitam trocas.</p> :
      <form onSubmit={send}>
        <label>Tipo de lançamento<select disabled={busy} value={type} onChange={e=>{setType(e.target.value);second("");to("");fail("");}}>
          <option value="pair">Troca entre colaboradores</option>{lab && <option value="single">Mudança de dia · individual</option>}</select></label>
        {field("Primeiro colaborador",a,v=>{first(v);from("");second("");to("");},ids(rest))}
        {dateField("Folga atual","from",x,a)}
        {pair && field("Trocar com",b,v=>{second(v);to("");},ids(choices))}
        {dateField(pair?"Outra folga":"Nova folga","to",y,other.length)}
        <p>Apenas na mesma semana, de domingo a sábado. O motor confere as regras antes do envio.</p>
        {x && !(pair?choices:available).length && <p>Nenhum dia disponível. Escolha outra folga.</p>}
        {payload && <section>{names.get(a)} passa a folgar em {day(y)}. {pair && names.get(b)+" passa a folgar em "+day(x)+"."}</section>}
        {check && !check.allowed && <p role="alert">{check.blockedReason}</p>}
        <label>Motivo da troca (mínimo de 10 caracteres)<textarea required value={reason} disabled={busy} onChange={e=>edit(e.target.value)}/></label>
        {error && <p role="alert">{error}</p>}
        <button disabled={!check?.allowed || busy || reason.trim().length<10}>{simulation?"Simular envio":busy?"Enviando…":"Enviar para aprovação"}</button>
      </form>}
    <dialog ref={dialog} className="twDialog" aria-labelledby="twName" onClose={()=>setWhich("")}>
      {which && <Calendar {...{db,unit,user,scope}} person={{id:person,name:names.get(person)}} initial={(which==="from"?x:y)||month+"-01"}
        picker={{dates:which==="from"?own.map(e=>e.workDate):validDates,choose,hint}}/>}
    </dialog>
  </div>;
}