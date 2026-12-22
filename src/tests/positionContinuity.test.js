import test from "node:test";
import assert from "node:assert/strict";
import { generateEmployeeScheduleForMonth } from "../domain/scheduleEngine.js";
import { positionAllocations, positionCanAccept, effectivePositionStatus, reconcileTerminationAllocations, inheritedCellsForMonth, restoreNoticeAllocations } from "../domain/positionContinuity.js";

function fixture(ruleType="5X1") {
  const rule={id:"r",ruleType,workDaysInCycle:5,restDaysInCycle:ruleType==="5X2"?2:1,maxConsecutiveWorkDays:6,allowedRestDows:ruleType==="5X2"?[0,1,2,3,4,5,6]:ruleType==="6X1_FLEX"?[0,1,2]:[]};
  const employee={id:"old",fullName:"Antigo",homeUnitId:"u",hireDate:"2026-11-01",anchorLastRestDate:"2026-11-01"};
  const alloc={id:"a",employeeId:"old",workPositionId:"p",unitId:"u",sectorId:"s",scheduleRuleId:"r",startDate:"2026-11-01",endDate:null};
  const db={employees:[employee],allocations:[alloc],workPositions:[{id:"p",unitId:"u",sectorId:"s",status:"FILLED",defaultRuleId:"r"}],dailyEntriesByMonth:{},cycleStates:[],monthlySchedules:[],unavailabilityEvents:[],marketCalendarDays:[]};
  const rulesById={r:rule};
  let previousMonthEntries=[],previousCycleState=null;
  const reference={};
  for(const ym of ["2026-11","2026-12","2027-01","2027-02","2027-03"]){
    const result=generateEmployeeScheduleForMonth({employee,yearMonth:ym,allocations:db.allocations,rulesById,previousMonthEntries,previousCycleState});
    reference[ym]=result.entries;
    if(ym<="2026-12"){
      db.dailyEntriesByMonth[ym]=structuredClone(result.entries);
      db.monthlySchedules.push({unitId:"u",yearMonth:ym,status:"DRAFT"});
      db.cycleStates.push({...result.endCycleState,yearMonth:ym,unitId:"u"});
    }
    previousMonthEntries=result.entries;
    previousCycleState=result.endCycleState;
  }
  return {db,employee,alloc,rulesById,reference};
}
function replace(db,start) {
  const emp={id:"new",fullName:"Novo",homeUnitId:"u",hireDate:start};
  db.employees.push(emp);db.allocations.push({id:"b",employeeId:emp.id,workPositionId:"p",unitId:"u",sectorId:"s",scheduleRuleId:"r",startDate:start,endDate:null});
  return emp;
}
for(const type of ["5X1","5X2","6X1_FLEX"]){
  test(type+" desligamento dia 19 preserva história e plano; substituto dia 20 herda célula por célula",()=>{
    const {db,employee,alloc,rulesById,reference}=fixture(type);
    employee.terminationDate="2026-12-19";
    reconcileTerminationAllocations(db,employee,{today:"2026-12-22",canEditSchedule:true});
    assert.equal(alloc.endDate,"2026-12-19");
    assert.equal(db.workPositions[0].status,"OPEN_AUTHORIZED");
    assert.equal(positionCanAccept(db,"p","2026-12-19"),false);
    assert.equal(positionCanAccept(db,"p","2026-12-20"),true);
    assert.deepEqual(db.dailyEntriesByMonth["2026-12"].filter(e=>e.workDate<=employee.terminationDate),reference["2026-12"].filter(e=>e.workDate<=employee.terminationDate));
    assert.ok(db.dailyEntriesByMonth["2026-12"].filter(e=>e.workDate>employee.terminationDate).every(e=>e.status==="DEM"));
    const successor=replace(db,"2026-12-20");
    assert.equal(positionAllocations(db,"p","2026-12-01","2026-12-31")[0].employeeId,"new");
    const inherited=inheritedCellsForMonth({draft:db,employee:successor,yearMonth:"2026-12",rulesById});
    assert.deepEqual([...inherited.values()].map(e=>[e.workDate,e.status,e.lunchSlot]),reference["2026-12"].filter(e=>e.workDate>employee.terminationDate).map(e=>[e.workDate,e.status,e.lunchSlot]));
    assert.ok([...inherited.values()].every(e=>e.employeeId===successor.id));
  });
  test(type+" posto vago congelado dois meses continua no ciclo, sem lançamentos de pessoa fictícia",()=>{
    const {db,employee,rulesById,reference}=fixture(type);
    employee.terminationDate="2026-12-19";reconcileTerminationAllocations(db,employee,{today:"2026-12-22",canEditSchedule:true});
    db.workPositions[0].status="FROZEN";
    assert.equal(effectivePositionStatus(db,db.workPositions[0],"2027-02-01"),"FROZEN");
    assert.equal(positionAllocations(db,"p","2027-01-01","2027-01-31").length,0);
    assert.equal(db.dailyEntriesByMonth["2027-01"],undefined);
    db.workPositions[0].status="OPEN_AUTHORIZED";const successor=replace(db,"2027-03-01");
    const inherited=inheritedCellsForMonth({draft:db,employee:successor,yearMonth:"2027-03",rulesById});
    assert.deepEqual([...inherited.values()].map(e=>[e.workDate,e.status]),reference["2027-03"].map(e=>[e.workDate,e.status]));
  });
}
test("legado com alocação aberta e desligamento registrado deve liberar vaga",()=>{
 const {db,employee}=fixture();employee.terminationDate="2026-12-19";
 assert.equal(positionCanAccept(db,"p","2026-12-20"),true);
 assert.equal(effectivePositionStatus(db,db.workPositions[0],"2026-12-22"),"OPEN_AUTHORIZED");
});
test("aviso cancelado restabelece vigência se não houve substituto",()=>{
 const {db,employee,alloc}=fixture();employee.terminationDate="2026-12-19";
 reconcileTerminationAllocations(db,employee,{today:"2026-12-22",source:"NOTICE_PERIOD"});
 employee.terminationDate=null;restoreNoticeAllocations(db,employee,"2026-12-22");
 assert.equal(alloc.endDate,null);assert.equal(db.workPositions[0].status,"FILLED");
});
test("não altera escala publicada",()=>{
 const {db,employee}=fixture();employee.terminationDate="2026-12-19";
 db.monthlySchedules.find(s=>s.yearMonth==="2026-12").status="PUBLISHED";
 assert.throws(()=>reconcileTerminationAllocations(db,employee,{today:"2026-12-22",canEditSchedule:true}),/Reabra/);
});

test("geração real por setor reaproveita as folgas da vaga e não mexe nos demais setores",async()=>{
 const {computeUnitMonthGeneration}=await import("../domain/scheduleOperations.js");
 const {db,employee,rulesById,reference}=fixture("5X2");
 employee.terminationDate="2026-12-19";
 reconcileTerminationAllocations(db,employee,{today:"2026-12-22",canEditSchedule:true});
 const successor=replace(db,"2026-12-20");
 const unrelated={employeeId:"unrelated",unitId:"u2",sectorId:"s2",workDate:"2026-12-20",status:"F",origin:"MANUAL_OVERRIDE"};
 db.dailyEntriesByMonth["2026-12"].push(unrelated);
 const result=computeUnitMonthGeneration({draft:db,selectedUnitId:"u",selectedYearMonth:"2026-12",prevYearMonth:"2026-11",targetSectorId:"s",rulesById});
 assert.deepEqual(result.balancedAll.filter(e=>e.employeeId===successor.id).map(e=>[e.workDate,e.status]),reference["2026-12"].filter(e=>e.workDate>employee.terminationDate).map(e=>[e.workDate,e.status]));
 assert.ok(result.balancedAll.includes(unrelated));
 assert.ok(!result.balancedAll.some(e=>e.employeeId==="old"&&e.workDate>employee.terminationDate&&e.status==="T"));
});
