import test from "node:test";
import assert from "node:assert/strict";
import {createWorker} from "./worker.mjs";
const env={MCP_ACCESS_TOKEN:"T".repeat(43),GARMIN_API_KEY:"fixture.api.key.only"};
const args={startDate:"2026-12-01",endDate:"2026-12-06"};
const bodies={
  "/sleep-service/sleep/dailySleepSummariesByDate":[{calendarDate:"2026-12-06",sleepTimeSeconds:25700,deepSleepSeconds:5000,lightSleepSeconds:12000,remSleepSeconds:6000,awakeSleepSeconds:2700,avgHeartRate:52,id:99,userProfilePK:7,userNote:"private"}],
  "/hrv-service/hrv/daily/":{hrvSummaries:[{calendarDate:"2026-12-06",weeklyAvg:50,lastNightAvg:52,lastNight5MinHigh:60,status:"balanced",baseline:{lowUpper:40,balancedLow:45,balancedUpper:60,markerValue:52},feedbackPhrase:"private words here",createTimeStamp:"2026-12-06T08:00:00Z"}],userProfilePk:7},
  "/usersummary-service/v2/dailysummaries":{data:[{calendarDate:"2026-12-06",uuid:"private",userProfilePk:7,heartRate:{minValue:40,maxValue:150,restingValue:49,alertCount:0},bodyBattery:{minValue:20,maxValue:90,chargedValue:60,drainedValue:40,latestValue:75},stress:{avgLevel:30,maxLevel:80},movement:{steps:{goal:10000,value:8000}}}]},
  "/wellness-service/wellness/dailyHeartRate":{restingHeartRate:49,heartRateValues:[[123,155]],userProfilePK:7},
  "/activitylist-service/activities/search/activities":[{activityId:112,activityName:"private",startLatitude:45,startLongitude:8,locationName:"private",ownerId:5,distance:2500,duration:1500,movingDuration:1400,averageHR:150,maxHR:170,avgPower:181,maxPower:300,normPower:200,aerobicTrainingEffect:3.5,activityType:{typeKey:"lap_swimming",typeId:1,parentTypeId:2},startTimeLocal:"2026-12-06 07:00:00"}]
};
const call=(name="garmin_recovery",a=args)=>({id:9,method:"tools/call",params:{name,arguments:a}});
function req(body={id:1,method:"tools/list"},opts={}){
  return new Request("https://mcp.test"+(opts.path||"/mcp"),{method:opts.method||"POST",
    headers:{"content-type":"application/json","accept":"application/json, text/event-stream",
      ...opts.noauth?{}:{authorization:"Bearer "+env.MCP_ACCESS_TOKEN},...opts.headers},
    ...opts.method==="GET"?{}:{body:opts.raw??JSON.stringify({jsonrpc:"2.0",...body})}});
}
function fixture(tweak){
  const traffic=[];
  return {traffic,w:createWorker(async request=>{
    traffic.push(request);
    if(tweak){const changed=tweak(request);if(changed)return changed;}
    if(request.method==="POST")return new Response("fixture.access.token");
    const path=new URL(request.url).pathname;
    for(const [prefix,body] of Object.entries(bodies))if(path.startsWith(prefix))return Response.json(body);
    return Response.json({});
  })};
}
async function result(w,body,opts,e=env){return (await (await w.fetch(req(body,opts),e)).json()).result;}
async function payload(w,body,opts,e=env){
  const r=await result(w,body,opts,e);return {isError:r.isError,body:JSON.parse(r.content[0].text)};
}
test("MCP initialize negotiates current transport and lists only reads",async()=>{
  const {w,traffic}=fixture();
  const v=await result(w,{id:1,method:"initialize",params:{protocolVersion:"2025-11-25"}});
  assert.equal(v.protocolVersion,"2025-11-25");
  const l=await result(w,{id:2,method:"tools/list"},{headers:{"mcp-protocol-version":"2025-11-25"}});
  assert.deepEqual(l.tools.map(t=>t.name),["garmin_recovery","garmin_activities","garmin_capabilities","garmin_personal_data","garmin_swim_details","garmin_trends","garmin_day","garmin_activity_analysis"]);
  assert.ok(l.tools.every(t=>t.annotations.readOnlyHint && !t.annotations.destructiveHint));
  assert.equal(traffic.length,0);
});
test("rejects missing/wrong tokens and unset server token before contacting Garmin",async()=>{
  const {w,traffic}=fixture();
  for(const [reqOpts,e] of [[{noauth:true},env],[{headers:{authorization:"Bearer "+"X".repeat(43)}},env],[{},{}]])
    assert.equal((await w.fetch(req(call(),reqOpts),e)).status,401);
  assert.equal(traffic.length,0);
});
test("rejects arbitrary origins and handles stateless methods",async()=>{
  const {w}=fixture();
  assert.equal((await w.fetch(req(call(),{headers:{origin:"https://random.test"}}),env)).status,403);
  assert.equal((await w.fetch(req(call(),{method:"GET"}),env)).status,405);
  assert.equal((await w.fetch(req({method:"notifications/initialized"}),env)).status,202);
  assert.equal((await w.fetch(req(call(),{path:"/other"}),env)).status,404);
});
test("reports invalid dates and missing Garmin key without network activity",async()=>{
  const {w,traffic}=fixture();
  for(const startDate of ["2026-10-01","2026-11-31","2026-12-08","2026/12/01"])
    assert.equal((await payload(w,call("garmin_recovery",{...args,startDate}))).isError,true);
  assert.equal((await payload(w,call(),{}, {...env,GARMIN_API_KEY:""})).isError,true);
  assert.equal(traffic.length,0);
});
test("three recovery sources and activity source, only Garmin HTTPS, no redirects",async()=>{
  const {w,traffic}=fixture();
  const a=await payload(w,call());const b=await payload(w,call("garmin_activities"));
  assert.deepEqual(Object.keys(a.body.data),["sleep","hrv","daily"]);
  assert.deepEqual(Object.keys(b.body.data),["activities"]);
  assert.equal(traffic.length,5);
  for(const r of traffic){assert.equal(new URL(r.url).origin,"https://personal.connectapi.garmin.com");assert.equal(r.redirect,"manual");}
  assert.equal(traffic[0].method,"POST");
  assert.equal(traffic[0].headers.get("authorization"),"ApiKey "+env.GARMIN_API_KEY);
  assert.ok(traffic.slice(1).every(r=>r.method==="GET"&&r.headers.get("authorization")==="Bearer fixture.access.token"));
  assert.equal(new URL(traffic.at(-1).url).searchParams.get("limit"),"20");
  assert.ok(Object.hasOwn(a.body.data.hrv.hrvSummaries[0],"lastNightAvg"));
  assert.equal(b.body.data.activities[0].avgPower,181);
  const out=JSON.stringify([a,b]);
  for(const denied of ["private","startLatitude","startLongitude","activityId","fixture.access","fixture.api"]) assert.ok(!out.includes(denied));
});
test("partial upstream errors remain partial and never disclose upstream response",async()=>{
  const {w}=fixture(r=>r.url.includes("/hrv-service/")?new Response("do not echo this",{status:429}):null);
  const out=await payload(w,call());
  assert.equal(out.isError,false);
  assert.equal(out.body.unavailable.hrv,"garmin_http_429");
  assert.ok(!JSON.stringify(out).includes("do not echo"));
});
test("rejects oversized or malformed JSON",async()=>{
  const {w}=fixture();
  assert.equal((await w.fetch(req(null,{raw:" ".repeat(17000)}),env)).status,413);
  const out=await (await w.fetch(req(null,{raw:"{"}),env)).json();
  assert.equal(out.error.code,-32700);
});

test("upstream redirects are not followed; malformed token is classified",async()=>{
 const redirected=fixture(r=>r.method==="POST"?new Response(null,{status:307,headers:{location:"https://other.invalid/token"}}):null);
 const x=await payload(redirected.w,call("garmin_activities"));
 assert.equal(x.body.unavailable.activities,"garmin_http_307");
 assert.equal(redirected.traffic.length,1);
 const broken=fixture(r=>r.method==="POST"?new Response("<not a token>"):null);
 const y=await payload(broken.w,call("garmin_activities"));
 assert.equal(y.body.unavailable.activities,"token_format");
});

test("recovery can request one source without calling unrelated endpoints",async()=>{
 const {w,traffic}=fixture();
 const r=await payload(w,call("garmin_recovery",{...args,metric:"hrv"}));
 assert.deepEqual(Object.keys(r.body.data),["hrv"]);
 assert.equal(traffic.length,2);
});

test("one-day heart rate fetches the official daily route without exposing timelines",async()=>{
 const {w,traffic}=fixture(r=>r.url.includes("/wellness-service/")?Response.json({restingHeartRate:49,heartRateValues:[[123,155]]}):null);
 const day="2026-12-06";
 const x=await payload(w,call("garmin_recovery",{startDate:day,endDate:day,metric:"daily"}));
 assert.deepEqual(x.body.data.daily,{restingHeartRate:49});
 assert.equal(new URL(traffic.at(-1).url).searchParams.get("date"),day);
});

test("recovery shares one token POST and starts all three GETs before any resolves",async()=>{
 let release;
 const gate=new Promise(r=>{release=r;});
 const traffic=[];
 const w=createWorker(async request=>{
  traffic.push(request);
  if(request.method==="POST")return new Response("fixture.access.token");
  await gate;
  const path=new URL(request.url).pathname;
  for(const [prefix,body] of Object.entries(bodies))if(path.startsWith(prefix))return Response.json(body);
  return Response.json({});
 });
 const pending=payload(w,call());
 for(let i=0;i<200&&traffic.length<4;i++)await new Promise(r=>setTimeout(r,5));
 assert.equal(traffic.length,4);
 assert.equal(traffic.filter(r=>r.method==="POST").length,1);
 assert.equal(traffic.filter(r=>r.method==="GET").length,3);
 release();
 const out=await pending;
 assert.equal(out.isError,false);
 assert.deepEqual(Object.keys(out.body.data),["sleep","hrv","daily"]);
});

test("a failed token exchange is not cached and the next call retries",async()=>{
 let posts=0;
 const {w}=fixture(r=>{
  if(r.method==="POST"&&++posts===1)return new Response("nope",{status:500});
  return null;
 });
 const first=await payload(w,call("garmin_activities"));
 assert.equal(first.isError,true);
 assert.equal(first.body.unavailable.activities,"garmin_http_500");
 const second=await payload(w,call("garmin_activities"));
 assert.equal(second.isError,false);
 assert.ok(Array.isArray(second.body.data.activities));
 assert.equal(posts,2);
});

test("invalid_parameter returns allowed names without echoing the unknown name",async()=>{
 const {w,traffic}=fixture();
 const out=await payload(w,call("garmin_personal_data",{dataset:"sleep_range",parameters:{startDate:"2026-12-01",endDate:"2026-12-06",secretName:"x"}}));
 assert.equal(out.isError,true);
 assert.equal(out.body.error,"invalid_parameter");
 assert.deepEqual(out.body.allowed,["startDate","endDate"]);
 assert.ok(typeof out.body.hint==="string"&&out.body.hint.length>0);
 assert.ok(!JSON.stringify(out.body).includes("secretName"));
 const missing=await payload(w,call("garmin_personal_data",{dataset:"heart_rate",parameters:{}}));
 assert.equal(missing.isError,true);
 assert.equal(missing.body.error,"missing_parameter");
 assert.equal(missing.body.parameter,"date");
 assert.equal(traffic.length,0);
});

test("columnar rows for arrays of five or more objects and null-dropping in object form",async()=>{
 const w=createWorker(async request=>{
  if(request.method==="POST")return new Response("fixture.access.token");
  const path=new URL(request.url).pathname;
  if(path==="/activitylist-service/activities/search/activities")return Response.json([
    {activityId:1,distance:100,duration:60},
    {activityId:2,distance:200,averageHR:140},
    {activityId:3,distance:300,duration:90,averageHR:150},
    {activityId:4,distance:400},
    {activityId:5,distance:500,duration:120}
  ]);
  if(path==="/wellness-service/wellness/dailyHeartRate")return Response.json({restingHeartRate:49,maxHeartRate:null,heartRateValues:[[1,49]]});
  return Response.json({});
 });
 const col=await payload(w,call("garmin_personal_data",{dataset:"activity_search",parameters:{startDate:"2026-12-01",endDate:"2026-12-06"}}));
 assert.equal(col.isError,false);
 assert.deepEqual(col.body.data.columns,["activityId","distance","duration","averageHR"]);
 assert.deepEqual(col.body.data.rows,[[1,100,60,null],[2,200,null,140],[3,300,90,150],[4,400,null,null],[5,500,120,null]]);
 assert.ok(!Object.hasOwn(col.body.garminPage,"nextStart"));
 const obj=await payload(w,call("garmin_personal_data",{dataset:"heart_rate",parameters:{date:"2026-12-06"}}));
 assert.equal(obj.isError,false);
 assert.equal(obj.body.data.restingHeartRate,49);
 assert.ok(!Object.hasOwn(obj.body.data,"maxHeartRate"));
 assert.deepEqual(obj.body.data.heartRateValues,[[1,49]]);
});

test("responses over 24000 characters return response_too_large with sections",async()=>{
 const many=Array.from({length:100},(_,i)=>({activityId:i+1,startTimeLocal:"2026-12-06 07:00:00",startTimeGMT:"2026-12-06T07:00:00Z",distance:1234.5,duration:3600.5,elapsedDuration:3700.5,movingDuration:3500.5,elevationGain:100.5,elevationLoss:90.5,averageSpeed:2.5,maxSpeed:5.5,averageHR:140,maxHR:170,calories:500.5,bmrCalories:100.5,avgPower:200.5,maxPower:400.5,normPower:250.5,aerobicTrainingEffect:3.5,anaerobicTrainingEffect:1.5,averageSwolf:35.5,strokes:20,activeLengths:10,poolLength:25,totalSets:3,activityTrainingLoad:100.5,steps:1000,vO2MaxValue:50.5,trainingStressScore:120.5,intensityFactor:0.95,floorsClimbed:10,floorsDescended:8,activityType:{typeKey:"running",typeId:1,parentTypeId:2}}));
 const w=createWorker(async request=>request.method==="POST"?new Response("fixture.access.token"):Response.json(many));
 const out=await payload(w,call("garmin_personal_data",{dataset:"activity_search",parameters:{startDate:"2026-12-01",endDate:"2026-12-06"},limit:100}));
 assert.equal(out.isError,false);
 assert.equal(out.body.state,"response_too_large");
 assert.ok(Array.isArray(out.body.sections));
 assert.ok(out.body.next.includes("section"));
});

test("a non-empty upstream body that projects to nothing is unrecognized_response",async()=>{
 const {w}=fixture(r=>r.url.includes("/sleep-service/")?Response.json({unexpected:"shape",another:1}):null);
 const out=await payload(w,call());
 assert.equal(out.isError,false);
 assert.equal(out.body.unavailable.sleep,"unrecognized_response");
 assert.deepEqual(Object.keys(out.body.data),["hrv","daily"]);
});
