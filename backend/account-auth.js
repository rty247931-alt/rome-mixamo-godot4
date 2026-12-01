const express=require('express');
const crypto=require('node:crypto');
const {promisify}=require('node:util');
const rateLimit=require('express-rate-limit');
const scrypt=promisify(crypto.scrypt);
const SESSION_DAYS=30;
const now=()=>new Date().toISOString();
const sha=value=>crypto.createHash('sha256').update(value).digest('hex');
const normalize=value=>String(value||'').normalize('NFKC').trim().toLowerCase();
const fail=(res,status,error,extra={})=>res.status(status).json({ok:false,error,...extra});

async function initAccountSchema({pool,db,usePostgres}){
 if(usePostgres){
  // Vercel may cold-start several function instances together. Serialize DDL
  // so PostgreSQL never races two CREATE TABLE IF NOT EXISTS operations.
  const client=await pool.connect();
  try{
   await client.query('SELECT pg_advisory_lock(781234571)');
   try{
    await client.query(`
     CREATE TABLE IF NOT EXISTS juicepos_accounts(
      id TEXT PRIMARY KEY, identifier TEXT NOT NULL UNIQUE, email TEXT UNIQUE,
      username TEXT UNIQUE, password_salt TEXT NOT NULL, password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'staff'
     );
     CREATE TABLE IF NOT EXISTS juicepos_sessions(
      token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES juicepos_accounts(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL, created_at TEXT NOT NULL
     );
     CREATE INDEX IF NOT EXISTS juicepos_sessions_account_idx ON juicepos_sessions(account_id);
     CREATE TABLE IF NOT EXISTS juicepos_account_state(
      account_id TEXT PRIMARY KEY REFERENCES juicepos_accounts(id) ON DELETE CASCADE,
      snapshot_json TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL
     );
     CREATE TABLE IF NOT EXISTS juicepos_account_backups(
      id BIGSERIAL PRIMARY KEY, account_id TEXT NOT NULL REFERENCES juicepos_accounts(id) ON DELETE CASCADE,
      snapshot_json TEXT NOT NULL, reason TEXT NOT NULL, revision INTEGER NOT NULL, created_at TEXT NOT NULL
     );
     CREATE TABLE IF NOT EXISTS juicepos_account_sync_log(
      id BIGSERIAL PRIMARY KEY, account_id TEXT NOT NULL REFERENCES juicepos_accounts(id) ON DELETE CASCADE,
      device_id TEXT NOT NULL, action TEXT NOT NULL, revision INTEGER NOT NULL, created_at TEXT NOT NULL
     );
    `);
    await client.query("ALTER TABLE juicepos_accounts ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'staff'");
    const rows=(await client.query('SELECT id FROM juicepos_accounts ORDER BY created_at ASC,id ASC')).rows;
    if(rows.length){
     await client.query("UPDATE juicepos_accounts SET username=NULL WHERE username='abdo' AND id<>$1",[rows[0].id]);
     await client.query("UPDATE juicepos_accounts SET role='staff' WHERE id<>$1",[rows[0].id]);
     await client.query("UPDATE juicepos_accounts SET role='owner',username='abdo' WHERE id=$1",[rows[0].id]);
    }
   }finally{
    await client.query('SELECT pg_advisory_unlock(781234571)');
   }
  }finally{client.release()}
 }else{
  db.exec(`
   CREATE TABLE IF NOT EXISTS juicepos_accounts(
    id TEXT PRIMARY KEY, identifier TEXT NOT NULL UNIQUE, email TEXT UNIQUE,
    username TEXT UNIQUE, password_salt TEXT NOT NULL, password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
   );
   CREATE TABLE IF NOT EXISTS juicepos_sessions(
    token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES juicepos_accounts(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL, created_at TEXT NOT NULL
   );
   CREATE INDEX IF NOT EXISTS juicepos_sessions_account_idx ON juicepos_sessions(account_id);
   CREATE TABLE IF NOT EXISTS juicepos_account_state(
    account_id TEXT PRIMARY KEY REFERENCES juicepos_accounts(id) ON DELETE CASCADE,
    snapshot_json TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL
   );
   CREATE TABLE IF NOT EXISTS juicepos_account_backups(
    id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL REFERENCES juicepos_accounts(id) ON DELETE CASCADE,
    snapshot_json TEXT NOT NULL, reason TEXT NOT NULL, revision INTEGER NOT NULL, created_at TEXT NOT NULL
   );
   CREATE TABLE IF NOT EXISTS juicepos_account_sync_log(
    id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL REFERENCES juicepos_accounts(id) ON DELETE CASCADE,
    device_id TEXT NOT NULL, action TEXT NOT NULL, revision INTEGER NOT NULL, created_at TEXT NOT NULL
   );
  `);
  const columns=db.pragma('table_info(juicepos_accounts)');
  if(!columns.some(column=>column.name==='role'))db.exec("ALTER TABLE juicepos_accounts ADD COLUMN role TEXT NOT NULL DEFAULT 'staff'");
  const rows=db.prepare('SELECT id FROM juicepos_accounts ORDER BY created_at ASC,id ASC').all();
  if(rows.length){
   const migrate=db.transaction(()=>{
    db.prepare("UPDATE juicepos_accounts SET username=NULL WHERE username='abdo' AND id<>?").run(rows[0].id);
    db.prepare("UPDATE juicepos_accounts SET role='staff' WHERE id<>?").run(rows[0].id);
    db.prepare("UPDATE juicepos_accounts SET role='owner',username='abdo' WHERE id=?").run(rows[0].id);
   });migrate();
  }
 }
}
function createAccountRouter({pool,db,usePostgres}){
 const router=express.Router();
 const authLimiter=rateLimit({windowMs:15*60*1000,limit:12,standardHeaders:true,legacyHeaders:false,message:{ok:false,error:'too_many_attempts'}});
 const readLegacy=async()=>{
  if(usePostgres){const r=await pool.query('SELECT snapshot_json,revision,updated_at FROM app_state WHERE id=1');return r.rows[0]||null}
  return db.prepare('SELECT snapshot_json,revision,updated_at FROM app_state WHERE id=1').get()||null;
 };
 async function createAccount(identifier,password){
  const normalized=normalize(identifier);
  if(normalized.length<3||normalized.length>40||!/^[\\p{L}\\p{N}._-]{3,40}$/u.test(normalized))throw Object.assign(new Error('invalid_username'),{status:400});
  const isEmail=normalized.includes('@');
  if(isEmail&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized))throw Object.assign(new Error('invalid_email'),{status:400});
  if(!isEmail&&!/^[\p{L}\p{N}._-]{3,40}$/u.test(normalized))throw Object.assign(new Error('invalid_username'),{status:400});
  if(typeof password!=='string'||password.length<8||password.length>128)throw Object.assign(new Error('weak_password'),{status:400});
  const salt=crypto.randomBytes(16).toString('hex');
  const passwordHash=(await scrypt(password,salt,64)).toString('hex');
  const id=crypto.randomUUID(),createdAt=now(),token=crypto.randomBytes(32).toString('base64url'),tokenHash=sha(token);
  let migratedLegacy=false;
  if(usePostgres){
   const client=await pool.connect();
   try{
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(781234569)');
    const existing=await client.query('SELECT id FROM juicepos_accounts WHERE identifier=$1',[normalized]);
    if(existing.rowCount){await client.query('ROLLBACK');throw Object.assign(new Error('account_exists'),{status:409})}
    const count=Number((await client.query('SELECT COUNT(*) AS n FROM juicepos_accounts')).rows[0].n);
    if(count>0){await client.query('ROLLBACK');throw Object.assign(new Error('owner_already_exists'),{status:409})}
    if(normalized!=='abdo'){await client.query('ROLLBACK');throw Object.assign(new Error('invalid_username'),{status:400})}
    await client.query('INSERT INTO juicepos_accounts(id,identifier,email,username,password_salt,password_hash,created_at,role) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[id,normalized,isEmail?normalized:null,'abdo',salt,passwordHash,createdAt,'owner']);
    if(count===0){
     const legacy=await client.query('SELECT snapshot_json,revision,updated_at FROM app_state WHERE id=1');
     if(legacy.rowCount){
      const row=legacy.rows[0];
      await client.query('INSERT INTO juicepos_account_state(account_id,snapshot_json,revision,updated_at) VALUES($1,$2,$3,$4)',[id,row.snapshot_json,Number(row.revision)||1,row.updated_at||createdAt]);
      migratedLegacy=true;
     }
    }
    const expiresAt=new Date(Date.now()+SESSION_DAYS*86400000).toISOString();
    await client.query('INSERT INTO juicepos_sessions(token_hash,account_id,expires_at,created_at) VALUES($1,$2,$3,$4)',[tokenHash,id,expiresAt,createdAt]);
    await client.query('COMMIT');
   }catch(error){try{await client.query('ROLLBACK')}catch{}throw error}finally{client.release()}
  }else{
   const tx=db.transaction(()=>{
    if(db.prepare('SELECT id FROM juicepos_accounts WHERE identifier=?').get(normalized))throw Object.assign(new Error('account_exists'),{status:409});
    const count=db.prepare('SELECT COUNT(*) AS n FROM juicepos_accounts').get().n;
    if(count>0)throw Object.assign(new Error('owner_already_exists'),{status:409});
    if(normalized!=='abdo')throw Object.assign(new Error('invalid_username'),{status:400});
    db.prepare('INSERT INTO juicepos_accounts(id,identifier,email,username,password_salt,password_hash,created_at,role) VALUES(?,?,?,?,?,?,?,?)').run(id,normalized,isEmail?normalized:null,'abdo',salt,passwordHash,createdAt,'owner');
    if(count===0){
     const legacy=db.prepare('SELECT snapshot_json,revision,updated_at FROM app_state WHERE id=1').get();
     if(legacy){db.prepare('INSERT INTO juicepos_account_state(account_id,snapshot_json,revision,updated_at) VALUES(?,?,?,?)').run(id,legacy.snapshot_json,legacy.revision||1,legacy.updated_at||createdAt);migratedLegacy=true}
    }
    const expiresAt=new Date(Date.now()+SESSION_DAYS*86400000).toISOString();
    db.prepare('INSERT INTO juicepos_sessions(token_hash,account_id,expires_at,created_at) VALUES(?,?,?,?)').run(tokenHash,id,expiresAt,createdAt);
   });
   tx();
  }
  return{token,migratedLegacy,user:{id,identifier:normalized,email:isEmail?normalized:null,username:'abdo',displayName:'المدير',role:'owner',createdAt}};
 }
 async function findAccount(identifier){
  const normalized=normalize(identifier);
  if(usePostgres){const r=await pool.query('SELECT id,identifier,email,username,password_salt,password_hash,created_at,role FROM juicepos_accounts WHERE identifier=$1 OR email=$1 OR username=$1',[normalized]);return r.rows[0]||null}
  return db.prepare('SELECT id,identifier,email,username,password_salt,password_hash,created_at,role FROM juicepos_accounts WHERE identifier=? OR email=? OR username=?').get(normalized,normalized,normalized)||null;
 }
 async function saveSession(accountId){
  const token=crypto.randomBytes(32).toString('base64url'),tokenHash=sha(token),createdAt=now(),expiresAt=new Date(Date.now()+SESSION_DAYS*86400000).toISOString();
  if(usePostgres)await pool.query('INSERT INTO juicepos_sessions(token_hash,account_id,expires_at,created_at) VALUES($1,$2,$3,$4)',[tokenHash,accountId,expiresAt,createdAt]);
  else db.prepare('INSERT INTO juicepos_sessions(token_hash,account_id,expires_at,created_at) VALUES(?,?,?,?)').run(tokenHash,accountId,expiresAt,createdAt);
  return token;
 }
 async function findSession(token){
  const tokenHash=sha(token),at=now();
  if(usePostgres){const r=await pool.query('SELECT a.id,a.identifier,a.email,a.username,a.created_at,a.role FROM juicepos_sessions s JOIN juicepos_accounts a ON a.id=s.account_id WHERE s.token_hash=$1 AND s.expires_at>$2',[tokenHash,at]);return r.rows[0]||null}
  return db.prepare('SELECT a.id,a.identifier,a.email,a.username,a.created_at,a.role FROM juicepos_sessions s JOIN juicepos_accounts a ON a.id=s.account_id WHERE s.token_hash=? AND s.expires_at>?').get(tokenHash,at)||null;
 }
 const requireAccount=async(req,res,next)=>{
  try{
   const token=(req.get('authorization')||'').replace(/^Bearer\s+/i,'').trim();
   if(!token||token.length>200)return fail(res,401,'login_required');
   const account=await findSession(token);
   if(!account)return fail(res,401,'session_expired');
   if(account.role!=='owner')return fail(res,403,'account_not_owner');
   req.account=account;req.accountTokenHash=sha(token);next();
  }catch(error){console.error('Account session lookup failed:',error);fail(res,503,'auth_unavailable')}
 };
 async function getState(accountId){
  if(usePostgres){const r=await pool.query('SELECT snapshot_json,revision,updated_at FROM juicepos_account_state WHERE account_id=$1',[accountId]);return r.rows[0]||null}
  return db.prepare('SELECT snapshot_json,revision,updated_at FROM juicepos_account_state WHERE account_id=?').get(accountId)||null;
 }
 router.get('/auth/registration-status',async(_req,res)=>{try{const count=usePostgres?Number((await pool.query('SELECT COUNT(*) AS n FROM juicepos_accounts')).rows[0].n):db.prepare('SELECT COUNT(*) AS n FROM juicepos_accounts').get().n;res.json({ok:true,canRegister:count===0})}catch(error){console.error('Registration status failed:',error);fail(res,503,'auth_unavailable')}});
 router.post('/auth/register',authLimiter,async(req,res)=>{
  try{
   const {identifier,password}=req.body||{};
   const result=await createAccount(identifier,password);
   res.status(201).json({ok:true,...result});
  }catch(error){if(error.status)return fail(res,error.status,error.message);if(error.code==='23505'||error.code==='SQLITE_CONSTRAINT_UNIQUE')return fail(res,409,'account_exists');console.error('Account registration failed:',error);fail(res,500,'registration_failed')}
 });
 router.post('/auth/login',authLimiter,async(req,res)=>{
  try{
   const {identifier,password}=req.body||{};
   if(typeof identifier!=='string'||typeof password!=='string')return fail(res,400,'missing_credentials');
   const account=await findAccount(identifier);
   if(!account)return fail(res,401,'invalid_credentials');
   const candidate=(await scrypt(password,account.password_salt,64)).toString('hex');
   const a=Buffer.from(candidate,'hex'),b=Buffer.from(account.password_hash,'hex');
   if(a.length!==b.length||!crypto.timingSafeEqual(a,b))return fail(res,401,'invalid_credentials');
   if(account.role!=='owner')return fail(res,403,'account_not_owner');
   const token=await saveSession(account.id);
   res.json({ok:true,token,user:{id:account.id,identifier:account.identifier,email:account.email,username:account.username,displayName:'المدير',role:account.role,createdAt:account.created_at}});
  }catch(error){console.error('Account login failed:',error);fail(res,500,'login_failed')}
 });
 router.get('/auth/me',requireAccount,(req,res)=>res.json({ok:true,user:{id:req.account.id,identifier:req.account.identifier,email:req.account.email,username:req.account.username,displayName:'المدير',role:req.account.role,createdAt:req.account.created_at}}));
 router.post('/auth/change-password',requireAccount,authLimiter,async(req,res)=>{
  try{
   const {currentPassword,newPassword}=req.body||{};
   if(typeof currentPassword!=='string'||typeof newPassword!=='string')return fail(res,400,'missing_password');
   if(newPassword.length<8||newPassword.length>128)return fail(res,400,'weak_password');
   const row=usePostgres
    ?(await pool.query('SELECT password_salt,password_hash FROM juicepos_accounts WHERE id=$1',[req.account.id])).rows[0]
    :db.prepare('SELECT password_salt,password_hash FROM juicepos_accounts WHERE id=?').get(req.account.id);
   if(!row)return fail(res,401,'invalid_credentials');
   const candidate=(await scrypt(currentPassword,row.password_salt,64)).toString('hex');
   const a=Buffer.from(candidate,'hex'),b=Buffer.from(row.password_hash,'hex');
   if(a.length!==b.length||!crypto.timingSafeEqual(a,b))return fail(res,401,'invalid_credentials');
   const salt=crypto.randomBytes(16).toString('hex');
   const passwordHash=(await scrypt(newPassword,salt,64)).toString('hex');
   if(usePostgres)await pool.query('UPDATE juicepos_accounts SET password_salt=$1,password_hash=$2 WHERE id=$3',[salt,passwordHash,req.account.id]);
   else db.prepare('UPDATE juicepos_accounts SET password_salt=?,password_hash=? WHERE id=?').run(salt,passwordHash,req.account.id);
   res.json({ok:true});
  }catch(error){console.error('Account password update failed:',error);fail(res,500,'password_update_failed')}
 });
 router.post('/auth/logout',requireAccount,async(req,res)=>{
  try{
   if(usePostgres)await pool.query('DELETE FROM juicepos_sessions WHERE token_hash=$1',[req.accountTokenHash]);
   else db.prepare('DELETE FROM juicepos_sessions WHERE token_hash=?').run(req.accountTokenHash);
   res.json({ok:true});
  }catch(error){console.error('Account logout failed:',error);fail(res,500,'logout_failed')}
 });
 router.get('/account/ping',requireAccount,(_req,res)=>res.json({ok:true,service:'JuicePOS account cloud',database:usePostgres?'postgres':'sqlite'}));
 router.get('/account/snapshot',requireAccount,async(req,res)=>{
  try{
   const row=await getState(req.account.id);
   if(!row)return res.json({ok:true,exists:false,revision:0,snapshot:null});
   const deviceId=String(req.get('x-device-id')||'unknown').slice(0,100),at=now();
   if(usePostgres)await pool.query('INSERT INTO juicepos_account_sync_log(account_id,device_id,action,revision,created_at) VALUES($1,$2,$3,$4,$5)',[req.account.id,deviceId,'download',Number(row.revision),at]);
   else db.prepare('INSERT INTO juicepos_account_sync_log(account_id,device_id,action,revision,created_at) VALUES(?,?,?,?,?)').run(req.account.id,deviceId,'download',Number(row.revision),at);
   res.json({ok:true,exists:true,revision:Number(row.revision),updatedAt:row.updated_at,snapshot:JSON.parse(row.snapshot_json)});
  }catch(error){console.error('Account snapshot read failed:',error);fail(res,500,'database_error')}
 });
 router.put('/account/snapshot',requireAccount,async(req,res)=>{
  try{
   const {snapshot,expectedRevision,deviceId}=req.body||{};
   if(!snapshot||typeof snapshot!=='object'||Array.isArray(snapshot))return fail(res,400,'snapshot_must_be_an_object');
   if(!Number.isInteger(expectedRevision)||expectedRevision<0)return fail(res,400,'expectedRevision_must_be_nonnegative');
   const json=JSON.stringify(snapshot);
   if(Buffer.byteLength(json,'utf8')>8*1024*1024)return fail(res,413,'snapshot_too_large');
   const at=now(),id=String(deviceId||req.get('x-device-id')||'unknown').slice(0,100);
   let result;
   if(usePostgres){
    const client=await pool.connect();
    try{
     await client.query('BEGIN');await client.query('SELECT pg_advisory_xact_lock(781234570)');
     const r=await client.query('SELECT snapshot_json,revision FROM juicepos_account_state WHERE account_id=$1 FOR UPDATE',[req.account.id]);
     const current=r.rows[0]||null,revision=current?Number(current.revision):0;
     if(revision!==expectedRevision){await client.query('ROLLBACK');return fail(res,409,'revision_conflict',{currentRevision:revision})}
     if(current)await client.query('INSERT INTO juicepos_account_backups(account_id,snapshot_json,reason,revision,created_at) VALUES($1,$2,$3,$4,$5)',[req.account.id,current.snapshot_json,'before-account-sync',revision,at]);
     const next=revision+1;
     await client.query('INSERT INTO juicepos_account_state(account_id,snapshot_json,revision,updated_at) VALUES($1,$2,$3,$4) ON CONFLICT(account_id) DO UPDATE SET snapshot_json=EXCLUDED.snapshot_json,revision=EXCLUDED.revision,updated_at=EXCLUDED.updated_at',[req.account.id,json,next,at]);
     await client.query('INSERT INTO juicepos_account_sync_log(account_id,device_id,action,revision,created_at) VALUES($1,$2,$3,$4,$5)',[req.account.id,id,'upload',next,at]);
     await client.query('COMMIT');result={revision:next};
    }catch(error){try{await client.query('ROLLBACK')}catch{}throw error}finally{client.release()}
   }else{
    result=db.transaction(()=>{
     const current=db.prepare('SELECT snapshot_json,revision FROM juicepos_account_state WHERE account_id=?').get(req.account.id),revision=current?Number(current.revision):0;
     if(revision!==expectedRevision)return{conflict:true,revision};
     if(current)db.prepare('INSERT INTO juicepos_account_backups(account_id,snapshot_json,reason,revision,created_at) VALUES(?,?,?,?,?)').run(req.account.id,current.snapshot_json,'before-account-sync',revision,at);
     const next=revision+1;
     db.prepare('INSERT INTO juicepos_account_state(account_id,snapshot_json,revision,updated_at) VALUES(?,?,?,?) ON CONFLICT(account_id) DO UPDATE SET snapshot_json=excluded.snapshot_json,revision=excluded.revision,updated_at=excluded.updated_at').run(req.account.id,json,next,at);
     db.prepare('INSERT INTO juicepos_account_sync_log(account_id,device_id,action,revision,created_at) VALUES(?,?,?,?,?)').run(req.account.id,id,'upload',next,at);
     return{conflict:false,revision:next};
    })();
   }
   if(result.conflict)return fail(res,409,'revision_conflict',{currentRevision:result.revision});
   res.json({ok:true,revision:result.revision,updatedAt:at});
  }catch(error){console.error('Account snapshot write failed:',error);fail(res,500,'database_error')}
 });
 return router;
}
module.exports={initAccountSchema,createAccountRouter};
