const {spawn}=require('node:child_process'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto');
(async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'juicepos-api-')),port=31000+Math.floor(Math.random()*15000),key='test-key-'+crypto.randomBytes(32).toString('hex');
 const child=spawn(process.execPath,[path.join(__dirname,'server.js')],{env:{...process.env,PORT:String(port),HOST:'127.0.0.1',DB_PATH:path.join(dir,'test.db'),JUICEPOS_API_KEY:key},stdio:['ignore','pipe','pipe']});
 let output='';child.stdout.on('data',x=>output+=x.toString());child.stderr.on('data',x=>output+=x.toString());
 const base='http://127.0.0.1:'+port,headers={'Content-Type':'application/json',Authorization:'Bearer '+key,'X-Device-Id':'test-device'};
 const post=(url,body,auth)=>fetch(base+url,{method:'POST',headers:{'Content-Type':'application/json',...(auth?{Authorization:'Bearer '+auth}:{})},body:JSON.stringify(body)});
 const login=async(identifier,password,expectedRole)=>{const r=await post('/api/v1/auth/login',{identifier,password,expectedRole});const body=await r.json();assert.equal(r.status,200,JSON.stringify(body)+'\n'+output);return body};
 try{
  let ready=false;for(let i=0;i<80;i++){try{const r=await fetch(base+'/health');if(r.ok){ready=true;break}}catch{}await new Promise(r=>setTimeout(r,250))}
  assert.equal(ready,true,'server did not become healthy. '+output);
  let r=await fetch(base+'/api/v1/ping',{headers});assert.equal(r.status,200);assert.equal((await r.json()).database,'sqlite');
  const legacyPassword=(salt,password)=>crypto.createHash('sha256').update(salt+':'+password).digest('hex');
  const snapshot={
   store:{name:'محل العصير الأصلي',cur:'ج.م'},
   categories:[],items:[{id:'juice1',name:'عصير قصب',price:15}],ings:[],
   users:[
    {id:'ahmed-legacy-id',name:'أحمد',user:'ahmed',role:'admin',salt:'salt-ahmed',h:legacyPassword('salt-ahmed','AhmedPass123!')},
    {id:'mahmoud-legacy-id',name:'محمود',user:'mahmoud',role:'cashier',salt:'salt-mahmoud',h:legacyPassword('salt-mahmoud','MahmoudPass123!')}
   ],
   orders:[
    {id:'ahmed-order-old',u:'ahmed-legacy-id',un:'أحمد',day:'2026-12-02',total:50,paid:50,cashReceived:50,lines:[]},
    {id:'mahmoud-order-old',u:'mahmoud-legacy-id',un:'محمود',day:'2026-12-02',total:80,paid:80,cashReceived:80,lines:[]}
   ],cashDay:{date:'2026-12-02',opening:100,sales:130,startedBy:'مدير',lastReading:230},
   exp:[{id:'private-expense',n:'مصروف إداري',a:100}],cashReadings:[],log:[],sum:[]
  };
  r=await fetch(base+'/api/v1/snapshot',{method:'PUT',headers,body:JSON.stringify({snapshot,expectedRevision:0,deviceId:'legacy-device'})});assert.equal(r.status,200);
  r=await fetch(base+'/api/v1/auth/registration-status');assert.equal((await r.json()).canRegister,true);
  r=await post('/api/v1/auth/register',{identifier:'Abdo',password:'AbdoStrongPass123!'});const registered=await r.json();assert.equal(r.status,201,JSON.stringify(registered)+' '+output);assert.equal(registered.user.role,'owner');assert.equal(registered.migratedLegacy,true);const ownerToken=registered.token;
  const ownerHeaders={...headers,Authorization:'Bearer '+ownerToken};
  r=await fetch(base+'/api/v1/auth/me',{headers:ownerHeaders});assert.equal(r.status,200);assert.equal((await r.json()).user.identifier,'abdo');
  r=await fetch(base+'/api/v1/account/snapshot',{headers:ownerHeaders});let cloud=await r.json();assert.equal(cloud.exists,true);assert.equal(cloud.snapshot.store.name,'محل العصير الأصلي');assert.deepEqual(cloud.snapshot.users,[]);
  const ahmed=await login('AHMED','AhmedPass123!','manager');assert.equal(ahmed.user.role,'manager');assert.equal(ahmed.user.id,'ahmed-legacy-id');
  const mahmoud=await login('mahmoud','MahmoudPass123!','staff');assert.equal(mahmoud.user.role,'staff');assert.equal(mahmoud.user.id,'mahmoud-legacy-id');
  r=await post('/api/v1/auth/login',{identifier:'mahmoud',password:'MahmoudPass123!',expectedRole:'manager'});assert.equal(r.status,403);
  r=await post('/api/v1/auth/login',{identifier:'ahmed',password:'AhmedPass123!',expectedRole:'staff'});assert.equal(r.status,403);
  const ahmedHeaders={...headers,Authorization:'Bearer '+ahmed.token},mahmoudHeaders={...headers,Authorization:'Bearer '+mahmoud.token};
  r=await fetch(base+'/api/v1/accounts',{headers:mahmoudHeaders});assert.equal(r.status,403);
  r=await post('/api/v1/accounts',{displayName:'مدير جديد',identifier:'manager2',password:'ManagerPass123!',role:'manager'},ownerToken);assert.equal(r.status,201);const addedManager=(await r.json()).account;assert.equal(addedManager.role,'manager');
  r=await post('/api/v1/accounts',{displayName:'موظف جديد',identifier:'cashier2',password:'CashierPass123!',role:'staff'},ownerToken);assert.equal(r.status,201);const addedStaff=(await r.json()).account;assert.equal(addedStaff.role,'staff');
  r=await fetch(base+'/api/v1/accounts',{headers:ownerHeaders});let accounts=await r.json();assert.equal(r.status,200);assert.ok(accounts.accounts.some(x=>x.id==='ahmed-legacy-id'));assert.ok(accounts.accounts.some(x=>x.id===addedManager.id));assert.ok(accounts.accounts.some(x=>x.id===addedStaff.id));
  r=await fetch(base+'/api/v1/account/snapshot',{headers:mahmoudHeaders});let privateView=await r.json();assert.equal(privateView.snapshot.orders.length,1);assert.equal(privateView.snapshot.orders[0].id,'mahmoud-order-old');assert.equal(privateView.snapshot.exp.length,0);assert.equal(privateView.snapshot.sum.length,0);assert.equal(privateView.snapshot.cashDay.opening,0);assert.equal(privateView.snapshot.cashDay.sales,80);assert.equal(privateView.snapshot.cashDay.lastReading,null);assert.deepEqual(privateView.snapshot.users,[]);
  const forged={...privateView.snapshot,store:{name:'تم العبث'},orders:[...privateView.snapshot.orders,{id:'mahmoud-order-new',u:'mahmoud-legacy-id',un:'محمود',total:20,paid:20,lines:[]},{id:'forged-ahmed-order',u:'ahmed-legacy-id',un:'أحمد',total:999,paid:999,lines:[]}],exp:[{id:'fake',a:9999}]};
  r=await fetch(base+'/api/v1/account/snapshot',{method:'PUT',headers:mahmoudHeaders,body:JSON.stringify({snapshot:forged,expectedRevision:0,deviceId:'mahmoud-phone'})});assert.equal(r.status,200,await r.text());
  r=await fetch(base+'/api/v1/account/snapshot',{headers:mahmoudHeaders});privateView=await r.json();assert.equal(privateView.snapshot.orders.length,2);assert.ok(privateView.snapshot.orders.every(x=>String(x.u)==='mahmoud-legacy-id'));assert.equal(privateView.snapshot.exp.length,0);
  r=await fetch(base+'/api/v1/account/snapshot',{headers:ownerHeaders});cloud=await r.json();assert.equal(cloud.snapshot.store.name,'محل العصير الأصلي');assert.ok(cloud.snapshot.orders.some(x=>x.id==='mahmoud-order-new'));assert.ok(!cloud.snapshot.orders.some(x=>x.id==='forged-ahmed-order'));assert.equal(cloud.snapshot.exp[0].id,'private-expense');
  r=await fetch(base+'/api/v1/accounts/'+encodeURIComponent(registered.user.id),{method:'DELETE',headers:ahmedHeaders});assert.equal(r.status,409);assert.equal((await r.json()).error,'owner_protected');
  r=await fetch(base+'/api/v1/accounts/'+encodeURIComponent(addedManager.id),{method:'DELETE',headers:mahmoudHeaders});assert.equal(r.status,403);
  r=await fetch(base+'/api/v1/accounts/'+encodeURIComponent(addedStaff.id)+'/password',{method:'PATCH',headers:ownerHeaders,body:JSON.stringify({password:'ResetPass123!'})});assert.equal(r.status,200);
  r=await post('/api/v1/auth/login',{identifier:'cashier2',password:'CashierPass123!',expectedRole:'staff'});assert.equal(r.status,401);
  r=await post('/api/v1/auth/login',{identifier:'cashier2',password:'ResetPass123!',expectedRole:'staff'});assert.equal(r.status,200);
  r=await fetch(base+'/api/v1/auth/change-password',{method:'POST',headers:ownerHeaders,body:JSON.stringify({currentPassword:'AbdoStrongPass123!',newPassword:'AbdoNewStrong456!'})});assert.equal(r.status,200);
  r=await post('/api/v1/auth/login',{identifier:'abdo',password:'AbdoStrongPass123!',expectedRole:'manager'});assert.equal(r.status,401);
  r=await post('/api/v1/auth/login',{identifier:'abdo',password:'AbdoNewStrong456!',expectedRole:'manager'});assert.equal(r.status,200);
  r=await fetch(base+'/api/v1/auth/registration-status');assert.equal((await r.json()).canRegister,false);
  r=await post('/api/v1/auth/register',{identifier:'public-new',password:'PublicPass123!'});assert.equal(r.status,409);
  r=await fetch(base+'/api/v1/auth/logout',{method:'POST',headers:ownerHeaders,body:'{}'});assert.equal(r.status,200);
  console.log('JuicePOS tests passed: owner preservation, legacy staff migration, multi-manager/staff login, role enforcement, shared shop data, employee-private records, safe staff writes, account administration, password reset and registration lock.');
 }finally{child.kill();await new Promise(r=>setTimeout(r,300));fs.rmSync(dir,{recursive:true,force:true})}
})().catch(e=>{console.error(e);process.exit(1)});
