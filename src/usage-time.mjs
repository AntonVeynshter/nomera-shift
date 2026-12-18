// UTC instants at millisecond precision. Reject ambiguous local clocks,
// calendar rollover, leap seconds and unsupported sub-millisecond precision.
export function normalizeUsageTime(value) {
  if(typeof value!=='string'||value.length>35)return null;
  const m=/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if(!m)return null;
  const [year,month,day,hour,minute,second]=m.slice(1,7).map(Number);
  const leap=year%4===0&&(year%100!==0||year%400===0);
  const days=[31,leap?29:28,31,30,31,30,31,31,30,31,30,31];
  const zone=m[8];
  if(month<1||month>12||day<1||day>days[month-1]||hour>23||minute>59||second>59||
    (zone!=='Z'&&(Number(zone.slice(1,3))>23||Number(zone.slice(4,6))>59)))return null;
  const ms=Date.parse(value);
  if(!Number.isSafeInteger(ms))return null;
  const result=new Date(ms).toISOString();
  // Extended signed years are outside this v1 interchange format.
  return /^\d{4}-/.test(result)?result:null;
}
