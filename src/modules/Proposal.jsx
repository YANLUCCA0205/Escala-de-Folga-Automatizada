import {useRef,useState} from "react";
import {listDatesInYearMonth,getDayOfWeekISO} from "../domain/scheduleEngine.js";
import {evaluateRequest,weekOf} from "../domain/mobileSwap.js";

export default function Proposal({db,unit,month,entries,submitSwap,status,back,lab,simulation}){
  const [ink,setInk]=useState(true),[marks,setMarks]=useState(new Set());
  const [sector,filter]=useState(""),[error,fail]=useState(""),[sent,done]=useState(false);
  const [busy,wait]=useState(false);
  const [reason,setReason]=useState("");
  const warning=useRef(null);
  const drawing=useRef(false);
  const dates=listDatesInYearMonth(month);
  const people=new Map(db.employees.map(e=>[e.id,e.fullName]));
  const rows=new Map();
  for(const e of entries){
    if(!people.has(e.employeeId))continue;
    const key=JSON.stringify([e.employeeId,e.sectorId]);
    if(!rows.has(key))rows.set(key,{id:e.employeeId,sector:e.sectorId,dates:new Map()});
    rows.get(key).dates.set(e.workDate,e);
  }
  function paint(value){
    if(!value || busy)return;
    fail("");
    setMarks(old=>{
      if(old.has(value)===ink)return old;
      const next=new Set(old);
      if(ink)next.add(value);else next.delete(value);
      return next;
    });
  }
  const fmt=d=>d.slice(5).split("-").reverse().join("/");
  function prepare(){
    const moves=[];
    const slots=new Map();
    for(const value of marks){
      const [key,to]=JSON.parse(value);
      const row=rows.get(key);
      const e=row?.dates.get(to);
      if(e?.status==="F")continue;
      const rest=[...row.dates.values()].filter(r=>weekOf(r.workDate)===weekOf(to) && r.status==="F" && !r.specialSunday && !r.sundayMove &&
        !marks.has(JSON.stringify([key,r.workDate])));
      const from=rest.find(r=>getDayOfWeekISO(r.workDate)!==0) || rest[0];
      if(!from || e?.status!=="T")return {slot:value,message:!from?
        "Não há outra folga disponível para mover nesta semana. Retire esta marca ou confira os dias já pintados.":
        "Esta pessoa não tem um dia normal de trabalho nessa data. Escolha um quadrado de um dia de trabalho."};
      moves.push({id:row.id,sector:row.sector,from:from.workDate,to});
      slots.set(row.id+to,value);
    }
    if(!moves.length)return {message:marks.size?"Essas folgas já estão na escala. Marque um dia de trabalho para sugerir uma mudança.":""};
    const proposal={type:"plan",unitId:unit,yearMonth:month,moves,reason:"Sugestão de escala"};
    const check=evaluateRequest(db,proposal);
    if(!check.allowed && !(moves.length===1 && !lab && check.code==="COVERAGE")){
      return {message:check.blockedReason,slot:slots.get(check.id+check.date)};
    }
    if(lab)return {payload:proposal};
    const [a,b]=moves;
    if(moves.length!==2 || a.id===b.id || a.from!==b.to || a.to!==b.from){
      return {message:moves.length===1?
        "Agora marque "+fmt(a.from)+" para uma segunda pessoa que folga em "+fmt(a.to)+". Assim as duas folgas serão trocadas.":
        "Envie uma troca por vez. Escolha duas pessoas e inverta os dias de folga entre elas."};
    }
    return {payload:{type:"pair",unitId:unit,yearMonth:month,targetEmployeeId:a.id,targetSectorId:a.sector,
      targetRestDate:a.from,candidateEmployeeId:b.id,candidateSectorId:b.sector,candidateRestDate:b.from,reason:reason.trim()},
      preview:moves.map(m=>people.get(m.id)+" · "+fmt(m.from)+" → "+fmt(m.to)).join(" / ")};
  }
  const result=prepare();
  const [badKey,badDay]=result.slot?JSON.parse(result.slot):[];
  const bad=rows.get(badKey);
  function locate(){
    filter("");
    requestAnimationFrame(()=>{
      const cell=document.querySelector(".tmPlan [aria-invalid=true]");
      cell?.scrollIntoView({block:"center",inline:"center"});cell?.focus({preventScroll:true});
    });
  }
  function remove(){
    const next=new Set(marks);next.delete(result.slot);setMarks(next);fail("");
  }
  async function send(){
    if(!result.payload || busy || (!lab && reason.trim().length<10))return;
    wait(true);fail("");
    try{if(!simulation)await submitSwap(result.payload);done(true);}
    catch(err){fail(err.message);requestAnimationFrame(()=>warning.current?.scrollIntoView({block:"center"}));}
    finally{wait(false);}
  }
  return <div className="tmPlan">
    <button disabled={busy} onClick={back}>‹ Menu</button><h1>Sugerir escala</h1>
    {sent?<section role="status">{simulation?"Simulação concluída. Nenhuma proposta foi enviada.":"Proposta enviada para análise do RH."}</section>:!["DRAFT","VALIDATED"].includes(status)?<p>Escolha uma escala em elaboração ou validada.</p>:<>
      {!lab && <p><b>Troca entre duas pessoas</b> · Marque a nova folga de cada uma na mesma semana.</p>}
      <p>Pinte de preto as folgas desejadas. Cada nova marca desloca a folga móvel da mesma semana. Sem marca, a semana continua como está.</p>
      <select aria-label="Setor" value={sector} onChange={e=>filter(e.target.value)}><option value="">Todos os setores</option>
        {db.sectors.filter(s=>entries.some(e=>e.sectorId===s.id)).map(s=><option key={s.id} value={s.id}>{s.name}</option>)}</select>
      <div className="umRow">{["Editar","Borracha","Navegar"].map((label,i)=><button key={label} aria-pressed={ink===[true,false,null][i]} onClick={()=>setInk([true,false,null][i])}>{label}</button>)}
        <button onClick={()=>{setMarks(new Set());fail("");}}>Limpar</button></div>
      <p>{marks.size} marcações · Use Navegar para rolar a grade no celular.</p>
      <div className="tmFeedback" ref={warning} aria-live="polite">
        {(result.message || error) && <div className="tmWarning" role="alert">
          <strong>{error?"Envio não concluído":bad?people.get(bad.id)+" · "+fmt(badDay)+" · Revise a folga":"Antes de enviar"}</strong>
          <div>{error||result.message}</div>
          {bad && <div><button onClick={locate}>Ver na grade</button> <button onClick={remove}>Retirar marca</button></div>}
        </div>}
      </div>
      <div className="tmScroll" style={{touchAction:ink===null?"auto":"none",userSelect:"none"}}
        onPointerDown={e=>{
          if(ink===null || !e.target.dataset.slot)return;
          drawing.current=true;e.currentTarget.setPointerCapture(e.pointerId);paint(e.target.dataset.slot);
        }}
        onPointerMove={e=>{if(drawing.current)paint(document.elementFromPoint(e.clientX,e.clientY)?.dataset.slot);}}
        onLostPointerCapture={()=>{drawing.current=false;}}>
        <table><thead><tr><th>Colaborador</th>{dates.map(d=><th key={d}>{["Dom","Seg","Ter","Qua","Qui","Sex","Sáb"][getDayOfWeekISO(d)]}<br/>{d.slice(-2)}</th>)}</tr></thead>
        <tbody>{[...rows].filter(([,r])=>!sector||sector===r.sector).map(([key,row])=><tr key={key}>
          <th>{people.get(row.id)}</th>{dates.map(d=>{
            const slot=JSON.stringify([key,d]);
            return <td key={d}><button aria-invalid={slot===result.slot} data-slot={slot} aria-label={people.get(row.id)+" "+d} aria-pressed={marks.has(slot)}
              onClick={e=>{if(!e.detail && ink!==null)paint(slot);}}>{slot===result.slot?"!":""}</button></td>;
          })}</tr>)}</tbody></table>
      </div>
      {result.preview && <section>{result.preview}</section>}
      {!lab && <label>Motivo da troca (mínimo de 10 caracteres)<textarea disabled={busy} value={reason} onChange={e=>setReason(e.target.value)}/></label>}
      {!lab && result.payload && reason.trim().length<10 && <p>Para enviar, escreva o motivo com pelo menos 10 caracteres.</p>}
      <button className="tmSubmit" onClick={send} disabled={!result.payload || busy || (!lab && reason.trim().length<10)}>{simulation?"Simular envio":busy?"Enviando…":"Enviar sugestão ao RH"}</button>
    </>}
  </div>;
}