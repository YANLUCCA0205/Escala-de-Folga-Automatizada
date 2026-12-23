import { addDaysISO, getDayOfWeekISO, getUnavailabilityOnDate, listDatesInYearMonth } from "./scheduleEngine.js";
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

export function staffing(db, unit, date) {
  const people = unique(db.employees);
  const local = people.filter(e => e.homeUnitId === unit);
  const active = local.filter(e => employed(e,date));
  const events = db.unavailabilityEvents || [];
  const absences = active.map(e => getUnavailabilityOnDate(events,e.id,date)).filter(Boolean);
  const vacations = absences.filter(e => e.eventType === "VACATION").length;
  const movement = field => local.filter(e => e[field]?.slice(0,7) === date.slice(0,7) && e[field] <= date).length;
  const positions = unique(db.workPositions.filter(p => p.status !== "DEACTIVATED" &&
    (p.unitId === unit || (p.isSharedRateio && p.authorizedUnitIds?.includes(unit)))));
  const byId = new Map(people.map(e => [e.id,e]));
  const allocated = new Map();
  for (const a of db.allocations) {
    if (!inRange(a,date)) continue;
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
    if (occupants.length > 1 || (occupants.length && !employed(employee,date))) row.unclear++;
    else if (employee) row[p.isSharedRateio ? "sharedFilled" : "filled"]++;
    else if (!p.isSharedRateio) {
      const key = {OPEN_AUTHORIZED:"authorized",FROZEN:"frozen",OPEN_UNPLANNED:"unauthorized"}[p.status];
      row[key || "unclear"]++;
    }
  }
  for (const row of sectors.values()) for (const key of Object.keys(total)) total[key] += row[key];
  return {total,sectors,active:active.length,vacations,leave:absences.length-vacations,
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
  const days = dates.map(date => {
    const month = date.slice(0,7);
    const status = competenceStatus(db,unit,month);
    const calendar = (db.marketCalendarDays || []).filter(c => c.calendarDate === date);
    const event = calendar.find(c => c.unitId === unit) || calendar.find(c => !c.unitId);
    const closed = event?.openingMode === "CLOSED";
    const rows = (db.dailyEntriesByMonth[month] || []).filter(e => e.unitId === unit && e.workDate === date);
    const sunday = getDayOfWeekISO(date) === 0;
    const known = ["PUBLISHED","VALIDATED","DRAFT"].includes(status) && rows.length > 0 && !closed;
    const assigned = new Map();
    for (const a of db.allocations) {
      if (!inRange(a,date) || !employed(employees.get(a.employeeId),date)) continue;
      const pos = positionsById.get(a.workPositionId);
      if (!pos || pos.isSharedRateio) continue;
      if (!assigned.has(pos.sectorId)) assigned.set(pos.sectorId,new Set());
      assigned.get(pos.sectorId).add(a.employeeId);
    }
    const cells = sectors.map(s => {
      const cfg = configs.find(c => c.sectorId === s.id);
      const normal = cfg?.minDailyCoverage ?? s.minDailyCoverage;
      const min = sunday ? cfg?.minSundayCoverage ?? normal : normal;
      if (!known || !(min > 0)) return null;
      const entries = rows.filter(e => e.sectorId === s.id && !["ADM","DEM"].includes(e.status));
      const ids = new Set(entries.map(e => e.employeeId));
      if (!ids.size || ids.size !== entries.length || entries.some(e => !e.status || e.status === "EMPTY" ||
        !employed(employees.get(e.employeeId),date)) ||
        [...(assigned.get(s.id) || [])].some(id => !ids.has(id))) return null;
      const working = entries.filter(e => ["T","MEIO_EXP"].includes(e.status)).length;
      return {working,min,deficit:Math.max(0,min-working)};
    });
    const valid = rows.filter(e => employed(employees.get(e.employeeId),date));
    const available = known && valid.length && !valid.some(e => e.status === "EMPTY" || !e.status)
      && [...assigned.values()].every(ids => [...ids].every(id => valid.some(e => e.employeeId === id)));
    const count = predicate => available ? new Set(valid.filter(predicate).map(e => e.employeeId)).size : null;
    return {date,status,event,closed,cells,critical:cells.some(Boolean) ? cells.filter(c => c?.deficit).length : null,
      rest:count(e => e.status === "F"), half:count(e => e.status === "MEIO_EXP"),
      lunches:sunday || ["HOLIDAY","OPTIONAL_HOLIDAY"].includes(event?.dayType)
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
