const {spawn}=require('node:child_process'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto');
(async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'juicepos-api-')),port=31000+Math.floor(Math.random()*15000),key='test-key-'+crypto.randomBytes(32).toString('hex');
 const child=spawn(process.execPath,[path.join(__dirname,'server.js')],{env:{...process.env,PORT:String(port),HOST:'127.0.0.1',DB_PATH:path.join(dir,'test.db'),JUICEPOS_API_KEY:key},stdio:'ignore'});
 const base='http://127.0.0.1:'+port;let ready=false;
 try{
  for(let i=0;i<60;i++){try{const r=await fetch(base+'/health');if(r.ok){ready=true;break}}catch{}await new Promise(r=>setTimeout(r,250))}
  assert.equal(ready,true,'server did not become healthy');
  const headers={'Content-Type':'application/json',Authorization:'Bearer '+key,'X-Device-Id':'test-device'};
  let r=await fetch(base+'/api/v1/ping',{headers});assert.equal(r.status,200);assert.equal((await r.json()).database,'sqlite');
  r=await fetch(base+'/api/v1/snapshot',{headers});assert.equal((await r.json()).exists,false);
  const snapshot={store:{name:'JuicePOS test'},orders:[{id:'one',total:12}]};
  r=await fetch(base+'/api/v1/snapshot',{method:'PUT',headers,body:JSON.stringify({snapshot,expectedRevision:0,deviceId:'test-device'})});assert.equal(r.status,200);assert.equal((await r.json()).revision,1);
  r=await fetch(base+'/api/v1/snapshot',{headers});const body=await r.json();assert.equal(body.exists,true);assert.deepEqual(body.snapshot,snapshot);
  r=await fetch(base+'/api/v1/snapshot',{method:'PUT',headers,body:JSON.stringify({snapshot:{bad:true},expectedRevision:0})});assert.equal(r.status,409);
  r=await fetch(base+'/api/v1/backups',{method:'POST',headers,body:JSON.stringify({reason:'test'})});assert.equal(r.status,201);
  r=await fetch(base+'/api/v1/backups',{headers});assert.equal((await r.json()).backups.length,1);
  console.log('JuicePOS backend tests passed: health, auth, ping, snapshot upload/download, conflict protection, backups.');
 }finally{child.kill();await new Promise(r=>setTimeout(r,300));fs.rmSync(dir,{recursive:true,force:true})}
})().catch(e=>{console.error(e);process.exit(1)});
