import {
  addDaysISO, calculateShiftMetrics, checkInterjornadaRest, computeCycleStateFromEntries,
  getDayOfWeekISO, getEffectiveRuleForDate, getUnavailabilityOnDate, normalizeScheduleRule,
} from "./scheduleEngine.js";

const ym = d => d.slice(0,7);
const works = row => ["T","MEIO_EXP"].includes(row?.status);
const entries = (db,date) => db.dailyEntriesByMonth?.[ym(date)] || [];
const header = (db,unit,month) => db.monthlySchedules?.find(h => h.unitId === unit && h.yearMonth === month);
const editable = (db,unit,date) => header(db,unit,ym(date))?.status === "DRAFT";
const index = rows => Object.fromEntries((rows || []).map(r => [r.id,r]));
const automatic = row => row && !row.specialSunday && !row.manualOverride &&
  !/MANUAL|SWAP|TROCA/.test(row.origin || "");
const employed = (e,d) => e?.hireDate && e.hireDate <= d && (!e.terminationDate || d <= e.terminationDate)
  && (!e.noticePeriodEndDate || d <= e.noticePeriodEndDate);

export function isMainStore(u) {
  return u?.active !== false && (u?.id === "LOJA_01" || /^(?:LOJA|LJ)[ _-]*0?1$/i.test(u?.code || "") ||
    /^LOJA 0?1(?:\s|$)/i.test(u?.name || ""));
}

export function eventDays(db,unit,month) {
  return (db.marketCalendarDays || []).filter(c => c.unitId === unit && c.specialSunday &&
    ym(c.calendarDate) === month).sort((a,b) => a.calendarDate.localeCompare(b.calendarDate));
}

export function checkDemand(db,unit,date,demand) {
  if (!isMainStore(db.units.find(u => u.id === unit)) || getDayOfWeekISO(date) !== 0)
    throw Error("Selecione um domingo da Loja 01.");
  if (!Object.keys(demand).length) throw Error("Informe a equipe de pelo menos um setor.");
  for (const [sector,n] of Object.entries(demand)) {
    if (!Number.isSafeInteger(n) || n < 1 || !db.sectors.some(s => s.id === sector && s.active !== false) ||
        !db.workPositions.some(p => p.unitId === unit && p.sectorId === sector && p.status !== "DEACTIVATED"))
      throw Error("Revise os setores e as quantidades inteiras positivas.");
  }
}

function candidate(db,unit,date,row,person,rules,shifts,refuse) {
  const id = row.employeeId;
  const at = d => entries(db,d).filter(e => e.employeeId === id && e.workDate === d);
  const allocation = d => {
    const all = db.allocations.filter(a => a.employeeId === id && a.startDate <= d && (!a.endDate || d <= a.endDate));
    return all.length === 1 ? all[0] : null;
  };
  const ruleAt = d => normalizeScheduleRule(getEffectiveRuleForDate({employeeId:id,isoDate:d,
    allocations:db.allocations,ruleAssignments:db.ruleAssignments,rulesById:rules}) || {});
  const rule = ruleAt(date);
  const free = d => employed(person,d) && !getUnavailabilityOnDate(db.unavailabilityEvents,id,d);
  if (!free(date)) return refuse("Férias, afastamento ou vínculo fora da vigência");
  const alloc = allocation(date);
  const position = db.workPositions.find(p=>p.id === alloc?.workPositionId);
  if (!position || position.status === "DEACTIVATED" || position.sectorId !== row.sectorId ||
      (position.unitId !== unit && !(position.isSharedRateio && position.authorizedUnitIds?.includes(unit))) ||
      at(date).length !== 1) return refuse("Alocação ausente, divergente ou compartilhada na data");
  if (rule.ruleType !== "5X2" || !rule.fixedRestDows.includes(0)) return refuse("Regra fora do 5×2 com domingo fixo");
  if (!automatic(row) || row.status !== "F") return refuse("Folga não disponível ou ajuste manual");
  if (entries(db,date).some(r => r.employeeId === id && getDayOfWeekISO(r.workDate) === 0 && works(r)))
    return refuse("Limite mensal atingido");

  // A semana do motor começa no domingo. Só se desloca uma jornada integral
  // da mesma semana, sem consumir a outra folga ou uma célula manual.
  const week = Array.from({length:6},(_,i) => addDaysISO(date,i+1));
  const day = d => at(d).find(r => r.unitId === unit);
  if (week.some(d => !day(d) || day(d).status === "EMPTY")) return refuse("Semana incompleta. Confira também o mês seguinte");
  if (!week.some(d => ["F","FECHADO"].includes(day(d).status))) return refuse("Semana sem a segunda folga");
  if (!week.some(d => rule.allowedRestDows.includes(getDayOfWeekISO(d)) && day(d).status === "T"))
    return refuse("Nenhum dia permitido para compensar");
  if (!week.some(d => rule.allowedRestDows.includes(getDayOfWeekISO(d)) && day(d).status === "T" && editable(db,unit,d)))
    return refuse("Compensação em competência protegida");
  const max = Math.min(5,rule.maxConsecutiveWorkDays || 5);
  const options = [];
  for (const rest of week) {
    const target = day(rest);
    const dow = getDayOfWeekISO(rest);
    if (!editable(db,unit,rest) || !free(rest) || !automatic(target) || target.status !== "T" ||
        at(rest).length !== 1 || target.sectorId !== row.sectorId || !rule.allowedRestDows.includes(dow) ||
        !allocation(rest) || ruleAt(rest).id !== rule.id || allocation(rest)?.workPositionId !== allocation(date).workPositionId) continue;
    const shift = shifts[allocation(rest)?.workShiftId];
    if (!shift?.entryTime || !shift.exitBaseTime) continue;
    const metrics = calculateShiftMetrics(shift);
    const minutes = metrics.declaredContractMinutes || metrics.derivedBaseMinutes;
    if (!(minutes >= 300)) continue;
    let streak = 1, valid = true;
    for (const direction of [-1,1]) {
      for (let i=1;i<=max;i++) {
        const d = addDaysISO(date,i*direction);
        if (d === rest || !employed(person,d)) break;
        const adjacent = at(d);
        if (adjacent.length !== 1 || !adjacent[0].status || adjacent[0].status === "EMPTY") { valid = false; break; }
        const prior = adjacent[0];
        if (!works(prior)) break;
        streak++;
        if (i !== 1) continue;
        const regular = shifts[allocation(d)?.workShiftId];
        const special = {entryTime:"07:00",exitBaseTime:"12:00"};
        const calendar = db.marketCalendarDays.find(c => c.unitId === prior.unitId && c.calendarDate === d);
        if (!regular?.entryTime || !regular.exitBaseTime || checkInterjornadaRest(direction < 0 ?
          {prevShift:regular,prevStatus:prior.status,prevHalfDayClosingTime:calendar?.halfDayClosingTime || "13:00",currShift:special,currStatus:"MEIO_EXP"} :
          {prevShift:special,prevStatus:"MEIO_EXP",prevHalfDayClosingTime:"12:00",currShift:regular,currStatus:prior.status}).violated) valid = false;
      }
    }
    if (valid && streak <= max) options.push({rest,credit:minutes-300});
  }
  return options.length ? options : refuse("Revise jornada, descanso, escala anterior ou ajustes manuais");
}

// Rede de capacidade inteira. Um caminho liga pessoa, data de compensação
// e vaga no evento. Arestas reversas permitem remanejar escolhas anteriores.
function network() {
  const edges = new Map();
  function connect(from,to,cap) {
    if (!edges.has(from)) edges.set(from,[]);
    if (!edges.has(to)) edges.set(to,[]);
    const a = {to,cap}, b = {to:from,cap:0};
    a.reverse=b; b.reverse=a;
    edges.get(from).push(a); edges.get(to).push(b);
    return a;
  }
  function fill() {
    for (;;) {
      const visited = new Set(["start"]), queue = ["start"], path = new Map();
      for (const node of queue) {
        if (node === "end") break;
        for (const edge of edges.get(node) || []) {
          if (edge.cap <= 0 || visited.has(edge.to)) continue;
          visited.add(edge.to); path.set(edge.to,edge); queue.push(edge.to);
        }
      }
      if (!path.has("end")) return;
      for (let node="end";node!=="start";) {
        const edge=path.get(node);
        edge.cap--; edge.reverse.cap++; node=edge.reverse.to;
      }
    }
  }
  return {connect,fill};
}

export function simulateSundays(db,unit,month) {
  const dates = eventDays(db,unit,month);
  if (!dates.length || !editable(db,unit,month)) throw Error("Construa primeiro a escala mensal em rascunho.");
  const rows = entries(db,month).filter(e => e.unitId === unit);
  if (rows.some(e => e.specialSunday?.date?.startsWith(month))) throw Error("Desfaça a distribuição anterior antes de simular novamente.");
  const rules = index(db.scheduleRules), shifts = index(db.workShifts), people = index(db.employees);
  const sectors = index(db.sectors);
  const history = new Map();
  for (const [key,list] of Object.entries(db.dailyEntriesByMonth)) {
    if (key >= month) continue;
    for (const r of list) {
      if (!works(r) || r.specialSunday?.date !== r.workDate || header(db,r.unitId,key)?.status !== "PUBLISHED") continue;
      if (!history.has(r.employeeId)) history.set(r.employeeId,new Set());
      history.get(r.employeeId).add(r.workDate);
    }
  }
  const score = id => [...(history.get(id) || [])].sort();
  const {connect,fill} = network();
  const summary = [], choices = [], problems = [];
  const restNodes = new Set();
  const ids = [...new Set(rows.map(e=>e.employeeId))].sort((a,b) =>
    score(a).length-score(b).length || (score(a).at(-1)||"").localeCompare(score(b).at(-1)||"") || a.localeCompare(b));
  for (const id of ids) connect("start","p:"+id,1);
  for (const event of dates) {
    const date = event.calendarDate, demand = event.specialSunday;
    checkDemand(db,unit,date,demand);
    const sunday = rows.filter(e => e.workDate === date);
    if (sunday.some(works)) problems.push(date+" · Já há trabalho lançado. Revise o domingo antes de distribuir.");
    for (const [sector,needed] of Object.entries(demand)) {
      const sink = JSON.stringify(["event",sector,date]);
      const item = {date,sector,name:sectors[sector].name,needed,assigned:0,eligible:0,reasons:{}};
      summary.push(item);
      connect(sink,"end",needed);
      const min = db.unitSectors?.find(s => s.unitId === unit && s.sectorId === sector)?.minDailyCoverage ??
        sectors[sector].minDailyCoverage ?? 1;
      for (const row of sunday.filter(e => e.sectorId === sector).sort((a,b)=>a.employeeId.localeCompare(b.employeeId))) {
        const id = row.employeeId;
        const options = candidate(db,unit,date,row,people[id],rules,shifts,reason=>{
          item.reasons[reason]=(item.reasons[reason] || 0)+1;
          return [];
        });
        if (options.length) item.eligible++;
        for (const {rest,credit} of options) {
          const node = JSON.stringify(["rest",sector,rest]);
          if (!restNodes.has(node)) {
            const count = new Set(entries(db,rest).filter(e => e.unitId === unit && e.workDate === rest &&
              e.sectorId === sector && works(e) && employed(people[e.employeeId],rest) &&
              !getUnavailabilityOnDate(db.unavailabilityEvents,e.employeeId,rest)).map(e => e.employeeId)).size;
            connect(node,sink,Math.max(0,count-min));
            restNodes.add(node);
          }
          const edge = connect("p:"+id,node,1);
          choices.push({edge,item,assignment:{id,name:people[id].fullName,date,sector,rest,credit}});
        }
      }
    }
  }
  fill();
  const assignments = [];
  for (const {edge,item,assignment} of choices) if (edge.reverse.cap) {
    item.assigned++; assignments.push(assignment);
  }
  for (const s of summary) {
    if (!s.eligible && !Object.keys(s.reasons).length) s.reasons["Nenhum lançamento no setor"] = 1;
    if (s.assigned < s.needed && s.eligible > s.assigned)
      s.reasons["Limite mensal ou cobertura mínima na compensação"] = s.eligible-s.assigned;
  }
  return {summary,assignments,problems,complete:!problems.length && summary.every(s=>s.assigned===s.needed)};
}

function updateCycles(db,unit,affected) {
  const rulesById = index(db.scheduleRules);
  db.cycleStates ||= [];
  for (const month of [...affected.keys()].sort()) {
    const h = header(db,unit,month);
    if (!h || h.status !== "DRAFT") throw Error("Somente rascunhos podem ser alterados.");
    delete h.validatedEntriesHash;
    const prev = ym(addDaysISO(month+"-01",-1));
    for (const id of affected.get(month)) {
      const matches = c => c.unitId === unit && c.employeeId === id;
      const prior = db.cycleStates.find(c => matches(c) && c.yearMonth === prev);
      const current = db.cycleStates.find(c => matches(c) && c.yearMonth === month);
      const cycle = computeCycleStateFromEntries({
        employee:db.employees.find(e => e.id === id),
        entriesUpToDate:[prev,month].flatMap(m => entries(db,m).filter(matches)),
        lastFlexRotationIndex:current?.flexRotationIndex || 0,
        unavailabilityEvents:db.unavailabilityEvents, allocations:db.allocations,
        ruleAssignments:db.ruleAssignments, rulesById, previousCycleState:prior,
      });
      if (current) Object.assign(current,cycle,{unitId:unit,yearMonth:month});
      else db.cycleStates.push({...cycle,unitId:unit,yearMonth:month});
    }
  }
}

export function applySundays(db,unit,month,preview) {
  const plan = simulateSundays(db,unit,month);
  if (!plan.complete || JSON.stringify(plan) !== JSON.stringify(preview))
    throw Error("Distribuição incompleta ou alterada. Simule novamente.");
  const affected = new Map();
  for (const {id,date,rest,credit} of plan.assignments) {
    for (const d of [date,rest]) {
      const row = entries(db,d).find(e => e.employeeId === id && e.unitId === unit && e.workDate === d);
      row.specialSunday = {date,rest,credit,original:{status:row.status,origin:row.origin,lunchSlot:row.lunchSlot}};
      row.status = d === date ? "MEIO_EXP" : "F";
      row.origin = "AUTO_GENERATED";
      row.lunchSlot = null;
      if (!affected.has(ym(d))) affected.set(ym(d),new Set());
      affected.get(ym(d)).add(id);
    }
  }
  updateCycles(db,unit,affected);
}

export function undoSundays(db,unit,month) {
  const affected = new Map();
  const rows = Object.values(db.dailyEntriesByMonth).flat().filter(r =>
    r.unitId === unit && r.specialSunday?.date?.startsWith(month));
  if (!editable(db,unit,month) || rows.some(r => !editable(db,unit,r.workDate))) throw Error("A distribuição envolve uma competência protegida.");
  for (const row of rows) {
    const {date,original} = row.specialSunday;
    if (row.status === (date === row.workDate ? "MEIO_EXP" : "F")) Object.assign(row,original);
    delete row.specialSunday;
    const key = ym(row.workDate);
    if (!affected.has(key)) affected.set(key,new Set());
    affected.get(key).add(row.employeeId);
  }
  updateCycles(db,unit,affected);
}

export function sundayLabel(row) {
  const s = row?.specialSunday;
  if (!s) return "";
  if (row.workDate === s.date && row.status === "MEIO_EXP")
    return "Domingo especial 07:00–12:00 · Folga "+s.rest+" · Abono RH "+Math.floor(s.credit/60)+"h"+String(s.credit%60).padStart(2,"0");
  return row.status === "F" ? "Folga compensatória de "+s.date : "";
}

// Protege também operações em lote, cópia, limpeza, desfazer e recálculo.
export function protectSundays(before,after,spec) {
  if (!["ESCALA_MENSAL","CALENDARIO_MERCADO"].includes(spec.module) ||
      spec.action === "DESFAZER_DOMINGOS_ESPECIAIS") return;
  for (const list of Object.values(before.dailyEntriesByMonth || {})) {
    for (const r of list) {
      if (!r.specialSunday) continue;
      const date = r.specialSunday.date;
      if (spec.module === "CALENDARIO_MERCADO") {
        const find = db => db.marketCalendarDays.find(c => c.unitId === r.unitId && c.calendarDate === date);
        if (JSON.stringify(find(before)) !== JSON.stringify(find(after)))
          throw Error("Desfaça a distribuição de domingos antes de alterar o evento.");
      } else {
        const next = entries(after,r.workDate).find(e => e.employeeId === r.employeeId &&
          e.unitId === r.unitId && e.workDate === r.workDate);
        if (next?.status !== r.status || next?.lunchSlot !== r.lunchSlot ||
            JSON.stringify(next?.specialSunday) !== JSON.stringify(r.specialSunday))
          throw Error("Desfaça a distribuição dos domingos antes de modificar jornadas ou folgas vinculadas.");
      }
    }
  }
}

// Calendário derivado para o planejamento. Não cria eventos recorrentes no banco.
export function planningCalendar(units,unit,calendar,month) {
  const store = units?.find(u => u.id === unit);
  const byDate = Object.fromEntries((calendar || []).filter(c => c.unitId === unit)
    .map(c => [c.calendarDate,c]));
  if (!store || !(isMainStore(store) || /^LOJA_0[23]$/.test(unit) ||
      /^(?:LOJA|LJ)[ _-]*0?[23](?:\s|$)/i.test(store.name || store.code || ""))) return byDate;
  for (let d=month+"-01";d.startsWith(month);d=addDaysISO(d,1)) {
    if (getDayOfWeekISO(d) !== 0 || (byDate[d]?.specialSunday && isMainStore(store))) continue;
    byDate[d] = {...byDate[d],unitId:unit,calendarDate:d,dayType:"SUNDAY",
      openingMode:"CLOSED",sundayRest:true,requiresLunchScale:false};
  }
  return byDate;
}
