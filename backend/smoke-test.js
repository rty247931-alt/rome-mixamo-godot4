const {spawn}=require('node:child_process');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const http=require('node:http');
const key='juicepos-test-key-'+require('node:crypto').randomBytes(24).toString('hex');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'juicepos-cloud-'));
const port=Number(process.env.TEST_PORT||43127);
const child=spawn(process.execPath,[path.join(__dirname,'server.js')],{cwd:__dirname,env:{...process.env,HOST:'127.0.0.1',PORT:String(port),DB_PATH:path.join(dir,'test.db'),JUICEPOS_API_KEY:key,CORS_ORIGINS:'capacitor://localhost,https://localhost'},stdio:['ignore','pipe','pipe']});
let logs='';
child.stdout.on('data',x=>logs+=x);child.stderr.on('data',x=>logs+=x);
const request=(route,{method='GET',body,auth=true}={})=>new Promise((resolve,reject)=>{
 const data=body===undefined?null:Buffer.from(JSON.stringify(body));
 const req=http.request({host:'127.0.0.1',port,path:route,method,headers:{...(auth?{Authorization:'Bearer '+key}:{}),...(data?{'Content-Type':'application/json','Content-Length':data.length}:{})}},res=>{let raw='';res.setEncoding('utf8');res.on('data',x=>raw+=x);res.on('end',()=>{let json;try{json=JSON.parse(raw)}catch{}resolve({status:res.statusCode,body:json})})});
 req.on('error',reject);if(data)req.write(data);req.end();
});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function waitReady(){for(let i=0;i<60;i++){if(child.exitCode!==null)throw new Error('Backend exited: '+logs);try{const r=await request('/health',{auth:false});if(r.status===200)return}catch{}await sleep(250)}throw new Error('Backend did not become ready: '+logs)}
(async()=>{
 try{
  await waitReady();
  let r=await request('/api/v1/ping',{auth:false});if(r.status!==401)throw new Error('Missing API key was not rejected');
  r=await request('/api/v1/ping');if(r.status!==200||!r.body?.ok||r.body.database!=='sqlite')throw new Error('Authenticated ping failed');
  r=await request('/api/v1/snapshot');if(r.status!==200||r.body.exists)throw new Error('Initial snapshot state is invalid');
  const snapshot={store:{name:'اختبار'},orders:[{id:'test-1',total:125}]};
  r=await request('/api/v1/snapshot',{method:'PUT',body:{snapshot,expectedRevision:0,deviceId:'smoke-test'}});
  if(r.status!==200||r.body.revision!==1)throw new Error('Snapshot upload failed');
  r=await request('/api/v1/snapshot');if(r.status!==200||!r.body.exists||r.body.revision!==1||r.body.snapshot.orders[0].total!==125)throw new Error('Snapshot download failed');
  r=await request('/api/v1/snapshot',{method:'PUT',body:{snapshot:{bad:true},expectedRevision:0}});
  if(r.status!==409||r.body.error!=='revision_conflict')throw new Error('Revision conflict protection failed');
  r=await request('/api/v1/backups',{method:'POST',body:{reason:'smoke-test'}});
  if(r.status!==201||!r.body.ok)throw new Error('Backup creation failed');
  r=await request('/api/v1/backups');if(r.status!==200||r.body.backups?.length!==1)throw new Error('Backup listing failed');
  console.log('JuicePOS cloud backend smoke test: PASS (health, API-key auth, SQLite ping, upload, download, revision conflict, backups)');
 }catch(e){console.error('JuicePOS cloud backend smoke test: FAIL',e);console.error(logs);process.exitCode=1}
 finally{
  if(child.exitCode===null){child.kill('SIGTERM');await new Promise(resolve=>child.once('exit',resolve))}
  fs.rmSync(dir,{recursive:true,force:true});
 }
})();
