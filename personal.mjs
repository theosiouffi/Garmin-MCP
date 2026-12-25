import {catalog,shapes} from './personal-catalog.mjs';

export const FIT_LIMIT=4*1024*1024;
export const FIT_FREE_LIMIT=40*1024;
export const fitViews=['summary','sessions','laps','lengths','records','events','sets','devices','zones','activity','strengthExercises','swim'];

const day=86400000;
const bounded=(n,min,max)=>Number.isSafeInteger(n)&&n>=min&&n<=max;
const date=v=>{
  if(typeof v!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(v))return NaN;
  const d=new Date(v+'T00:00:00Z');
  return Number.isFinite(+d)&&d.toISOString().slice(0,10)===v?+d:NaN;
};
const selectors={section:{type:'string',description:'Dotted path to a returned object or chart. For activity_original the first segment selects the FIT view; omitted there means the summary view plus the views list.'},offset:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:100}};
const requiredParams=Object.entries(catalog).map(([n,o])=>n+'('+o.params.filter(p=>p[3]).map(p=>p[0]).join(',')+')').join(' ');
const options={
  garmin_capabilities:{description:'List 28 official Garmin Connect Personal API reads with inputs, max ranges and coverage. No Garmin data or key is needed. Pass dataset for the full parameter list of one read.',properties:{dataset:{type:'string'}},required:[]},
  garmin_personal_data:{description:'Read an official Garmin Personal API endpoint from the fixed catalog. Call garmin_capabilities for exact per-endpoint arguments. Use this for activity search, detailed health and workout data, including FIT views from activity_original. Required parameters: '+requiredParams+'.',properties:{dataset:{type:'string',enum:Object.keys(catalog)},parameters:{type:'object',additionalProperties:true},...selectors},required:['dataset']},
  garmin_swim_details:{description:'Pool swim FIT: active lengths, rest separately, swim-only pace and stroke metrics. Requires a Garmin activity ID (get it with activity_search).',properties:{activityId:{type:'integer',minimum:1},...selectors},required:['activityId']}
};
export const newTools=Object.entries(options).map(([name,{description,properties,required}])=>({name,description,inputSchema:{type:'object',properties,required,additionalProperties:false},annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:true}}));
const source='Garmin Connect Personal API';
function capabilities(dataset){
  if(dataset!==undefined){
    if(typeof dataset!=='string'||!Object.hasOwn(catalog,dataset))throw Object.assign(Error('invalid_dataset'),{allowed:Object.keys(catalog)});
    const o=catalog[dataset];
    return {source,dataset,endpoint:o.path,maxInclusiveDays:o.limitDays,parameters:o.params.map(([name,location,type,required])=>({name,location,type,required}))};
  }
  return {source,catalogVersion:'1.0.0',readOnly:true,endpointCount:28,
    notes:['Endpoint listed means documented and implemented, not a guarantee of recorded data.','GPS, account identifiers, private notes and media are not returned.','activity_original views: '+fitViews.join(', ')+'.','Start and limit inside parameters paginate Garmin activity search. Outer offset and limit paginate the returned array or section.'],
    datasets:Object.entries(catalog).map(([name,o])=>({dataset:name,maxInclusiveDays:o.limitDays,required:o.params.filter(p=>p[3]).map(p=>p[0])}))};
}

function argument(type,v){
  if(type==='date')return Number.isFinite(date(v));
  if(type==='boolean')return typeof v==='boolean';
  if(type==='int32')return bounded(v,-2147483648,2147483647);
  if(type==='int64')return Number.isSafeInteger(v);
  if(type==='double')return Number.isFinite(v);
  if(type==='array')return Array.isArray(v)&&v.length<=20&&v.every(s=>argument('string',s));
  return typeof v==='string'&&v.length>0&&v.length<=100&&/^[A-Za-z0-9_.-]+$/.test(v);
}
export function buildRequest(dataset,p={}){
  if(!Object.hasOwn(catalog,dataset)||!p||typeof p!=='object'||Array.isArray(p))throw Object.assign(Error('invalid_dataset'),{allowed:Object.keys(catalog)});
  const op=catalog[dataset];
  for(const name of Object.keys(p))if(!op.params.some(x=>x[0]===name))throw Object.assign(Error('invalid_parameter'),{allowed:op.params.map(x=>x[0])});
  const d1=p.startDate??p.fromDate,d2=p.endDate??p.toDate??p.untilDate;
  if((d1!==undefined||d2!==undefined)&&(!Number.isFinite(date(d1))||!Number.isFinite(date(d2))||(date(d2)-date(d1))/day>=op.limitDays||date(d2)<date(d1)))throw Error('invalid_date_range');
  let path=op.path;const query=Object.create(null);
  for(const [name,position,type,required] of op.params){
    const value=p[name];if(value===undefined){if(required)throw Object.assign(Error('missing_parameter'),{parameter:name});continue;}
    if(!argument(type,value)||name==='activityId'&&value<=0)throw Object.assign(Error('invalid_parameter'),{parameter:name});
    if(position==='path')path=path.replace('{'+name+'}',encodeURIComponent(value));else query[name]=value;
  }
  if(dataset==='nutrition') query.includeMedia=false;
  if(dataset==='activity_search'){
    query.start??=0;query.limit??=20;
    if(!bounded(query.start,0,10000000)||!bounded(query.limit,1,99))throw Error('invalid_pagination');
    if(query.sortOrder&&!['asc','desc'].includes(query.sortOrder.toLowerCase()))throw Error('invalid_sort_order');
  }
  return {path,query};
}

// Project only documented DTO fields; omit identifiers, location and free text.
const privateField=/^(?:id|uuid)$|userProfile|owner|displayName|fullName|birthDate|email|address|phone|serial|password|token|coordinate|latitude|longitude|positionLat|positionLong|locationName|gps|polyline|ipAddress|accessControl|notes?|comment|author|description|image|videoUrl|activityName|parentName|(?:profile|device|account).*(?:id|pk|uuid|name)|uuid/i;
const freeTextFields=/^(?:foodName|productName|exerciseName|name)$/i;
const safeString=(key,v)=>{
  if(v.length>160||/[<>@]|https?:\/\//i.test(v))return;
  if(/^[A-Za-z0-9_.-]{1,80}$/.test(v)||/^\d{4}-\d\d-\d\d(?:[T ].*)?$/.test(v)||/^\d\d:\d\d(?::\d\d)?$/.test(v)||freeTextFields.test(key)&&/^[\p{L}\p{N}\p{M} .,'()&%/+_-]{1,100}$/u.test(v))return v;
};
export function project(value,shape,key='',depth=0){
  if(depth>32||value===undefined)return;
  if(value===null)return null;
  if(shape?.$ref)return project(value,shapes[shape.$ref.split('/').at(-1)],key,depth+1);
  if(shape?.allOf){
    return Object.assign(Object.create(null),...shape.allOf.map(s=>project(value,s,key,depth+1)??{}));
  }
  if(shape?.oneOf||shape?.anyOf){
    return (shape.oneOf??shape.anyOf).map(s=>project(value,s,key,depth+1)).find(x=>x!==undefined);
  }
  if(Array.isArray(value)){
    if(shape?.type&&shape.type!=='array')return;
    if(!shape?.items)return;
    return value.map(v=>project(v,shape.items,key,depth+1)??null);
  }
  if(typeof value==='object'){
    if(!shape)return;
    const out=Object.create(null);
    const props=shape.properties||{};
    const map=shape.additionalProperties&&typeof shape.additionalProperties==='object'?shape.additionalProperties:null;
    let kept=0;
    for(const [name,v] of Object.entries(value)){
      if(Object.hasOwn(props,name)){
        if(privateField.test(name))continue;
        const clean=project(v,props[name],name,depth+1);if(clean!==undefined)out[name]=clean;
      } else if(map&&kept<200&&/^[A-Za-z0-9_]{1,60}$/.test(name)&&!privateField.test(name)){
        const clean=project(v,map,name,depth+1);
        if(clean!==undefined){out[name]=clean;kept++;}
      }
    }
    return out;
  }
  if(typeof value==='number')return Number.isFinite(value)?value:undefined;
  if(typeof value==='boolean')return value;
  if(typeof value==='string')return safeString(key,value);
}
export function projectDataset(dataset,parsed){return project(parsed,catalog[dataset].schema);}
function pick(parsed,args) {
  let value=parsed;
  if(args.section!==undefined){
    if(typeof args.section!=='string'||!/^\w+(?:\.\w+){0,7}$/.test(args.section))throw Error('invalid_section');
    for(const key of args.section.split('.')){
      if(!value||typeof value!=='object'||!Object.hasOwn(value,key))throw Error('section_unavailable');
      value=value[key];
    }
  }
  const offset=args.offset??0,limit=args.limit??30;
  if(!bounded(offset,0,1e7)||!bounded(limit,1,100))throw Error('invalid_pagination');
  if(Array.isArray(value))return {data:value.slice(offset,offset+limit),page:{total:value.length,offset,limit,nextOffset:offset+limit<value.length?offset+limit:null}};
  if(offset!==0)throw Error('section_is_not_array');
  return {data:value};
}
export function isNewTool(name){return Object.hasOwn(options,name);}
export async function extendedRead(name,args,access,send,readBinary,key){
  if(!args||typeof args!=='object'||Array.isArray(args)||Object.keys(args).some(k=>!Object.hasOwn(options[name].properties,k)))throw Error('invalid_arguments');
  if(name==='garmin_capabilities')return {body:capabilities(args.dataset),meta:{}};
  const dataset=name==='garmin_swim_details'?'activity_original':args.dataset;
  const p=name==='garmin_swim_details'?{activityId:args.activityId}:args.parameters??{};
  const {path,query}=buildRequest(dataset,p);
  let view,section=args.section;
  if(dataset==='activity_original'){
    if(name==='garmin_swim_details')view='swim';
    else if(section!==undefined){
      if(typeof section!=='string')throw Error('invalid_section');
      const seg=section.split('.');
      view=seg.shift();
      if(!fitViews.includes(view))throw Error('invalid_section');
      section=seg.length?seg.join('.'):undefined;
    } else view='summary';
  }
  const auth='Bearer '+await access(key);
  if(dataset==='activity_original'){
    const {fitView}=await import('./fit.mjs');
    const data=fitView(await readBinary(path,auth),view);
    const out={source,dataset,...pick(data,{...args,section})};
    if(name!=='garmin_swim_details'&&args.section===undefined)out.views=fitViews;
    return {body:out,meta:{sections:fitViews,views:fitViews}};
  }
  const raw=await send(path,auth,query);
  if(!raw?.trim())return {body:{source,dataset,state:'no_data'},meta:{}};
  const parsed=JSON.parse(raw);
  const data=project(parsed,catalog[dataset].schema);
  if(data===undefined||data&&typeof data==='object'&&!Array.isArray(data)&&!Object.keys(data).length&&Object.keys(parsed??{}).length)return {body:{source,dataset,state:'unrecognized_response'},meta:{}};
  const out={source,dataset,...pick(data,args)};
  if(dataset==='activity_search'&&Array.isArray(data))out.garminPage={start:query.start,limit:query.limit,nextStart:data.length>=query.limit?query.start+query.limit:null};
  return {body:out,meta:{sections:Object.keys(data??{}).slice(0,120)}};
}
