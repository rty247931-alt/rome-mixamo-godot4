const {app,BrowserWindow,ipcMain,shell}=require('electron');
const path=require('node:path');
const Database=require('better-sqlite3');
const {startLanServer}=require('./lan-server');
let db,lan,quitting=false;

// A second launch focuses the existing app instead of starting a second LAN listener.
const hasSingleInstanceLock=app.requestSingleInstanceLock();
if(!hasSingleInstanceLock){
  app.quit();
}else{
  app.on('second-instance',()=>{
    const win=BrowserWindow.getAllWindows()[0];
    if(win){if(win.isMinimized())win.restore();win.show();win.focus();}
  });
}
function validJson(value){if(typeof value!=='string'||!value.trim())return false;try{const x=JSON.parse(value);return !!x&&typeof x==='object'&&!Array.isArray(x)}catch{return false}}
function openDatabase(){
  const file=path.join(app.getPath('userData'),'juicepos.db');
  db=new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(`CREATE TABLE IF NOT EXISTS app_state(id INTEGER PRIMARY KEY CHECK(id=1),json TEXT NOT NULL,updated_at INTEGER NOT NULL);CREATE TABLE IF NOT EXISTS backups(id INTEGER PRIMARY KEY AUTOINCREMENT,json TEXT NOT NULL,reason TEXT NOT NULL,created_at INTEGER NOT NULL);CREATE TABLE IF NOT EXISTS schema_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);INSERT OR IGNORE INTO schema_meta(key,value) VALUES('schema_version','1');`);
}
function registerDatabaseHandlers(){
  ipcMain.handle('juicepos:sqlite:getSnapshot',()=>db.prepare('SELECT json FROM app_state WHERE id=1').get()?.json||null);
  ipcMain.handle('juicepos:sqlite:setSnapshot',(_e,json)=>{
    if(!validJson(json))return false;
    db.prepare('INSERT INTO app_state(id,json,updated_at) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json,updated_at=excluded.updated_at').run(json,Date.now());
    return true;
  });
  ipcMain.handle('juicepos:sqlite:createBackup',(_e,json,reason)=>{
    if(!validJson(json))return -1;
    return Number(db.prepare('INSERT INTO backups(json,reason,created_at) VALUES(?,?,?)').run(json,String(reason||'backup').slice(0,120),Date.now()).lastInsertRowid);
  });
  ipcMain.handle('juicepos:lan:getInfo',()=>lan?.info||null);
}
function installDesktopLanAutofill(win){
  win.webContents.on('did-finish-load',()=>{
    const script=`(()=>{
      if(window.__juiceposDesktopLanAutofill)return;
      window.__juiceposDesktopLanAutofill=true;
      let busy=false;
      const apply=async()=>{
        if(busy)return;
        const url=document.getElementById('lan-url');
        const key=document.getElementById('lan-key');
        if(!url||!key||!window.JuicePOSNativeSQLite?.getLanInfo)return;
        busy=true;
        try{
          const info=await window.JuicePOSNativeSQLite.getLanInfo();
          if(!info)return;
          const cfg=(()=>{try{return JSON.parse(localStorage.getItem('juicepos_lan')||'{}')}catch{return {}}})();
          const hostUrl=(info.addresses&&info.addresses[0])||'';
          if(hostUrl)cfg.url=hostUrl;
          cfg.key=info.key||cfg.key||'';
          localStorage.setItem('juicepos_lan',JSON.stringify(cfg));
          url.value=cfg.url||'';
          key.value=cfg.key||'';
          key.type='text';
          const status=document.getElementById('lan-status');
          if(status)status.textContent=hostUrl?'الكمبيوتر جاهز للربط المحلي. العنوان: '+(info.addresses||[]).join(' — '):'خدمة الاتصال تعمل، لكن لم يتم العثور على عنوان شبكة. اتصل بشبكة Wi-Fi أو Ethernet.';
        }catch(error){console.error('JuicePOS desktop LAN settings:',error)}
        finally{busy=false}
      };
      const root=document.getElementById('app');
      if(root)new MutationObserver(apply).observe(root,{childList:true,subtree:true});
      apply();
    })();`;
    win.webContents.executeJavaScript(script).catch(error=>console.error('Desktop LAN autofill failed:',error));
  });
}
function createWindow(){
  const win=new BrowserWindow({width:1440,height:900,minWidth:900,minHeight:650,autoHideMenuBar:true,backgroundColor:'#edf1f5',webPreferences:{preload:path.join(__dirname,'preload.js'),contextIsolation:true,nodeIntegration:false,sandbox:true}});
  installDesktopLanAutofill(win);
  win.loadFile(path.join(__dirname,'www','index.html'));
  win.webContents.setWindowOpenHandler(({url})=>{if(url.startsWith('https://'))shell.openExternal(url);return {action:'deny'}});
}
if(hasSingleInstanceLock){
  app.whenReady().then(async()=>{
    try{
      openDatabase();
      lan=startLanServer({app,db,onSnapshotUpdated:()=>{
        for(const win of BrowserWindow.getAllWindows())if(!win.isDestroyed())win.webContents.reload();
      }});
      await lan.ready;
      registerDatabaseHandlers();
      createWindow();
      app.on('activate',()=>{if(BrowserWindow.getAllWindows().length===0)createWindow()});
    }catch(error){
      console.error('JuicePOS startup failed:',error);
      const {dialog}=require('electron');
      await dialog.showMessageBox({type:'error',title:'تعذر تشغيل JuicePOS',message:'لم يتمكن البرنامج من بدء خدمة الاتصال المحلي.',detail:String(error?.message||error)+'\\n\\nلم يتم حذف قاعدة البيانات. أغلق البرنامج وأعد المحاولة.'});
      app.quit();
    }
  });
  app.on('before-quit',()=>{
    if(quitting)return;
    quitting=true;
    if(lan?.server)lan.server.close();
    if(db){try{db.pragma('wal_checkpoint(TRUNCATE)');db.close()}catch(error){console.error('Database close failed:',error)}db=null;}
  });
  app.on('window-all-closed',()=>{if(process.platform!=='darwin')app.quit()});
}
