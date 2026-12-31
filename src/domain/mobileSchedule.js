import { competenceStatus } from "./competenceStatus.js";
import { STATUS_CELULA_META, FAIXAS_ALMOCO_DOMINGO, getActiveAllocationOnDate, formatShiftScheduleDisplay } from "./scheduleEngine.js";
import { sundayLabel } from "./specialSunday.js";

export function mobileMonth(db, unit, month, user, scope) {
  const team = scope !== "SELF" && user.role !== "EMPLOYEE" && user.permissions?.includes("VIEW_SCHEDULE");
  const self = user.linkedEmployeeId && db.employees.find(e => e.id === user.linkedEmployeeId);
  const status = competenceStatus(db,unit,month,!team);
  const result = {team:!!team,self,status,entries:[]};
  if (!team && (!self || !user.permissions?.includes("VIEW_OWN_SCHEDULE"))) return result;
  if (status !== "PUBLISHED" && !(team && ["DRAFT","VALIDATED"].includes(status))) return result;
  result.entries = (db.dailyEntriesByMonth[month] || []).filter(e =>
    e.unitId === unit && e.workDate?.startsWith(month+"-") && e.employeeId &&
    (team || e.employeeId === self.id) &&
    (scope !== "SECTOR" || user.authorizedSectors?.some(s=>s.unitId===unit && s.sectorId===e.sectorId))
  );
  return result;
}

export function entryInfo(db,row) {
  if (!row?.status || row.status==="EMPTY") return "Sem lançamento";
  if (row.specialSunday && sundayLabel(row)) return sundayLabel(row);
  let text = STATUS_CELULA_META[row.status]?.label || "Conferir escala";
  if (row.status==="T") {
    const a=getActiveAllocationOnDate(db.allocations,row.employeeId,row.workDate,row.unitId);
    const shift=a && db.workShifts.find(s=>s.id===a.workShiftId);
    text=shift ? formatShiftScheduleDisplay(shift).fullText : "Trabalho · horário não informado";
  }
  const lunch=FAIXAS_ALMOCO_DOMINGO[row.lunchSlot]?.horario;
  return lunch ? text+" · Almoço "+lunch : text;
}
