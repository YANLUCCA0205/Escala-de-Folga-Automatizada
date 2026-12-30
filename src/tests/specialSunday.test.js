import test from "node:test";
import assert from "node:assert/strict";
import { simulateSundays, applySundays, undoSundays, protectSundays, checkDemand } from "../domain/specialSunday.js";
import { calculateEmployeeMonthlyWorkload, validateMonthlyScheduleChecklist, evaluateBilateralRestSwap,
  listDatesInYearMonth, getDayOfWeekISO, STANDARD_5X2_SCHEDULE_RULES } from "../domain/scheduleEngine.js";

const unit="LOJA_01", month="2027-01";
const sunday="2027-01-03", last="2027-01-31";
function fixture() {
  const rule=STANDARD_5X2_SCHEDULE_RULES[0];
  const employees=["a","b","c"].map(id=>({id,fullName:id,hireDate:"2025-01-01",homeUnitId:unit}));
  const months=["2026-12",month,"2027-02"];
  const sectors=[{id:"cx",name:"Caixa",minDailyCoverage:1},{id:"adm",name:"Administração",minDailyCoverage:1}];
  return {units:[{id:unit},{id:"LOJA_02"}],employees,sectors,unitSectors:[],scheduleRules:[structuredClone(rule)],
    workShifts:[{id:"j",entryTime:"07:00",breakStart:"12:00",breakEnd:"13:00",exitBaseTime:"16:48",contractWorkload:"08:48"}],
    allocations:employees.map(e=>({id:"al_"+e.id,employeeId:e.id,unitId:unit,workPositionId:e.id,startDate:e.hireDate,workShiftId:"j",scheduleRuleId:rule.id})),
    workPositions:employees.map(e=>({id:e.id,unitId:unit,sectorId:e.id==="c"?"adm":"cx"})),
    unavailabilityEvents:[],ruleAssignments:[],cycleStates:[],
    monthlySchedules:months.map(yearMonth=>({unitId:unit,yearMonth,status:"DRAFT"})),
    marketCalendarDays:[sunday,last].map(calendarDate=>({unitId:unit,calendarDate,dayType:"SUNDAY",
      openingMode:"HALF_DAY",halfDayClosingTime:"12:00",specialSunday:{cx:1}})),
    dailyEntriesByMonth:Object.fromEntries(months.map(m=>[m,employees.flatMap(e=>listDatesInYearMonth(m).map(workDate=>
      ({unitId:unit,employeeId:e.id,sectorId:e.id==="c"?"adm":"cx",workDate,origin:"AUTO_GENERATED",
        status:[0,6].includes(getDayOfWeekISO(workDate))?"F":"T",lunchSlot:null}))) ]))};
}
const simulate = db=>simulateSundays(db,unit,month);
const table = (list,key="id")=>Object.fromEntries(list.map(r=>[r[key],r]));
function validate(db) {
  return validateMonthlyScheduleChecklist({...db,unitId:unit,yearMonth:month,rulesById:table(db.scheduleRules),
    shiftsById:table(db.workShifts),sectorsById:table(db.sectors),marketCalendarByDate:table(db.marketCalendarDays,"calendarDate"),
    monthEntries:db.dailyEntriesByMonth[month],relatedEntries:db.dailyEntriesByMonth}).blockingErrors;
}

test("Domingos · simulação determinística, por setor, dois eventos e uma participação por pessoa",()=>{
  const db=fixture(), before=structuredClone(db), result=simulate(db);
  assert.equal(result.complete,true);
  assert.deepEqual(result,simulate(db));
  assert.deepEqual(db,before);
  assert.deepEqual(result.assignments.map(a=>a.id).sort(),["a","b"]);
  assert.deepEqual(result.assignments.map(a=>a.rest).sort(),["2027-01-05","2027-02-02"]);
  assert.ok(validate(db).some(e=>e.type==="SPECIAL_SUNDAY"));
  applySundays(db,unit,month,result);
  assert.deepEqual(validate(db),[]);
  const entries=db.dailyEntriesByMonth[month].filter(e=>e.status==="MEIO_EXP");
  const hours=calculateEmployeeMonthlyWorkload({employeeEntries:entries.slice(0,1)});
  assert.equal(hours.totalEffectiveMinutes,300);
  assert.equal(hours.abonoMinutes,228);
  assert.equal(hours.totalContractMinutes,528);
  assert.ok(db.cycleStates.some(c=>c.yearMonth==="2027-02"));
  undoSundays(db,unit,month);
  assert.deepEqual(db.dailyEntriesByMonth,before.dailyEntriesByMonth);
});
test("Domingos · insuficiência, setores fechados e limite mensal não permitem aplicação parcial",()=>{
  const db=fixture();
  db.marketCalendarDays[0].specialSunday.cx=2;
  assert.equal(simulate(db).complete,false);
  assert.throws(()=>applySundays(db,unit,month,simulate(db)));
  assert.throws(()=>checkDemand(db,"LOJA_02",sunday,{cx:1}));
  assert.throws(()=>checkDemand(db,unit,"2027-01-04",{cx:1}));
  assert.throws(()=>checkDemand(db,unit,sunday,{cx:0}));
});
test("Domingos · publicação adjacente, regra restrita, descanso entre jornadas e folgas manuais",()=>{
  const db=fixture();
  db.monthlySchedules[2].status="PUBLISHED";
  assert.equal(simulate(db).summary[1].assigned,0);
  db.scheduleRules[0].allowedRestDows=[0,6];
  assert.equal(simulate(db).assignments.length,0);
  db.scheduleRules[0].allowedRestDows=[0,2,6];
  for(const r of db.dailyEntriesByMonth[month]) if(r.workDate===sunday) r.origin="MANUAL_OVERRIDE";
  assert.equal(simulate(db).assignments.length,0);
  const late=fixture();
  late.workShifts[0].effectiveExitTime="22:00";
  for(const r of late.dailyEntriesByMonth[month]) if(r.workDate==="2027-01-02") r.status="T";
  assert.equal(simulate(late).summary[0].assigned,0);
});
test("Domingos · histórico publicado prioriza menor participação, férias e prévia obsoleta",()=>{
  const db=fixture();
  db.monthlySchedules[0].status="PUBLISHED";
  const old=db.dailyEntriesByMonth["2026-12"].find(e=>e.employeeId==="a" && e.workDate==="2026-12-06");
  old.specialSunday={date:old.workDate};old.status="MEIO_EXP";
  db.marketCalendarDays.pop();
  const preview=simulate(db);
  assert.equal(preview.assignments[0].id,"b");
  db.unavailabilityEvents.push({employeeId:"b",eventType:"VACATION",startDate:sunday,endDate:sunday});
  assert.equal(simulate(db).assignments[0].id,"a");
  assert.throws(()=>applySundays(db,unit,month,preview));
});
test("Domingos · edição, troca e rompimento de compensação são bloqueados",()=>{
  const db=fixture();
  applySundays(db,unit,month,simulate(db));
  const next=structuredClone(db);
  const row=next.dailyEntriesByMonth[month].find(e=>e.specialSunday && e.status==="F");
  row.status="T";
  assert.throws(()=>protectSundays(db,next,{module:"ESCALA_MENSAL"}));
  assert.ok(validate(next).some(e=>e.type==="SPECIAL_SUNDAY"));
  assert.equal(evaluateBilateralRestSwap({targetEmp:{id:row.employeeId},candidateEmp:{id:"c"},
    targetRestDate:row.workDate,candidateRestDate:sunday,monthEntries:db.dailyEntriesByMonth[month]}).allowed,false);
});

import { planningCalendar } from "../domain/specialSunday.js";
import { computeUnitMonthGeneration } from "../domain/scheduleOperations.js";
import { splitDatabaseIntoPartitions, assembleDatabaseFromPartitions } from "../services/partitionCodec.js";

test("Domingos · geração 5x2 e calendário sem recorrência (Loja 01 aberta, Loja 02 e 03 fechadas)",()=>{
  const db=fixture();
  db.units.push({id:"LOJA_03"});
  for (const a of db.allocations) a.sectorId=db.workPositions.find(p=>p.id===a.workPositionId).sectorId;
  const calendar = id=>planningCalendar(db.units,id,db.marketCalendarDays,month);
  assert.equal(calendar("LOJA_02")[sunday].openingMode,"CLOSED");
  assert.equal(calendar("LOJA_03")[last].openingMode,"CLOSED");
  assert.equal(calendar(unit)["2027-01-10"],undefined);
  assert.equal(calendar(unit)[sunday].openingMode,"HALF_DAY");
  const result=computeUnitMonthGeneration({draft:db,selectedUnitId:unit,selectedYearMonth:month,
    prevYearMonth:"2026-12",rulesById:table(db.scheduleRules),shiftsById:table(db.workShifts),
    marketCalendarByDate:calendar(unit)});
  const sundays=result.balancedAll.filter(e=>getDayOfWeekISO(e.workDate)===0);
  assert.equal(sundays.length,15);
  assert.ok(sundays.every(e=>e.status==="F"));
});

test("Domingos · calendário, compensação e abono sobrevivem à persistência por partições",()=>{
  const db=fixture();
  applySundays(db,unit,month,simulate(db));
  const parts=splitDatabaseIntoPartitions(db);
  const rows=Array.from(parts.values()).map(p=>({...p,revision:1}));
  const {db:restored}=assembleDatabaseFromPartitions(rows);
  assert.equal(restored.marketCalendarDays.find(e=>e.calendarDate===sunday)?.specialSunday.cx,1);
  assert.equal(restored.dailyEntriesByMonth[month].find(e=>e.specialSunday)?.specialSunday.credit,228);
});

function leadershipDb() {
  const db=fixture();
  db.sectors[0].name="Caixa";
  db.sectors[1].name="Administrativo Operacional";
  db.roles=[{id:"f",name:"Fiscal de caixa"},{id:"g",name:"Gerente"},{id:"op",name:"Operador"}];
  const leader={...STANDARD_5X2_SCHEDULE_RULES[1],code:"LÍDER"};
  db.scheduleRules.push(leader);
  db.workPositions.forEach(p=>{p.roleId=({a:"f",b:"op",c:"g"})[p.id];});
  db.allocations.forEach(a=>{if(a.employeeId!=="b") a.scheduleRuleId=leader.id;});
  db.unitSectors=[{unitId:unit,sectorId:"adm",minDailyCoverage:0}];
  for(const d of db.marketCalendarDays) d.specialSunday={adm:1};
  return db;
}

test("Liderança · fiscal e gerente revezam sem duplicar a cobertura de Caixa",()=>{
  const db=leadershipDb();
  db.marketCalendarDays[0].specialSunday.cx=1;
  const plan=simulate(db);
  assert.equal(plan.complete,true);
  assert.equal(new Set(plan.assignments.map(a=>a.id)).size,3);
  assert.deepEqual(plan.assignments.filter(a=>a.role).map(a=>a.id).sort(),["a","c"]);
  assert.equal(plan.assignments.find(a=>a.sector==="cx").id,"b");
  applySundays(db,unit,month,plan);
  assert.deepEqual(validate(db),[]);
  for(const a of plan.assignments.filter(a=>a.role)) {
    const rows=db.dailyEntriesByMonth[a.rest.slice(0,7)].filter(r=>r.employeeId===a.id);
    assert.equal(rows.find(e=>e.workDate===a.rest).status,"F");
    assert.ok([1,2,3,4,5].includes(getDayOfWeekISO(a.rest)));
    assert.ok(rows.filter(r=>getDayOfWeekISO(r.workDate)===6).every(r=>r.status==="F"));
  }
  const first=plan.assignments.find(a=>a.role && a.date===sunday);
  db.dailyEntriesByMonth[month].find(e=>e.employeeId===first.id && e.workDate==="2027-01-09").status="T";
  assert.ok(validate(db).some(e=>e.type==="SPECIAL_SUNDAY"));
});

test("Liderança · supervisor entra, assistente e operador com sábado fixo não recebem exceção",()=>{
  const db=leadershipDb();
  db.roles[0].name="Supervisor operacional";
  db.roles[1].name="Assistente administrativo";
  db.allocations[1].scheduleRuleId=db.scheduleRules[1].id;
  db.marketCalendarDays[0].specialSunday.cx=1;
  const plan=simulate(db);
  assert.equal(plan.complete,false);
  assert.deepEqual(plan.assignments.map(a=>a.id),["a"]);
});

test("Domingos · reserva de fevereiro sem abrir o mês e materialização após salvar",()=>{
  const db=leadershipDb();
  db.monthlySchedules.pop();
  delete db.dailyEntriesByMonth["2027-02"];
  for(const a of db.allocations) a.sectorId=db.workPositions.find(p=>p.id===a.workPositionId).sectorId;
  const preview=simulate(db);
  assert.ok(preview.complete);
  const reservation=preview.assignments.find(a=>a.projected);
  assert.equal(reservation.date,last);
  applySundays(db,unit,month,preview);
  assert.equal(db.dailyEntriesByMonth["2027-02"],undefined);
  assert.deepEqual(validate(db),[]);
  const {db:restored}=assembleDatabaseFromPartitions([...splitDatabaseIntoPartitions(db).values()]);
  const result=computeUnitMonthGeneration({draft:restored,selectedUnitId:unit,selectedYearMonth:"2027-02",
    prevYearMonth:month,rulesById:table(restored.scheduleRules),shiftsById:table(restored.workShifts),
    marketCalendarByDate:planningCalendar(restored.units,unit,restored.marketCalendarDays,"2027-02")});
  const week=result.balancedAll.filter(e=>e.employeeId===reservation.id && e.workDate<="2027-02-06");
  assert.equal(week.filter(e=>e.status==="F").length,2);
  assert.equal(week.find(e=>e.workDate===reservation.rest).specialSunday.date,last);
});

test("Domingos · remanejar o sábado anterior só com folga automática e dentro da regra",()=>{
  const db=fixture();
  db.marketCalendarDays.shift();
  Object.assign(db.workShifts[0],{entryTime:"10:00",exitBaseTime:"19:48",effectiveExitTime:"22:00"});
  for(const e of db.dailyEntriesByMonth[month]){
    if(e.workDate==="2027-01-30") e.status="T";
    if(e.workDate==="2027-01-26") e.status="F";
  }
  const before=structuredClone(db.dailyEntriesByMonth);
  const plan=simulate(db);
  assert.equal(plan.complete,true);
  assert.deepEqual(plan.assignments[0].move,{from:"2027-01-26",to:"2027-01-30"});
  applySundays(db,unit,month,plan);
  undoSundays(db,unit,month);
  assert.deepEqual(db.dailyEntriesByMonth,before);
  for(const e of db.dailyEntriesByMonth[month]) if(e.workDate==="2027-01-26") e.origin="MANUAL_OVERRIDE";
  assert.equal(simulate(db).complete,false);
});
