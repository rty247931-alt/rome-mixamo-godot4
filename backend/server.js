require('dotenv').config();
const express=require('express'),cors=require('cors'),helmet=require('helmet'),rateLimit=require('express-rate-limit'),crypto=require('node:crypto'),path=require('node:path');
const PORT=Number(process.env.PORT||3000),HOST=process.env.HOST||'0.0.0.0',API_KEY=process.env.JUICEPOS_API_KEY||'';
const {initAccountSchema,createAccountRouter}=require('./account-auth');
if(API_KEY.length<32)console.error('JUICEPOS_API_KEY is missing or too short. Protected API routes will reject requests.');
const usePostgres=!!process.env.DATABASE_URL;
let db,pool;
async function initDatabase(){
 if(usePostgres){
  const {Pool}=require('pg');
  pool=new Pool({connectionString:process.env.DATABASE_URL,max:5,idleTimeoutMillis:30000,connectionTimeoutMillis:10000});
  await pool.query(`CREATE TABLE IF NOT EXISTS app_state(id INTEGER PRIMARY KEY CHECK(id=1),snapshot_json TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 1,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS backups(id BIGSERIAL PRIMARY KEY,snapshot_json TEXT NOT NULL,reason TEXT NOT NULL,revision INTEGER NOT NULL,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS sync_log(id BIGSERIAL PRIMARY KEY,device_id TEXT NOT NULL,action TEXT NOT NULL,revision INTEGER NOT NULL,created_at TEXT NOT NULL)`);
 }else{
  const Database=require('better-sqlite3'),fs=require('node:fs'),path=require('node:path');
  const file=path.resolve(process.env.DB_PATH||'./data/juicepos-server.db');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  db=new Database(file);db.pragma('journal_mode = WAL');db.pragma('foreign_keys = ON');
  db.exec(fs.readFileSync(path.join(__dirname,'schema.sql'),'utf8'));
 }
 await initAccountSchema({pool,db,usePostgres});
}
const now=()=>new Date().toISOString(),fail=(res,status,error,extra={})=>res.status(status).json({ok:false,error,...extra});
async function getState(client){
 if(usePostgres){const r=await client.query('SELECT snapshot_json,revision,updated_at FROM app_state WHERE id=1');return r.rows[0]||null}
 return client.prepare('SELECT snapshot_json,revision,updated_at FROM app_state WHERE id=1').get()||null;
}
async function writeLog(client,id,action,revision,timestamp){
 if(usePostgres)await client.query('INSERT INTO sync_log(device_id,action,revision,created_at) VALUES($1,$2,$3,$4)',[id,action,revision,timestamp]);
 else client.prepare('INSERT INTO sync_log(device_id,action,revision,created_at) VALUES(?,?,?,?)').run(id,action,revision,timestamp);
}
async function recordUpload(json,expected,id,timestamp){
 if(usePostgres){
  const client=await pool.connect();
  try{
   await client.query('BEGIN');
   await client.query('SELECT pg_advisory_xact_lock(781234567)');
   const current=await getState(client),revision=current?Number(current.revision):0;
   if(revision!==expected){await client.query('ROLLBACK');return{conflict:true,revision}}
   if(current)await client.query('INSERT INTO backups(snapshot_json,reason,revision,created_at) VALUES($1,$2,$3,$4)',[current.snapshot_json,'before-sync-write',revision,timestamp]);
   const next=revision+1;
   await client.query('INSERT INTO app_state(id,snapshot_json,revision,updated_at) VALUES(1,$1,$2,$3) ON CONFLICT(id) DO UPDATE SET snapshot_json=EXCLUDED.snapshot_json,revision=EXCLUDED.revision,updated_at=EXCLUDED.updated_at',[json,next,timestamp]);
   await writeLog(client,id,'upload',next,timestamp);
   await client.query('COMMIT');return{conflict:false,revision:next};
  }catch(error){try{await client.query('ROLLBACK')}catch{}throw error}finally{client.release()}
 }
 const result=db.transaction(()=>{
  const current=db.prepare('SELECT snapshot_json,revision,updated_at FROM app_state WHERE id=1').get(),revision=current?current.revision:0;
  if(revision!==expected)return{conflict:true,revision};
  if(current)db.prepare('INSERT INTO backups(snapshot_json,reason,revision,created_at) VALUES(?,?,?,?)').run(current.snapshot_json,'before-sync-write',revision,timestamp);
  const next=revision+1;
  db.prepare('INSERT INTO app_state(id,snapshot_json,revision,updated_at) VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET snapshot_json=excluded.snapshot_json,revision=excluded.revision,updated_at=excluded.updated_at').run(json,next,timestamp);
  db.prepare('INSERT INTO sync_log(device_id,action,revision,created_at) VALUES(?,?,?,?)').run(id,'upload',next,timestamp);
  return{conflict:false,revision:next};
 })();
 return result;
}
const app=express();app.disable('x-powered-by');app.use(helmet());
// Serve the JuicePOS web app at / while keeping /api/v1 routes on this same origin.
const publicDir=path.join(__dirname,'public');
app.get('/',(_req,res)=>res.sendFile(path.join(publicDir,'index.html'),error=>{if(error){console.error('JuicePOS home page could not be served:',error);if(!res.headersSent)res.status(503).send('JuicePOS web app is temporarily unavailable')}}));
app.use(express.static(publicDir,{index:'index.html',fallthrough:true}));
let initPromise;
app.use(async(_req,res,next)=>{try{if(!initPromise)initPromise=initDatabase();await initPromise;next()}catch(error){console.error('Database initialization failed:',error);fail(res,503,'database_unavailable')}});
const origins=(process.env.CORS_ORIGINS||'capacitor://localhost,https://localhost,file://').split(',').map(x=>x.trim()).filter(Boolean);
app.use(cors({origin(origin,cb){if(!origin||origin==='null'||origins.includes('*')||origins.includes(origin))return cb(null,true);return cb(new Error('Origin is not allowed by CORS'))}}));
app.use(express.json({limit:'10mb',strict:true}));app.use('/api/',rateLimit({windowMs:60000,limit:120,standardHeaders:true,legacyHeaders:false}));
let accountRouter;
app.use('/api/v1',(req,res,next)=>{if(!accountRouter)accountRouter=createAccountRouter({pool,db,usePostgres});accountRouter(req,res,next)});
function requireKey(req,res,next){if(API_KEY.length<32)return fail(res,503,'api_key_not_configured');const supplied=(req.get('authorization')||'').replace(/^Bearer\s+/i,'');const a=Buffer.from(supplied),b=Buffer.from(API_KEY);if(a.length!==b.length||!crypto.timingSafeEqual(a,b))return fail(res,401,'unauthorized');next()}
app.get('/health',async(_req,res)=>{try{if(usePostgres)await pool.query('SELECT 1');else db.prepare('SELECT 1').get();res.json({ok:true,service:'JuicePOS API',database:usePostgres?'postgres':'sqlite',time:now()})}catch(error){console.error('Health check failed:',error);fail(res,503,'database_unavailable')}});
app.get('/api/v1/ping',requireKey,(_req,res)=>res.json({ok:true,service:'JuicePOS API',database:usePostgres?'postgres':'sqlite'}));
app.get('/api/v1/snapshot',requireKey,async(req,res)=>{try{const row=await getState(usePostgres?pool:db);if(!row)return res.json({ok:true,exists:false,revision:0,snapshot:null});await writeLog(usePostgres?pool:db,String(req.get('x-device-id')||'unknown').slice(0,100),'download',Number(row.revision),now());res.json({ok:true,exists:true,revision:Number(row.revision),updatedAt:row.updated_at,snapshot:JSON.parse(row.snapshot_json)})}catch(error){console.error(error);fail(res,500,'database_error')}});
app.put('/api/v1/snapshot',requireKey,async(req,res)=>{
 try{
  const {snapshot,expectedRevision,deviceId}=req.body||{};
  if(!snapshot||typeof snapshot!=='object'||Array.isArray(snapshot))return fail(res,400,'snapshot_must_be_an_object');
  if(!Number.isInteger(expectedRevision)||expectedRevision<0)return fail(res,400,'expectedRevision_must_be_a_nonnegative_integer');
  const json=JSON.stringify(snapshot);if(Buffer.byteLength(json,'utf8')>8*1024*1024)return fail(res,413,'snapshot_too_large');
  const id=String(deviceId||req.get('x-device-id')||'unknown').slice(0,100),timestamp=now();
  const result=await recordUpload(json,expectedRevision,id,timestamp);
  if(result.conflict)return fail(res,409,'revision_conflict',{currentRevision:result.revision});
  res.json({ok:true,revision:result.revision,updatedAt:timestamp});
 }catch(error){console.error(error);fail(res,500,'database_error')}
});
app.post('/api/v1/backups',requireKey,async(req,res)=>{try{const row=await getState(usePostgres?pool:db);if(!row)return fail(res,404,'no_snapshot_to_backup');const reason=String((req.body||{}).reason||'manual-backup').slice(0,120),timestamp=now();let id;if(usePostgres){const r=await pool.query('INSERT INTO backups(snapshot_json,reason,revision,created_at) VALUES($1,$2,$3,$4) RETURNING id',[row.snapshot_json,reason,Number(row.revision),timestamp]);id=Number(r.rows[0].id)}else{id=Number(db.prepare('INSERT INTO backups(snapshot_json,reason,revision,created_at) VALUES(?,?,?,?)').run(row.snapshot_json,reason,row.revision,timestamp).lastInsertRowid)}res.status(201).json({ok:true,backupId:id,revision:Number(row.revision)})}catch(error){console.error(error);fail(res,500,'database_error')}});
app.get('/api/v1/backups',requireKey,async(_req,res)=>{try{const rows=usePostgres?(await pool.query('SELECT id,reason,revision,created_at AS "createdAt" FROM backups ORDER BY id DESC LIMIT 50')).rows:db.prepare('SELECT id,reason,revision,created_at AS createdAt FROM backups ORDER BY id DESC LIMIT 50').all();res.json({ok:true,backups:rows})}catch(error){console.error(error);fail(res,500,'database_error')}});
app.use((err,_req,res,_next)=>{if(err&&err.message==='Origin is not allowed by CORS')return fail(res,403,'origin_not_allowed');console.error(err);fail(res,500,'internal_server_error')});
if(require.main===module){
 initPromise=initDatabase();
 initPromise.then(()=>{const server=app.listen(PORT,HOST,()=>console.log('JuicePOS API listening on '+HOST+':'+PORT+' ('+(usePostgres?'postgres':'sqlite')+')'));process.on('SIGTERM',()=>server.close());process.on('SIGINT',()=>server.close())}).catch(error=>{console.error('Database initialization failed:',error);process.exit(1)});
}
module.exports=app;
