import {assembleDatabaseFromPartitions} from "../../src/services/partitionCodec.js";

export function readCopy(sql){
  const rows=[];
  let active=false;
  for(const line of sql.split(/\r?\n/)){
    if(line.startsWith('INSERT INTO ')){
      active=line.startsWith('INSERT INTO "public"."erp_partitions" ');
      continue;
    }
    if(!active || !line.trim())continue;
    const match=/^\s*\('([^']*)', '([^']*)', '([^']*)', '((?:[^']|'')*)', (\d+),/.exec(line);
    if(!match)throw Error("Formato incompatível com o backup de partições.");
    const [,scope,kind,period,json,revision]=match;
    rows.push({scope,kind,period,data:JSON.parse(json.replaceAll("''","'")),revision:Number(revision)});
    if(line.trimEnd().endsWith(";"))active=false;
  }
  const {db}=assembleDatabaseFromPartitions(rows);
  if(!db.employees.length || !db.monthlySchedules.length)throw Error("Backup sem escalas.");
  return db;
}