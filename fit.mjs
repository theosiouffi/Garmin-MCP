import {Decoder,Stream} from '@garmin/fitsdk';
import {unzipSync} from 'fflate';
import {FIT_LIMIT,fitViews} from './personal.mjs';

const metric=(x)=>typeof x==='number'&&Number.isFinite(x)&&x>=0?x:null;
const validDate=(x)=>x instanceof Date&&Number.isFinite(+x)?x.toISOString():null;
const positive=(x)=>metric(x)>0?x:null;
const sum=(values)=>values.reduce((a,b)=>a+b,0);
const pace=(seconds,metres)=>metres>0&&seconds>0?Math.round(seconds*10000/metres)/100:null;
function isFit(b){return b.length>=14&&b[8]===46&&b[9]===70&&b[10]===73&&b[11]===84;}
function unwrap(bytes,maxFit=FIT_LIMIT,sizeError=null){
  if(!(bytes instanceof Uint8Array)||bytes.length>maxFit)throw Error(sizeError??'fit_size_limit');
  if(isFit(bytes))return bytes;
  if(bytes[0]!==80||bytes[1]!==75||bytes[2]!==3||bytes[3]!==4)throw Error('fit_format');
  let chosen=0,files;
  const over=()=>Error(sizeError??'fit_archive_limits');
  try {
    files=unzipSync(bytes,{filter:({name,originalSize,size})=>{
      if(!/\.fit$/i.test(name)||name.startsWith('__MACOSX/'))return false;
      if(originalSize>maxFit||size>maxFit)throw over();
      if(++chosen>1||originalSize<14)throw Error('fit_archive_limits');
      return true;
    }});
  } catch(e){
    if(e.message==='fit_archive_limits'||(sizeError!==null&&e.message===sizeError))throw e;
    throw Error('fit_archive_invalid');
  }
  const out=Object.values(files)[0];
  if(!out||!isFit(out))throw Error('fit_missing_in_archive');
  if(out.length>maxFit)throw Error(sizeError??'fit_missing_in_archive');
  return out;
}
export function fitMessages(bytes,maxFitBytes){
  if(!(bytes instanceof Uint8Array)||bytes.length>maxFitBytes)throw Error('fit_too_large');
  const file=unwrap(bytes,maxFitBytes,'fit_too_large');
  const decoder=new Decoder(Stream.fromArrayBuffer(file.buffer.slice(file.byteOffset,file.byteOffset+file.byteLength)));
  if(!decoder.isFIT()||!decoder.checkIntegrity())throw Error('fit_integrity');
  const {messages:m,errors}=decoder.read({decodeMemoGlobs:false,mergeHeartRates:true,includeUnknownData:false});
  if(errors.length)throw Error('fit_decode_failed');
  return {sessions:m.sessionMesgs??[],laps:m.lapMesgs??[],records:m.recordMesgs??[],sets:m.setMesgs??[],timeInZone:m.timeInZoneMesgs??[],events:m.eventMesgs??[]};
}

const safeEnum=/^[A-Za-z0-9_.-]{1,60}$/;
const protectedKey=/position|latitude|longitude|gps|serial|name|uuid|user|creator|memo|description|message|fileId|deviceInfo|timestampCorrelation|manufacturerId/i;
const dateFields=/time|date/i;
function safeRows(rows){
  if(!Array.isArray(rows))return [];
  return rows.map(r=>{
    const out=Object.create(null);
    for(const [k,v] of Object.entries(r)){
      if(protectedKey.test(k)||!/^\w{1,80}$/.test(k))continue;
      if(Number.isFinite(v)||typeof v==='boolean'||typeof v==='string'&&safeEnum.test(v))out[k]=v;
      else if(v instanceof Date&&dateFields.test(k)&&validDate(v))out[k]=validDate(v);
      else if(Array.isArray(v)&&v.length<=200&&v.every(Number.isFinite))out[k]=v;
    }
    return out;
  });
}
function sessionLengths(session,lengths,onlySession){
  const first=session.firstLengthIndex,count=session.numLengths;
  if(Number.isSafeInteger(first)&&Number.isSafeInteger(count)&&count>=0)return lengths.slice(first,first+count);
  if(onlySession)return lengths;
  const start=+session.startTime;
  const t=metric(session.totalElapsedTime);
  if(!Number.isFinite(start)||t===null)return [];
  return lengths.filter(l=>+l.startTime>=start&&+l.startTime<start+t*1000);
}
export function summarizeSwim(sessions,lengths,events=[]){
  const pools=sessions.filter(s=>s.sport==='swimming'&&s.subSport==='lapSwimming'||s.sport==='swimming'&&positive(s.poolLength));
  if(!pools.length)return {state:'not_pool_swim'};
  const bySession=pools.map(s=>{
    const rows=sessionLengths(s,lengths,sessions.length===1), poolMetres=positive(s.poolLength);
    const active=[],rest=[],unknown=[];
    rows.forEach((v,i)=>{
      const seconds=positive(v.totalTimerTime)??positive(v.totalElapsedTime);
      const n=metric(v.totalStrokes);
      const item={index:Number.isSafeInteger(v.messageIndex)?v.messageIndex:i,start:validDate(v.startTime),seconds};
      if(v.lengthType==='active'){
        active.push({...item,distanceM:poolMetres,stroke:typeof v.swimStroke==='string'&&safeEnum.test(v.swimStroke)?v.swimStroke:null,strokeCount:n,
          strokeRatePerMin:metric(v.avgSwimmingCadence),paceSecPer100M:pace(seconds,poolMetres),swolf:seconds!==null&&n!==null&&v.swimStroke!=='drill'?Math.round(seconds+n):null});
      }else if(v.lengthType==='idle')rest.push(item);else unknown.push(item);
    });
    const good=active.filter(r=>r.seconds!==null&&r.distanceM!==null);
    const expected=metric(s.numActiveLengths);
    const knownRest=rest.filter(r=>r.seconds!==null);
    const result={state:!active.length?'no_active_lengths':unknown.length||good.length!==active.length||expected!==null&&expected!==active.length?'partial':'recorded',
      poolLengthM:poolMetres,poolUnit:typeof s.poolLengthUnit==='string'&&safeEnum.test(s.poolLengthUnit)?s.poolLengthUnit:null,
      activeLengthsRecorded:active.length,expectedActiveLengths:expected,activeLengthsWithTimeAndDistance:good.length,
      activeDistanceM:poolMetres!==null&&active.length?active.length*poolMetres:null,
      activeSeconds:active.some(r=>r.seconds!==null)?sum(active.map(r=>r.seconds??0)):null,
      swimPaceSecPer100M:pace(sum(good.map(r=>r.seconds)),sum(good.map(r=>r.distanceM))),
      recordedRestSeconds:knownRest.length?sum(knownRest.map(r=>r.seconds)):null,restCount:rest.length,
      unknownLengths:unknown.length};
    return {result,active,rest,unknown};
  });
  const active=bySession.flatMap(s=>s.active),rest=bySession.flatMap(s=>s.rest),good=active.filter(r=>r.seconds!==null&&r.distanceM!==null);
  const knownRest=rest.filter(r=>r.seconds!==null);
  return {state:!active.length?'no_active_lengths':bySession.every(x=>x.result.state==='recorded')?'recorded':'partial',
    summary:{sessionCount:pools.length,activeLengthCount:active.length,countUsedForPace:good.length,
      activeDistanceM:active.length&&active.every(r=>r.distanceM!==null)?sum(active.map(r=>r.distanceM)):null,
      activeSeconds:active.some(r=>r.seconds!==null)?sum(active.map(r=>r.seconds??0)):null,
      swimPaceSecPer100M:pace(sum(good.map(r=>r.seconds)),sum(good.map(r=>r.distanceM))),
      recordedRestSeconds:knownRest.length?sum(knownRest.map(r=>r.seconds)):null,restCount:rest.length,
      notes:['Pace uses only active lengths with recorded time and pool distance.','Rest is the FIT idle time. Timer stops are listed separately to prevent counting a pause twice.','Missing timings or lengths are not inferred.']},
    sessions:bySession.map(s=>s.result),activeLengths:active,restIntervals:rest,unclassifiedLengths:bySession.flatMap(s=>s.unknown),
    timerEvents:safeRows(events.filter(e=>e.event==='timer'))};
}
export function fitView(bytes,view){
  if(!fitViews.includes(view))throw Error('invalid_section');
  const file=unwrap(bytes);
  const decoder=new Decoder(Stream.fromArrayBuffer(file.buffer.slice(file.byteOffset,file.byteOffset+file.byteLength)));
  if(!decoder.isFIT()||!decoder.checkIntegrity())throw Error('fit_integrity');
  const {messages:m,errors}=decoder.read({decodeMemoGlobs:false,mergeHeartRates:view==='records',includeUnknownData:false});
  if(errors.length)throw Error('fit_decode_failed');
  const sessions=m.sessionMesgs??[],lengths=m.lengthMesgs??[],events=m.eventMesgs??[];
  if(view==='swim')return summarizeSwim(sessions,lengths,events);
  const byCategory={sessions,laps:m.lapMesgs,lengths,records:m.recordMesgs,events,sets:m.setMesgs,
    devices:m.deviceInfoMesgs,zones:[...(m.timeInZoneMesgs??[]),...(m.hrZoneMesgs??[]),...(m.powerZoneMesgs??[])],
    activity:m.activityMesgs,strengthExercises:m.exerciseTitleMesgs};
  if(view==='summary')return {format:'FIT',counts:Object.fromEntries(Object.entries(byCategory).map(([k,v])=>[k,v?.length??0])),source:'Garmin original activity; measured fields only'};
  return safeRows(byCategory[view]);
}
