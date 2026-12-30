import test from "node:test";
import assert from "node:assert/strict";
import { coverage, referenceDay, staffing, vacationAgenda } from "../domain/dashboardMetrics.js";
import { competenceStatus, stepMonth } from "../domain/competenceStatus.js";

const date = "2027-01-10";
const month = "2027-01";
function fixture() {
  return {
    sectors:[{id:"s",minDailyCoverage:4}],
    unitSectors:[{sectorId:"s",unitId:"a",minSundayCoverage:2}],
    employees:[{id:"e",hireDate:"2026-01-01",homeUnitId:"a"},{id:"f",hireDate:"2027-01-11",homeUnitId:"a"}],
    workPositions:[{id:"p",unitId:"a",sectorId:"s",status:"FILLED"},{id:"q",unitId:"a",sectorId:"s",status:"OPEN_AUTHORIZED"}],
    allocations:[{employeeId:"e",workPositionId:"p",startDate:"2026-01-01",endDate:date},
      {employeeId:"f",workPositionId:"p",startDate:"2027-01-11"}],
    monthlySchedules:[{unitId:"a",yearMonth:month,status:"VALIDATED"}],
    dailyEntriesByMonth:{[month]:[{employeeId:"e",unitId:"a",sectorId:"s",workDate:date,status:"MEIO_EXP"}]},
  };
}

test("Referência e navegação respeitam meses, ano e fevereiro bissexto", () => {
  assert.equal(referenceDay(month,date),date);
  assert.equal(referenceDay("2024-02",date),"2024-02-29");
  assert.equal(referenceDay("2027-02",date),"2027-02-01");
  assert.equal(stepMonth(month,-1),"2026-12");
  assert.equal(stepMonth("2026-12",1),month);
});

test("Situação é por unidade. Perfil individual só identifica publicação", () => {
  const db = fixture();
  assert.equal(competenceStatus(db,"a",month),"VALIDATED");
  assert.equal(competenceStatus(db,"a",month,true),"UNKNOWN");
  assert.equal(competenceStatus(db,"b",month),"NONE");
  db.monthlySchedules[0].status = "PUBLISHED";
  assert.equal(competenceStatus(db,"a",month,true),"PUBLISHED");
  db.monthlySchedules = [];
  assert.equal(competenceStatus(db,"a",month),"UNKNOWN");
});

test("Dia sem escala, fechamento e lançamentos parciais não geram déficit", () => {
  const db = fixture();
  const read = () => coverage(db,"a",[date]).days[0];
  assert.equal(coverage(db,"a",["2027-02-01"]).days[0].critical,null);
  db.marketCalendarDays = [{unitId:"a",calendarDate:date,openingMode:"CLOSED"}];
  assert.equal(read().critical,null);
  db.marketCalendarDays = [];
  db.dailyEntriesByMonth[month][0].status = "EMPTY";
  assert.equal(read().critical,null);
  db.dailyEntriesByMonth[month] = [];
  assert.equal(read().critical,null);
});

test("Mínimo dominical, meio expediente, ausência e isolamento de unidade", () => {
  const db = fixture();
  db.dailyEntriesByMonth[month].push({...db.dailyEntriesByMonth[month][0],unitId:"b"});
  const read = () => coverage(db,"a",[date]).days[0];
  assert.deepEqual(read().cells[0],{working:1,min:2,deficit:1});
  assert.equal(read().half,1);
  db.dailyEntriesByMonth[month][0].status = "F";
  assert.equal(read().cells[0].deficit,2);
  assert.equal(read().critical,1);
});

test("Férias não liberam posto. Substituição preserva ocupação e não antecipa admissão", () => {
  const db = fixture();
  db.unavailabilityEvents = [{employeeId:"e",eventType:"VACATION",startDate:date,endDate:date}];
  const now = staffing(db,"a",date);
  assert.equal(now.active,1);
  assert.equal(now.vacations,1);
  assert.equal(now.total.filled,1);
  assert.equal(now.total.authorized,1);
  assert.equal(staffing(db,"a","2027-01-11").total.filled,1);
  assert.equal(vacationAgenda(db,"a",[date,"2027-01-11"])[1].returns,1);
});

test("Rateio duplicado não infla postos próprios nem ativa pessoa em outra loja", () => {
  const db = fixture();
  const shared = {...db.workPositions[0],isSharedRateio:true,authorizedUnitIds:["b"]};
  db.workPositions = [shared,shared];
  const data = staffing(db,"b",date);
  assert.equal(data.active,0);
  assert.equal(data.total.sharedFilled,1);
  assert.equal(data.total.planned,0);
  assert.equal(staffing(db,"c",date).total.shared,0);
});

test("Domingo fechado (Loja 02) não gera falta. Loja 01 abre e fiscal convocado cobre apenas a liderança", () => {
  const db=fixture();
  db.units=[{id:"a",name:"LOJA 01"},{id:"b",name:"LOJA 02"}];
  db.sectors.push({id:"l",name:"ADMINISTRATIVO OPERACIONAL"});
  db.unitSectors.push({sectorId:"l",unitId:"a"});
  const closedDay=coverage(db,"b",[date]).days[0];
  assert.equal(closedDay.closed,true);
  assert.equal(closedDay.critical,null);
  const day=()=>coverage(db,"a",[date]).days[0];
  assert.equal(day().closed,false);
  db.marketCalendarDays=[{unitId:"a",calendarDate:date,specialSunday:{l:1},openingMode:"HALF_DAY"}];
  db.dailyEntriesByMonth[month][0].specialSunday={sector:"l"};
  assert.equal(day().scheduled,1);
  assert.deepEqual(day().cells,[{closed:true},{working:1,min:1,deficit:0,leader:true}]);
  db.marketCalendarDays[0].specialSunday.s=2;
  assert.equal(day().deficit,2);
});

test("Rateio legado respeita empresa, acesso e lista explícita",()=>{
  const db=fixture();
  db.units=["a","b"].map(id=>({id,companyId:"c"}));
  const post={id:"t",unitId:"b",isSharedRateio:true};
  db.workPositions.push(post);
  assert.equal(staffing(db,"a",date).total.shared,1);
  assert.equal(staffing(db,"a",date,[db.units[0]]).total.shared,0);
  post.authorizedUnitIds=["b"];
  assert.equal(staffing(db,"a",date).total.shared,0);
  delete post.authorizedUnitIds;
  db.units[1].companyId="d";
  assert.equal(staffing(db,"a",date).total.shared,0);
});
