#!/usr/bin/env node
/* Voice report test (boss order 2 Jan 2027): report par hi
   clip save, bina auth nahi, Admin list bina audio, WAV
   audio token gate ke peeche, action reviewed/delete. */
"use strict";
const http=require("http"),fs=require("fs"),os=require("os"),
 path=require("path"),crypto=require("crypto"),
 {spawn}=require("child_process");
const PORT=parseInt(process.env.TEST_PORT||"18974",10);
const TOKEN="test-admin-token";
const dir=fs.mkdtempSync(path.join(os.tmpdir(),"lz-vr-"));
const dataFile=path.join(dir,"data.json");
const devTok="devtoken-1234567890-abcdefghij";
fs.writeFileSync(dataFile,JSON.stringify({players:{
 "123456789":{name:"Reporter",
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
   res=>{const chunks=[];res.on("data",c=>chunks.push(c));
    res.on("end",()=>{const buf=Buffer.concat(chunks);
     let j=null;try{j=JSON.parse(buf.toString());}catch(e){}
     resolve({status:res.statusCode,json:j,buf,
      type:res.headers["content-type"]});});});
  r.on("error",reject); if(data)r.write(data); r.end();});}
(async()=>{
 try{
  for(let i=0;i<50;i++){try{const h=await req("GET","/health");
   if(h.status===200)break;}catch(e){} await sleep(200);}
  const h=await req("GET","/health");
  ok("version 2.34.0",h.json.version==="2.34.0",h.json.version);
  ok("cap voicereport",h.json.caps.includes("voicereport"));
  /* 2 second 16kHz mono int16 tone */
  const pcm=Buffer.alloc(16000*2*2);
  for(let i=0;i<32000;i++)
   pcm.writeInt16LE(Math.round(Math.sin(i/10)*8000),i*2);
  const audio=pcm.toString("base64");
  let r=await req("POST","/voice-report",{uid:"123456789",
   deviceToken:"wrong-token-1234567890-abcd",audio});
  ok("bad token 401",r.status===401,r.status);
  r=await req("POST","/voice-report",{uid:"123456789",
   deviceToken:devTok,audio:"!!!not-base64!!!"});
  ok("bad audio 400",r.status===400,r.status);
  r=await req("POST","/voice-report",{uid:"123456789",
   deviceToken:devTok,reporterName:"Reporter",
   reportedUid:"987654321",reportedName:"GaaliWala",
   matchId:"CF-ABC123",mode:"classic",audio});
  ok("accepted",r.status===200&&r.json.ok,JSON.stringify(r.json));
  ok("seconds 2",r.json.seconds===2,r.json.seconds);
  const id=r.json.id;
  r=await req("GET","/admin/voice-reports");
  ok("admin no token 401",r.status===401);
  r=await req("GET","/admin/voice-reports",null,
   {"x-admin-token":TOKEN});
  ok("list 1",r.json.count===1);
  ok("list no audio",!("audio" in r.json.reports[0]));
  ok("reported name",r.json.reports[0].reportedName==="GaaliWala");
  ok("status new",r.json.reports[0].status==="new");
  r=await req("GET","/admin/voice-report-audio?id="+id);
  ok("audio no token 401",r.status===401);
  r=await req("GET","/admin/voice-report-audio?id="+id,null,
   {"x-admin-token":TOKEN});
  ok("wav 200",r.status===200&&r.type==="audio/wav",r.type);
  ok("wav header",r.buf.slice(0,4).toString()==="RIFF"&&
   r.buf.readUInt32LE(24)===16000);
  ok("wav size",r.buf.length===44+pcm.length,r.buf.length);
  r=await req("POST","/admin/voice-report-action",
   {id,action:"reviewed"},{"x-admin-token":TOKEN});
  ok("reviewed",r.status===200&&r.json.ok);
  r=await req("GET","/admin/voice-reports",null,
   {"x-admin-token":TOKEN});
  ok("status reviewed",r.json.reports[0].status==="reviewed");
  r=await req("POST","/admin/voice-report-action",
   {id,action:"delete"},{"x-admin-token":TOKEN});
  ok("delete",r.status===200&&r.json.ok);
  r=await req("GET","/admin/voice-reports",null,
   {"x-admin-token":TOKEN});
  ok("list empty after delete",r.json.count===0);
 }catch(e){failed++;console.log("FAIL exception",e.message,log.slice(-500));}
 child.kill();
 console.log(passed+" passed, "+failed+" failed");
 process.exit(failed?1:0);
})();
