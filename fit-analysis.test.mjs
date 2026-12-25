import test from 'node:test';
import assert from 'node:assert/strict';
import {Encoder,Profile} from '@garmin/fitsdk';
import {zipSync} from 'fflate';
import {fitMessages} from './fit.mjs';
import {FIT_FREE_LIMIT} from './personal.mjs';
import {needsZoneFloors,zoneFloorsFor,analyzeRun,strengthSets} from './fit-analysis.mjs';

const M=Profile.MesgNum;
const T0=new Date('2026-01-03T08:00:00Z');
const at=(s)=>new Date(+T0+s*1000);

// Every FIT meant to decode must stay within the Free-plan cap.
function build(fn){
  const enc=new Encoder();
  enc.onMesg(M.FILE_ID,{type:'activity',manufacturer:'development',product:1,timeCreated:T0});
  fn(enc);
  const bytes=enc.close();
  assert.ok(bytes.length<=FIT_FREE_LIMIT,'FIT over 40 KB: '+bytes.length);
  return bytes;
}
const msgsOf=(bytes)=>fitMessages(bytes,FIT_FREE_LIMIT);
function throwsMessage(fn,msg){
  let thrown=null;
  try{fn();}catch(e){thrown=e;}
  assert.ok(thrown!==null,'expected throw: '+msg);
  assert.equal(thrown.message,msg);
}

test('fitMessages rejects oversized FIT before decoding',()=>{
  throwsMessage(()=>fitMessages(new Uint8Array(41000),FIT_FREE_LIMIT),'fit_too_large');
  // exactly at the cap the size check passes and format validation runs
  throwsMessage(()=>fitMessages(new Uint8Array(FIT_FREE_LIMIT),FIT_FREE_LIMIT),'fit_format');
  const zipped=zipSync({'a.fit':new Uint8Array(50*1024)});
  throwsMessage(()=>fitMessages(zipped,FIT_FREE_LIMIT),'fit_too_large');
});

test('fitMessages decodes a small run',()=>{
  const bytes=build(enc=>{
    enc.onMesg(M.SESSION,{sport:'running',subSport:'generic',startTime:T0,totalTimerTime:10,totalElapsedTime:10,totalDistance:40});
    enc.onMesg(M.RECORD,{timestamp:T0,distance:0,heartRate:140});
    enc.onMesg(M.RECORD,{timestamp:at(5),distance:20,heartRate:150});
    enc.onMesg(M.RECORD,{timestamp:at(10),distance:40,heartRate:160});
  });
  const m=msgsOf(bytes);
  assert.equal(m.records.length,3);
  assert.equal(m.sessions.length,1);
  assert.equal(m.sessions[0].sport,'running');
  assert.equal(m.records[1].heartRate,150);
  assert.deepEqual(m.sets,[]);
  assert.deepEqual(m.timeInZone,[]);
  assert.deepEqual(m.laps,[]);
  assert.deepEqual(m.events,[]);
});

test('fit view splits and pause exclusion',()=>{
  // 2100 m at a constant 4 m/s (20 m every 5 s) with a 60 s pause at 1500 m.
  const bytes=build(enc=>{
    for(let i=0;i<=75;i++)enc.onMesg(M.RECORD,{timestamp:at(5*i),distance:20*i,enhancedAltitude:i});
    enc.onMesg(M.RECORD,{timestamp:at(435),distance:1500,enhancedAltitude:75});
    for(let j=1;j<=30;j++)enc.onMesg(M.RECORD,{timestamp:at(440+5*(j-1)),distance:1500+20*j,enhancedAltitude:75+j});
  });
  const out=analyzeRun(msgsOf(bytes));
  assert.equal(out.state,'complete');
  assert.equal(out.session,undefined);
  assert.deepEqual(out.splits.map(s=>[s.index,s.distanceM,s.seconds,s.paceSecPerUnit]),
    [[1,1000,250,250],[2,1000,250,250],[3,100,25,250]]);
  assert.deepEqual(out.splits.map(s=>s.ascentM),[50,50,5]);
  assert.ok(out.splits.every(s=>!('avgHr' in s)&&!('avgPower' in s)&&!('avgCadence' in s)));
  assert.equal(out.bests.time1km,250);
  assert.equal(out.bests.time5km,undefined);
  assert.equal(out.zones,undefined);
  assert.equal(out.drift,undefined);
  assert.equal(out.cadenceAvg,undefined);
  const mi=analyzeRun(msgsOf(bytes),{unit:'mi'});
  assert.deepEqual(mi.splits.map(s=>[s.index,s.distanceM,s.seconds,s.paceSecPerUnit]),
    [[1,1609.3,402.3,402.3],[2,490.7,122.7,402.3]]);
  assert.deepEqual(mi.splits.map(s=>s.ascentM),[80.5,24.5]);
});

test('fit view best efforts and drift',()=>{
  // (a) power ramp: 20 min, power 101..340 W over the moving intervals, 5 m/s.
  const ramp=build(enc=>{
    enc.onMesg(M.SESSION,{sport:'running',subSport:'generic',startTime:T0,totalTimerTime:1200,totalElapsedTime:1200,totalDistance:6000,totalAscent:50,totalDescent:20,totalCalories:800,avgPower:220,maxPower:340,normalizedPower:230,avgCadence:80,maxCadence:95,avgSpeed:5,enhancedAvgSpeed:5,trainingStressScore:75,intensityFactor:0.85});
    for(let k=0;k<=240;k++)enc.onMesg(M.RECORD,{timestamp:at(5*k),distance:25*k,power:100+k});
  });
  const a=analyzeRun(msgsOf(ramp));
  assert.equal(a.bests.power5s,340);
  assert.equal(a.bests.power60s,334.5);
  assert.equal(a.bests.power300s,310.5);
  assert.equal(a.bests.power1200s,220.5);
  assert.equal(a.bests.hr1200s,undefined);
  assert.equal(a.bests.time1km,200);
  assert.equal(a.bests.time5km,1000);
  assert.equal(a.drift,undefined);
  assert.equal(a.cadenceAvg,undefined);
  assert.equal(a.session.sport,'running');
  assert.equal(a.session.totalDistance,6000);
  assert.equal(a.session.trainingStressScore,75);
  assert.ok(!('maxHeartRate' in a.session));

  // (b) constant HR 150, 4 m/s first half then 5 m/s: 22 min moving.
  const driftFit=build(enc=>{
    for(let k=0;k<=264;k++){
      const speed=k<=132?4:5;
      const dist=k<=132?20*k:2640+25*(k-132);
      const cad=k>=50&&k<=54?0:80;
      enc.onMesg(M.RECORD,{timestamp:at(5*k),distance:dist,heartRate:150,enhancedSpeed:speed,cadence:cad});
    }
  });
  const b=analyzeRun(msgsOf(driftFit));
  assert.equal(b.drift.decouplingPct,-25);
  assert.equal(b.bests.hr1200s,150);
  assert.equal(b.bests.time1km,200);
  assert.equal(b.bests.time5km,1085);
  assert.equal(b.bests.power60s,undefined);
  assert.equal(b.cadenceAvg,80);

  // (c) 15 min at constant power/HR: too short for drift and 20 min bests.
  const short=build(enc=>{
    for(let k=0;k<=180;k++)enc.onMesg(M.RECORD,{timestamp:at(5*k),distance:20*k,power:200,heartRate:140});
  });
  const c=analyzeRun(msgsOf(short));
  assert.equal(c.drift,undefined);
  assert.equal(c.bests.power1200s,undefined);
  assert.equal(c.bests.hr1200s,undefined);
  assert.equal(c.bests.power300s,200);
  assert.equal(c.bests.power60s,200);
  assert.equal(c.bests.power5s,200);
  assert.equal(c.bests.time1km,250);
  assert.equal(c.bests.time5km,undefined);
  assert.equal(c.zones,undefined);
  assert.equal(c.cadenceAvg,undefined);
});

test('fit view zones prefer session timeInZone',()=>{
  const withZones=build(enc=>{
    enc.onMesg(M.SESSION,{sport:'running',startTime:T0,totalTimerTime:60,totalDistance:240});
    for(let k=0;k<=12;k++)enc.onMesg(M.RECORD,{timestamp:at(5*k),distance:20*k,heartRate:150});
    enc.onMesg(M.TIME_IN_ZONE,{timestamp:at(60),referenceMesg:'session',referenceIndex:0,timeInHrZone:[10,20,30,40,50,60],hrZoneHighBoundary:[120,140,160,180,200]});
  });
  const m=msgsOf(withZones);
  assert.equal(needsZoneFloors(m),false);
  // session zones win even when floors are supplied
  const out=analyzeRun(m,{zoneFloors:{floors:[100,120,140,160,180]}});
  assert.deepEqual(out.zones,{source:'fit_session',z0:10,z1:20,z2:30,z3:40,z4:50,z5:60,boundaries:[120,140,160,180,200]});

  // no session zones: floors come from the heart_rate_zones reply; the 60 s pause is excluded.
  const noZones=build(enc=>{
    enc.onMesg(M.SESSION,{sport:'running',startTime:T0,totalTimerTime:180,totalDistance:480});
    for(let k=0;k<=12;k++)enc.onMesg(M.RECORD,{timestamp:at(5*k),distance:20*k,heartRate:150});
    enc.onMesg(M.RECORD,{timestamp:at(120),distance:240,heartRate:190});
    for(let k=1;k<=12;k++)enc.onMesg(M.RECORD,{timestamp:at(120+5*k),distance:240+20*k,heartRate:190});
  });
  const m2=msgsOf(noZones);
  assert.equal(needsZoneFloors(m2),true);
  assert.equal(needsZoneFloors({records:[{heartRate:150}],timeInZone:[{referenceMesg:'lap'}]}),true);
  const reply=[{sport:'RUNNING',zone1Floor:100,zone2Floor:120,zone3Floor:140,zone4Floor:160,zone5Floor:180}];
  const zf=zoneFloorsFor(reply,'running');
  assert.deepEqual(zf,{floors:[100,120,140,160,180]});
  const out2=analyzeRun(m2,{zoneFloors:zf});
  assert.deepEqual(out2.zones,{source:'computed',z1:0,z2:0,z3:60,z4:0,z5:60,boundaries:[100,120,140,160,180]});
  assert.equal(analyzeRun(m2).zones,undefined);
});

test('fit view missing sensors are absent',()=>{
  const bytes=build(enc=>{
    enc.onMesg(M.SESSION,{sport:'running',startTime:T0,totalTimerTime:1500,totalDistance:6000});
    for(let k=0;k<=300;k++)enc.onMesg(M.RECORD,{timestamp:at(5*k),distance:20*k});
  });
  const m=msgsOf(bytes);
  assert.equal(needsZoneFloors(m),false);
  const out=analyzeRun(m,{zoneFloors:{floors:[100,120,140,160,180]}});
  assert.equal(out.zones,undefined);
  assert.equal(out.drift,undefined);
  assert.equal(out.cadenceAvg,undefined);
  assert.deepEqual(Object.keys(out.bests).sort(),['time1km','time5km']);
  assert.ok(out.splits.length>0);
  for(const s of out.splits)assert.ok(!('avgHr' in s)&&!('avgPower' in s)&&!('avgCadence' in s));
  assert.ok(!('avgHeartRate' in out.session));
});

test('fit view never emits positions',()=>{
  const bytes=build(enc=>{
    enc.onMesg(M.SESSION,{sport:'running',startTime:T0,totalTimerTime:60,totalDistance:240,startPositionLat:612345678,startPositionLong:-298765432});
    for(let k=0;k<=12;k++)enc.onMesg(M.RECORD,{timestamp:at(5*k),distance:20*k,heartRate:150,positionLat:612345678+k,positionLong:-298765432-k});
  });
  const out=analyzeRun(msgsOf(bytes),{zoneFloors:{floors:[100,120,140,160,180]}});
  const json=JSON.stringify(out);
  assert.ok(!json.includes('position'));
  assert.ok(!json.includes('6123456'));
  assert.ok(!json.includes('2987654'));
  assert.ok(!json.includes('Lat'));
  assert.ok(!json.includes('Long'));
});

test('fit view too large',()=>{
  const zipped=zipSync({'activity.fit':new Uint8Array(50*1024)});
  throwsMessage(()=>fitMessages(zipped,FIT_FREE_LIMIT),'fit_too_large');
});

test('strength view per set and per category',()=>{
  const bytes=build(enc=>{
    enc.onMesg(M.SET,{timestamp:T0,startTime:T0,messageIndex:10,setType:'active',category:['benchPress'],repetitions:10,weight:60,duration:30});
    enc.onMesg(M.SET,{timestamp:at(60),startTime:at(60),messageIndex:11,setType:'active',category:['benchPress'],repetitions:8,weight:60,duration:30});
    enc.onMesg(M.SET,{timestamp:at(120),startTime:at(120),setType:'active',category:['squat'],repetitions:5,duration:45});
    enc.onMesg(M.SET,{timestamp:at(180),startTime:at(180),messageIndex:13,setType:'rest',duration:60});
  });
  const out=strengthSets(msgsOf(bytes));
  assert.equal(out.state,'complete');
  assert.equal(out.sets.length,4);
  assert.deepEqual(out.sets[0],{index:10,setType:'active',category:'benchPress',reps:10,weightKg:60,durationSeconds:30,start:T0.toISOString()});
  assert.deepEqual(out.sets[1],{index:11,setType:'active',category:'benchPress',reps:8,weightKg:60,durationSeconds:30,start:at(60).toISOString()});
  // no messageIndex: index falls back to the array position; no weight: no weightKg
  assert.deepEqual(out.sets[2],{index:2,setType:'active',category:'squat',reps:5,durationSeconds:45,start:at(120).toISOString()});
  assert.deepEqual(out.sets[3],{index:13,setType:'rest',durationSeconds:60,start:at(180).toISOString()});
  assert.deepEqual(out.byCategory,[
    {category:'benchPress',sets:2,reps:18,volumeKg:1080,maxWeightKg:60},
    {category:'squat',sets:1,reps:5}
  ]);
});

test('strength view no sets is no_data',()=>{
  const bytes=build(enc=>{
    enc.onMesg(M.RECORD,{timestamp:T0,distance:0});
  });
  assert.deepEqual(strengthSets(msgsOf(bytes)),{sets:[],byCategory:[],state:'no_data'});
});

test('zoneFloorsFor matches sport and falls back to DEFAULT',()=>{
  const reply=[
    {sport:'CYCLING',zone1Floor:90,zone2Floor:110,zone3Floor:130,zone4Floor:150,zone5Floor:170},
    {sport:'DEFAULT',zone1Floor:100,zone2Floor:120,zone3Floor:140,zone4Floor:160,zone5Floor:180},
    {sport:'RUNNING',zone1Floor:110,zone2Floor:130,zone3Floor:150,zone4Floor:170,zone5Floor:190}
  ];
  assert.deepEqual(zoneFloorsFor(reply,'running'),{floors:[110,130,150,170,190]});
  assert.deepEqual(zoneFloorsFor(reply,'RUNNING'),{floors:[110,130,150,170,190]});
  assert.deepEqual(zoneFloorsFor(reply,'cycling'),{floors:[90,110,130,150,170]});
  assert.deepEqual(zoneFloorsFor(reply,'swimming'),{floors:[100,120,140,160,180]});
  assert.deepEqual(zoneFloorsFor(reply,undefined),{floors:[100,120,140,160,180]});
  assert.equal(zoneFloorsFor([{sport:'RUNNING',zone1Floor:100}],'running'),null);
  assert.equal(zoneFloorsFor(null,'running'),null);
  assert.equal(zoneFloorsFor([],'running'),null);
  assert.equal(zoneFloorsFor('nope','running'),null);
});

test('analyzeRun no distance or time is no_data',()=>{
  const outEmpty=analyzeRun(msgsOf(build(()=>{})));
  assert.equal(outEmpty.state,'no_data');
  assert.deepEqual(outEmpty.splits,[]);
  assert.deepEqual(outEmpty.bests,{});

  // HR and time but no distance (indoor session): complete, with empty splits
  const hrOnly=msgsOf(build(enc=>{
    for(let k=0;k<=12;k++)enc.onMesg(M.RECORD,{timestamp:at(5*k),heartRate:150});
  }));
  const outHr=analyzeRun(hrOnly,{zoneFloors:{floors:[100,120,140,160,180]}});
  assert.equal(outHr.state,'complete');
  assert.deepEqual(outHr.splits,[]);
  assert.equal(outHr.zones.source,'computed');
});
