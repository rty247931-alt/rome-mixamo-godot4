const {spawn}=require('node:child_process'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto');
(async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'juicepos-api-')),port=31000+Math.floor(Math.random()*15000),key='test-key-'+crypto.randomBytes(32).toString('hex');
 const child=spawn(process.execPath,[path.join(__dirname,'server.js')],{env:{...process.env,PORT:String(port),HOST:'127.0.0.1',DB_PATH:path.join(dir,'test.db'),JUICEPOS_API_KEY:key},stdio:['ignore','pipe','pipe']});
 let childOutput='';child.stdout.on('data',x=>childOutput+=x.toString());child.stderr.on('data',x=>childOutput+=x.toString());
 const base='http://127.0.0.1:'+port;let ready=false;
 try{
  for(let i=0;i<60;i++){try{const r=await fetch(base+'/health');if(r.ok){ready=true;break}}catch{}await new Promise(r=>setTimeout(r,250))}
  assert.equal(ready,true,'server did not become healthy. Child output: '+childOutput);
  const headers={'Content-Type':'application/json',Authorization:'Bearer '+key,'X-Device-Id':'test-device'};
  let r=await fetch(base+'/api/v1/ping',{headers});assert.equal(r.status,200);assert.equal((await r.json()).database,'sqlite');
  r=await fetch(base+'/api/v1/snapshot',{headers});assert.equal((await r.json()).exists,false);
  const snapshot={store:{name:'JuicePOS test'},orders:[{id:'one',total:12}]};
  r=await fetch(base+'/api/v1/snapshot',{method:'PUT',headers,body:JSON.stringify({snapshot,expectedRevision:0,deviceId:'test-device'})});assert.equal(r.status,200);assert.equal((await r.json()).revision,1);
  r=await fetch(base+'/api/v1/snapshot',{headers});const body=await r.json();assert.equal(body.exists,true);assert.deepEqual(body.snapshot,snapshot);
  r=await fetch(base+'/api/v1/snapshot',{method:'PUT',headers,body:JSON.stringify({snapshot:{bad:true},expectedRevision:0})});assert.equal(r.status,409);
  r=await fetch(base+'/api/v1/backups',{method:'POST',headers,body:JSON.stringify({reason:'test'})});assert.equal(r.status,201);
  r=await fetch(base+'/api/v1/backups',{headers});assert.equal((await r.json()).backups.length,1);
  // The first unified account safely inherits the pre-existing shared cloud snapshot.
  // Account schema setup is serialized across concurrent PostgreSQL serverless cold starts.
  r=await fetch(base+'/api/v1/auth/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({identifier:'AliPOS',password:'StrongPass123!'})});
  const first=await r.json();assert.equal(r.status,201,JSON.stringify(first)+' '+childOutput);assert.ok(first.token);assert.equal(first.user.username,'alipos');assert.equal(first.migratedLegacy,true);
  const accountHeaders={...headers,Authorization:'Bearer '+first.token};
  r=await fetch(base+'/api/v1/auth/me',{headers:accountHeaders});assert.equal(r.status,200);assert.equal((await r.json()).user.identifier,'alipos');
  r=await fetch(base+'/api/v1/account/snapshot',{headers:accountHeaders});let accountState=await r.json();assert.equal(accountState.exists,true);assert.deepEqual(accountState.snapshot,snapshot);assert.equal(accountState.revision,1);
  r=await fetch(base+'/api/v1/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({identifier:'ALIPOS',password:'StrongPass123!'})});assert.equal(r.status,200);assert.ok((await r.json()).token);
  r=await fetch(base+'/api/v1/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({identifier:'alipos',password:'wrong-password'})});assert.equal(r.status,401);
  r=await fetch(base+'/api/v1/auth/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({identifier:'alipos',password:'AnotherPass123!'})});assert.equal(r.status,409);
  // A second account gets an isolated, empty data space.
  r=await fetch(base+'/api/v1/auth/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({identifier:'second@example.com',password:'SecondPass123!'})});assert.equal(r.status,201);const second=await r.json();
  const secondHeaders={...headers,Authorization:'Bearer '+second.token};
  r=await fetch(base+'/api/v1/account/snapshot',{headers:secondHeaders});assert.equal((await r.json()).exists,false);
  const secondSnapshot={store:{name:'Second shop'},orders:[{id:'private',total:77}]};
  r=await fetch(base+'/api/v1/account/snapshot',{method:'PUT',headers:secondHeaders,body:JSON.stringify({snapshot:secondSnapshot,expectedRevision:0})});assert.equal(r.status,200);
  r=await fetch(base+'/api/v1/account/snapshot',{headers:accountHeaders});accountState=await r.json();assert.deepEqual(accountState.snapshot,snapshot);
  const changed={...snapshot,orders:[...snapshot.orders,{id:'new',total:15}]};
  r=await fetch(base+'/api/v1/account/snapshot',{method:'PUT',headers:accountHeaders,body:JSON.stringify({snapshot:changed,expectedRevision:1})});assert.equal(r.status,200);assert.equal((await r.json()).revision,2);
  r=await fetch(base+'/api/v1/account/snapshot',{method:'PUT',headers:accountHeaders,body:JSON.stringify({snapshot,expectedRevision:1})});assert.equal(r.status,409);
  r=await fetch(base+'/api/v1/auth/logout',{method:'POST',headers:accountHeaders,body:'{}'});assert.equal(r.status,200);
  r=await fetch(base+'/api/v1/auth/me',{headers:accountHeaders});assert.equal(r.status,401);
  console.log('JuicePOS backend tests passed: legacy-data migration, username/email accounts, password verification, sessions, per-account isolation, snapshot sync, conflict protection and backups.');
 }finally{child.kill();await new Promise(r=>setTimeout(r,300));fs.rmSync(dir,{recursive:true,force:true})}
})().catch(e=>{console.error(e);process.exit(1)});
