const {app,BrowserWindow,ipcMain,shell}=require('electron');
const path=require('node:path');
const Database=require('better-sqlite3');
let db;
function validJson(value){if(typeof value!=='string'||!value.trim())return false;try{const x=JSON.parse(value);return !!x&&typeof x==='object'&&!Array.isArray(x)}catch{return false}}
function openDatabase(){
 const file=path.join(app.getPath('userData'),'juicepos.db');
 db=new Database(file);db.pragma('journal_mode = WAL');db.pragma('foreign_keys = ON');
 db.exec(`
 CREATE TABLE IF NOT EXISTS app_state(id INTEGER PRIMARY KEY CHECK(id=1),json TEXT NOT NULL,updated_at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS backups(id INTEGER PRIMARY KEY AUTOINCREMENT,json TEXT NOT NULL,reason TEXT NOT NULL,created_at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS schema_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
 INSERT OR IGNORE INTO schema_meta(key,value) VALUES('schema_version','1');
 `);
}
function registerDatabaseHandlers(){
 ipcMain.handle('juicepos:sqlite:getSnapshot',()=>{const row=db.prepare('SELECT json FROM app_state WHERE id=1').get();return row?row.json:null});
 ipcMain.handle('juicepos:sqlite:setSnapshot',(_event,json)=>{if(!validJson(json))return false;const tx=db.transaction(()=>db.prepare('INSERT INTO app_state(id,json,updated_at) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json,updated_at=excluded.updated_at').run(json,Date.now()));tx();return true});
 ipcMain.handle('juicepos:sqlite:createBackup',(_event,json,reason)=>{if(!validJson(json))return -1;const r=db.prepare('INSERT INTO backups(json,reason,created_at) VALUES(?,?,?)').run(json,String(reason||'backup').slice(0,120),Date.now());return Number(r.lastInsertRowid)});
}
function createWindow(){
 const win=new BrowserWindow({width:1440,height:900,minWidth:900,minHeight:650,autoHideMenuBar:true,backgroundColor:'#edf1f5',webPreferences:{preload:path.join(__dirname,'preload.js'),contextIsolation:true,nodeIntegration:false,sandbox:true}});
 win.loadFile(path.join(__dirname,'www','index.html'));
 win.webContents.setWindowOpenHandler(({url})=>{if(url.startsWith('https://'))shell.openExternal(url);return {action:'deny'}});
}
app.whenReady().then(()=>{openDatabase();registerDatabaseHandlers();createWindow();app.on('activate',()=>{if(BrowserWindow.getAllWindows().length===0)createWindow()})});
app.on('before-quit',()=>{if(db){db.pragma('wal_checkpoint(TRUNCATE)');db.close();db=null}});
app.on('window-all-closed',()=>{if(process.platform!=='darwin')app.quit()});
