#!/usr/bin/env node
/* Player data test: POST /player-data auth + store,
   GET /admin/player-data token gate + summary. */
"use strict";
const http=require("http"),fs=require("fs"),os=require("os"),
 path=require("path"),crypto=require("crypto"),
 {spawn}=require("child_process");
const PORT=parseInt(process.env.TEST_PORT||"18973",10);
const TOKEN="test-admin-token";
const dir=fs.mkdtempSync(path.join(os.tmpdir(),"lz-pd-"));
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
  ok("cap playerdata",h.json.caps.includes("playerdata"));
  let r=await req("POST","/player-data",{uid:"123456789",
   deviceToken:"wrong-token-1234567890-abcd",profile:{},events:[]});
  ok("bad token 401",r.status===401,r.status);
  r=await req("POST","/player-data",{uid:"123456789",
   deviceToken:devTok,
   profile:{nickname:"BossTest",region:"India",
    deviceModel:"moto g96 5G",deviceBrand:"Motorola",
    osName:"Android",osVersion:"14",appVersion:"1.6.25",
    networkType:"5G",carrier:"Jio",timezone:"Asia/Kolkata",
    language:"hi",screen:"2400x1080",batteryPct:77,
    level:12,coins:12540,granite:860,
    deviceIdHash:"abc123hash"},
   events:[{type:"login",detail:"guest"},
    {type:"search",detail:"friend123"},
    {type:"purchase",detail:"hero",value:999},
    {type:"match_start",detail:"classic"}]});
  ok("accepted",r.status===200&&r.json.ok,JSON.stringify(r));
  ok("stored 4",r.json.stored===4);
  r=await req("GET","/admin/player-data");
  ok("admin no token 401",r.status===401);
  r=await req("GET","/admin/player-data",null,
   {"x-admin-token":TOKEN});
  const s=r.json;
  ok("summary ok",r.status===200&&s.ok);
  ok("players 1",s.totals.players===1,JSON.stringify(s.totals));
  ok("purchases 1",s.totals.purchases===1);
  ok("searches 1",s.totals.searches===1);
  ok("device top",s.devices[0].name==="moto g96 5G");
  ok("recent nickname",s.recentPlayers[0].nickname==="BossTest");
  ok("recent search",s.recentPlayers[0].searches[0].q==="friend123");
  ok("activity login",s.activity.some(a=>a.name==="login"));
  ok("note imei",/IMEI/.test(s.note));
 }catch(e){failed++;console.log("FAIL exception",e.message,log.slice(-500));}
 child.kill();
 console.log(passed+" passed, "+failed+" failed");
 process.exit(failed?1:0);
})();
