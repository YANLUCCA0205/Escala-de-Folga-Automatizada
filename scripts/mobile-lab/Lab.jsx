import Inbox from "../../src/modules/Inbox.jsx";
import {useState,useRef} from "react";
import {createRoot} from "react-dom/client";
import Mobile from "../../src/modules/MobileSchedule.jsx";
import {evaluateRequest} from "../../src/domain/mobileSwap.js";
import {readCopy} from "./import.js";
import "./lab.css";

export function Lab(){
  const [base,restore]=useState(()=>JSON.parse(document.getElementById("copy").textContent));
  const [db,update]=useState(base);
  const [mail,setMail]=useState([]);
  const sequence=useRef(0);
  const [queue,setQueue]=useState([]);
  const [profile,role]=useState("leader");
  const [month,setMonth]=useState("2026-12");
  const [unit,setUnit]=useState(()=>base.units.find(u=>u.name==="LOJA 01")?.id || base.units[0].id);
  const [person,select]=useState("");
  const [enabled,toggle]=useState(true);
  const [version,bump]=useState(0);
  const [source,rename]=useState("Backup de 16/12/2026 · nomes fictícios");
  const [message,notify]=useState("");
  const header=db.monthlySchedules.find(h=>h.unitId===unit && h.yearMonth===month);
  const rows=(db.dailyEntriesByMonth[month]||[]).filter(e=>e.unitId===unit);
  const ids=new Set(rows.map(e=>e.employeeId));
  const people=db.employees.filter(e=>ids.has(e.id));
  const name=id=>db.employees.find(e=>e.id===id)?.fullName;
  const leader=profile==="leader";
  const user=leader?{role:"SECTOR_LEADER",permissions:["VIEW_SCHEDULE","SUGGEST_SCHEDULE_SWAP"],
    authorizedSectors:db.sectors.map(s=>({sectorId:s.id,unitId:unit}))}:
    {role:"EMPLOYEE",permissions:["VIEW_OWN_SCHEDULE"],linkedEmployeeId:people.find(e=>e.id===person)?.id || people[0]?.id};
  function deliver(recipient,context,title,body){
    const {unitId,yearMonth,requestId}=context;
    const store=db.units.find(u=>u.id===unitId)?.name;
    const item={id:++sequence.current,unitId,yearMonth,requestId,recipient,title,
      body:store+" · "+yearMonth+" · "+body,createdAt:new Date().toISOString(),isRead:false};
    setMail(prev=>[item,...prev]);
  }
  function inbox(recipient){
    return {
      items:mail.filter(n=>n.recipient===recipient),
      mark:id=>setMail(prev=>prev.map(n=>n.recipient===recipient && (id===null||n.id===id)?{...n,isRead:true}:n)),
      open:item=>{
        if(recipient==="rh"){
          document.getElementById("request-"+item.requestId)?.focus();
        }else{
          setUnit(item.unitId);setMonth(item.yearMonth);bump(v=>v+1);
          requestAnimationFrame(()=>document.querySelector(".unionMobile")?.scrollIntoView());
        }
      }
    };
  }
  function reset(copy){
    setMail([]);
    update(copy);setQueue([]);select("");role("leader");toggle(true);bump(v=>v+1);notify("");
  }
  async function load(file){
    if(!file || !confirm("Substituir somente a cópia local e limpar os pedidos de teste?"))return;
    try{
      const fresh=readCopy(await file.text());
      const h=fresh.monthlySchedules.find(s=>s.status==="DRAFT")||fresh.monthlySchedules[0];
      setMonth(h.yearMonth);setUnit(h.unitId);restore(fresh);reset(fresh);rename("Importado localmente · "+file.name);
    }catch{notify("Backup incompatível. Use um arquivo SQL com INSERT INTO de erp_partitions.");}
  }
  function submit(payload){
    if((!enabled && payload.type!=="plan")||!leader||payload.unitId!==unit||payload.yearMonth!==month)throw Error("Acesso indisponível.");
    const check=evaluateRequest(db,payload);
    if(!check.allowed)throw Error(check.blockedReason);
    const cells=p=>p.moves.flatMap(m=>[m.from,m.to].map(d=>m.id+"|"+d));
    payload={...payload,moves:check.moves};
    if(queue.some(q=>q.state==="Pendente" && q.unitId===unit && cells(q).some(c=>cells(payload).includes(c))))throw Error("Já existe um pedido para essas datas.");
    payload.requestId=++sequence.current;
    deliver("rh",payload,payload.type==="plan"?"Nova sugestão de escala":"Nova solicitação de troca",
      payload.moves.map(m=>name(m.id)+" · "+fmt(m.from)+" → "+fmt(m.to)).join(" / "));
    setQueue([{...payload,state:"Pendente"},...queue]);notify("");window.scrollTo(0,0);
  }
  function review(q,approve){
    if(q.state!=="Pendente")return;
    if(approve){
      const check=evaluateRequest(db,q);
      if(!check.allowed){notify(check.blockedReason);return;}
      const m=q.yearMonth;
      const next=db.dailyEntriesByMonth[m].filter(e=>e.unitId!==q.unitId).concat(check.updatedMonthEntries);
      update({...db,dailyEntriesByMonth:{...db.dailyEntriesByMonth,[m]:next},
        monthlySchedules:db.monthlySchedules.map(h=>h.unitId===q.unitId && h.yearMonth===m?{...h,status:"DRAFT"}:h)});
    }
    deliver("leader",q,(q.type==="plan"?"Sugestão":"Troca")+(approve?" aprovada":" recusada"),
      approve?"Escala alterada. "+q.moves.map(m=>name(m.id)+" · "+fmt(m.from)+" → "+fmt(m.to)).join(" / "):"A escala foi mantida.");
    setQueue(queue.map(item=>item===q?{...q,state:approve?"Aprovada":"Recusada"}:item));
    notify(approve?"Troca aplicada na cópia local.":"Pedido recusado. Escala preservada.");
  }
  function changeStatus(status){
    const published=status==="PUBLISHED";
    const title=published?"Escala publicada":"Escala reaberta pelo RH";
    const body=published?"Consulte os horários e as folgas do mês.":"Aguarde a nova publicação para consultar a escala.";
    deliver("leader",header,title,body);
    for(const id of ids){
      if(!id)continue;
      const mine=rows.filter(e=>e.employeeId===id);
      const changed=published && header.lastCopy && mine.filter(e=>header.lastCopy[e.employeeId+"|"+e.workDate]!==e.status);
      deliver(id,header,changed?.length?"Sua escala foi alterada e republicada":title,
        changed?.length?"Confira os dias "+changed.map(e=>fmt(e.workDate)).join(", ")+".":body);
    }
    const lastCopy=Object.fromEntries(rows.filter(e=>e.employeeId).map(e=>[e.employeeId+"|"+e.workDate,e.status]));
    update({...db,monthlySchedules:db.monthlySchedules.map(h=>h===header?{...h,status,lastCopy}:h)});
  }
  const fmt=d=>d.slice(5).split("-").reverse().join("/");
  return <><div className="lab">
    <b>União · Laboratório offline</b> · {source}
    <div>Somente testes. Alterações duram até recarregar ou restaurar a página.</div>
    <div className="labLine">
      <button onClick={()=>role("leader")} aria-pressed={leader}>Líder</button>
      <button onClick={()=>{role("employee");notify("");}} aria-pressed={!leader}>Colaborador</button>
      {!leader && <select aria-label="Simular colaborador" value={user.linkedEmployeeId||""} onChange={e=>select(e.target.value)}>{people.map(p=><option key={p.id} value={p.id}>{p.fullName}</option>)}</select>}
      <select aria-label="Escala de teste" value={unit+"|"+month} onChange={e=>{const [u,m]=e.target.value.split("|");setUnit(u);setMonth(m);bump(v=>v+1);}}>
        {!header && <option value={unit+"|"+month}>Sem escala</option>}
        {db.monthlySchedules.map(h=><option key={h.unitId+h.yearMonth} value={h.unitId+"|"+h.yearMonth}>{db.units.find(u=>u.id===h.unitId)?.name} · {h.yearMonth}</option>)}
      </select>
      {header && <button onClick={()=>changeStatus(header.status==="PUBLISHED"?"DRAFT":"PUBLISHED")}>{header.status==="PUBLISHED"?"Reabrir cópia":"Simular publicação"}</button>}
      <label><input type="checkbox" checked={enabled} onChange={()=>toggle(!enabled)}/> Trocas</label>
      <button onClick={()=>{if(confirm("Descartar alterações e pedidos de teste?"))reset(base);}}>Restaurar cópia</button>
    </div>
    {leader && <details><summary>Importar backup SQL ou consultar instruções</summary>
      <p>Use um dump do Supabase com INSERT INTO de erp_partitions. Os nomes do arquivo importado ficam visíveis nesta sessão. O SQL não é executado.</p>
      <input type="file" accept=".sql" onChange={e=>{load(e.target.files[0]);e.target.value="";}}/>
      <p>Na base inicial, escolha Loja 01 em dezembro. Em Menu, troque a folga de Pessoa 125 (05/12) com Pessoa 127 (01/12). Aprove acima da escala e simule a publicação para conferir o calendário individual.</p>
    </details>}
    {leader && <div className="labRH"><div className="rhBell"><b>RH · Solicitações de troca ({queue.filter(q=>q.state==="Pendente").length} pendentes)</b><Inbox label="Notificações do RH" {...inbox("rh")}/></div>
      {!queue.length && <p>Aguardando solicitação do líder.</p>}
      {queue.map((q,i)=><div className="request" id={"request-"+q.requestId} tabIndex={-1} key={i}><b>{db.units.find(u=>u.id===q.unitId)?.name} · {q.yearMonth} · {q.state}</b>
        <div>{{pair:"Entre colaboradores",single:"Mudança individual",plan:"Sugestão de escala"}[q.type]}</div>
        {q.moves.map(m=><div key={m.id+m.from}>{name(m.id)} · {fmt(m.from)} → {fmt(m.to)}</div>)}
        <p>{q.reason}</p>{q.state==="Pendente" && <><button onClick={()=>review(q,true)}>Aprovar</button> <button onClick={()=>review(q,false)}>Recusar</button></>}</div>)}
      <div role="status">{message}</div></div>}
    {!leader && header?.status!=="PUBLISHED" && <p>Use “Simular publicação” para liberar a escala ao colaborador nesta cópia.</p>}
  </div>
  <Mobile lab inbox={inbox(leader?"leader":user.linkedEmployeeId)} key={version+profile+(user.linkedEmployeeId||"")} db={db} user={user} scope={leader?"SECTOR":"SELF"} units={db.units} unit={unit} setUnit={setUnit}
    month={month} setMonth={setMonth} submitSwap={submit} swapsEnabled={enabled} menu={[]} logout={()=>role("leader")}/>
  </>;
}
createRoot(document.getElementById("root")).render(<Lab/>);