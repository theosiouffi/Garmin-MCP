import {personalTools,isPersonalTool,readPersonalTool} from "./personal.mjs";
const GARMIN = "https://personal.connectapi.garmin.com";
const EXCHANGE = "/personalapitoken-service/personal-api/personal-api-key/token";
const PROTOCOLS = ["2025-03-26","2025-06-18","2025-11-25","2026-07-28"];
const RENEW_BEFORE = 3600000;
const tools = personalTools;
const control = {"cache-control":"no-store","x-content-type-options":"nosniff","referrer-policy":"no-referrer"};
const enc = new TextEncoder();
const json = (body,status=200,headers={}) => new Response(JSON.stringify(body),{status,headers:{
  ...control,"content-type":"application/json; charset=utf-8",...headers}});
const empty = status => new Response(null,{status,headers:control});
const rpc = (id,result) => json({jsonrpc:"2.0",id,result});
const err = (id,code,message) => json({jsonrpc:"2.0",id,error:{code,message}});
const content = (body,isError=false) => ({isError,content:[{type:"text",text:JSON.stringify(body)}]});
const formatSecret = x => typeof x === "string" && /^[\x21-\x7e]{12,4096}$/.test(x);
const publicError = /^(?:garmin_http_\d{3}|invalid_[a-z_]+|missing_parameter|token_[a-z_]+|data_[a-z_]+|response_too_large)$/;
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
function tokenExpiry(token){
  const parts=token.split(".");
  if(parts.length!==3)throw new Error("token_format");
  let payload;
  try{
    const base64=parts[1].replace(/-/g,"+").replace(/_/g,"/");
    const padded=base64.padEnd(base64.length+(4-base64.length%4)%4,"=");
    payload=JSON.parse(atob(padded));
  }catch{throw new Error("token_format");}
  if(!payload||typeof payload!=="object"||!Number.isFinite(payload.exp))throw new Error("token_format");
  const until=payload.exp*1000;
  if(!Number.isFinite(until))throw new Error("token_format");
  if(until<=Date.now())throw new Error("token_expired");
  return until;
}
async function keyFingerprint(key){
  const digest=await crypto.subtle.digest("SHA-256",enc.encode(key));
  return Array.from(new Uint8Array(digest),x=>x.toString(16).padStart(2,"0")).join("");
}
export function createWorker(upstream=(req)=>fetch(req)){
  let session=null;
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
  async function access(key){
    const fingerprint=await keyFingerprint(key),now=Date.now();
    if(session&&session.fingerprint!==fingerprint)session=null;
    if(session&&now<session.until-RENEW_BEFORE)return session.token;
    const token=(await send(EXCHANGE,"ApiKey "+key,{},"POST")).trim();
    if(!/^[A-Za-z0-9._~-]{12,16000}$/.test(token)) throw new Error("token_format");
    const until=tokenExpiry(token);
    session={fingerprint,token,until};
    return token;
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
      case "initialize": return rpc(id,{protocolVersion:PROTOCOLS.includes(params?.protocolVersion)?params.protocolVersion:"2025-11-25",serverInfo:{name:"garmin-connect-mcp",version:"0.4.0"},capabilities:{tools:{}}});
      case "server/discover": return rpc(id,{supportedVersions:["2026-07-28"],capabilities:{tools:{}}});
      case "ping": return rpc(id,{});
      case "tools/list": return rpc(id,{tools});
      case "tools/call": {
        if(!isPersonalTool(params?.name)) return err(id,-32602,"Unknown tool");
        if(!formatSecret(env.GARMIN_API_KEY))return rpc(id,content({error:"Garmin has not been configured."},true));
        try{return rpc(id,content(await readPersonalTool(params.name,params.arguments??{},access,send,env.GARMIN_API_KEY)));}
        catch(e){
          const code=e?.message;
          return rpc(id,content({error:typeof code==="string"&&publicError.test(code)?code:"garmin_response_unavailable"},true));
        }
      }
      default:return err(id,-32601,"Method not found");
    }
  }};
}
export default createWorker();
