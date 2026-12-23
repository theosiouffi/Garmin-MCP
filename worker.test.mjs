import test from "node:test";
import assert from "node:assert/strict";
import {createWorker} from "./worker.mjs";
const env={MCP_ACCESS_TOKEN:"T".repeat(43),GARMIN_API_KEY:"fixture.api.key.only"};
const args={startDate:"2026-12-01",endDate:"2026-12-06"};
const encode=value=>Buffer.from(JSON.stringify(value)).toString("base64url");
const token=(exp=Math.floor(Date.now()/1000)+86400,marker="signature")=>encode({alg:"none",typ:"JWT"})+"."+encode({exp})+"."+marker;
const call=(name="garmin_sleep_range",a=args)=>({id:9,method:"tools/call",params:{name,arguments:a}});
function req(body={id:1,method:"tools/list"},opts={}){
  return new Request("https://mcp.test"+(opts.path||"/mcp"),{method:opts.method||"POST",
    headers:{"content-type":"application/json","accept":"application/json, text/event-stream",
      ...opts.noauth?{}:{authorization:"Bearer "+env.MCP_ACCESS_TOKEN},...opts.headers},
    ...opts.method==="GET"?{}:{body:opts.raw??JSON.stringify({jsonrpc:"2.0",...body})}});
}
function fixture(tweak){
  const traffic=[];
  let posts=0;
  const w=createWorker(async request=>{
    traffic.push(request);
    if(tweak){const changed=await tweak(request);if(changed)return changed;}
    if(request.method==="POST"){posts++;return new Response(token(Math.floor(Date.now()/1000)+86400,"signature"+posts));}
    return Response.json([{calendarDate:"2026-12-06",sleepTimeSeconds:0}]);
  });
  return {traffic,w,get posts(){return posts;}};
}
async function result(w,body,opts,e=env){return (await (await w.fetch(req(body,opts),e)).json()).result;}
async function payload(w,body,opts,e=env){
  const r=await result(w,body,opts,e);return {isError:r.isError,body:JSON.parse(r.content[0].text)};
}
test("MCP initialize negotiates the requested version and lists exactly four reads",async()=>{
  const {w,traffic}=fixture();
  const v=await result(w,{id:1,method:"initialize",params:{protocolVersion:"2025-11-25"}});
  assert.equal(v.protocolVersion,"2025-11-25");
  assert.equal(v.serverInfo.version,"0.4.0");
  const fallback=await result(w,{id:2,method:"initialize",params:{protocolVersion:"1900-01-01"}});
  assert.equal(fallback.protocolVersion,"2025-11-25");
  const l=await result(w,{id:3,method:"tools/list"},{headers:{"mcp-protocol-version":"2025-11-25"}});
  assert.deepEqual(l.tools.map(t=>t.name),["garmin_profile_settings","garmin_activity_search","garmin_sleep_range","garmin_hrv_range"]);
  assert.ok(l.tools.every(t=>t.annotations.readOnlyHint&&!t.annotations.destructiveHint&&t.inputSchema.additionalProperties===false));
  assert.equal(traffic.length,0);
});
test("rejects missing or wrong Bearer tokens and unset server token before contacting Garmin",async()=>{
  const {w,traffic}=fixture();
  for(const [reqOpts,e] of [[{noauth:true},env],[{headers:{authorization:"Bearer "+"X".repeat(43)}},env],[{},{}]])
    assert.equal((await w.fetch(req(call(),reqOpts),e)).status,401);
  assert.equal(traffic.length,0);
});
test("rejects arbitrary origins and handles stateless methods",async()=>{
  const {w,traffic}=fixture();
  assert.equal((await w.fetch(req(call(),{headers:{origin:"https://random.test"}}),env)).status,403);
  const allowed=await w.fetch(req({id:1,method:"tools/list"},{headers:{origin:"https://vibe.test"}}),{...env,MCP_ALLOWED_ORIGINS:"https://vibe.test"});
  assert.equal(allowed.status,200);
  assert.equal((await w.fetch(req(call(),{method:"GET"}),env)).status,405);
  assert.equal((await w.fetch(req({method:"notifications/initialized"}),env)).status,202);
  assert.equal((await w.fetch(req(call(),{path:"/other"}),env)).status,404);
  assert.equal(traffic.length,0);
});
test("reports invalid dates and missing Garmin key without network activity",async()=>{
  const {w,traffic}=fixture();
  for(const startDate of ["2026-10-01","2026-11-31","2026-12-08","2026/12/01"])
    assert.equal((await payload(w,call("garmin_sleep_range",{...args,startDate}))).isError,true);
  assert.equal((await payload(w,call(),{}, {...env,GARMIN_API_KEY:""})).isError,true);
  assert.equal(traffic.length,0);
});
test("renews before JWT expiry and when the Garmin key rotates",async()=>{
  const originalNow=Date.now;
  let now=Date.parse("2026-12-01T00:00:00Z"),posts=0;
  const traffic=[];
  const w=createWorker(async request=>{
    traffic.push(request);
    if(request.method==="POST"){posts++;return new Response(token(Math.floor(now/1000)+86400,"signature"+posts));}
    return Response.json([{calendarDate:"2026-12-01",sleepTimeSeconds:1}]);
  });
  Date.now=()=>now;
  try{
    await payload(w,call());
    await payload(w,call());
    assert.equal(posts,1);
    now+=23.5*3600000;
    await payload(w,call());
    assert.equal(posts,2);
    await payload(w,call(),{}, {...env,GARMIN_API_KEY:"rotated.api.key"});
    assert.equal(posts,3);
    assert.equal(traffic.filter(r=>r.method==="POST").length,3);
  }finally{Date.now=originalNow;}
});
test("a Garmin 401 invalidates the token without retrying the same call",async()=>{
  let posts=0,dataCalls=0;
  const traffic=[];
  const w=createWorker(async request=>{
    traffic.push(request);
    if(request.method==="POST"){posts++;return new Response(token(Math.floor(Date.now()/1000)+86400,"signature"+posts));}
    dataCalls++;
    return dataCalls===1?new Response("do not echo",{status:401}):Response.json([{calendarDate:"2026-12-01",sleepTimeSeconds:1}]);
  });
  const first=await payload(w,call());
  assert.equal(first.isError,true);
  assert.equal(first.body.error,"garmin_http_401");
  assert.equal(traffic.length,2);
  const second=await payload(w,call());
  assert.equal(second.isError,false);
  assert.equal(posts,2);
  assert.equal(dataCalls,2);
  assert.ok(!JSON.stringify(first).includes("do not echo"));
});
test("429 and 5xx responses are sanitized and never retried silently",async()=>{
  for(const status of [429,500,503]){
    const {w,traffic}=fixture(request=>request.method==="GET"?new Response("do not echo",{status,headers:{"retry-in-seconds":"120"}}):null);
    const out=await payload(w,call());
    assert.equal(out.isError,true);
    assert.equal(out.body.error,"garmin_http_"+status);
    assert.equal(traffic.length,2);
    assert.ok(!JSON.stringify(out).includes("do not echo"));
  }
});
test("rejects oversized or malformed JSON",async()=>{
  const {w}=fixture();
  assert.equal((await w.fetch(req(null,{raw:" ".repeat(17000)}),env)).status,413);
  const out=await (await w.fetch(req(null,{raw:"{"}),env)).json();
  assert.equal(out.error.code,-32700);
});
test("upstream redirects and malformed or expired tokens are classified",async()=>{
  const redirected=fixture(request=>request.method==="POST"?new Response(null,{status:307,headers:{location:"https://other.invalid/token"}}):null);
  const x=await payload(redirected.w,call());
  assert.equal(x.body.error,"garmin_http_307");
  assert.equal(redirected.traffic.length,1);
  const nullPayload=encode({alg:"none",typ:"JWT"})+"."+encode(null)+".signature";
  for(const [value,expected] of [["<not a token>","token_format"],["aaa.bbb.ccc","token_format"],[nullPayload,"token_format"],[token(Math.floor(Date.now()/1000)-10),"token_expired"]]){
    const broken=fixture(request=>request.method==="POST"?new Response(value):null);
    const y=await payload(broken.w,call());
    assert.equal(y.body.error,expected);
  }
});
test("uses only the fixed Garmin HTTPS origin and never returns credentials",async()=>{
  const {w,traffic}=fixture();
  const out=await payload(w,call());
  assert.equal(out.isError,false);
  assert.equal(traffic.length,2);
  assert.equal(traffic[0].method,"POST");
  assert.equal(traffic[0].headers.get("authorization"),"ApiKey "+env.GARMIN_API_KEY);
  assert.equal(traffic[1].method,"GET");
  assert.match(traffic[1].headers.get("authorization"),/^Bearer /);
  for(const request of traffic){
    assert.equal(new URL(request.url).origin,"https://personal.connectapi.garmin.com");
    assert.equal(request.redirect,"manual");
  }
  const serialized=JSON.stringify(out);
  assert.ok(!serialized.includes(env.GARMIN_API_KEY));
  assert.ok(!serialized.includes(traffic[1].headers.get("authorization").slice(7)));
});
