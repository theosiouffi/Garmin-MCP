import {catalog} from './personal-catalog.mjs';

const day=86400000;
const source='Garmin Connect Personal API';
const bounded=(n,min,max)=>Number.isSafeInteger(n)&&n>=min&&n<=max;
const date=v=>{
  if(typeof v!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(v))return NaN;
  const d=new Date(v+'T00:00:00Z');
  return Number.isFinite(+d)&&d.toISOString().slice(0,10)===v?+d:NaN;
};
const definitions={
  garmin_profile_settings:{
    dataset:'profile_settings',
    projection:'full_garmin_json',
    description:'Read the authenticated user\'s Garmin profile settings. Returns the complete JSON document supplied by Garmin, subject to response size limits.'
  },
  garmin_activity_search:{
    dataset:'activity_search',
    projection:'full_garmin_json',
    description:'Search Garmin activities with the official filters. start and limit paginate Garmin results; limit defaults to 20 and accepts 1–99. Returns complete activity JSON, including identifiers, names, notes and location when supplied.'
  },
  garmin_sleep_range:{
    dataset:'sleep_range',
    projection:'full_garmin_json',
    description:'Read sleep summaries for an inclusive range of 1–31 days. Returns the complete JSON supplied by Garmin, including identifiers and notes when present.'
  },
  garmin_hrv_range:{
    dataset:'hrv_range',
    projection:'full_garmin_json',
    description:'Read HRV summaries for an inclusive range of 1–28 days. Returns the complete JSON supplied by Garmin; no trend or baseline is calculated.'
  }
};
function parameterSchema(type){
  if(type==='date')return {type:'string',format:'date'};
  if(type==='boolean')return {type:'boolean'};
  if(type==='int32')return {type:'integer',minimum:-2147483648,maximum:2147483647};
  if(type==='int64')return {type:'integer'};
  if(type==='double')return {type:'number'};
  if(type==='array')return {type:'array',items:{type:'string',minLength:1,maxLength:100,pattern:'^[A-Za-z0-9_.-]+$'},maxItems:20};
  return {type:'string',minLength:1,maxLength:100,pattern:'^[A-Za-z0-9_.-]+$'};
}
function inputSchema(dataset){
  const op=catalog[dataset],properties={},required=[];
  for(const [name,position,type,needed] of op.params){
    properties[name]=parameterSchema(type);
    if(needed)required.push(name);
  }
  if(dataset==='activity_search'){
    properties.start={type:'integer',minimum:0,maximum:10000000,default:0};
    properties.limit={type:'integer',minimum:1,maximum:99,default:20};
    properties.sortOrder={type:'string',description:'asc or desc, case-insensitive'};
  }
  return {type:'object',properties,required,additionalProperties:false};
}
export const personalTools=Object.entries(definitions).map(([name,definition])=>({
  name,
  description:definition.description,
  inputSchema:inputSchema(definition.dataset),
  annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:true}
}));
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
  if(!Object.hasOwn(catalog,dataset)||!p||typeof p!=='object'||Array.isArray(p))throw Error('invalid_dataset');
  const op=catalog[dataset];
  for(const name of Object.keys(p))if(!op.params.some(x=>x[0]===name))throw Error('invalid_parameter');
  const d1=p.startDate??p.fromDate,d2=p.endDate??p.toDate??p.untilDate;
  if(d1!==undefined&&!Number.isFinite(date(d1))||d2!==undefined&&!Number.isFinite(date(d2)))throw Error('invalid_date_range');
  if(d1!==undefined&&d2!==undefined&&(date(d2)<date(d1)||(date(d2)-date(d1))/day>=op.limitDays))throw Error('invalid_date_range');
  let path=op.path;const query=Object.create(null);
  for(const [name,position,type,required] of op.params){
    const value=p[name];
    if(value===undefined){if(required)throw Error('missing_parameter');continue;}
    if(!argument(type,value)||name==='activityId'&&value<=0)throw Error('invalid_parameter');
    if(position==='path')path=path.replace('{'+name+'}',encodeURIComponent(value));else query[name]=value;
  }
  if(dataset==='nutrition')query.includeMedia=false;
  if(dataset==='activity_search'){
    query.start??=0;query.limit??=20;
    if(!bounded(query.start,0,10000000)||!bounded(query.limit,1,99))throw Error('invalid_pagination');
    if(query.sortOrder&&!['asc','desc'].includes(query.sortOrder.toLowerCase()))throw Error('invalid_sort_order');
  }
  return {path,query};
}
export function isPersonalTool(name){return Object.hasOwn(definitions,name);}
const noData=value=>value===null||Array.isArray(value)&&value.length===0||typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===0;
export async function readPersonalTool(name,args,access,send,key){
  if(!isPersonalTool(name))throw Error('invalid_tool');
  if(!args||typeof args!=='object'||Array.isArray(args))throw Error('invalid_arguments');
  const definition=definitions[name],dataset=definition.dataset;
  const {path,query}=buildRequest(dataset,args);
  const raw=await send(path,'Bearer '+await access(key),query);
  if(!raw?.trim())return {source,dataset,projection:definition.projection,state:'no_data'};
  let parsed;
  try{parsed=JSON.parse(raw);}catch{throw Error('data_format');}
  if(noData(parsed))return {source,dataset,projection:definition.projection,state:'no_data'};
  if(dataset==='activity_search'&&!Array.isArray(parsed))throw Error('data_format');
  const out={source,dataset,projection:definition.projection,data:parsed};
  if(dataset==='activity_search'){
    const start=query.start??0,limit=query.limit??20,mayHaveMore=parsed.length>=limit;
    out.garminPage={start,limit,returned:parsed.length,mayHaveMore,nextStart:mayHaveMore?start+parsed.length:null};
  }
  let serialized;
  try{serialized=JSON.stringify(out);}catch{throw Error('data_format');}
  if(serialized.length>60000)throw Error('response_too_large');
  return out;
}
