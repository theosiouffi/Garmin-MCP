import {newTools,isNewTool,extendedRead,buildRequest,projectDataset,FIT_LIMIT} from "./personal.mjs";
import {derivedTools,isDerivedTool,derivedRead} from "./derived.mjs";
const GARMIN = "https://personal.connectapi.garmin.com";
const EXCHANGE = "/personalapitoken-service/personal-api/personal-api-key/token";
const PROTOCOLS = ["2025-03-26","2025-06-18","2025-11-25","2026-07-28"];
const HELP = {
  recovery: "Sleep, HRV and resting heart rate. Compare with personal baseline; not a medical assessment.",
  activities: "Recent activities with type, duration, distance and recorded heart-rate, pace or power metrics. Up to 20, no GPS.",
};
const fields = new Set(("calendarDate date startTimeLocal duration movingDuration elapsedDuration "+
  "distance averageHR maxHR averageSpeed maxSpeed avgPower maxPower normPower "+
  "averageSwolf averageSwimCadenceInStrokesPerMinute strokes activeLengths poolLength totalSets activityTrainingLoad "+
  "aerobicTrainingEffect anaerobicTrainingEffect elevationGain "+
  "restingHeartRate minHeartRate maxHeartRate lastSevenDaysAvgRestingHeartRate "+
  "weeklyAvg lastNightAvg lastNight5MinHigh status balancedLow balancedUpper lowUpper markerValue "+
  "sleepTimeSeconds napTimeSeconds unmeasurableSleepSeconds deepSleepSeconds lightSleepSeconds "+
  "remSleepSeconds awakeSleepSeconds awakeCount avgHeartRate "+
  "minValue maxValue restingValue alertCount chargedValue drainedValue latestValue endOfDayValue "+
  "avgLevel maxLevel avgValue burnedActive burnedTotal value typeKey "+
  "qualifierKey optimalStart optimalEnd idealStartInSeconds idealEndInSeconds").split(" "));
const containers = new Set(("data activityType sleepScores overall hrvSummaries baseline "+
  "heartRate bodyBattery stress movement steps calories hydration respiration pulseOx intensityMinutes").split(" "));
const enumValues = new Set(("balanced unbalanced low poor good fair excellent none unknown running cycling lap_swimming "+
  "swimming open_water_swimming strength_training indoor_cycling virtual_ride track_running treadmill_running "+
  "road_biking trail_running mountain_biking walking hiking yoga cardio").split(" "));
const iso = /^\d{4}-\d{2}-\d{2}$/;
const time = /^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}:\d{2})?$/;
const schema = {type:"object",properties:{startDate:{type:"string",format:"date"},endDate:{type:"string",format:"date"}},
  required:["startDate","endDate"],additionalProperties:false};
const tools = Object.entries(HELP).map(([k,desc])=>({name:"garmin_"+k,description:desc,inputSchema:k==="recovery"?{...schema,properties:{...schema.properties,metric:{type:"string",enum:["sleep","hrv","daily"]}}}:schema,
  annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:true}})).concat(newTools).concat(derivedTools);
const control = {"cache-control":"no-store","x-content-type-options":"nosniff","referrer-policy":"no-referrer"};
const enc = new TextEncoder();
const json = (body,status=200,headers={}) => new Response(JSON.stringify(body),{status,headers:{
  ...control,"content-type":"application/json; charset=utf-8",...headers}});
const empty = status => new Response(null,{status,headers:control});
const rpc = (id,result) => json({jsonrpc:"2.0",id,result});
const err = (id,code,message) => json({jsonrpc:"2.0",id,error:{code,message}});
const CAP=24000;
const HINTS={
  invalid_dates:"Dates must be YYYY-MM-DD within the tool's allowed range; see the tool description.",
  invalid_metric:"metric must be one of sleep, hrv or daily.",
  not_configured:"Garmin has not been configured.",
  invalid_dataset:"Unknown dataset; call garmin_capabilities for the list.",
  invalid_parameter:"Parameter not accepted for this dataset.",
  missing_parameter:"A required parameter is missing.",
  invalid_date_range:"Date range exceeds the dataset limit or ends before it starts.",
  invalid_pagination:"offset or limit is out of bounds.",
  invalid_sort_order:"sortOrder must be asc or desc.",
  invalid_arguments:"Unknown argument for this tool.",
  invalid_section:"Unknown section or view name.",
  section_unavailable:"That section is not present in the response.",
  section_is_not_array:"offset and limit need an array section.",
  unrecognized_response:"The response did not match the documented schema; nothing safe to return.",
  garmin_response_unavailable:"Upstream response unavailable; retry the request.",
  token_format:"Garmin token exchange returned an unexpected token; check GARMIN_API_KEY.",
  range_too_long:"Range too long for this family; see unavailable or pass families with a shorter range.",
  invalid_view:"view must be one of the values listed in the tool schema.",
  invalid_bucket:"bucket must be day, week or month; bucketMinutes must be 5, 15 or 60.",
  invalid_series:"series must be heart_rate or body_battery and is required for the intraday view.",
  fit_too_large:"FIT file over the Free-plan analysis limit (40 KB); use view summary or splits."
};
const hint=code=>HINTS[code]??(code?.startsWith("garmin_http_")?"Garmin returned an HTTP error; retry later.":code?.startsWith("fit_")?"FIT download or decode failed; try another activity.":/^(?:token|data)_/.test(code??"")?"Garmin request failed; retry.":HINTS.garmin_response_unavailable);
const ERROR_CODE=/^(?:garmin_http_\d{3}|fit_[a-z_]+|invalid_[a-z_]+|missing_parameter|not_configured|unrecognized_response|range_too_long|section_(?:unavailable|is_not_array)|(?:token|data)_[a-z_]+)$/;
function compact(v,depth=0){
  if(depth>8||!v||typeof v!=="object")return v;
  if(Array.isArray(v)){
    if(v.length>=5&&v.every(x=>x&&typeof x==="object"&&!Array.isArray(x))){
      const columns=[];
      for(const x of v)for(const k of Object.keys(x))if(!columns.includes(k))columns.push(k);
      return {columns,rows:v.map(x=>columns.map(k=>Object.hasOwn(x,k)?(compact(x[k],depth+1)??null):null))};
    }
    return v.map(x=>compact(x,depth+1));
  }
  const out={};
  for(const [k,x] of Object.entries(v)){
    if(x===null||x===undefined)continue;
    out[k]=compact(x,depth+1);
  }
  return out;
}
function output(body,meta={},isError=false){
  let text=JSON.stringify(compact(body));
  if(!isError&&text.length>CAP){
    const large={source:body.source,state:"response_too_large",
      sections:meta.sections??Object.keys(body.data??{}).slice(0,120),
      next:meta.next??"Select a section, decrease limit, or use a shorter date range."};
    if(body.dataset!==undefined)large.dataset=body.dataset;
    if(body.startDate!==undefined){large.startDate=body.startDate;large.endDate=body.endDate;}
    if(meta.views)large.views=meta.views;
    text=JSON.stringify(large);
  }
  return {isError,content:[{type:"text",text}]};
}
function toolError(e){
  const code=ERROR_CODE.test(e?.message??"")?e.message:"garmin_response_unavailable";
  const out={error:code,hint:hint(code)};
  if(typeof e?.parameter==="string")out.parameter=e.parameter;
  if(Array.isArray(e?.allowed))out.allowed=e.allowed;
  return output(out,{},true);
}
const formatSecret = x => typeof x === "string" && /^[\x21-\x7e]{12,4096}$/.test(x);
async function authorized(request,secret){
  const provided = /^Bearer ([A-Za-z0-9_-]{43,128})$/.exec(request.headers.get("authorization") || "")?.[1];
  if (!provided || !/^[A-Za-z0-9_-]{43,128}$/.test(secret || "")) return false;
  const [lhs,rhs] = await Promise.all([provided,secret].map(x=>crypto.subtle.digest("SHA-256",enc.encode(x))));
  const left=new Uint8Array(lhs), right=new Uint8Array(rhs);
  let diff=0; for(let i=0;i<32;i++) diff |= left[i]^right[i];
  return diff===0;
}
function permitOrigin(request,env) {
  const origin=request.headers.get("origin");
  return origin === null || (env.MCP_ALLOWED_ORIGINS || "").split(",").map(x=>x.trim()).includes(origin);
}
function dates(args){
  if (!args || typeof args!=="object" || Object.keys(args).some(k=>!["startDate","endDate","metric"].includes(k))) throw new Error("invalid_dates");
  let d=[args.startDate,args.endDate].map(s=>{
    if(typeof s!=="string"||!iso.test(s)) throw new Error("invalid_dates");
    const v=new Date(s+"T00:00:00Z");
    if (!Number.isFinite(+v)||v.toISOString().slice(0,10)!==s) throw new Error("invalid_dates");
    return +v;
  });
  if (d[1]-d[0] < 0 || d[1]-d[0] > 27*86400000) throw new Error("invalid_dates");
  return args;
}
// Compaction for size, not privacy: project() is the only privacy filter.
function trim(v,depth=0){
  if(depth>8 || !v || typeof v!=="object") return null;
  if(Array.isArray(v)) return v.slice(0,60).map(x=>trim(x,depth+1)).filter(x=>x!==null && (Array.isArray(x)?x.length:Object.keys(x).length));
  const result={};
  for(let [k,x] of Object.entries(v)){
    if(x && typeof x==="object" && containers.has(k)){
      const val=trim(x,depth+1);
      if(val && (Array.isArray(val)?val.length:Object.keys(val).length)) result[k]=val;
    } else if(fields.has(k) && (Number.isFinite(x) || typeof x==="string" && (enumValues.has(x.toLowerCase())||time.test(x)))) result[k]=x;
  }
  return result;
}
async function boundedBody(body,limit){
  if (!body) return "";
  const reader=body.getReader(), decoder=new TextDecoder();
  let total=0,text="";
  try{
    while(true){
      const {done,value}=await reader.read();
      if(done) return text+decoder.decode();
      total+=value.byteLength;
      if(total>limit){await reader.cancel();throw new Error("size_limit");}
      text+=decoder.decode(value,{stream:true});
    }
  } finally {reader.releaseLock();}
}
export function createWorker(upstream=(req)=>fetch(req)){
  let session=null,pending=null;
  async function send(path,auth,params={},method="GET"){
    const url=new URL(GARMIN+path);
    for(const [k,v] of Object.entries(params)) for(const item of Array.isArray(v)?v:[v]) url.searchParams.append(k,String(item));
    const phase=method==="POST"?"token":"data";
    let res;
    try {
      res=await upstream(new Request(url,{method,headers:{authorization:auth,accept:"application/json, text/plain"},
        redirect:"manual",signal:AbortSignal.timeout(7000)}));
    } catch (ex) {
      const t=ex?.name==="TimeoutError"?"timeout":"request_failed";
      throw new Error(phase+"_"+t);
    }
    if(!res.ok){
      if(res.status===401) session=null;
      throw new Error("garmin_http_"+res.status);
    }
    try { return await boundedBody(res.body,2097152); } catch { throw new Error(phase+"_body_failed"); }
  }
  async function readBinary(path,auth){
    let res;
    try{res=await upstream(new Request(GARMIN+path,{headers:{authorization:auth,accept:"*/*"},redirect:"manual",signal:AbortSignal.timeout(12000)}));}
    catch {throw Error("fit_download_failed");}
    if(!res.ok){if(res.status===401)session=null;throw Error("garmin_http_"+res.status);}
    if(!res.body||Number(res.headers.get("content-length"))>FIT_LIMIT)throw Error("fit_size_limit");
    const r=res.body.getReader(), chunks=[];
    let size=0;
    try{for(;;){const {value,done}=await r.read();if(done)break;
      size+=value.byteLength;if(size>FIT_LIMIT){await r.cancel();throw Error("fit_size_limit");}
      chunks.push(value);
    }}finally{r.releaseLock();}
    const out=new Uint8Array(size);let offset=0;for(const c of chunks){out.set(c,offset);offset+=c.byteLength;}return out;
  }
  async function access(key){
    if(session?.key===key && Date.now()<session.until) return session.token;
    if(pending?.key===key) return pending.promise;
    const promise=(async()=>{
      const token=(await send(EXCHANGE,"ApiKey "+key,{},"POST")).trim();
      if(!/^[A-Za-z0-9._~-]{12,16000}$/.test(token)) throw new Error("token_format");
      session={key,token,until:Date.now()+3600000};
      return token;
    })();
    pending={key,promise};
    try{return await promise;}finally{if(pending?.promise===promise)pending=null;}
  }
  const isEmpty=x=>x===undefined||x===null||typeof x==="object"&&(Array.isArray(x)?!x.length:!Object.keys(x).length);
  async function get(kind,s,e,key){
    const single=kind==="daily"&&s===e;
    const dataset=kind==="sleep"?"sleep_range":kind==="hrv"?"hrv_range":kind==="activities"?"activity_search":single?"heart_rate":"daily_summaries";
    const params=kind==="hrv"?{fromDate:s,toDate:e}:kind==="activities"?{startDate:s,endDate:e,start:0,limit:20}:single?{date:s}:{startDate:s,endDate:e};
    const {path,query}=buildRequest(dataset,params);
    const raw=await send(path,"Bearer "+await access(key),query);
    let parsed;
    try{parsed=JSON.parse(raw);}catch{throw new Error("data_format");}
    const projected=projectDataset(dataset,parsed);
    if(isEmpty(projected)&&!isEmpty(parsed))throw new Error("unrecognized_response");
    const out=trim(projected);
    if(isEmpty(out)&&!isEmpty(projected))throw new Error("unrecognized_response");
    return out;
  }
  return {async fetch(request,env={}){
    const url=new URL(request.url);
    if(url.pathname!=="/mcp") return json({error:"Not found"},404);
    if(!permitOrigin(request,env)) return json({error:"Origin not allowed"},403);
    if(!await authorized(request,env.MCP_ACCESS_TOKEN)) return json({error:"Unauthorized"},401,{"www-authenticate":'Bearer realm="Garmin MCP"'});
    if(request.method!=="POST") return json({error:"Method not allowed"},405,{allow:"POST"});
    const transportAccept=request.headers.get("accept")||"";
    if(transportAccept && !transportAccept.includes("application/json") && !transportAccept.includes("*/*"))
      return json({error:"Response type is application/json"},406);
    const suppliedVersion=request.headers.get("mcp-protocol-version");
    if(suppliedVersion&&!PROTOCOLS.includes(suppliedVersion)) return json({error:"Unsupported MCP protocol version"},400);
    if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type")||"")) return json({error:"Use application/json"},415);
    let msg; try {msg=JSON.parse(await boundedBody(request.body,16384));}
    catch(e){return e.message==="size_limit"?json({error:"Request too large"},413):err(null,-32700,"Parse error");}
    if(!msg || Array.isArray(msg) || msg.jsonrpc!=="2.0" || typeof msg.method!=="string")
      return err(null,-32600,"Invalid request");
    if(!Object.hasOwn(msg,"id")) return empty(202);
    const {id,method,params}=msg;
    switch(method){
      case "initialize": return rpc(id,{protocolVersion:PROTOCOLS.includes(params?.protocolVersion)?params.protocolVersion:"2025-11-25",serverInfo:{name:"garmin-connect-mcp",version:"0.5.0"},capabilities:{tools:{}}});
      case "server/discover": return rpc(id,{supportedVersions:["2026-07-28"],capabilities:{tools:{}}});
      case "ping": return rpc(id,{});
      case "tools/list": return rpc(id,{tools});
      case "tools/call": {
        if(!tools.some(x=>x.name===params?.name)) return err(id,-32602,"Unknown tool");
        if(isNewTool(params.name)){
          if(params.name!=="garmin_capabilities"&&!formatSecret(env.GARMIN_API_KEY))return rpc(id,output({error:"not_configured",hint:HINTS.not_configured},{},true));
          try{
            const {body,meta}=await extendedRead(params.name,params.arguments??{},access,send,readBinary,env.GARMIN_API_KEY);
            return rpc(id,output(body,meta));
          }catch(e){return rpc(id,toolError(e));}
        }
        if(isDerivedTool(params.name)){
          if(!formatSecret(env.GARMIN_API_KEY))return rpc(id,output({error:"not_configured",hint:HINTS.not_configured},{},true));
          try{
            const {body,meta,isError}=await derivedRead(params.name,params.arguments??{},access,send,env.GARMIN_API_KEY,readBinary);
            return rpc(id,output(body,meta,isError));
          }catch(e){return rpc(id,toolError(e));}
        }
        let s,e,metric;
        try{const d=dates(params.arguments);s=d.startDate;e=d.endDate;metric=d.metric;if(metric!==undefined && (params.name!=="garmin_recovery" || !["sleep","hrv","daily"].includes(metric)))throw new Error("invalid_metric");}
        catch(ex){const code=ex?.message==="invalid_metric"?"invalid_metric":"invalid_dates";return rpc(id,output({error:code,hint:HINTS[code]},{},true));}
        if(!formatSecret(env.GARMIN_API_KEY)) return rpc(id,output({error:"not_configured",hint:HINTS.not_configured},{},true));
        const kinds=params.name==="garmin_recovery"?(metric?[metric]:["sleep","hrv","daily"]):["activities"];
        const data={}, unavailable={};
        const settled=await Promise.all(kinds.map(async kind=>{
          try{return {kind,value:await get(kind,s,e,env.GARMIN_API_KEY)};}
          catch(error){return {kind,error};}
        }));
        for(const r of settled){
          if(r.error){const msg=String(r.error?.message??"");unavailable[r.kind]=/^(garmin_http_\d{3}|(?:token|data)_(?:timeout|request_failed|body_failed|format)|unrecognized_response)$/.test(msg)?msg:/different request/i.test(msg)?"runtime_io_scope":/cpu|resource limit/i.test(msg)?"runtime_limit":r.error?.name==="TypeError"?"runtime_type_error":"upstream_unavailable";}
          else data[r.kind]=r.value;
        }
        return rpc(id,output({source:"Garmin Connect Personal API",startDate:s,endDate:e,data,unavailable},{sections:Object.keys(data),next:"Use metric to request one source, or a shorter date range."},Object.keys(data).length===0));
      }
      default:return err(id,-32601,"Method not found");
    }
  }};
}
export default createWorker();
