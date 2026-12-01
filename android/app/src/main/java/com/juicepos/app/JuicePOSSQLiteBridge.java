package com.juicepos.app;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import android.webkit.JavascriptInterface;
import org.json.JSONObject;
public final class JuicePOSSQLiteBridge {
 private final Store store;
 public JuicePOSSQLiteBridge(Context context){store=new Store(context.getApplicationContext());}
 @JavascriptInterface public synchronized String getSnapshot(){
  try(Cursor c=store.getReadableDatabase().rawQuery("SELECT json FROM app_state WHERE id=1",null)){return c.moveToFirst()?c.getString(0):null;}
  catch(Exception ex){android.util.Log.e("JuicePOSSQLite","Read failed",ex);return null;}
 }
 @JavascriptInterface public synchronized boolean setSnapshot(String json){
  if(!valid(json))return false;SQLiteDatabase db=store.getWritableDatabase();db.beginTransaction();
  try{ContentValues v=new ContentValues();v.put("id",1);v.put("json",json);v.put("updated_at",System.currentTimeMillis());db.insertWithOnConflict("app_state",null,v,SQLiteDatabase.CONFLICT_REPLACE);db.setTransactionSuccessful();return true;}
  catch(Exception ex){android.util.Log.e("JuicePOSSQLite","Write failed",ex);return false;}finally{db.endTransaction();}
 }
 @JavascriptInterface public synchronized long createBackup(String json,String reason){
  if(!valid(json))return -1;ContentValues v=new ContentValues();v.put("json",json);v.put("reason",reason==null?"backup":reason);v.put("created_at",System.currentTimeMillis());
  try{return store.getWritableDatabase().insertOrThrow("backups",null,v);}catch(Exception ex){android.util.Log.e("JuicePOSSQLite","Backup failed",ex);return -1;}
 }
 private boolean valid(String value){if(value==null||value.trim().isEmpty())return false;try{new JSONObject(value);return true;}catch(Exception ex){return false;}}
 private static final class Store extends SQLiteOpenHelper {
  Store(Context context){super(context,"juicepos.db",null,1);setWriteAheadLoggingEnabled(true);}
  @Override public void onConfigure(SQLiteDatabase db){super.onConfigure(db);db.setForeignKeyConstraintsEnabled(true);}
  @Override public void onCreate(SQLiteDatabase db){
   db.execSQL("CREATE TABLE app_state(id INTEGER PRIMARY KEY CHECK(id=1),json TEXT NOT NULL,updated_at INTEGER NOT NULL)");
   db.execSQL("CREATE TABLE backups(id INTEGER PRIMARY KEY AUTOINCREMENT,json TEXT NOT NULL,reason TEXT NOT NULL,created_at INTEGER NOT NULL)");
   db.execSQL("CREATE INDEX idx_backups_created_at ON backups(created_at)");
   db.execSQL("CREATE TABLE schema_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)");
   db.execSQL("INSERT INTO schema_meta(key,value) VALUES('schema_version','1')");
  }
  @Override public void onUpgrade(SQLiteDatabase db,int oldVersion,int newVersion){/* Future migrations must be non-destructive. */}
 }
}
