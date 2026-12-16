/** Bounded process-local operational receipts. Deliberately rejects arbitrary payload fields. */
export function createDiagnostics({now=Date.now,limit=120}={}) {
  const startedAt=now(),events=[];let sequence=0;
  function record(type,fields={}) {
    const item={sequence:++sequence,elapsedMs:Math.max(0,now()-startedAt),type:String(type).replace(/[^a-z_]/g,'').slice(0,32)};
    for(const key of ['phase','code','route','method'])if(typeof fields[key]==='string')item[key]=fields[key].replace(/[^a-zA-Z0-9_/:.-]/g,'').slice(0,64);
    for(const key of ['status','durationMs','samples','frames','blocks','seconds','gpuPercent','attempt','waitMs'])if(Number.isFinite(fields[key]))item[key]=Math.round(fields[key]*1000)/1000;
    events.push(item);if(events.length>limit)events.splice(0,events.length-limit);
    return item;
  }
  return {record,snapshot:()=>({uptimeMs:Math.max(0,now()-startedAt),lastSequence:sequence,events:events.map(item=>({...item}))})};
}
