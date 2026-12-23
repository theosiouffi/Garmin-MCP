import test from 'node:test';
import assert from 'node:assert/strict';
import {createWorker} from './worker.mjs';

const env={GARMIN_API_KEY:'synthetic.key',MCP_ACCESS_TOKEN:'T'.repeat(43)};
const encode=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
const accessToken=encode({alg:'none',typ:'JWT'})+'.'+encode({exp:Math.floor(Date.now()/1000)+86400})+'.signature';
function fixture(handler){
  const traffic=[];
  const w=createWorker(async req=>{
    const url=new URL(req.url);
    traffic.push({url,method:req.method,authorization:req.headers.get('authorization')});
    return req.method==='POST'?new Response(accessToken):handler(url,req);
  });
  return {w,traffic};
}
async function call(w,name,args={},e=env){
  const request=new Request('https://mcp.invalid/mcp',{method:'POST',headers:{Authorization:'Bearer '+e.MCP_ACCESS_TOKEN,'content-type':'application/json'},body:JSON.stringify({id:1,jsonrpc:'2.0',method:'tools/call',params:{name,arguments:args}})});
  const message=await (await w.fetch(request,e)).json();
  return {message,payload:message.result?JSON.parse(message.result.content[0].text):null,error:message.result?.isError??true};
}
async function list(w){
  const request=new Request('https://mcp.invalid/mcp',{method:'POST',headers:{Authorization:'Bearer '+env.MCP_ACCESS_TOKEN,'content-type':'application/json'},body:JSON.stringify({id:1,jsonrpc:'2.0',method:'tools/list'})});
  return (await (await w.fetch(request,env)).json()).result.tools;
}
const cases=[
  {
    name:'garmin_profile_settings',args:{},path:'/userprofile-service/userprofile/settings',
    response:{displayName:'Synthetic User',preferredLocale:'en-US',futureField:{preserved:true}}
  },
  {
    name:'garmin_activity_search',args:{startDate:'2026-12-01',endDate:'2026-12-06',start:5,limit:2,activityType:'running',excludedActivitySubType:['CYCLING']},
    path:'/activitylist-service/activities/search/activities',
    response:[
      {activityId:101,activityName:'Synthetic run',userProfileId:42,locationName:'Synthetic location',notes:'Synthetic note',summaryDTO:{startLatitude:45,startLongitude:8,distance:0}},
      {activityId:102,activityName:'Second run',summaryDTO:{distance:2000}}
    ]
  },
  {
    name:'garmin_sleep_range',args:{startDate:'2026-12-01',endDate:'2026-12-06'},
    path:'/sleep-service/sleep/dailySleepSummariesByDate',
    response:[{id:99,userProfilePK:42,calendarDate:'2026-12-06',sleepTimeSeconds:0,userNote:'Synthetic sleep note'}]
  },
  {
    name:'garmin_hrv_range',args:{fromDate:'2026-12-01',toDate:'2026-12-06'},
    path:'/hrv-service/hrv/daily/2026-12-01/2026-12-06',
    response:{userProfilePk:42,hrvSummaries:[{calendarDate:'2026-12-06',lastNightAvg:0}],futureField:'preserved'}
  }
];
for(const item of cases){
  test(item.name+' uses its official route and preserves complete Garmin JSON',async()=>{
    const {w,traffic}=fixture(()=>Response.json(item.response));
    const out=await call(w,item.name,item.args);
    assert.equal(out.error,false,JSON.stringify(out));
    assert.equal(out.payload.dataset,item.name.slice(7));
    assert.equal(out.payload.projection,'full_garmin_json');
    assert.deepEqual(out.payload.data,item.response);
    assert.equal(traffic.length,2);
    assert.equal(traffic[1].method,'GET');
    assert.equal(traffic[1].url.origin,'https://personal.connectapi.garmin.com');
    assert.equal(traffic[1].url.pathname,item.path);
    assert.equal(traffic[1].authorization,'Bearer '+accessToken);
    if(item.name==='garmin_activity_search'){
      assert.equal(traffic[1].url.searchParams.get('start'),'5');
      assert.equal(traffic[1].url.searchParams.get('limit'),'2');
      assert.equal(traffic[1].url.searchParams.get('activityType'),'running');
      assert.deepEqual(traffic[1].url.searchParams.getAll('excludedActivitySubType'),['CYCLING']);
      assert.deepEqual(out.payload.garminPage,{start:5,limit:2,returned:2,mayHaveMore:true,nextStart:7});
    }
    if(item.name==='garmin_sleep_range'){
      assert.equal(traffic[1].url.searchParams.get('startDate'),'2026-12-01');
      assert.equal(traffic[1].url.searchParams.get('endDate'),'2026-12-06');
    }
  });
}
test('tool schemas expose only static per-route arguments',async()=>{
  const {w,traffic}=fixture(()=>Response.json({}));
  const tools=await list(w);
  assert.deepEqual(tools.map(x=>x.name),['garmin_profile_settings','garmin_activity_search','garmin_sleep_range','garmin_hrv_range']);
  const byName=Object.fromEntries(tools.map(x=>[x.name,x]));
  assert.deepEqual(byName.garmin_profile_settings.inputSchema.required,[]);
  assert.deepEqual(byName.garmin_activity_search.inputSchema.required,[]);
  assert.deepEqual(byName.garmin_sleep_range.inputSchema.required,['startDate','endDate']);
  assert.deepEqual(byName.garmin_hrv_range.inputSchema.required,['fromDate','toDate']);
  assert.equal(byName.garmin_activity_search.inputSchema.properties.limit.maximum,99);
  assert.equal(byName.garmin_activity_search.inputSchema.properties.limit.default,20);
  assert.equal(traffic.length,0);
});
test('empty Garmin responses are no_data while zero values remain data',async()=>{
  for(const response of [new Response(null,{status:204}),Response.json(null),Response.json([]),Response.json({})]){
    const {w}=fixture(()=>response);
    const out=await call(w,'garmin_profile_settings');
    assert.equal(out.error,false);
    assert.equal(out.payload.state,'no_data');
    assert.equal(Object.hasOwn(out.payload,'data'),false);
  }
  const {w}=fixture(()=>Response.json([{calendarDate:'2026-12-06',sleepTimeSeconds:0,awakeCount:0}]));
  const out=await call(w,'garmin_sleep_range',{startDate:'2026-12-06',endDate:'2026-12-06'});
  assert.equal(out.error,false);
  assert.equal(out.payload.data[0].sleepTimeSeconds,0);
  assert.equal(out.payload.data[0].awakeCount,0);
  assert.equal(out.payload.state,undefined);
});
test('invalid tools and arguments are rejected before network access',async()=>{
  const {w,traffic}=fixture(()=>Response.json({}));
  const invalid=[
    ['garmin_personal_data',{dataset:'sleep_range'}],
    ['garmin_swim_details',{activityId:1}],
    ['garmin_profile_settings',{unexpected:true}],
    ['garmin_activity_search',{limit:1000}],
    ['garmin_activity_search',{startDate:'2026-02-29'}],
    ['garmin_activity_search',{startDate:'2026-01-02',endDate:'2026-01-01'}],
    ['garmin_sleep_range',{startDate:'2026-12-01'}],
    ['garmin_sleep_range',{startDate:'2026-11-01',endDate:'2026-12-06'}],
    ['garmin_hrv_range',{fromDate:'2026-11-01',toDate:'2026-12-06'}],
    ['garmin_hrv_range',{fromDate:'2026-12-01',toDate:'2026-12-06',section:'hrvSummaries'}]
  ];
  for(const [name,args] of invalid)assert.equal((await call(w,name,args)).error,true,name);
  assert.equal(traffic.length,0);
});
test('sleep and HRV ranges include both boundary days and reject the next day',async()=>{
  const accepted=[
    ['garmin_sleep_range',{startDate:'2026-11-01',endDate:'2026-12-01'},[{calendarDate:'2026-12-01'}]],
    ['garmin_hrv_range',{fromDate:'2026-11-01',toDate:'2026-11-28'},{hrvSummaries:[{calendarDate:'2026-11-28'}]}]
  ];
  for(const [name,args,response] of accepted){
    const {w,traffic}=fixture(()=>Response.json(response));
    assert.equal((await call(w,name,args)).error,false,name);
    assert.equal(traffic.length,2);
  }
  const rejected=[
    ['garmin_sleep_range',{startDate:'2026-11-01',endDate:'2026-12-02'}],
    ['garmin_hrv_range',{fromDate:'2026-11-01',toDate:'2026-11-29'}]
  ];
  for(const [name,args] of rejected){
    const {w,traffic}=fixture(()=>Response.json({}));
    const out=await call(w,name,args);
    assert.equal(out.error,true,name);
    assert.equal(out.payload.error,'invalid_date_range');
    assert.equal(traffic.length,0);
  }
});
test('activity search accepts either optional date boundary and reports a short page',async()=>{
  for(const args of [{startDate:'2026-12-01'},{endDate:'2026-12-06'}]){
    const {w,traffic}=fixture(()=>Response.json([{activityId:1}]));
    const out=await call(w,'garmin_activity_search',args);
    assert.equal(out.error,false,JSON.stringify(out));
    assert.equal(traffic.length,2);
    assert.equal(traffic[1].url.searchParams.has('startDate'),Object.hasOwn(args,'startDate'));
    assert.equal(traffic[1].url.searchParams.has('endDate'),Object.hasOwn(args,'endDate'));
    assert.deepEqual(out.payload.garminPage,{start:0,limit:20,returned:1,mayHaveMore:false,nextStart:null});
  }
});
test('malformed JSON and an invalid activity envelope are explicit data errors',async()=>{
  const malformed=fixture(()=>new Response('<not-json>'));
  assert.equal((await call(malformed.w,'garmin_profile_settings')).payload.error,'data_format');
  const wrongShape=fixture(()=>Response.json({activities:[]}));
  assert.equal((await call(wrongShape.w,'garmin_activity_search')).payload.error,'data_format');
});
test('oversized responses fail explicitly instead of returning a partial document',async()=>{
  const {w,traffic}=fixture(()=>Response.json({displayName:'X'.repeat(60001)}));
  const out=await call(w,'garmin_profile_settings');
  assert.equal(out.error,true);
  assert.equal(out.payload.error,'response_too_large');
  assert.equal(Object.hasOwn(out.payload,'data'),false);
  assert.equal(traffic.length,2);
});
