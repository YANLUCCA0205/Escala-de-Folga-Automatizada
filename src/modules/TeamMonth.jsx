import {useRef,useState} from "react";
import {getDayOfWeekISO,listDatesInYearMonth,STATUS_CELULA_META} from "../domain/scheduleEngine.js";
import {entryInfo,mobileMonth} from "../domain/mobileSchedule.js";
import {states,stepMonth} from "../domain/competenceStatus.js";
import {sundayLabel} from "../domain/specialSunday.js";
import Icon from "../ui/Icon.jsx";
import "./teamMonth.css";

const days=["Dom","Seg","Ter","Qua","Qui","Sex","Sáb"];
const short=d=>d.slice(5).split("-").reverse().join("/");
const normalize=s=>s.normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase();
const isRest=e=>["F","A"].includes(e?.status);
function code(e){
  if(e?.specialSunday && sundayLabel(e)) return e.status==="F"?"FC":"DE";
  return STATUS_CELULA_META[e?.status]?.shortLabel || "—";
}

function Legend(){
  return <details className="twLegend"><summary>Legenda das cores</summary>
    {Object.entries({T:"Trabalho",F:"Folga",A:"Folga adicional",V:"Férias",MEIO_EXP:"Meio expediente",FECHADO:"Loja fechada",FC:"Folga compensatória",DE:"Domingo especial",EMPTY:"Sem lançamento"}).map(([k,v])=>
      <span key={k}><b data-shift={k}>{STATUS_CELULA_META[k]?.shortLabel || k}</b>{v}</span>)}
  </details>;
}

export function Calendar({db,unit,user,scope,person,initial,inline=false,picker}){
  const [day,setDay]=useState(initial);
  const month=day.slice(0,7);
  const {entries,status}=mobileMonth(db,unit,month,user,scope);
  const dates=listDatesInYearMonth(month);
  const own=entries.filter(e=>e.employeeId===person.id);
  const byDate=new Map(own.map(e=>[e.workDate,e]));
  const rest=dates.filter(d=>isRest(byDate.get(d)));
  const change=n=>setDay(stepMonth(month,n)+"-01");
  return <>
    <div className="umRow"><h2 id="twName">{person.name}</h2>{!inline && <form method="dialog"><button aria-label="Fechar calendário"><Icon name="x"/></button></form>}</div>
    <div className="umRow"><button disabled={!!picker} aria-label="Mês anterior" onClick={()=>change(-1)}>‹</button>
      <strong>{new Date(month+"-01T12:00:00").toLocaleDateString("pt-BR",{month:"long",year:"numeric"})}</strong>
      <button disabled={!!picker} aria-label="Próximo mês" onClick={()=>change(1)}>›</button></div>
    <p>{inline && status!=='PUBLISHED'?'Aguardando publicação do RH':states[status][0]} · {own.length ? rest.length+" dias de folga" : "Sem lançamentos visíveis"}</p>
    {picker && <p>{picker.hint}</p>}
    <div className="twMonth">{days.map(d=><b key={d}>{d}</b>)}
      {dates.map((d,i)=>{
        const e=byDate.get(d);
        return <button key={d} style={i===0?{gridColumnStart:getDayOfWeekISO(d)+1}:undefined}
          data-shift={e?.status || "EMPTY"} aria-label={short(d)+" · "+entryInfo(db,e)}
          aria-current={day===d?"date":undefined} disabled={!!picker && !picker.dates.includes(d)} onClick={()=>{setDay(d);picker?.choose(d);}}>
          {d.slice(-2)}<span>{code(e)}</span></button>;
      })}
    </div>
    {!picker && <div className="twDetail" aria-live="polite"><b>{days[getDayOfWeekISO(day)]} · {short(day)}</b>
      {own.filter(e=>e.workDate===day).map((e,i)=><div key={i}>{entryInfo(db,e)}</div>)}
      {!byDate.has(day) && <div>Sem lançamento</div>}</div>}
    {rest.length>0 && <p><b>Folgas</b> · {rest.map(d=>d.slice(-2)).join(", ")}</p>}
    <Legend/>
  </>;
}

export default function TeamMonth({db,unit,user,scope,month,entries,sector,people,date}){
  const [search,setSearch]=useState("");
  const [focus,setFocus]=useState(null);
  const dialog=useRef(null);
  const groups=new Map();
  const dates=listDatesInYearMonth(month);
  const names=new Map(db.sectors.map(s=>[s.id,s.name]));
  for(const row of entries){
    if(sector && row.sectorId!==sector)continue;
    const name=people.get(row.employeeId);
    if(!name || !normalize(name).includes(normalize(search.trim())))continue;
    if(!groups.has(row.sectorId))groups.set(row.sectorId,new Map());
    const group=groups.get(row.sectorId);
    if(!group.has(row.employeeId))group.set(row.employeeId,{id:row.employeeId,name,records:new Map()});
    group.get(row.employeeId).records.set(row.workDate,row);
  }
  function open(person,d){
    setFocus({person,d});
    dialog.current.showModal();
    dialog.current.scrollTop=0;
  }
  return <div className="tw">
    <input type="search" aria-label="Buscar colaborador" placeholder="Buscar colaborador" value={search} onChange={e=>setSearch(e.target.value)}/>
    <p>Toque no nome para ver o mês. Deslize a grade para consultar os outros dias.</p>
    <Legend/>
    {!groups.size ? <p>Nenhum colaborador encontrado neste mês.</p> :
    <div className="tmScroll"><table>
      <thead><tr><th>Colaborador</th>{dates.map(d=><th key={d} className={date===d?"tmCurrent":""}>{days[getDayOfWeekISO(d)]}<br/>{d.slice(-2)}</th>)}</tr></thead>
      {[...groups].map(([id,group])=><tbody key={id}>
        <tr className="tmSector"><th scope="rowgroup">{names.get(id)||"Sem setor"} · {group.size}</th><td colSpan={dates.length}/></tr>
        {[...group.values()].map(person=><tr key={person.id}>
          <th scope="row"><button className="tmName" onClick={()=>open(person,date)}>{person.name}</button></th>
          {dates.map(d=>{
            const e=person.records.get(d);
            return <td key={d}><button data-shift={e?.status||"EMPTY"} aria-label={person.name+" · "+short(d)+" · "+entryInfo(db,e)}
              onClick={()=>open(person,d)}>{e?.status==="T"?"":code(e)}</button></td>;
          })}
        </tr>)}
      </tbody>)}
    </table></div>}
    <dialog className="twDialog" ref={dialog} aria-labelledby="twName" onClose={()=>setFocus(null)}>
      {focus && <Calendar {...{db,unit,user,scope}} person={focus.person} initial={focus.d}/>}
    </dialog>
  </div>;
}
