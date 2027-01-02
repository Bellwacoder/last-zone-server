#!/usr/bin/env node
/* Per-player crash history test (boss order 2 Jan 2027):
   crash-report uid ke saath, GET /admin/player-crashes
   token gate + sirf usi player ki history + diagnostics,
   /admin/player-data recentPlayers me crashCount. */
"use strict";
const http=require("http"),fs=require("fs"),os=require("os"),
 path=require("path"),crypto=require("crypto"),
 {spawn}=require("child_process");
const PORT=parseInt(process.env.TEST_PORT||"18974",10);
const TOKEN="test-admin-token";
const dir=fs.mkdtempSync(path.join(os.tmpdir(),"lz-pc-"));
const dataFile=path.join(dir,"data.json");
const devTok="devtoken-1234567890-abcdefghij";
fs.writeFileSync(dataFile,JSON.stringify({players:{
 "123456789":{name:"BossTest",
  tokenHash:crypto.createHash("sha256").update(devTok).digest("hex")}}}));
const child=spawn(process.execPath,[path.join(__dirname,"server.js")],{
 env:Object.assign({},process.env,{PORT:String(PORT),HOST:"127.0.0.1",
 ROLE:"primary",DATA_FILE:dataFile,ADMIN_TOKEN:TOKEN})});
let log="";child.stdout.on("data",d=>log+=d);
child.stderr.on("data",d=>log+=d);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
let passed=0,failed=0;
const ok=(n,c,x)=>{if(c){passed++;console.log("PASS",n);}
 else{failed++;console.log("FAIL",n,x||"");}};
function req(method,p,body,headers){
 return new Promise((resolve,reject)=>{
  const data=body?JSON.stringify(body):null;
  const r=http.request({host:"127.0.0.1",port:PORT,path:p,method,
   headers:Object.assign({"Content-Type":"application/json"},
    headers||{})},
   res=>{let buf="";res.on("data",c=>buf+=c);
    res.on("end",()=>{let j=null;try{j=JSON.parse(buf);}catch(e){}
     resolve({status:res.statusCode,json:j});});});
  r.on("error",reject); if(data)r.write(data); r.end();});}
(async()=>{
 try{
  for(let i=0;i<50;i++){try{const h=await req("GET","/health");
   if(h.status===200)break;}catch(e){} await sleep(200);}
  const h=await req("GET","/health");
  ok("version 2.33.0",h.json.version==="2.33.0",h.json.version);
  ok("cap playercrashes",h.json.caps.includes("playercrashes"));
  let r=await req("POST","/player-data",{uid:"123456789",
   deviceToken:devTok,
   profile:{nickname:"BossTest",deviceModel:"moto g96 5G"},
   events:[{type:"login",detail:"guest"}]});
  ok("player-data accepted",r.status===200&&r.json.ok);
  r=await req("POST","/crash-report",{uid:"123456789",
   crash_unix:1767000000,match_id:"CF-TEST01",mode:"tdm",
   arena:"port",game_version:"1.6.25",match_sec:72,
   fps_now:32,avail_mb:1404,thermal:false,low_mem:0,
   device_model:"moto g96 5G",stack_trace:"SIGSEGV test",
   godot_log:"log line",breadcrumbs:["boot","match_start"]});
  ok("crash with uid accepted",r.status===200&&r.json.ok);
  r=await req("POST","/crash-report",{uid:"999999999",
   crash_unix:1767000100,match_id:"CF-OTHER1",mode:"classic",
   arena:"velkera",game_version:"1.6.25",fps_now:20,
   avail_mb:900,thermal:true,low_mem:1});
  ok("other player crash accepted",r.status===200&&r.json.ok);
  r=await req("POST","/crash-report",{
   crash_unix:1767000200,match_id:"CF-NOUID1",mode:"tdm"});
  ok("old crash without uid accepted",r.status===200&&r.json.ok);
  r=await req("GET","/admin/player-crashes?uid=123456789");
  ok("no token 401",r.status===401,r.status);
  r=await req("GET","/admin/player-crashes",null,
   {"x-admin-token":TOKEN});
  ok("no uid 400",r.status===400,r.status);
  r=await req("GET","/admin/player-crashes?uid=123456789",null,
   {"x-admin-token":TOKEN});
  ok("history ok",r.status===200&&r.json.ok);
  ok("only own crash",r.json.count===1,JSON.stringify(r.json.count));
  ok("match id",r.json.crashes[0].matchId==="CF-TEST01");
  ok("stack trace",r.json.crashes[0].stackTrace==="SIGSEGV test");
  ok("diag total",r.json.diagnostics.total===1);
  ok("diag mode",r.json.diagnostics.modes.tdm===1);
  ok("diag avg fps",r.json.diagnostics.avgFps===32);
  ok("diag min ram",r.json.diagnostics.minFreeRamMb===1404);
  r=await req("GET","/admin/player-data",null,
   {"x-admin-token":TOKEN});
  ok("recent crashCount 1",
   r.json.recentPlayers[0].crashCount===1,
   JSON.stringify(r.json.recentPlayers[0].crashCount));
  ok("recent lastCrashAt",
   r.json.recentPlayers[0].lastCrashAt===1767000000000);
 }catch(e){failed++;console.log("FAIL exception",e.message,log.slice(-500));}
 child.kill();
 console.log(passed+" passed, "+failed+" failed");
 process.exit(failed?1:0);
})();
