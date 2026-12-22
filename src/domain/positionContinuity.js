// A vaga tem uma fase de rodízio; a alocação e o lançamento real têm um titular.
// Não use status FILLED para descobrir ocupação: a vigência é inclusiva.
import { generateEmployeeScheduleForMonth, getNextYearMonth, getPreviousYearMonth, listDatesInYearMonth, computeEmployeeRotationRanks } from "./scheduleEngine.js";

const PLAN_STATUSES = new Set(["T", "F", "A", "MEIO_EXP", "FECHADO"]);
export function effectiveAllocationEnd(a, employee) {
  return [a.endDate, employee?.terminationDate, employee?.noticePeriodEndDate].filter(Boolean).sort()[0] || null;
}
export function positionAllocations(db, positionId, from, to = from) {
  const people = new Map((db.employees || []).map(e => [e.id, e]));
  return (db.allocations || []).filter(a => {
    if (a.workPositionId !== positionId) return false;
    const end = effectiveAllocationEnd(a, people.get(a.employeeId));
    return a.startDate <= to && (!end || end >= from) && (!end || end >= a.startDate);
  }).sort((a,b) => b.startDate.localeCompare(a.startDate) || String(b.id).localeCompare(String(a.id)));
}
export function positionOccupant(db, positionId, date) {
  return positionAllocations(db, positionId, date)[0] || null;
}
export function positionCanAccept(db, positionId, date, excludeEmployeeId = null) {
  // Contrato sem fim: qualquer reserva futura também impede sobreposição.
  return !positionAllocations(db, positionId, date, "9999-12-31").some(a => a.employeeId !== excludeEmployeeId);
}
export function effectivePositionStatus(db, pos, date) {
  if (pos.status === "DEACTIVATED") return pos.status;
  if (positionOccupant(db, pos.id, date)) return "FILLED";
  return pos.status === "FILLED" ? "OPEN_AUTHORIZED" : pos.status;
}
export function capturePositionPlan(draft, a, terminationDate) {
  const plan = { ...(a.positionRotationPlan || {}) };
  for (const [ym, entries] of Object.entries(draft.dailyEntriesByMonth || {})) {
    if (ym < terminationDate.slice(0,7)) continue;
    for (const e of entries) {
      if (e.employeeId !== a.employeeId || e.workPositionId !== a.workPositionId || e.workDate <= terminationDate) continue;
      if (PLAN_STATUSES.has(e.status)) plan[e.workDate] = { status:e.status, lunchSlot:e.lunchSlot || null, ruleId:e.ruleId || null };
    }
  }
  a.positionRotationPlan = plan;
}
export function reconcileTerminationAllocations(draft, employee, { today, source = "ADMIN", canEditSchedule = false } = {}) {
  const term = employee.terminationDate;
  if (!term) return;
  const units = new Set([employee.homeUnitId, ...(draft.allocations || []).filter(a=>a.employeeId===employee.id).map(a=>a.unitId)]);
  if ((draft.monthlySchedules || []).some(ms=>units.has(ms.unitId) && ms.yearMonth>=term.slice(0,7) && ms.status==="PUBLISHED")) {
    throw new Error("Reabra a escala publicada antes de regularizar o desligamento.");
  }
  for (const a of draft.allocations || []) {
    if (a.employeeId !== employee.id || (a.endDate && a.endDate < term)) continue;
    if (a.startDate > term) throw new Error("Há uma movimentação futura para este colaborador. Cancele-a antes do desligamento.");
    if (!a.terminationClosure) a.terminationClosure = { previousEndDate:a.endDate || null, source };
    capturePositionPlan(draft, a, term);
    a.endDate = term;
    const p = (draft.workPositions || []).find(p => p.id === a.workPositionId);
    if (p && today && p.status === "FILLED" && !positionOccupant(draft,p.id,today)) p.status = "OPEN_AUTHORIZED";
  }
  if (!canEditSchedule) return;
  for (const [ym, entries] of Object.entries(draft.dailyEntriesByMonth || {})) {
    if (ym < term.slice(0,7)) continue;
    for (const e of entries) {
      if (e.employeeId !== employee.id || e.workDate <= term || e.status === "DEM") continue;
      const header = (draft.monthlySchedules || []).find(ms => ms.unitId === (e.unitId || employee.homeUnitId) && ms.yearMonth === ym);
      if (header?.status === "PUBLISHED") throw new Error("Reabra a escala publicada antes de regularizar o desligamento.");
      e.status = "DEM"; e.lunchSlot = null; e.origin = "AUTO_GENERATED";
      if (header) { header.status = "DRAFT"; delete header.validatedEntriesHash; }
    }
  }
}
export function restoreNoticeAllocations(draft, employee, today, canEditSchedule = false) {
  for (const a of draft.allocations || []) {
    if (a.employeeId !== employee.id || a.terminationClosure?.source !== "NOTICE_PERIOD") continue;
    const end = a.terminationClosure.previousEndDate;
    const start = a.startDate;
    if (positionAllocations(draft, a.workPositionId, start, end || "9999-12-31").some(x => x.employeeId !== employee.id)) {
      throw new Error("Não é possível cancelar o aviso: o posto já possui outro titular. Regularize a movimentação com o RH.");
    }
    a.endDate = end;
    if (canEditSchedule) {
      for (const [ym, entries] of Object.entries(draft.dailyEntriesByMonth || {})) {
        const header=(draft.monthlySchedules || []).find(ms=>ms.unitId===a.unitId && ms.yearMonth===ym);
        for (const e of entries) {
          if (e.employeeId!==employee.id || e.workPositionId!==a.workPositionId || e.status!=="DEM") continue;
          const saved=a.positionRotationPlan?.[e.workDate];
          if (!saved || (end && e.workDate>end)) continue;
          if (header?.status==="PUBLISHED") throw new Error("Reabra a escala publicada antes de cancelar o aviso.");
          Object.assign(e,saved,{origin:"AUTO_GENERATED"});
          if(header){header.status="DRAFT";delete header.validatedEntriesHash;}
        }
      }
    }
    delete a.terminationClosure;
    const p = (draft.workPositions || []).find(p => p.id === a.workPositionId);
    if (p && positionOccupant(draft,p.id,today) && p.status !== "DEACTIVATED") p.status = "FILLED";
  }
}
// Simula o titular anterior sem desligamento (apenas em memória). A escala já
// construída prevalece; dias em que a vaga ficou vazia nunca viram horas reais.
export function buildInheritedPositionPlan({ draft, allocation, yearMonth, rulesById }) {
  const employees = new Map((draft.employees || []).map(e => [e.id,e]));
  const previous = (draft.allocations || []).filter(a => {
    const end = effectiveAllocationEnd(a, employees.get(a.employeeId));
    return a.workPositionId === allocation.workPositionId && a.employeeId !== allocation.employeeId &&
      end && end < allocation.startDate && a.startDate <= end;
  }).sort((a,b) => effectiveAllocationEnd(b,employees.get(b.employeeId)).localeCompare(effectiveAllocationEnd(a,employees.get(a.employeeId))))[0];
  if (!previous) return null;
  const prevEmployee = employees.get(previous.employeeId);
  // Só herda após desligamento; transferências comuns mantêm a lógica anterior.
  if (!prevEmployee?.terminationDate && !prevEmployee?.noticePeriodEndDate) return null;
  const end = effectiveAllocationEnd(previous,prevEmployee);
  const firstYm = end.slice(0,7);
  if (yearMonth < firstYm) return null;
  const employee = {...prevEmployee, terminationDate:null, noticePeriodEndDate:null};
  const virtual = {...previous, endDate:null};
  const priorAllocations = (draft.allocations || []).filter(a => a.employeeId === employee.id && a.id !== previous.id && a.startDate < previous.startDate);
  const allocations = [...priorAllocations, virtual];
  const assignments = (draft.ruleAssignments || []).filter(r => r.employeeId === employee.id && r.effectiveFrom <= end);
  const events = (draft.unavailabilityEvents || []).filter(e => e.employeeId === employee.id && e.startDate <= end && e.eventType !== "NOTICE_PERIOD").map(e=>({...e,endDate:e.endDate>end?end:e.endDate}));
  let prevEntries = (draft.dailyEntriesByMonth?.[getPreviousYearMonth(firstYm)] || []).filter(e=>e.employeeId===employee.id && (!e.unitId || e.unitId===previous.unitId));
  let state = (draft.cycleStates || []).find(c=>c.employeeId===employee.id && c.yearMonth===getPreviousYearMonth(firstYm) && (!c.unitId || c.unitId===previous.unitId)) || null;
  const rank = computeEmployeeRotationRanks({employees:draft.employees, allocations:draft.allocations,workPositions:draft.workPositions,ruleAssignments:draft.ruleAssignments,rulesById,unitId:previous.unitId,yearMonth:firstYm})[employee.id] ?? 0;
  let result;
  // Prevent unbounded replay from corrupt historical data.
  for (let ym=firstYm, i=0; ym<=yearMonth && i<240; ym=getNextYearMonth(ym),i++) {
    const saved = new Map();
    for (const e of draft.dailyEntriesByMonth?.[ym] || []) {
      if (e.workPositionId===previous.workPositionId && e.employeeId===employee.id && PLAN_STATUSES.has(e.status)) saved.set(e.workDate,e);
    }
    for (const [date, e] of Object.entries(previous.positionRotationPlan || {})) if(date.startsWith(ym)) saved.set(date,e);
    const calendar = Object.fromEntries((draft.marketCalendarDays || []).filter(c=>c.unitId===previous.unitId && c.calendarDate.startsWith(ym)).map(c=>[c.calendarDate,c]));
    result=generateEmployeeScheduleForMonth({employee,yearMonth:ym,allocations,ruleAssignments:assignments,rulesById,unavailabilityEvents:events,marketCalendarByDate:calendar,previousMonthEntries:prevEntries,previousCycleState:state,employeeRotationRank:rank});
    // Preserve the built table exactly. The generator's phase still advances even
    // if the saved day was manually altered; real saved entries seed next month.
    prevEntries=result.entries.map(e=>saved.has(e.workDate)?{...e,...saved.get(e.workDate),employeeId:employee.id}:e);
    state=result.endCycleState;
    if(ym===yearMonth) return {entries:prevEntries,endCycleState:state,previous};
  }
  return null;
}
export function inheritedCellsForMonth({draft, employee, yearMonth, rulesById}) {
  const dates=listDatesInYearMonth(yearMonth);
  const out=new Map();
  for (const a of draft.allocations || []) {
    if(a.employeeId!==employee.id || a.startDate>dates.at(-1) || (a.endDate && a.endDate<dates[0])) continue;
    const previousMonth = getPreviousYearMonth(yearMonth);
    if (a.startDate.slice(0,7)<yearMonth && (draft.dailyEntriesByMonth?.[previousMonth] || []).some(e=>e.employeeId===employee.id && e.workPositionId===a.workPositionId && PLAN_STATUSES.has(e.status))) continue;
    const plan=buildInheritedPositionPlan({draft,allocation:a,yearMonth,rulesById});
    if(!plan) continue;
    out.endCycleState = {...plan.endCycleState, employeeId:employee.id};
    out.virtualEntries = plan.entries;
    for(const e of plan.entries) {
      if(e.workDate<a.startDate || (a.endDate && e.workDate>a.endDate) || !PLAN_STATUSES.has(e.status)) continue;
      out.set(e.workDate,{...e,employeeId:employee.id,workPositionId:a.workPositionId,unitId:a.unitId,sectorId:a.sectorId,ruleId:a.scheduleRuleId,origin:"AUTO_GENERATED"});
    }
  }
  return out;
}
