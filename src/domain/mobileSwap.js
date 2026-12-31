import {addDaysISO,getDayOfWeekISO,validateManualCellEdit} from "./scheduleEngine.js";
import {planningCalendar} from "./specialSunday.js";
import {competenceStatus} from "./competenceStatus.js";

export const weekOf=d=>addDaysISO(d,-getDayOfWeekISO(d));
const weekdays=["domingo","segunda-feira","terça-feira","quarta-feira","quinta-feira","sexta-feira","sábado"];
const daysText=days=>new Intl.ListFormat("pt-BR").format([...days].sort((a,b)=>(a||7)-(b||7)).map(i=>weekdays[i]));
const blocked=(blockedReason,id,date)=>({allowed:false,blockedReason,id,date});
const working=e=>["T","MEIO_EXP"].includes(e?.status);
const short=d=>d.slice(5).split("-").reverse().join("/");

export function evaluateRequest(db,p){
  const {unitId,yearMonth,targetEmployeeId:a,candidateEmployeeId:b,targetRestDate:x,candidateRestDate:y}=p;
  if(!["DRAFT","VALIDATED"].includes(competenceStatus(db,unitId,yearMonth)))return blocked("Escala indisponível para troca.");
  const monthEntries=db.dailyEntriesByMonth[yearMonth].filter(e=>e.unitId===unitId);
  const moves=p.type==="plan"?p.moves:[{id:a,from:x,to:y,sector:p.targetSectorId}];
  if(!p.type || p.type==="pair"){
    if(!b || b===a)return blocked("Escolha duas pessoas diferentes.");
    moves.push({id:b,from:y,to:x,sector:p.candidateSectorId});
  }else if(!["single","plan"].includes(p.type))return blocked("Tipo inválido.");
  if(!moves?.length)return blocked("Marque uma nova folga.");
  const rulesById=Object.fromEntries(db.scheduleRules.map(r=>[r.id,r]));
  const marketCalendarByDate=planningCalendar(db.units,unitId,db.marketCalendarDays,yearMonth);
  const affected=new Set(moves.map(m=>m.id));
  const schedules=new Map([...affected].map(id=>[id,new Map()]));
  for(const entries of Object.values(db.dailyEntriesByMonth))for(const e of entries){
    if(e.unitId!==unitId || !affected.has(e.employeeId))continue;
    const days=schedules.get(e.employeeId);
    days.set(e.workDate,days.has(e.workDate)?null:e);
  }
  const changes=new Map(),weeks=new Set(),checks=[];
  for(const {id,from,to,sector} of moves){
    if(!from || !to || from===to || ![from,to].every(d=>d.startsWith(yearMonth+"-") && /^\d{4}-\d\d-\d\d$/.test(d)))return blocked("Escolha dias diferentes do mesmo mês.");
    const week=weekOf(from);
    if(week!==weekOf(to))return blocked("A troca deve ocorrer na mesma semana, de domingo a sábado.");
    if(weeks.has(id+week))return blocked("Já há uma nova folga para essa pessoa nesta semana. Retire uma das duas marcas.",id,to);
    weeks.add(id+week);
    const employee=db.employees.find(e=>e.id===id);
    if(!employee)return blocked("Vínculo não encontrado.");
    const days=schedules.get(id);
    for(const [isoDate,expected,targetStatus] of [[from,"F","T"],[to,"T","F"]]){
      const e=days.get(isoDate);
      if(!e || e.sectorId!==sector || e.status!==expected || e.specialSunday || e.sundayMove)
        return blocked("Esta data está reservada, sem lançamento ou foi alterada. Escolha outro dia de trabalho.",id,to);
      const check=validateManualCellEdit({employee,isoDate,targetStatus,allocations:db.allocations,
        ruleAssignments:db.ruleAssignments,rulesById,marketCalendarByDate,unavailabilityEvents:db.unavailabilityEvents});
      if(!check.allowed){
        if(check.code==="DISALLOWED_REST_DAY")return blocked(employee.fullName+" só pode folgar em "+daysText(check.rule.allowedRestDows)+". Escolha um dia permitido na mesma semana.",id,to);
        return blocked(check.message,id,to);
      }
      const rule=check.rule;
      if(!rule || rule.ruleType!=="5X2")return blocked("Esta troca exige uma escala com cinco dias de trabalho e duas folgas por semana. Confira o cadastro com o RH.",id,to);
      if(targetStatus==="T" && rule.fixedRestDows.includes(getDayOfWeekISO(isoDate)))return blocked(employee.fullName+" tem dias fixos de descanso ("+daysText(rule.fixedRestDows)+"). A folga de "+short(from)+" precisa ser mantida. Retire a marca de "+short(to)+" ou escolha outra pessoa.",id,to);
      const changed={...e,status:targetStatus,origin:"MANUAL_OVERRIDE",lunchSlot:null};
      changes.set(e,changed);
      days.set(isoDate,changed);
      if(targetStatus==="T")checks.push({days,week,from,to,rule,employee});
    }
  }
  for(const {days,week,from,to,rule,employee} of checks){
    const entries=Array.from({length:7},(_,i)=>days.get(addDaysISO(week,i)));
    if(entries.some(e=>!e || !e.status || e.status==="EMPTY"))return blocked("Faltam dias da semana de "+short(week)+" na escala. Peça ao RH para conferir o mês vizinho.",employee.id,to);
    const rests=entries.filter(e=>["F","A"].includes(e.status) || (rule.closedMarketCountsAsRest && e.status==="FECHADO"));
    if(rests.length!==2 || entries.filter(working).length>5)return blocked(employee.fullName+" · Confira as duas folgas da semana de "+short(week)+".",employee.id,to);
    let count=1;
    for(const step of [-1,1])for(let i=step;working(days.get(addDaysISO(from,i)));i+=step)count++;
    if(count>rule.maxConsecutiveWorkDays)return blocked(employee.fullName+" ultrapassaria "+rule.maxConsecutiveWorkDays+" dias seguidos de trabalho.",employee.id,to);
  }
  const updatedMonthEntries=monthEntries.map(e=>changes.get(e)||e);
  for(const {to,sector,id} of moves){
    const cfg=db.unitSectors?.find(s=>s.unitId===unitId && s.sectorId===sector);
    const minimum=cfg?.minDailyCoverage ?? db.sectors.find(s=>s.id===sector)?.minDailyCoverage;
    const covered=new Set(updatedMonthEntries.filter(e=>e.sectorId===sector && e.workDate===to && working(e)).map(e=>e.employeeId));
    if(covered.size<minimum)return {...blocked("Em "+short(to)+" ficariam "+covered.size+" pessoas no setor. O mínimo é "+minimum+". Escolha outra data.",id,to),code:"COVERAGE"};
  }
  return {allowed:true,updatedMonthEntries,moves};
}