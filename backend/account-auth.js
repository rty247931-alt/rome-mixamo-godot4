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
const isManager=role=>role==='owner'||role==='manager';
const authLimiter=rateLimit({windowMs:15*60*1000,limit:30,standardHeaders:true,legacyHeaders:false,message:{ok:false,error:'too_many_attempts'}});
const publicUser=row=>({id:row.id,identifier:row.identifier,email:row.email,username:row.username,displayName:row.display_name|| (isManager(row.role)?'مدير':'موظف'),role:row.role,createdAt:row.created_at});

async function initAccountSchema({pool,db,usePostgres}){
 if(usePostgres){
  const client=await pool.connect();
  try{
   await client.query('SELECT pg_advisory_lock(781234571)');
   try{
    await client.query(`
     CREATE TABLE IF NOT EXISTS juicepos_accounts(
      id TEXT PRIMARY KEY, identifier TEXT NOT NULL UNIQUE, email TEXT UNIQUE,
      username TEXT UNIQUE, password_salt TEXT NOT NULL, password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'staff',legacy_salt TEXT,legacy_hash TEXT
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
     CREATE TABLE IF NOT EXISTS juicepos_shops(id TEXT PRIMARY KEY,name TEXT NOT NULL,created_at TEXT NOT NULL);
     CREATE TABLE IF NOT EXISTS juicepos_shop_state(
      shop_id TEXT PRIMARY KEY REFERENCES juicepos_shops(id),
      snapshot_json TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 1,updated_at TEXT NOT NULL
     );
    `);
    await client.query("ALTER TABLE juicepos_accounts ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'staff'");
    await client.query("ALTER TABLE juicepos_accounts ADD COLUMN IF NOT EXISTS shop_id TEXT");
    await client.query("ALTER TABLE juicepos_accounts ADD COLUMN IF NOT EXISTS display_name TEXT");
    await client.query('ALTER TABLE juicepos_accounts ADD COLUMN IF NOT EXISTS legacy_salt TEXT');
    await client.query('ALTER TABLE juicepos_accounts ADD COLUMN IF NOT EXISTS legacy_hash TEXT');
    const rows=(await client.query('SELECT id,role,shop_id,display_name,created_at FROM juicepos_accounts ORDER BY created_at ASC,id ASC')).rows;
    if(rows.length){
     const shopId=rows.find(x=>x.shop_id)?.shop_id||crypto.randomUUID();
     await client.query('INSERT INTO juicepos_shops(id,name,created_at) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING',[shopId,'JuicePOS',now()]);
     for(const row of rows){
      await client.query('UPDATE juicepos_accounts SET shop_id=COALESCE(shop_id,$1),display_name=COALESCE(display_name,$2) WHERE id=$3',[shopId,isManager(row.role)?'المدير':'الموظف',row.id]);
     }
     const state=await client.query('SELECT snapshot_json,revision,updated_at FROM juicepos_shop_state WHERE shop_id=$1',[shopId]);
     if(!state.rowCount){
      const legacy=await client.query('SELECT snapshot_json,revision,updated_at FROM juicepos_account_state WHERE account_id=$1',[rows[0].id]);
      if(legacy.rowCount){const x=legacy.rows[0];await client.query('INSERT INTO juicepos_shop_state(shop_id,snapshot_json,revision,updated_at) VALUES($1,$2,$3,$4) ON CONFLICT(shop_id) DO NOTHING',[shopId,x.snapshot_json,Number(x.revision)||1,x.updated_at||now()]);}
      else{
       const app=await client.query('SELECT snapshot_json,revision,updated_at FROM app_state WHERE id=1');
       if(app.rowCount){const x=app.rows[0];await client.query('INSERT INTO juicepos_shop_state(shop_id,snapshot_json,revision,updated_at) VALUES($1,$2,$3,$4) ON CONFLICT(shop_id) DO NOTHING',[shopId,x.snapshot_json,Number(x.revision)||1,x.updated_at||now()]);}
      }
     }
     const shopState=await client.query('SELECT snapshot_json FROM juicepos_shop_state WHERE shop_id=$1',[shopId]);
     if(shopState.rowCount){
      let oldUsers=[];try{oldUsers=JSON.parse(shopState.rows[0].snapshot_json).users||[]}catch{}
      for(const u of oldUsers){
       const username=normalize(u?.user||'');
       if(!u?.salt||!u?.h||!username||username==='admin'||!(/^[\p{L}\p{N}._-]{3,40}$/u.test(username)))continue;
       const exists=await client.query('SELECT id FROM juicepos_accounts WHERE identifier=$1',[username]);if(exists.rowCount)continue;
       const role=u.role==='admin'?'manager':'staff',id=String(u.id||crypto.randomUUID()),salt=crypto.randomBytes(16).toString('hex'),hash=crypto.randomBytes(64).toString('hex');
       await client.query('INSERT INTO juicepos_accounts(id,identifier,username,password_salt,password_hash,created_at,role,shop_id,display_name,legacy_salt,legacy_hash) VALUES($1,$2,$2,$3,$4,$5,$6,$7,$8,$9,$10)',[id,username,salt,hash,now(),role,shopId,String(u.name||username).slice(0,80),String(u.salt),String(u.h)]);
      }
     }
    }
   }finally{await client.query('SELECT pg_advisory_unlock(781234571)')}
  }finally{client.release()}
 }else{
  db.exec(`
   CREATE TABLE IF NOT EXISTS juicepos_accounts(
    id TEXT PRIMARY KEY,identifier TEXT NOT NULL UNIQUE,email TEXT UNIQUE,username TEXT UNIQUE,
    password_salt TEXT NOT NULL,password_hash TEXT NOT NULL,created_at TEXT NOT NULL,role TEXT NOT NULL DEFAULT 'staff',legacy_salt TEXT,legacy_hash TEXT
   );
   CREATE TABLE IF NOT EXISTS juicepos_sessions(
    token_hash TEXT PRIMARY KEY,account_id TEXT NOT NULL REFERENCES juicepos_accounts(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,created_at TEXT NOT NULL
   );
   CREATE INDEX IF NOT EXISTS juicepos_sessions_account_idx ON juicepos_sessions(account_id);
   CREATE TABLE IF NOT EXISTS juicepos_account_state(account_id TEXT PRIMARY KEY REFERENCES juicepos_accounts(id) ON DELETE CASCADE,snapshot_json TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 1,updated_at TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS juicepos_account_backups(id INTEGER PRIMARY KEY AUTOINCREMENT,account_id TEXT NOT NULL REFERENCES juicepos_accounts(id) ON DELETE CASCADE,snapshot_json TEXT NOT NULL,reason TEXT NOT NULL,revision INTEGER NOT NULL,created_at TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS juicepos_account_sync_log(id INTEGER PRIMARY KEY AUTOINCREMENT,account_id TEXT NOT NULL REFERENCES juicepos_accounts(id) ON DELETE CASCADE,device_id TEXT NOT NULL,action TEXT NOT NULL,revision INTEGER NOT NULL,created_at TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS juicepos_shops(id TEXT PRIMARY KEY,name TEXT NOT NULL,created_at TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS juicepos_shop_state(shop_id TEXT PRIMARY KEY REFERENCES juicepos_shops(id),snapshot_json TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 1,updated_at TEXT NOT NULL);
  `);
  const cols=db.pragma('table_info(juicepos_accounts)');
  if(!cols.some(x=>x.name==='role')){db.exec("ALTER TABLE juicepos_accounts ADD COLUMN role TEXT NOT NULL DEFAULT 'staff'");const first=db.prepare('SELECT id FROM juicepos_accounts ORDER BY created_at ASC,id ASC LIMIT 1').get();if(first)db.prepare("UPDATE juicepos_accounts SET role='owner' WHERE id=?").run(first.id)}
  if(!cols.some(x=>x.name==='shop_id'))db.exec('ALTER TABLE juicepos_accounts ADD COLUMN shop_id TEXT');
  if(!cols.some(x=>x.name==='display_name'))db.exec('ALTER TABLE juicepos_accounts ADD COLUMN display_name TEXT');
  if(!cols.some(x=>x.name==='legacy_salt'))db.exec('ALTER TABLE juicepos_accounts ADD COLUMN legacy_salt TEXT');
  if(!cols.some(x=>x.name==='legacy_hash'))db.exec('ALTER TABLE juicepos_accounts ADD COLUMN legacy_hash TEXT');
  const rows=db.prepare('SELECT id,role,shop_id,display_name,created_at FROM juicepos_accounts ORDER BY created_at ASC,id ASC').all();
  if(rows.length){
   const shopId=rows.find(x=>x.shop_id)?.shop_id||crypto.randomUUID(),at=now();
   db.prepare('INSERT OR IGNORE INTO juicepos_shops(id,name,created_at) VALUES(?,?,?)').run(shopId,'JuicePOS',at);
   const update=db.prepare('UPDATE juicepos_accounts SET shop_id=COALESCE(shop_id,?),display_name=COALESCE(display_name,?) WHERE id=?');
   const tx=db.transaction(()=>rows.forEach(x=>update.run(shopId,isManager(x.role)?'المدير':'الموظف',x.id)));tx();
   const state=db.prepare('SELECT snapshot_json FROM juicepos_shop_state WHERE shop_id=?').get(shopId);
   if(!state){
    const legacy=db.prepare('SELECT snapshot_json,revision,updated_at FROM juicepos_account_state WHERE account_id=?').get(rows[0].id)||db.prepare('SELECT snapshot_json,revision,updated_at FROM app_state WHERE id=1').get();
    if(legacy)db.prepare('INSERT OR IGNORE INTO juicepos_shop_state(shop_id,snapshot_json,revision,updated_at) VALUES(?,?,?,?)').run(shopId,legacy.snapshot_json,Number(legacy.revision)||1,legacy.updated_at||at);
   }
   const shopState=db.prepare('SELECT snapshot_json FROM juicepos_shop_state WHERE shop_id=?').get(shopId);
   if(shopState){
    let oldUsers=[];try{oldUsers=JSON.parse(shopState.snapshot_json).users||[]}catch{}
    for(const u of oldUsers){
     const username=normalize(u?.user||'');
     if(!u?.salt||!u?.h||!username||username==='admin'||!(/^[\p{L}\p{N}._-]{3,40}$/u.test(username)))continue;
     if(db.prepare('SELECT id FROM juicepos_accounts WHERE identifier=?').get(username))continue;
     const role=u.role==='admin'?'manager':'staff',id=String(u.id||crypto.randomUUID()),salt=crypto.randomBytes(16).toString('hex'),hash=crypto.randomBytes(64).toString('hex');
     try{db.prepare('INSERT INTO juicepos_accounts(id,identifier,username,password_salt,password_hash,created_at,role,shop_id,display_name,legacy_salt,legacy_hash) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id,username,username,salt,hash,now(),role,shopId,String(u.name||username).slice(0,80),String(u.salt),String(u.h))}catch(error){if(!String(error.code||'').includes('CONSTRAINT'))throw error}
    }
   }
  }
 }
}
function createAccountRouter({pool,db,usePostgres}){
 const router=express.Router();
 const sqliteStatement=(sql,params)=>{const values=[];const text=sql.replace(/\$(\d+)/g,(_m,n)=>{values.push(params[Number(n)-1]);return '?'});return{text,values}};
 const queryOne=async(sql,params=[])=>{if(usePostgres)return (await pool.query(sql,params)).rows[0]||null;const q=sqliteStatement(sql,params);return db.prepare(q.text).get(...q.values)};
 const queryAll=async(sql,params=[])=>{if(usePostgres)return (await pool.query(sql,params)).rows;const q=sqliteStatement(sql,params);return db.prepare(q.text).all(...q.values)};
 const importLegacyUsers=async(shopId,snapshot)=>{
  for(const u of (snapshot?.users||[])){
   const username=normalize(u?.user||'');
   if(!u?.salt||!u?.h||!username||username==='admin'||!(/^[\p{L}\p{N}._-]{3,40}$/u.test(username)))continue;
   const exists=usePostgres?(await pool.query('SELECT id FROM juicepos_accounts WHERE identifier=$1 OR username=$1 OR id=$1',[username])).rows[0]:db.prepare('SELECT id FROM juicepos_accounts WHERE identifier=? OR username=? OR id=?').get(username,username,username);if(exists)continue;
   const role=u.role==='admin'?'manager':'staff',id=String(u.id||crypto.randomUUID()),salt=crypto.randomBytes(16).toString('hex'),hash=crypto.randomBytes(64).toString('hex'),displayName=String(u.name||username).slice(0,80);
   if(usePostgres)await pool.query('INSERT INTO juicepos_accounts(id,identifier,username,password_salt,password_hash,created_at,role,shop_id,display_name,legacy_salt,legacy_hash) VALUES($1,$2,$2,$3,$4,$5,$6,$7,$8,$9,$10)',[id,username,salt,hash,now(),role,shopId,displayName,String(u.salt),String(u.h)]);
   else db.prepare('INSERT INTO juicepos_accounts(id,identifier,username,password_salt,password_hash,created_at,role,shop_id,display_name,legacy_salt,legacy_hash) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id,username,username,salt,hash,now(),role,shopId,displayName,String(u.salt),String(u.h));
  }
 };
 async function insertAccount({identifier,password,displayName,role,shopId}){
  const normalized=normalize(identifier),name=String(displayName||'').trim();
  if(normalized.length<3||normalized.length>120)throw Object.assign(new Error('invalid_identifier'),{status:400});
  const isEmail=normalized.includes('@');
  if(isEmail&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized))throw Object.assign(new Error('invalid_email'),{status:400});
  if(!isEmail&&!/^[\p{L}\p{N}._-]{3,40}$/u.test(normalized))throw Object.assign(new Error('invalid_username'),{status:400});
  if(typeof password!=='string'||password.length<8||password.length>128)throw Object.assign(new Error('weak_password'),{status:400});
  if(!name||name.length>80)throw Object.assign(new Error('invalid_display_name'),{status:400});
  const salt=crypto.randomBytes(16).toString('hex'),passwordHash=(await scrypt(password,salt,64)).toString('hex');
  const id=crypto.randomUUID(),createdAt=now();
  if(usePostgres)await pool.query('INSERT INTO juicepos_accounts(id,identifier,email,username,password_salt,password_hash,created_at,role,shop_id,display_name) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',[id,normalized,isEmail?normalized:null,isEmail?null:normalized,salt,passwordHash,createdAt,role,shopId,name]);
  else db.prepare('INSERT INTO juicepos_accounts(id,identifier,email,username,password_salt,password_hash,created_at,role,shop_id,display_name) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,normalized,isEmail?normalized:null,isEmail?null:normalized,salt,passwordHash,createdAt,role,shopId,name);
  return{id,identifier:normalized,email:isEmail?normalized:null,username:isEmail?null:normalized,displayName:name,role,createdAt};
 }
 async function findAccount(identifier){
  const n=normalize(identifier);
  return queryOne('SELECT id,identifier,email,username,password_salt,password_hash,created_at,role,shop_id,display_name,legacy_salt,legacy_hash FROM juicepos_accounts WHERE identifier=$1 OR email=$1 OR username=$1',[n]);
 }
 async function saveSession(accountId){
  const token=crypto.randomBytes(32).toString('base64url'),tokenHash=sha(token),createdAt=now(),expiresAt=new Date(Date.now()+SESSION_DAYS*86400000).toISOString();
  if(usePostgres)await pool.query('INSERT INTO juicepos_sessions(token_hash,account_id,expires_at,created_at) VALUES($1,$2,$3,$4)',[tokenHash,accountId,expiresAt,createdAt]);
  else db.prepare('INSERT INTO juicepos_sessions(token_hash,account_id,expires_at,created_at) VALUES(?,?,?,?)').run(tokenHash,accountId,expiresAt,createdAt);
  return token;
 }
 async function findSession(token){
  return queryOne('SELECT a.id,a.identifier,a.email,a.username,a.created_at,a.role,a.shop_id,a.display_name FROM juicepos_sessions s JOIN juicepos_accounts a ON a.id=s.account_id WHERE s.token_hash=$1 AND s.expires_at>$2',[sha(token),now()]);
 }
 const requireAccount=async(req,res,next)=>{
  try{const token=(req.get('authorization')||'').replace(/^Bearer\s+/i,'').trim();if(!token||token.length>200)return fail(res,401,'login_required');const account=await findSession(token);if(!account)return fail(res,401,'session_expired');req.account=account;req.accountTokenHash=sha(token);next()}
  catch(error){console.error('Account session lookup failed:',error);fail(res,503,'auth_unavailable')}
 };
 const requireManager=(req,res,next)=>{if(!isManager(req.account?.role))return fail(res,403,'manager_required');next()};
 const getShopState=async(shopId)=>queryOne('SELECT snapshot_json,revision,updated_at FROM juicepos_shop_state WHERE shop_id=$1',[shopId]);
 const recordSync=async(accountId,deviceId,action,revision,at)=>{
  if(usePostgres)await pool.query('INSERT INTO juicepos_account_sync_log(account_id,device_id,action,revision,created_at) VALUES($1,$2,$3,$4,$5)',[accountId,deviceId,action,revision,at]);
  else db.prepare('INSERT INTO juicepos_account_sync_log(account_id,device_id,action,revision,created_at) VALUES(?,?,?,?,?)').run(accountId,deviceId,action,revision,at);
 };
 const safeStaffSnapshot=(snapshot,accountId)=>{
  const s=JSON.parse(JSON.stringify(snapshot||{}));
  s.users=[];
  s.orders=(Array.isArray(s.orders)?s.orders:[]).filter(x=>x&&String(x.u)===accountId);
  if(s.cashDay){const ownToday=s.orders.filter(x=>x.day&&x.day===s.cashDay.date);s.cashDay={date:s.cashDay.date,opening:0,sales:ownToday.reduce((n,x)=>n+(Number(x.cashReceived??x.paid??0)||0),0),startedAt:s.cashDay.startedAt||0,startedBy:'',lastReading:null,lastReadingAt:null};}
  s.cashReadings=(Array.isArray(s.cashReadings)?s.cashReadings:[]).filter(x=>x&&String(x.userId)===accountId);
  s.log=(Array.isArray(s.log)?s.log:[]).filter(x=>x&&String(x.i)===accountId);
  for(const k of ['exp','sum','purchases','shifts','cashMoves','cashHistory','stockLog'])s[k]=[];
  return s;
 };
 const mergeStaffSnapshot=(current,incoming,accountId)=>{
  const next=JSON.parse(JSON.stringify(current||incoming||{})),src=incoming||{};
  const merge=(key,identity,match)=>{const list=Array.isArray(next[key])?next[key]:[],seen=new Set(list.map(x=>String(identity(x))));for(const item of (Array.isArray(src[key])?src[key]:[])){if(item&&match(item)&&!seen.has(String(identity(item)))){list.push(item);seen.add(String(identity(item)))}}next[key]=list};
  merge('orders',x=>x.id,x=>String(x.u)===accountId);
  merge('cashReadings',x=>x.id,x=>String(x.userId)===accountId);
  merge('log',x=>x.id||[x.t,x.i,x.a].join(':'),x=>String(x.i)===accountId);
  return next;
 };
 router.get('/auth/registration-status',async(_req,res)=>{try{const row=await queryOne('SELECT COUNT(*) AS n FROM juicepos_accounts');res.json({ok:true,canRegister:Number(row.n)===0})}catch(error){console.error(error);fail(res,503,'auth_unavailable')}});
 router.post('/auth/register',authLimiter,async(req,res)=>{
  try{
   const row=await queryOne('SELECT id FROM juicepos_accounts LIMIT 1');
   if(row)return fail(res,409,'owner_already_exists');
   const {identifier,password}=req.body||{},id=crypto.randomUUID(),createdAt=now();
   const normalized=normalize(identifier),isEmail=normalized.includes('@'),name='المدير';
   if(normalized.length<3||typeof password!=='string'||password.length<8)return fail(res,400,'invalid_registration');
   const shopId=crypto.randomUUID();
   if(usePostgres)await pool.query('INSERT INTO juicepos_shops(id,name,created_at) VALUES($1,$2,$3)',[shopId,'JuicePOS',createdAt]);
   else db.prepare('INSERT INTO juicepos_shops(id,name,created_at) VALUES(?,?,?)').run(shopId,'JuicePOS',createdAt);
   const account=await insertAccount({identifier,password,displayName:name,role:'owner',shopId});
   const token=await saveSession(account.id);
   const legacy=usePostgres?(await pool.query('SELECT snapshot_json,revision,updated_at FROM app_state WHERE id=1')).rows[0]:db.prepare('SELECT snapshot_json,revision,updated_at FROM app_state WHERE id=1').get();
   let migratedLegacy=false;
   if(legacy){if(usePostgres)await pool.query('INSERT INTO juicepos_shop_state(shop_id,snapshot_json,revision,updated_at) VALUES($1,$2,$3,$4)',[shopId,legacy.snapshot_json,Number(legacy.revision)||1,legacy.updated_at||createdAt]);else db.prepare('INSERT INTO juicepos_shop_state(shop_id,snapshot_json,revision,updated_at) VALUES(?,?,?,?)').run(shopId,legacy.snapshot_json,Number(legacy.revision)||1,legacy.updated_at||createdAt);migratedLegacy=true;await importLegacyUsers(shopId,JSON.parse(legacy.snapshot_json))}
   res.status(201).json({ok:true,token,migratedLegacy,user:{...account}});
  }catch(error){if(error.code==='23505'||error.code==='SQLITE_CONSTRAINT_UNIQUE')return fail(res,409,'account_exists');console.error(error);fail(res,500,'registration_failed')}
 });
 router.post('/auth/login',authLimiter,async(req,res)=>{
  try{
   const {identifier,password,expectedRole}=req.body||{};
   if(typeof identifier!=='string'||typeof password!=='string')return fail(res,400,'missing_credentials');
   const account=await findAccount(identifier);if(!account)return fail(res,401,'invalid_credentials');
   let verified=false;
   if(account.legacy_salt&&account.legacy_hash){
    const normalizedPassword=String(password).replace(/[٠-٩]/g,d=>'٠١٢٣٤٥٦٧٨٩'.indexOf(d));
    const legacy=crypto.createHash('sha256').update(account.legacy_salt+':'+normalizedPassword).digest('hex');
    if(legacy===account.legacy_hash)verified=true;
    else if(account.legacy_hash.startsWith('w')){let h=5381;for(const c of account.legacy_salt+':'+normalizedPassword)h=(h*33^c.charCodeAt(0))>>>0;verified='w'+h===account.legacy_hash}
   }
   if(!verified){const candidate=(await scrypt(password,account.password_salt,64)).toString('hex'),a=Buffer.from(candidate,'hex'),b=Buffer.from(account.password_hash,'hex');verified=a.length===b.length&&crypto.timingSafeEqual(a,b)}
   if(!verified)return fail(res,401,'invalid_credentials');
   if(account.legacy_salt&&account.legacy_hash){
    const salt=crypto.randomBytes(16).toString('hex'),hash=(await scrypt(password,salt,64)).toString('hex');
    if(usePostgres)await pool.query('UPDATE juicepos_accounts SET password_salt=$1,password_hash=$2,legacy_salt=NULL,legacy_hash=NULL WHERE id=$3',[salt,hash,account.id]);
    else db.prepare('UPDATE juicepos_accounts SET password_salt=?,password_hash=?,legacy_salt=NULL,legacy_hash=NULL WHERE id=?').run(salt,hash,account.id);
   }
   if(expectedRole==='manager'&&!isManager(account.role))return fail(res,403,'wrong_account_type');
   if(expectedRole==='staff'&&account.role!=='staff')return fail(res,403,'wrong_account_type');
   if(!['manager','staff'].includes(expectedRole))return fail(res,400,'account_type_required');
   const token=await saveSession(account.id);res.json({ok:true,token,user:publicUser(account)});
  }catch(error){console.error(error);fail(res,500,'login_failed')}
 });
 router.get('/auth/me',requireAccount,(req,res)=>res.json({ok:true,user:publicUser(req.account)}));
 router.post('/auth/change-password',requireAccount,authLimiter,async(req,res)=>{
  try{
   const {currentPassword,newPassword}=req.body||{};
   if(typeof currentPassword!=='string'||typeof newPassword!=='string')return fail(res,400,'missing_password');
   if(newPassword.length<8||newPassword.length>128)return fail(res,400,'weak_password');
   const row=await queryOne('SELECT password_salt,password_hash FROM juicepos_accounts WHERE id=$1',[req.account.id]);
   if(!row)return fail(res,401,'invalid_credentials');
   const candidate=(await scrypt(currentPassword,row.password_salt,64)).toString('hex'),a=Buffer.from(candidate,'hex'),b=Buffer.from(row.password_hash,'hex');
   if(a.length!==b.length||!crypto.timingSafeEqual(a,b))return fail(res,401,'invalid_credentials');
   const salt=crypto.randomBytes(16).toString('hex'),hash=(await scrypt(newPassword,salt,64)).toString('hex');
   if(usePostgres)await pool.query('UPDATE juicepos_accounts SET password_salt=$1,password_hash=$2,legacy_salt=NULL,legacy_hash=NULL WHERE id=$3',[salt,hash,req.account.id]);
   else db.prepare('UPDATE juicepos_accounts SET password_salt=?,password_hash=?,legacy_salt=NULL,legacy_hash=NULL WHERE id=?').run(salt,hash,req.account.id);
   res.json({ok:true});
  }catch(error){console.error(error);fail(res,500,'password_update_failed')}
 });
 router.post('/auth/logout',requireAccount,async(req,res)=>{try{if(usePostgres)await pool.query('DELETE FROM juicepos_sessions WHERE token_hash=$1',[req.accountTokenHash]);else db.prepare('DELETE FROM juicepos_sessions WHERE token_hash=?').run(req.accountTokenHash);res.json({ok:true})}catch(error){console.error(error);fail(res,500,'logout_failed')}});
 router.get('/account/ping',requireAccount,(_req,res)=>res.json({ok:true,service:'JuicePOS shared shop cloud',database:usePostgres?'postgres':'sqlite'}));
 router.get('/accounts',requireAccount,requireManager,async(req,res)=>{
  try{const rows=await queryAll('SELECT id,identifier,email,username,created_at,role,display_name FROM juicepos_accounts WHERE shop_id=$1 ORDER BY created_at ASC',[req.account.shop_id]);res.json({ok:true,accounts:rows.map(publicUser)})}
  catch(error){console.error(error);fail(res,500,'accounts_read_failed')}
 });
 router.post('/accounts',requireAccount,requireManager,authLimiter,async(req,res)=>{
  try{const {identifier,password,displayName,role}=req.body||{};if(!['manager','staff'].includes(role))return fail(res,400,'invalid_role');const account=await insertAccount({identifier,password,displayName,role,shopId:req.account.shop_id});res.status(201).json({ok:true,account})}
  catch(error){if(error.status)return fail(res,error.status,error.message);if(error.code==='23505'||error.code==='SQLITE_CONSTRAINT_UNIQUE')return fail(res,409,'account_exists');console.error(error);fail(res,500,'account_create_failed')}
 });
 router.patch('/accounts/:id/password',requireAccount,requireManager,authLimiter,async(req,res)=>{
  try{const password=req.body?.password;if(typeof password!=='string'||password.length<8||password.length>128)return fail(res,400,'weak_password');const row=await queryOne('SELECT id FROM juicepos_accounts WHERE id=$1 AND shop_id=$2',[req.params.id,req.account.shop_id]);if(!row)return fail(res,404,'account_not_found');const salt=crypto.randomBytes(16).toString('hex'),hash=(await scrypt(password,salt,64)).toString('hex');if(usePostgres){await pool.query('UPDATE juicepos_accounts SET password_salt=$1,password_hash=$2,legacy_salt=NULL,legacy_hash=NULL WHERE id=$3',[salt,hash,row.id]);await pool.query('DELETE FROM juicepos_sessions WHERE account_id=$1',[row.id])}else{db.prepare('UPDATE juicepos_accounts SET password_salt=?,password_hash=?,legacy_salt=NULL,legacy_hash=NULL WHERE id=?').run(salt,hash,row.id);db.prepare('DELETE FROM juicepos_sessions WHERE account_id=?').run(row.id)}res.json({ok:true})}
  catch(error){console.error(error);fail(res,500,'password_reset_failed')}
 });
 router.delete('/accounts/:id',requireAccount,requireManager,async(req,res)=>{
  try{
   if(req.params.id===req.account.id)return fail(res,409,'cannot_delete_self');
   const target=await queryOne('SELECT id,role FROM juicepos_accounts WHERE id=$1 AND shop_id=$2',[req.params.id,req.account.shop_id]);if(!target)return fail(res,404,'account_not_found');
   if(target.role==='owner')return fail(res,409,'owner_protected');
   if(isManager(target.role)){const row=await queryOne("SELECT COUNT(*) AS n FROM juicepos_accounts WHERE shop_id=$1 AND role IN ('owner','manager')",[req.account.shop_id]);if(Number(row.n)<=1)return fail(res,409,'last_manager')}
   if(usePostgres)await pool.query('DELETE FROM juicepos_accounts WHERE id=$1',[target.id]);else db.prepare('DELETE FROM juicepos_accounts WHERE id=?').run(target.id);
   res.json({ok:true});
  }catch(error){console.error(error);fail(res,500,'account_delete_failed')}
 });
 router.get('/account/snapshot',requireAccount,async(req,res)=>{
  try{
   const row=await getShopState(req.account.shop_id);
   if(!row)return res.json({ok:true,exists:false,revision:0,snapshot:null});
   const deviceId=String(req.get('x-device-id')||'unknown').slice(0,100),at=now();
   await recordSync(req.account.id,deviceId,'download',Number(row.revision),at);
   const full=JSON.parse(row.snapshot_json);full.users=[];const snapshot=isManager(req.account.role)?full:safeStaffSnapshot(full,req.account.id);
   res.json({ok:true,exists:true,revision:Number(row.revision),updatedAt:row.updated_at,snapshot});
  }catch(error){console.error(error);fail(res,500,'database_error')}
 });
 router.put('/account/snapshot',requireAccount,async(req,res)=>{
  try{
   const {snapshot,expectedRevision,deviceId}=req.body||{};
   if(!snapshot||typeof snapshot!=='object'||Array.isArray(snapshot))return fail(res,400,'snapshot_must_be_an_object');
   if(!Number.isInteger(expectedRevision)||expectedRevision<0)return fail(res,400,'expectedRevision_must_be_nonnegative');
   const json=JSON.stringify(snapshot);if(Buffer.byteLength(json,'utf8')>8*1024*1024)return fail(res,413,'snapshot_too_large');
   const at=now(),device=String(deviceId||req.get('x-device-id')||'unknown').slice(0,100);
   let result;
   if(usePostgres){
    const client=await pool.connect();
    try{
     await client.query('BEGIN');await client.query('SELECT pg_advisory_xact_lock(781234570)');
     const r=await client.query('SELECT snapshot_json,revision FROM juicepos_shop_state WHERE shop_id=$1 FOR UPDATE',[req.account.shop_id]);
     const current=r.rows[0]||null,revision=current?Number(current.revision):0;
     if(!current&&expectedRevision!==0){await client.query('ROLLBACK');return fail(res,409,'revision_conflict',{currentRevision:revision})}
     if(isManager(req.account.role)&&revision!==expectedRevision){await client.query('ROLLBACK');return fail(res,409,'revision_conflict',{currentRevision:revision})}
     const next=isManager(req.account.role)?JSON.parse(json):mergeStaffSnapshot(JSON.parse(current?.snapshot_json||'{}'),snapshot,req.account.id);next.users=[];
     if(current)await client.query('INSERT INTO juicepos_account_backups(account_id,snapshot_json,reason,revision,created_at) VALUES($1,$2,$3,$4,$5)',[req.account.id,current.snapshot_json,'before-shop-sync',revision,at]);
     const newRevision=revision+1;
     await client.query('INSERT INTO juicepos_shop_state(shop_id,snapshot_json,revision,updated_at) VALUES($1,$2,$3,$4) ON CONFLICT(shop_id) DO UPDATE SET snapshot_json=EXCLUDED.snapshot_json,revision=EXCLUDED.revision,updated_at=EXCLUDED.updated_at',[req.account.shop_id,JSON.stringify(next),newRevision,at]);
     await recordSync(req.account.id,device,'upload',newRevision,at);await client.query('COMMIT');result={revision:newRevision};
    }catch(error){try{await client.query('ROLLBACK')}catch{}throw error}finally{client.release()}
   }else{
    result=db.transaction(()=>{
     const current=db.prepare('SELECT snapshot_json,revision FROM juicepos_shop_state WHERE shop_id=?').get(req.account.shop_id),revision=current?Number(current.revision):0;
     if(!current&&expectedRevision!==0)return{conflict:true,revision};
     if(isManager(req.account.role)&&revision!==expectedRevision)return{conflict:true,revision};
     const next=isManager(req.account.role)?JSON.parse(json):mergeStaffSnapshot(JSON.parse(current?.snapshot_json||'{}'),snapshot,req.account.id);
     if(current)db.prepare('INSERT INTO juicepos_account_backups(account_id,snapshot_json,reason,revision,created_at) VALUES(?,?,?,?,?)').run(req.account.id,current.snapshot_json,'before-shop-sync',revision,at);
     const newRevision=revision+1;db.prepare('INSERT INTO juicepos_shop_state(shop_id,snapshot_json,revision,updated_at) VALUES(?,?,?,?) ON CONFLICT(shop_id) DO UPDATE SET snapshot_json=excluded.snapshot_json,revision=excluded.revision,updated_at=excluded.updated_at').run(req.account.shop_id,JSON.stringify(next),newRevision,at);
     db.prepare('INSERT INTO juicepos_account_sync_log(account_id,device_id,action,revision,created_at) VALUES(?,?,?,?,?)').run(req.account.id,device,'upload',newRevision,at);
     return{conflict:false,revision:newRevision};
    })();
   }
   if(result.conflict)return fail(res,409,'revision_conflict',{currentRevision:result.revision});
   res.json({ok:true,revision:result.revision,updatedAt:at});
  }catch(error){console.error(error);fail(res,500,'database_error')}
 });
 return router;
}
module.exports={initAccountSchema,createAccountRouter};