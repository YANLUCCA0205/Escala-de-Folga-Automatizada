import {build} from "vite";
import react from "@vitejs/plugin-react";
import fs from "node:fs";
import {readCopy} from "./import.js";

const [input,output]=process.argv.slice(2);
if(!input || !output?.endsWith(".html"))throw Error("Informe o backup e o HTML de saída local.");
const source=readCopy(fs.readFileSync(input,"utf8"));
const project=(arr,fields)=>arr.map(e=>Object.fromEntries(fields.split(" ").map(k=>[k,e[k]])));
const data={
  units:project(source.units,"id name"),sectors:project(source.sectors,"id name"),
  employees:project(source.employees,"id homeUnitId hireDate terminationDate anchorCycleOffset anchorLastRestDate noticePeriodEndDate").map((e,i)=>({...e,fullName:"Pessoa "+String(i+1).padStart(3,"0")})),
  workPositions:project(source.workPositions,"id unitId sectorId positionNumber status defaultRuleId defaultShiftId"),
  monthlySchedules:project(source.monthlySchedules,"unitId yearMonth status"),
  allocations:project(source.allocations,"employeeId unitId sectorId startDate endDate workPositionId workShiftId scheduleRuleId"),
  ruleAssignments:project(source.ruleAssignments,"employeeId ruleId effectiveFrom effectiveTo"),
  unavailabilityEvents:project(source.unavailabilityEvents,"employeeId startDate endDate eventType cycleBehavior"),
  marketCalendarDays:project(source.marketCalendarDays,"unitId calendarDate openingMode dayType specialSunday requiresLunchScale"),
  dailyEntriesByMonth:Object.fromEntries(Object.entries(source.dailyEntriesByMonth).map(([m,rows])=>[m,project(rows,"workDate employeeId unitId sectorId status lunchSlot specialSunday sundayMove workPositionId ruleId")])),
  workShifts:project(source.workShifts,"id entryTime exitBaseTime effectiveExitTime shiftPeriod"),
  scheduleRules:source.scheduleRules,cycleStates:source.cycleStates
};
const [bundle]=await build({configFile:false,publicDir:false,plugins:[react()],define:{"process.env.NODE_ENV":JSON.stringify("production")},build:{write:false,lib:{entry:"scripts/mobile-lab/Lab.jsx",name:"Lab",formats:["iife"]}}});
const css=bundle.output.find(f=>f.fileName.endsWith(".css")).source;
const js=bundle.output.find(f=>f.type==="chunk").code.replaceAll("/uniao-coracao.svg","data:image/svg+xml;base64,"+fs.readFileSync("public/uniao-coracao.svg").toString("base64"));
const html=`<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'"><meta name="viewport" content="width=device-width,initial-scale=1"><title>União · Laboratório offline</title><style>${css}</style><div id="root"></div><script type="application/json" id="copy">${JSON.stringify(data).replaceAll("<","\\u003c")}</script><script>${js.replaceAll("</script","<\\/script")}</script></html>`;
fs.writeFileSync(output,html);
