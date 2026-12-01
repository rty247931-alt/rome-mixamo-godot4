const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('JuicePOSNativeSQLite',{
 getSnapshot:()=>ipcRenderer.invoke('juicepos:sqlite:getSnapshot'),
 setSnapshot:json=>ipcRenderer.invoke('juicepos:sqlite:setSnapshot',json),
 createBackup:(json,reason)=>ipcRenderer.invoke('juicepos:sqlite:createBackup',json,reason)
});
