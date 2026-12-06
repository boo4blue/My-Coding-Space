const FIELD_RANGES = [[0,59],[0,23],[1,31],[1,12],[0,6]];
function parseField(field,min,max){
  if(typeof field!=="string"||!field)throw new Error("Invalid cron field.");
  const values=new Set();
  for(const part of field.split(",")){
    if(!part)throw new Error("Invalid cron list.");
    const [base,stepText,...extra]=part.split("/");
    if(extra.length)throw new Error("Invalid cron step.");
    const step=stepText===undefined?1:Number(stepText);
    if(!Number.isInteger(step)||step<1||step>max-min+1)throw new Error("Invalid cron step.");
    let start,end;
    if(base==="*"){start=min;end=max;}
    else if(base.includes("-")){
      const pair=base.split("-");
      if(pair.length!==2)throw new Error("Invalid cron range.");
      start=Number(pair[0]);end=Number(pair[1]);
      if(!Number.isInteger(start)||!Number.isInteger(end)||start<min||end>max||start>end)throw new Error("Cron range is out of bounds.");
    }else{
      start=Number(base);end=stepText===undefined?start:max;
      if(!Number.isInteger(start)||start<min||start>max||end<min||end>max)throw new Error("Cron value is out of bounds.");
    }
    for(let n=start;n<=end;n+=step)values.add(n);
  }
  return values;
}
export function parseCron(expression){
  if(typeof expression!=="string"||expression.trim().split(/\s+/).length!==5)throw new Error("Use a five-field cron expression: minute hour day-of-month month day-of-week.");
  const parts=expression.trim().split(/\s+/);
  return parts.map((part,i)=>parseField(part,...FIELD_RANGES[i]));
}
export function cronMatches(expression,date=new Date()){
  if(!(date instanceof Date)||!Number.isFinite(date.getTime()))throw new Error("Invalid date.");
  const fields=parseCron(expression);
  const minute=date.getUTCMinutes(),hour=date.getUTCHours(),day=date.getUTCDate(),month=date.getUTCMonth()+1,dow=date.getUTCDay();
  if(!fields[0].has(minute)||!fields[1].has(hour)||!fields[3].has(month))return false;
  const domWildcard=expression.trim().split(/\s+/)[2]==="*";
  const dowWildcard=expression.trim().split(/\s+/)[4]==="*";
  const dayMatch=domWildcard?fields[4].has(dow):dowWildcard?fields[2].has(day):(fields[2].has(day)||fields[4].has(dow));
  return dayMatch;
}
export function cronNext(expression,from=new Date()){
  const start=new Date(from);start.setUTCSeconds(0,0);start.setUTCMinutes(start.getUTCMinutes()+1);
  for(let i=0;i<527040;i++){const candidate=new Date(start.getTime()+i*60000);if(cronMatches(expression,candidate))return candidate;}
  return null;
}

export function cronMaxDailyRuns(expression) {
  const fields = parseCron(expression);
  // Conservative upper bound on an active day: day/month restrictions can
  // reduce the number of active days, but never increase this per-day count.
  return fields[0].size * fields[1].size;
}

export function estimateWorkflowStepsPerDay(jobs) {
  if (!Array.isArray(jobs)) throw new Error("Jobs must be an array.");
  return jobs.reduce((total, job) => {
    if (!job?.enabled) return total;
    return total + cronMaxDailyRuns(job.cron);
  }, 0);
}
