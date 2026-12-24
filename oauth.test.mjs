import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import worker from "./oauth.mjs";

const root="https://test-worker.example";
const callback="https://chatgpt.com/connector_platform_oauth_redirect";
const pairing="P".repeat(43), bearer="B".repeat(43);
const store=new Map();
const env={MCP_PUBLIC_ORIGIN:root,OAUTH_PAIRING_CODE:pairing,MCP_ACCESS_TOKEN:bearer,
  OAUTH_KV:{
    async get(key,type){const entry=store.get(key); return entry==null ? null : (type==="json" || type?.type==="json") ? JSON.parse(entry) : entry;},
    async put(key,value){store.set(key,value);},
    async delete(key){store.delete(key);},
    async list({prefix=""}={}){return {keys:[...store.keys()].filter(k=>k.startsWith(prefix)).map(name=>({name})),list_complete:true};},
  },
};

const rpc=JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/list"});
const fetch=(path,init)=>worker.fetch(new Request(root+path,init),env,{waitUntil(){}});
const post=(path,obj,headers={})=>fetch(path,{method:"POST",headers:{"content-type":"application/json",...headers},body:JSON.stringify(obj),redirect:"manual"});
test("OAuth discovery, pairing, token exchange and Bearer compatibility", async () => {
  const unauth=await fetch("/mcp",{method:"POST",headers:{"content-type":"application/json"},body:rpc});
  assert.equal(unauth.status,401); assert.match(unauth.headers.get("www-authenticate"),/resource_metadata/);
  const meta=await fetch("/.well-known/oauth-protected-resource/mcp");
  assert.equal(meta.status,200); assert.equal((await meta.json()).resource,root+"/mcp");
  const discovery=await (await fetch("/.well-known/oauth-authorization-server")).json();
  assert.ok(discovery.code_challenge_methods_supported.includes("S256"));
  const disallowed=await post("/oauth/register",{redirect_uris:["https://other.invalid/callback"],token_endpoint_auth_method:"none",grant_types:["authorization_code"],response_types:["code"]});
  assert.equal(disallowed.status,400);
  const reg=await post("/oauth/register",{redirect_uris:[callback],client_name:"ChatGPT test",token_endpoint_auth_method:"none",grant_types:["authorization_code","refresh_token"],response_types:["code"]});
  assert.equal(reg.status,201);
  const c=await reg.json(), verifier="T".repeat(43), challenge=createHash("sha256").update(verifier).digest("base64url");
  const params=new URLSearchParams({response_type:"code",client_id:c.client_id,redirect_uri:callback,scope:"garmin:read",state:"test-state",code_challenge:challenge,code_challenge_method:"S256",resource:root+"/mcp"});
  const consent=await fetch("/authorize?"+params); assert.equal(consent.status,200);
  const cookie=consent.headers.getSetCookie().map(x=>x.split(";")[0]).join("; ");
  const html=await consent.text();const handle=/name="handle" value="([^"]+)"/.exec(html)?.[1];assert.ok(handle&&cookie);
  const form=(secret,includeCookie=true,origin=root,fetchSite="same-origin")=>fetch("/authorize",{method:"POST",headers:{
    "content-type":"application/x-www-form-urlencoded","origin":origin,"sec-fetch-site":fetchSite,...includeCookie?{cookie}:{}},
    body:new URLSearchParams({handle,decision:"allow",pairing:secret}),redirect:"manual"});
  assert.equal((await form("W".repeat(43))).status,403);
  assert.notEqual((await form(pairing,false)).status,302);
  assert.equal((await form(pairing,true,"null","cross-site")).status,403);
  assert.match(consent.headers.get("content-security-policy"),/form-action.*https:\/\/chatgpt\.com/);
  const approved=await form(pairing,true,"null");assert.equal(approved.status,302);
  const url=new URL(approved.headers.get("location")); assert.equal(url.origin,"https://chatgpt.com"); assert.equal(url.searchParams.get("state"),"test-state");
  assert.notEqual((await form(pairing)).status,302);
  const exchange=()=>fetch("/oauth/token",{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded"},
     body:new URLSearchParams({grant_type:"authorization_code",code:url.searchParams.get("code"),client_id:c.client_id,redirect_uri:callback,code_verifier:verifier,resource:root+"/mcp"}),redirect:"manual"});
  const tok=await exchange();assert.equal(tok.status,200);
  const auth=await tok.json();assert.ok(auth.access_token);
  const listed=await post("/mcp",{jsonrpc:"2.0",id:1,method:"tools/list"},{authorization:"Bearer "+auth.access_token});
  assert.equal(listed.status,200);
  assert.deepEqual((await listed.json()).result.tools.map(x=>x.name),["garmin_recovery","garmin_activities","garmin_capabilities","garmin_personal_data","garmin_swim_details","garmin_trends","garmin_day","garmin_activity_analysis"]);
  // Advance time without touching any real credentials or external service.
  assert.ok(auth.refresh_token);
  const grantKey=[...store.keys()].find(k=>k.startsWith("grant:"));
  assert.ok(grantKey);
  const originalExpiry=JSON.parse(store.get(grantKey)).expiresAt;
  const now=Date.now;
  assert.ok(originalExpiry-Math.floor(now()/1000)>=15551995);
  try {
    let current=auth;
    for (const days of [100,200]) {
      Date.now=()=>now()+days*86400000;
      const refreshed=await fetch("/oauth/token",{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded"},
        body:new URLSearchParams({grant_type:"refresh_token",refresh_token:current.refresh_token,client_id:c.client_id,resource:root+"/mcp"})});
      assert.equal(refreshed.status,200);
      const next=await refreshed.json();
      assert.ok(next.access_token && next.refresh_token);
      assert.notEqual(next.refresh_token,current.refresh_token);
      assert.ok(JSON.parse(store.get(grantKey)).expiresAt>=originalExpiry+days*86400-5);
      const authorized=await post("/mcp",{jsonrpc:"2.0",id:1,method:"tools/list"},{authorization:"Bearer "+next.access_token});
      assert.equal(authorized.status,200);
      if(days===200) {
        const registration=JSON.parse(store.get(`client:${c.client_id}`));
        assert.ok(registration.registrationExpiresAt>=Math.floor(Date.now()/1000)+31535995);
      }
      current=next;
    }
  } finally {Date.now=now;}

  assert.notEqual((await exchange()).status,200);
  const old=await post("/mcp",{jsonrpc:"2.0",id:1,method:"tools/list"},{authorization:"Bearer "+bearer});
  assert.equal(old.status,200);
  console.log("PASS OAuth: protected resource discovery, DCR callback restrictions, pairing+cookie, PKCE exchange, replay rejected, authenticated tool discovery, Bearer clients preserved.");
});
