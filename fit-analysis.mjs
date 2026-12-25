// Pure analysis over fitMessages output. Deliberately no @garmin/fitsdk import:
// messages are plain objects with Date timestamps and finite numbers.

const round1=(x)=>Math.round(x*10)/10;
const num=(x)=>typeof x==='number'&&Number.isFinite(x)?x:null;
const SLUG=/^[A-Za-z0-9_]{1,40}$/;
const slug=(x)=>typeof x==='string'&&SLUG.test(x)?x:null;
const iso=(x)=>x instanceof Date&&Number.isFinite(+x)?x.toISOString():null;

const SESSION_NUMBERS=['totalTimerTime','totalElapsedTime','totalDistance','totalAscent','totalDescent','avgHeartRate','maxHeartRate','avgPower','maxPower','normalizedPower','avgCadence','maxCadence','avgSpeed','enhancedAvgSpeed','totalCalories','trainingStressScore','intensityFactor'];

function timedRecords(msgs){
  return (msgs?.records??[]).filter(r=>r&&r.timestamp instanceof Date&&Number.isFinite(+r.timestamp)).sort((a,b)=>+a.timestamp-+b.timestamp);
}

// Moving intervals only: consecutive records with a gap of 30 s or less.
// An interval carries its ENDING record's sensor values; brk marks the first
// interval after a pause so sliding windows never span one.
function movingIntervals(recs){
  const out=[];
  let brk=false;
  for(let i=0;i+1<recs.length;i++){
    const a=recs[i],b=recs[i+1];
    const dt=(+b.timestamp-+a.timestamp)/1000;
    if(!(dt>0&&dt<=30)){brk=true;continue;}
    const d0=num(a.distance),d1=num(b.distance);
    const altA=num(a.enhancedAltitude)??num(a.altitude),altB=num(b.enhancedAltitude)??num(b.altitude);
    out.push({dt,brk,d0,d1,
      dd:d0!==null&&d1!==null&&d1>=d0?d1-d0:null,
      hr:num(b.heartRate),power:num(b.power),cadence:num(b.cadence),
      speed:num(b.enhancedSpeed)??num(b.speed),
      dAlt:altA!==null&&altB!==null?altB-altA:null});
    brk=false;
  }
  return out;
}

export function needsZoneFloors(msgs){
  const recs=msgs?.records??[];
  const hasHr=recs.some(r=>r&&num(r.heartRate)!==null);
  const hasSessionZones=(msgs?.timeInZone??[]).some(m=>m&&m.referenceMesg==='session');
  return hasHr&&!hasSessionZones;
}

export function zoneFloorsFor(zonesReply,sport){
  if(!Array.isArray(zonesReply))return null;
  const floorsOf=(e)=>{
    if(!e||typeof e!=='object')return null;
    const f=[e.zone1Floor,e.zone2Floor,e.zone3Floor,e.zone4Floor,e.zone5Floor];
    return f.every(x=>typeof x==='number'&&Number.isFinite(x))?f:null;
  };
  const want=typeof sport==='string'&&sport.length>0?sport.toLowerCase():null;
  if(want!==null){
    for(const e of zonesReply){
      if(e&&typeof e.sport==='string'&&e.sport.toLowerCase()===want){
        const f=floorsOf(e);
        if(f!==null)return {floors:f};
      }
    }
  }
  for(const e of zonesReply){
    const s=e?.sport;
    if(s===null||s===undefined||(typeof s==='string'&&s.toLowerCase()==='default')){
      const f=floorsOf(e);
      if(f!==null)return {floors:f};
    }
  }
  return null;
}

function pickSession(s){
  if(!s||typeof s!=='object')return null;
  const out={};
  for(const k of SESSION_NUMBERS){
    const v=num(s[k]);
    if(v!==null)out[k]=v;
  }
  const sport=slug(s.sport),sub=slug(s.subSport);
  if(sport!==null)out.sport=sport;
  if(sub!==null)out.subSport=sub;
  return Object.keys(out).length>0?out:null;
}

// Per-unit splits from cumulative record distance. Crossings split time,
// sensor contributions and ascent linearly by distance fraction.
function buildSplits(ivs,U){
  const rows=[];
  let k=0;
  const rowFor=(idx)=>{
    while(rows.length<=idx){
      const i=rows.length;
      rows.push({index:i+1,distanceM:0,seconds:0,hrW:0,hrT:0,powW:0,powT:0,cadW:0,cadT:0,ascentM:0,hasAlt:false});
    }
    return rows[idx];
  };
  const addPart=(row,v,dt,dist,frac)=>{
    row.distanceM+=dist;
    row.seconds+=dt;
    if(v.hr!==null){row.hrW+=dt*v.hr;row.hrT+=dt;}
    if(v.power!==null){row.powW+=dt*v.power;row.powT+=dt;}
    if(v.cadence!==null){row.cadW+=dt*v.cadence;row.cadT+=dt;}
    if(v.dAlt!==null){row.hasAlt=true;if(v.dAlt>0.5)row.ascentM+=v.dAlt*frac;}
  };
  for(const v of ivs){
    const total=v.d1-v.d0;
    if(!(total>0)){
      while(v.d0>=(k+1)*U)k++;
      addPart(rowFor(k),v,v.dt,0,1);
      continue;
    }
    let a=v.d0;
    while(a<v.d1){
      while(a>=(k+1)*U)k++;
      const segEnd=Math.min(v.d1,(k+1)*U);
      const frac=(segEnd-a)/total;
      addPart(rowFor(k),v,v.dt*frac,segEnd-a,frac);
      a=segEnd;
    }
  }
  const kept=rows.filter(row=>row.distanceM>0||row.seconds>0);
  // the last partial split is dropped when under 100 m
  if(kept.length>0&&kept[kept.length-1].distanceM<100)kept.pop();
  return kept.map(row=>{
    const item={index:row.index,distanceM:round1(row.distanceM),seconds:round1(row.seconds)};
    if(row.distanceM>0)item.paceSecPerUnit=round1(row.seconds/(row.distanceM/U));
    if(row.hrT>0)item.avgHr=round1(row.hrW/row.hrT);
    if(row.powT>0)item.avgPower=round1(row.powW/row.powT);
    if(row.cadT>0)item.avgCadence=round1(row.cadW/row.cadT);
    if(row.hasAlt)item.ascentM=round1(row.ascentM);
    return item;
  });
}

function buildZones(msgs,ivs,zoneFloors){
  const session=(msgs?.timeInZone??[]).find(m=>m&&m.referenceMesg==='session');
  if(session&&Array.isArray(session.timeInHrZone)){
    const t=session.timeInHrZone;
    const out={source:'fit_session'};
    const z0=num(t[0]);
    if(z0!==null&&z0>0)out.z0=round1(z0);
    for(let i=1;i<=5;i++){
      const v=num(t[i]);
      if(v!==null&&v>=0)out['z'+i]=round1(v);
    }
    if(Array.isArray(session.hrZoneHighBoundary))out.boundaries=session.hrZoneHighBoundary.filter(x=>typeof x==='number'&&Number.isFinite(x));
    return out;
  }
  const f=zoneFloors?.floors;
  if(!Array.isArray(f)||f.length<5)return null;
  const fl=f.slice(0,5);
  if(!fl.every(x=>typeof x==='number'&&Number.isFinite(x)))return null;
  const acc=[0,0,0,0,0,0];
  let any=false;
  for(const v of ivs){
    if(v.hr===null)continue;
    any=true;
    let z=0;
    while(z<5&&v.hr>=fl[z])z++;
    acc[z]+=v.dt;
  }
  if(!any)return null;
  const out={source:'computed'};
  if(acc[0]>0)out.z0=round1(acc[0]);
  for(let i=1;i<=5;i++)out['z'+i]=round1(acc[i]);
  out.boundaries=fl;
  return out;
}

// Max mean of a sensor over windows of W seconds of moving time. Runs break at
// pauses and at intervals missing the sensor, so no window spans either.
// The mean is piecewise linear in the window start, so maxima occur where an
// edge crosses an interval boundary: starts c[i] and c[i]-W.
function windowBest(ivs,key,W){
  let best=null;
  let run=[];
  const flush=()=>{
    const m=run.length;
    if(m>0){
      const c=new Array(m+1),S=new Array(m+1);
      c[0]=0;S[0]=0;
      for(let i=0;i<m;i++){c[i+1]=c[i]+run[i].dt;S[i+1]=S[i]+run[i].dt*run[i][key];}
      const total=c[m];
      if(total>=W){
        const cands=new Set([0,total-W]);
        for(let i=0;i<=m;i++){
          if(c[i]<=total-W)cands.add(c[i]);
          const x=c[i]-W;
          if(x>=0&&x<=total-W)cands.add(x);
        }
        const upper=(x)=>{
          let lo=0,hi=m;
          while(lo<hi){
            const mid=(lo+hi+1)>>1;
            if(c[mid]<=x)lo=mid;else hi=mid-1;
          }
          return lo;
        };
        for(const a of cands){
          const b=a+W;
          const l=upper(a);
          const r=Math.min(upper(b),m-1);
          const sum=l===r
            ?run[l][key]*(b-a)
            :run[l][key]*(c[l+1]-a)+(S[r]-S[l+1])+run[r][key]*(b-c[r]);
          const mean=sum/W;
          if(best===null||mean>best)best=mean;
        }
      }
    }
    run=[];
  };
  for(const v of ivs){
    if(v.brk||v[key]===null){
      flush();
      if(v[key]===null)continue;
    }
    run.push(v);
  }
  flush();
  return best;
}

// Minimum moving seconds to cover D metres, over distance-known intervals.
// The time-at-distance curve is piecewise linear, so minima occur at points
// and at points shifted by D.
function timeForDistance(ivs,D){
  if(ivs.length===0)return null;
  const P=[];
  let T=0;
  for(const v of ivs){
    P.push({d:v.d0,t:T});
    T+=v.dt;
    P.push({d:v.d1,t:T});
  }
  const first=P[0].d,last=P[P.length-1].d;
  if(last-first<D)return null;
  const timeAt=(d)=>{
    if(d<=first)return P[0].t;
    if(d>=last)return P[P.length-1].t;
    let lo=0,hi=P.length-1;
    while(lo<hi){
      const mid=(lo+hi+1)>>1;
      if(P[mid].d<=d)lo=mid;else hi=mid-1;
    }
    const a=P[lo],b=P[lo+1];
    if(!(b.d>a.d))return a.t;
    return a.t+(d-a.d)/(b.d-a.d)*(b.t-a.t);
  };
  let best=null;
  const consider=(x)=>{
    if(x<first||x+D>last)return;
    const cand=timeAt(x+D)-timeAt(x);
    if(best===null||cand<best)best=cand;
  };
  for(const p of P){
    consider(p.d);
    consider(p.d-D);
  }
  return best;
}

function buildBests(ivs,distIvs){
  const out={};
  for(const W of [5,60,300,1200]){
    const b=windowBest(ivs,'power',W);
    if(b!==null)out['power'+W+'s']=round1(b);
  }
  const h=windowBest(ivs,'hr',1200);
  if(h!==null)out.hr1200s=round1(h);
  const t1=timeForDistance(distIvs,1000);
  if(t1!==null)out.time1km=round1(t1);
  const t5=timeForDistance(distIvs,5000);
  if(t5!==null)out.time5km=round1(t5);
  return out;
}

function buildDrift(ivs){
  const withPower=ivs.filter(v=>v.hr!==null&&v.power!==null);
  const withSpeed=ivs.filter(v=>v.hr!==null&&v.speed!==null);
  let arr,key;
  if(withPower.length>0){arr=withPower;key='power';}
  else if(withSpeed.length>0){arr=withSpeed;key='speed';}
  else return null;
  let T=0;
  for(const v of arr)T+=v.dt;
  if(T<1200)return null;
  const half=T/2;
  const h1=[],h2=[];
  let acc=0;
  for(const v of arr){
    if(acc+v.dt<=half){h1.push(v);acc+=v.dt;}
    else if(acc<half){
      const f=(half-acc)/v.dt;
      h1.push({...v,dt:v.dt*f});
      h2.push({...v,dt:v.dt*(1-f)});
      acc+=v.dt;
    }else h2.push(v);
  }
  const mean=(list,k)=>{
    let w=0,t=0;
    for(const v of list){w+=v.dt*v[k];t+=v.dt;}
    return t>0?w/t:null;
  };
  const hr1=mean(h1,'hr'),hr2=mean(h2,'hr'),v1=mean(h1,key),v2=mean(h2,key);
  if(hr1===null||hr2===null||v1===null||v2===null||hr1<=0||hr2<=0)return null;
  const ratio1=v1/hr1,ratio2=v2/hr2;
  if(!(ratio1>0)||!Number.isFinite(ratio1)||!Number.isFinite(ratio2))return null;
  return {decouplingPct:round1((ratio1-ratio2)/ratio1*100)};
}

function buildCadence(ivs){
  let w=0,t=0;
  for(const v of ivs){
    if(v.cadence!==null&&v.cadence!==0){w+=v.dt*v.cadence;t+=v.dt;}
  }
  return t>0?round1(w/t):null;
}

export function analyzeRun(msgs,{unit='km',zoneFloors=null}={}){
  const U=unit==='mi'?1609.344:1000;
  const recs=timedRecords(msgs);
  const ivs=movingIntervals(recs);
  const distIvs=ivs.filter(v=>v.dd!==null);
  const out={};
  const session=pickSession(msgs?.sessions?.[0]);
  if(session!==null)out.session=session;
  out.splits=buildSplits(distIvs,U);
  const zones=buildZones(msgs,ivs,zoneFloors);
  if(zones!==null)out.zones=zones;
  out.bests=buildBests(ivs,distIvs);
  const drift=buildDrift(ivs);
  if(drift!==null)out.drift=drift;
  const cadenceAvg=buildCadence(ivs);
  if(cadenceAvg!==null)out.cadenceAvg=cadenceAvg;
  const hasTime=recs.length>0;
  out.state=hasTime?'complete':'no_data';
  return out;
}

export function strengthSets(msgs){
  const raw=msgs?.sets??[];
  const sets=raw.map((s,i)=>{
    const out={index:Number.isSafeInteger(s?.messageIndex)?s.messageIndex:i};
    const st=slug(s?.setType);
    if(st!==null)out.setType=st;
    let cat=s?.category;
    if(Array.isArray(cat))cat=cat[0];
    const c=slug(cat);
    if(c!==null)out.category=c;
    const reps=num(s?.repetitions);
    if(reps!==null)out.reps=reps;
    const w=num(s?.weight);
    if(w!==null)out.weightKg=w;
    const d=num(s?.duration);
    if(d!==null)out.durationSeconds=d;
    const start=iso(s?.startTime);
    if(start!==null)out.start=start;
    return out;
  });
  const byCat=new Map();
  for(const s of raw){
    if(slug(s?.setType)!=='active')continue;
    let cat=s?.category;
    if(Array.isArray(cat))cat=cat[0];
    const c=slug(cat);
    if(c===null)continue;
    let e=byCat.get(c);
    if(!e){e={category:c,sets:0,reps:0,hasReps:false,vol:0,hasVol:false,maxW:null};byCat.set(c,e);}
    e.sets++;
    const reps=num(s.repetitions),w=num(s.weight);
    if(reps!==null){e.reps+=reps;e.hasReps=true;}
    if(reps!==null&&w!==null){e.vol+=reps*w;e.hasVol=true;}
    if(w!==null&&(e.maxW===null||w>e.maxW))e.maxW=w;
  }
  const byCategory=[];
  for(const e of byCat.values()){
    const item={category:e.category,sets:e.sets};
    if(e.hasReps)item.reps=e.reps;
    if(e.hasVol)item.volumeKg=round1(e.vol);
    if(e.maxW!==null)item.maxWeightKg=e.maxW;
    byCategory.push(item);
  }
  return {sets,byCategory,state:raw.length>0?'complete':'no_data'};
}
