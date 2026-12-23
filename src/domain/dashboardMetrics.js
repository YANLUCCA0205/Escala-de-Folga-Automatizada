import { addDaysISO, getDayOfWeekISO, getUnavailabilityOnDate, listDatesInYearMonth } from "./scheduleEngine.js";
import { effectiveAllocationEnd } from "./positionContinuity.js";
import { planningCalendar, leadershipSlot } from "./specialSunday.js";
import { competenceStatus } from "./competenceStatus.js";

export function referenceDay(month, today) {
  if (today.startsWith(month)) return today;
  return month < today.slice(0,7) ? listDatesInYearMonth(month).at(-1) : month + "-01";
}

function employed(e, day) {
  return e && e.hireDate && e.hireDate <= day && (!e.terminationDate || day <= e.terminationDate)
    && (!e.noticePeriodEndDate || day <= e.noticePeriodEndDate);
}

const inRange = (a, day) => a.startDate <= day && (!a.endDate || day <= a.endDate);
const unique = rows => [...new Map(rows.map(r => [r.id,r])).values()];

function visiblePosition(p, unit, units) {
  if (p.status === "DEACTIVATED") return false;
  if (p.unitId === unit) return true;
  if (!p.isSharedRateio) return false;
  const owner = units?.find(u=>u.id===p.unitId);
  const target = units?.find(u=>u.id===unit);
  if (units && (!owner || !target || owner.companyId !== target.companyId)) return false;
  if (p.authorizedUnitIds?.length) return p.authorizedUnitIds.includes(unit);
  return Boolean(owner?.companyId && owner.companyId===target?.companyId);
}

export function staffing(db, unit, date, units=db.units) {
  const people = unique(db.employees);
  const local = people.filter(e => e.homeUnitId === unit);
  const active = local.filter(e => employed(e,date));
  const events = db.unavailabilityEvents || [];
  const absences = active.map(e => getUnavailabilityOnDate(events,e.id,date))
    .filter(e=>e && e.eventType!=="NOTICE_PERIOD");
  const vacations = absences.filter(e => e.eventType === "VACATION").length;
  const movement = field => local.filter(e => e[field]?.slice(0,7) === date.slice(0,7) && e[field] <= date).length;
  const positions = unique(db.workPositions.filter(p=>visiblePosition(p,unit,units)));
  const linked = new Set(), duplicates = new Set(), issues = [];
  const byId = new Map(people.map(e => [e.id,e]));
  const allocated = new Map();
  for (const a of db.allocations) {
    const end = effectiveAllocationEnd(a,byId.get(a.employeeId));
    if (!inRange(a,date) || (end && end < date)) continue;
    if (!allocated.has(a.workPositionId)) allocated.set(a.workPositionId,[]);
    allocated.get(a.workPositionId).push(a);
  }
  const sectors = new Map();
  const blank = () => ({planned:0, filled:0, shared:0, sharedFilled:0, authorized:0, frozen:0, unauthorized:0, unclear:0});
  const total = blank();
  for (const p of positions) {
    if (!sectors.has(p.sectorId)) sectors.set(p.sectorId,blank());
    const row = sectors.get(p.sectorId);
    const occupants = allocated.get(p.id) || [];
    const employee = byId.get(occupants[0]?.employeeId);
    row[p.isSharedRateio ? "shared" : "planned"]++;
    if (occupants.length > 1 || (occupants.length && !employed(employee,date))) {
      row.unclear++;
      issues.push({sector:p.sectorId,post:p.title || p.code,reason:occupants.length>1 ? "Alocações simultâneas" : "Vínculo não confirmado"});
    } else if (employee) {
      row[p.isSharedRateio ? "sharedFilled" : "filled"]++;
      if (linked.has(employee.id)) duplicates.add(employee.id);
      linked.add(employee.id);
    }
    else if (!p.isSharedRateio) {
      const key = {FILLED:"authorized",OPEN_AUTHORIZED:"authorized",FROZEN:"frozen",OPEN_UNPLANNED:"unauthorized"}[p.status];
      row[key || "unclear"]++;
      if (!key) issues.push({sector:p.sectorId,post:p.title || p.code,reason:"Situação não reconhecida"});
    }
  }
  for (const row of sectors.values()) for (const key of Object.keys(total)) total[key] += row[key];
  const unlinked = active.filter(e=>!linked.has(e.id));
  const sharedPeople = active.filter(e=>e.isSharedRateio).length;
  return {total,sectors,issues,unlinked,sharedPeople,duplicates:duplicates.size,active:active.length,vacations,leave:absences.length-vacations,
    hired:movement("hireDate"), departed:movement("terminationDate"),
    missingDates:local.filter(e => !e.hireDate).length};
}

export function coverage(db, unit, dates) {
  const configs = (db.unitSectors || []).filter(s => s.unitId === unit);
  const positions = db.workPositions.filter(p => p.unitId === unit && p.status !== "DEACTIVATED");
  const sectors = db.sectors.filter(s => s.active !== false && (configs.some(c => c.sectorId === s.id)
    ? configs.some(c => c.sectorId === s.id && c.active !== false) : positions.some(p => p.sectorId === s.id)));
  const positionsById = new Map(positions.map(p => [p.id,p]));
  const employees = new Map(db.employees.map(e => [e.id,e]));
  const calendars = new Map();
  const days = dates.map(date => {
    const month = date.slice(0,7);
    const status = competenceStatus(db,unit,month);
    if (!calendars.has(month)) calendars.set(month,planningCalendar(db.units,unit,db.marketCalendarDays,month));
    const event = calendars.get(month)[date] || db.marketCalendarDays?.find(c=>!c.unitId && c.calendarDate===date);
    const closed = event?.openingMode === "CLOSED";
    const rows = (db.dailyEntriesByMonth[month] || []).filter(e => e.unitId === unit && e.workDate === date);
    const sunday = getDayOfWeekISO(date) === 0;
    const special = event?.specialSunday;
    const known = ["PUBLISHED","VALIDATED","DRAFT"].includes(status) && rows.length > 0 && !closed;
    const working = e => ["T","MEIO_EXP"].includes(e.status);
    const workers = new Map();
    for (const e of rows.filter(working)) workers.set(e.employeeId,(workers.get(e.employeeId)||0)+1);
    const sectorFor = e => special && working(e) ? e.specialSunday?.sector ?? e.sectorId : e.sectorId;
    const conflicts = rows.some(e=>working(e) && (closed || (special && !special[sectorFor(e)])));
    const assigned = new Map();
    for (const a of db.allocations) {
      if (!inRange(a,date) || !employed(employees.get(a.employeeId),date)) continue;
      const pos = positionsById.get(a.workPositionId);
      if (!pos || pos.isSharedRateio) continue;
      if (!assigned.has(pos.sectorId)) assigned.set(pos.sectorId,new Set());
      assigned.get(pos.sectorId).add(a.employeeId);
    }
    const roster = new Set(rows.filter(e=>e.status && !["EMPTY","ADM","DEM"].includes(e.status)).map(e=>e.employeeId));
    const cells = sectors.map(s => {
      if (closed || (special && !special[s.id])) return {closed:true};
      const cfg = configs.find(c => c.sectorId === s.id);
      const normal = cfg?.minDailyCoverage ?? s.minDailyCoverage;
      const min = special ? special[s.id] : sunday ? cfg?.minSundayCoverage ?? normal : normal;
      if (!known || !(min > 0)) return null;
      const entries = rows.filter(e => sectorFor(e) === s.id && !["ADM","DEM"].includes(e.status));
      const ids = new Set(entries.map(e => e.employeeId));
      const invalid = entries.some(e=>{
        if (!e.status || e.status==="EMPTY" || !employed(employees.get(e.employeeId),date)) return true;
        if (!working(e)) return false;
        const away = getUnavailabilityOnDate(db.unavailabilityEvents,e.employeeId,date);
        return workers.get(e.employeeId)>1 || (away && away.eventType!=="NOTICE_PERIOD");
      });
      if (ids.size !== entries.length || invalid || (!ids.size && !special) ||
          [...(assigned.get(s.id) || [])].some(id => !(special ? roster : ids).has(id))) return null;
      const scheduled = entries.filter(working).length;
      return {working:scheduled,min,deficit:Math.max(0,min-scheduled),...(special && leadershipSlot(s) ? {leader:true} : {})};
    });
    const evaluated = cells.filter(c=>c && !c.closed);
    const unknown = cells.filter(c=>!c).length;
    const critical = evaluated.length ? evaluated.filter(c=>c.deficit).length : null;
    const deficit = evaluated.reduce((sum,c)=>sum+c.deficit,0);
    const valid = rows.filter(e => employed(employees.get(e.employeeId),date));
    const available = known && valid.length && !valid.some(e => e.status === "EMPTY" || !e.status)
      && [...assigned.values()].every(ids => [...ids].every(id => valid.some(e => e.employeeId === id)));
    const count = predicate => available ? new Set(valid.filter(predicate).map(e => e.employeeId)).size : null;
    return {date,status,event,closed,cells,critical,unknown,conflicts,deficit,evaluated:evaluated.length,
      scheduled:available && !conflicts && !unknown ? count(working) : null,
      rest:count(e => e.status === "F"), half:count(e => e.status === "MEIO_EXP"),
      lunches:!closed && !special && (sunday || ["HOLIDAY","OPTIONAL_HOLIDAY"].includes(event?.dayType))
        ? [1,2,3,4].map(i => count(e => ["T","MEIO_EXP"].includes(e.status) && Number(e.lunchSlot) === i)) : null};
  });
  return {days,sectors};
}

export function vacationAgenda(db, unit, dates) {
  const events = db.unavailabilityEvents || [];
  return dates.map(date => {
    const people = unique(db.employees.filter(e => e.homeUnitId === unit && employed(e,date)));
    const onVacation = (e,d) => getUnavailabilityOnDate(events,e.id,d)?.eventType === "VACATION";
    const yesterday = addDaysISO(date,-1);
    return {date,starts:people.filter(e => onVacation(e,date) && !onVacation(e,yesterday)).length,
      returns:people.filter(e => onVacation(e,yesterday) && !getUnavailabilityOnDate(events,e.id,date)).length};
  }).filter(d => d.starts || d.returns);
}
