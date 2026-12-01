const express=require('express'),cors=require('cors'),crypto=require('node:crypto'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http');

function startLanServer({app,db,onSnapshotUpdated=()=>{}}){
 const cfgFile=path.join(app.getPath('userData'),'lan-config.json');
 let cfg;
 try{
  cfg=JSON.parse(fs.readFileSync(cfgFile,'utf8'));
  if(typeof cfg.key!=='string'||cfg.key.length<32)throw new Error('Invalid pairing key');
  if(!Number.isInteger(cfg.port)||cfg.port<1||cfg.port>65535)cfg.port=37891;
 }catch{
  cfg={key:crypto.randomBytes(32).toString('hex'),port:37891};
  fs.writeFileSync(cfgFile,JSON.stringify(cfg),{mode:0o600});
 }
 db.exec(`CREATE TABLE IF NOT EXISTS lan_state(id INTEGER PRIMARY KEY CHECK(id=1),snapshot_json TEXT NOT NULL,revision INTEGER NOT NULL,updated_at TEXT NOT NULL)`);
 const api=express();
 api.disable('x-powered-by');
 api.use(cors({origin:true,methods:['GET','PUT','OPTIONS'],allowedHeaders:['Content-Type','Authorization','X-Device-Id']}));
 api.use(express.json({limit:'10mb'}));
 const fail=(res,status,error,extra={})=>res.status(status).json({ok:false,error,...extra});
 api.get('/health',(_q,s)=>s.json({ok:true,service:'JuicePOS LAN'}));
 api.use('/api/',(req,res,next)=>{
  const v=(req.get('authorization')||'').replace(/^Bearer\s+/i,'');
  const a=Buffer.from(v),b=Buffer.from(cfg.key);
  if(a.length!==b.length||!crypto.timingSafeEqual(a,b))return fail(res,401,'unauthorized');
  next();
 });
 api.get('/api/v1/ping',(_q,s)=>s.json({ok:true,service:'JuicePOS LAN',database:'sqlite'}));
 api.get('/api/v1/snapshot',(_q,s)=>{
  let r=db.prepare('SELECT snapshot_json,revision,updated_at FROM lan_state WHERE id=1').get();
  const local=db.prepare('SELECT json,updated_at FROM app_state WHERE id=1').get();
  if(local&&(!r||(local.json!==r.snapshot_json&&Number(local.updated_at)>=Date.parse(r.updated_at)))){
   const rev=(r?.revision||0)+1,at=new Date(Number(local.updated_at)).toISOString();
   db.prepare('INSERT INTO lan_state(id,snapshot_json,revision,updated_at) VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET snapshot_json=excluded.snapshot_json,revision=excluded.revision,updated_at=excluded.updated_at').run(local.json,rev,at);
   r={snapshot_json:local.json,revision:rev,updated_at:at};
  }
  s.json(r?{ok:true,exists:true,revision:r.revision,updatedAt:r.updated_at,snapshot:JSON.parse(r.snapshot_json)}:{ok:true,exists:false,revision:0,snapshot:null});
 });
 api.put('/api/v1/snapshot',(req,res)=>{
  const {snapshot,expectedRevision}=req.body||{};
  if(!snapshot||typeof snapshot!=='object'||Array.isArray(snapshot)||!Number.isInteger(expectedRevision)||expectedRevision<0)return fail(res,400,'invalid_payload');
  const json=JSON.stringify(snapshot);
  if(Buffer.byteLength(json)>8*1024*1024)return fail(res,413,'snapshot_too_large');
  const cur=db.prepare('SELECT revision FROM lan_state WHERE id=1').get(),rev=cur?.revision||0;
  if(rev!==expectedRevision)return fail(res,409,'revision_conflict',{currentRevision:rev});
  const next=rev+1,now=Date.now(),at=new Date(now).toISOString();
  db.prepare('INSERT INTO lan_state(id,snapshot_json,revision,updated_at) VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET snapshot_json=excluded.snapshot_json,revision=excluded.revision,updated_at=excluded.updated_at').run(json,next,at);
  db.prepare('INSERT INTO app_state(id,json,updated_at) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json,updated_at=excluded.updated_at').run(json,now);
  try{onSnapshotUpdated()}catch(e){}
  res.json({ok:true,revision:next,updatedAt:at});
 });

 const server=http.createServer(api);
 const addresses=[];
 const ready=new Promise((resolve,reject)=>{
  let candidate=cfg.port,attempts=0,settled=false;
  const maxAttempts=30;
  const tryListen=()=>{
   attempts++;
   const onListening=()=>{
    server.removeListener('error',onError);
    const actualPort=server.address().port;
    cfg.port=actualPort;
    try{fs.writeFileSync(cfgFile,JSON.stringify(cfg),{mode:0o600})}catch(error){console.error('Could not save LAN port:',error)}
    // Some Windows adapters/VM network drivers can make libuv fail while
    // enumerating interfaces. Never let optional LAN discovery crash startup.
    try{
     const interfaces=os.networkInterfaces()||{};
     for(const list of Object.values(interfaces))for(const n of list||[])if(n.family==='IPv4'&&!n.internal)addresses.push('http://'+n.address+':'+actualPort);
    }catch(error){
     console.warn('JuicePOS: network interface discovery unavailable; LAN auto-discovery skipped:',error?.code||error?.message||error);
    }
    settled=true;
    resolve();
   };
   const onError=(error)=>{
    server.removeListener('listening',onListening);
    if(error.code==='EADDRINUSE'&&attempts<maxAttempts){
     candidate=cfg.port+attempts;
     if(candidate>65535)candidate=40000+attempts;
     tryListen();
    }else if(!settled){settled=true;reject(error)}
   };
   server.once('listening',onListening);
   server.once('error',onError);
   server.listen(candidate,'0.0.0.0');
  };
  tryListen();
 });

 return {server,ready,info:{get port(){return cfg.port},get key(){return cfg.key},get addresses(){return addresses}}};
}
module.exports={startLanServer};
