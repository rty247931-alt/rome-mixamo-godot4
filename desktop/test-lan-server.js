const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net');
const Database=require('better-sqlite3');
const {startLanServer}=require('./lan-server');
(async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'juicepos-lan-test-'));
 const key='test-local-pairing-key-32-characters-minimum';
 const port=41000+Math.floor(Math.random()*12000);
 fs.writeFileSync(path.join(dir,'lan-config.json'),JSON.stringify({key,port}));
 const blocker=net.createServer();
 await new Promise((resolve,reject)=>{blocker.once('error',reject);blocker.listen(port,'0.0.0.0',resolve)});
 const db=new Database(path.join(dir,'test.db'));
 db.exec('CREATE TABLE app_state(id INTEGER PRIMARY KEY CHECK(id=1),json TEXT NOT NULL,updated_at INTEGER NOT NULL)');
 const initial={items:[{id:'pc-item',name:'من الكمبيوتر'}],orders:[]};
 db.prepare('INSERT INTO app_state(id,json,updated_at) VALUES(1,?,?)').run(JSON.stringify(initial),Date.now()-5000);
 let notified=0;
 const originalNetworkInterfaces=os.networkInterfaces;
 // Simulate the Windows/libuv ERR_SYSTEM_ERROR reported by the user.
 os.networkInterfaces=()=>{throw Object.assign(new Error('uv_interface_addresses returned Unknown system error 2'),{code:'ERR_SYSTEM_ERROR'})};
 const {server,ready,info}=startLanServer({app:{getPath:()=>dir},db,onSnapshotUpdated:()=>notified++});
 try{
  await ready;
  os.networkInterfaces=originalNetworkInterfaces;
  assert.notEqual(info.port,port,'server must automatically select another port when configured port is occupied');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'lan-config.json'),'utf8')).port,info.port,'selected port must persist');
  const base='http://127.0.0.1:'+info.port;
  let r=await fetch(base+'/health');assert.equal(r.status,200);
  r=await fetch(base+'/api/v1/ping',{headers:{Authorization:'Bearer wrong'}});assert.equal(r.status,401);
  const headers={Authorization:'Bearer '+key,'Content-Type':'application/json'};
  r=await fetch(base+'/api/v1/ping',{headers});assert.equal(r.status,200);assert.equal((await r.json()).service,'JuicePOS LAN');
  r=await fetch(base+'/api/v1/snapshot',{headers});let body=await r.json();assert.equal(body.exists,true);assert.deepEqual(body.snapshot,initial);
  const mobile={items:[{id:'mobile-item',name:'من التلفون'}],orders:[{id:'order-1',total:25}]};
  r=await fetch(base+'/api/v1/snapshot',{method:'PUT',headers,body:JSON.stringify({expectedRevision:body.revision,snapshot:mobile})});assert.equal(r.status,200);body=await r.json();assert.equal(body.revision,2);
  assert.deepEqual(JSON.parse(db.prepare('SELECT json FROM app_state WHERE id=1').get().json),mobile);assert.equal(notified,1);
  r=await fetch(base+'/api/v1/snapshot',{method:'PUT',headers,body:JSON.stringify({expectedRevision:0,snapshot:initial})});assert.equal(r.status,409);
  const desktop={items:[{id:'pc-new',name:'تعديل الكمبيوتر'}],orders:[]};
  db.prepare('UPDATE app_state SET json=?,updated_at=? WHERE id=1').run(JSON.stringify(desktop),Date.now()+2000);
  r=await fetch(base+'/api/v1/snapshot',{headers});body=await r.json();assert.deepEqual(body.snapshot,desktop);assert.equal(body.revision,3);
  console.log('JuicePOS LAN integration: PASS (Windows network-interface failure fallback, occupied-port fallback, auth, PC->APK pull, APK->PC push, conflict protection, desktop changes visible)');
 }finally{
  os.networkInterfaces=originalNetworkInterfaces;
  await new Promise(resolve=>server.close(resolve));
  await new Promise(resolve=>blocker.close(resolve));
  db.close();fs.rmSync(dir,{recursive:true,force:true});
 }
})().catch(e=>{console.error(e);process.exit(1)});
