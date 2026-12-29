/* PORD-01 v1.3.0 — authenticated metadata sync and persistent photo cache. */
(function (global) {
  'use strict';
  const DB_NAME = 'pord-sync-v1', STORE = 'cache';
  const PAUSE_KEY = 'pord-sync-pause-until', USAGE_KEY = 'pord-sync-usage';
  const DAY_LIMIT = 30 * 1024 * 1024; // estimated RPC payload per browser/day, not Supabase billing
  const memory = new Map(), inflightImages = new Map(), photoErrors = new Map();
  let opening, temporaryPause = 0;
  const localGet = k => { try { return localStorage.getItem(k); } catch (_) { return null; } };
  const localSet = (k,v) => { try { localStorage.setItem(k,v); } catch (_) {} };
  const today = () => new Date().toISOString().slice(0,10);
  function usage() {
    try {
      const data=JSON.parse(localGet(USAGE_KEY)||'null');
      if(data && data.day===today())return data;
    } catch (_) {}
    return {day:today(),requests:0,bytes:0,lastSync:0};
  }
  let usageMemory=usage();
  function stats() {
    const saved=usage(), day=today();
    if(usageMemory.day!==day)usageMemory=saved;
    return {day,requests:Math.max(saved.requests||0,usageMemory.requests||0),
      bytes:Math.max(saved.bytes||0,usageMemory.bytes||0),lastSync:Math.max(saved.lastSync||0,usageMemory.lastSync||0)};
  }
  function record(payload, sync=false) {
    const u=stats(); u.requests++;
    if(payload!==undefined) {
      const json=JSON.stringify(payload);
      // Blob counts UTF-8 bytes, rather than JS string code units.
      u.bytes+=new Blob([json]).size;
    }
    if(sync)u.lastSync=Date.now();
    usageMemory=u;localSet(USAGE_KEY,JSON.stringify(u));
  }
  function pauseUntil() {return Math.max(temporaryPause,Number(localGet(PAUSE_KEY))||0);}
  function resumeAfterRestoration(){temporaryPause=0;try{localStorage.removeItem(PAUSE_KEY);}catch(_){} }
  function noteError(err) {
    const status=Number(err&&err.status);
    if(status===402 || /\b402\b|payment required|egress quota/i.test(String(err&&err.message))) {
      temporaryPause=Date.now()+6*3600000;
      localSet(PAUSE_KEY,String(temporaryPause));
    }
  }
  function guard() {
    if(Date.now()<pauseUntil())throw Error('Supabase quota restriction; automatic retry paused until '+new Date(pauseUntil()).toLocaleString());
    if(stats().bytes>=DAY_LIMIT)throw Error('PORD daily download safety limit reached; retries resume tomorrow (UTC).');
    if(global.navigator && navigator.onLine===false)throw Error('Offline');
  }
  function openCache() {
    if(!global.indexedDB)return Promise.resolve(null);
    if(!opening)opening=new Promise(resolve=>{
      try {
        const r=indexedDB.open(DB_NAME,1);
        r.onupgradeneeded=()=>r.result.createObjectStore(STORE);
        r.onsuccess=()=>resolve(r.result);
        r.onerror=r.onblocked=()=>resolve(null);
      }catch(_){resolve(null);}
    });
    return opening;
  }
  async function get(key) {
    if(memory.has(key))return memory.get(key);
    const database=await openCache();if(!database)return null;
    return new Promise(resolve=>{
      try {
        const r=database.transaction(STORE,'readonly').objectStore(STORE).get(key);
        r.onsuccess=()=>{const v=r.result||null;if(v)memory.set(key,v);resolve(v);};
        r.onerror=()=>resolve(null);
      }catch(_){resolve(null);}
    });
  }
  async function put(key,value) {
    memory.set(key,value);
    const database=await openCache();if(!database)return false;
    return new Promise(resolve=>{
      try {
        const tx=database.transaction(STORE,'readwrite');
        tx.objectStore(STORE).put(value,key);
        tx.oncomplete=()=>resolve(true);
        tx.onerror=tx.onabort=()=>resolve(false);
      }catch(_){resolve(false);}
    });
  }
  function snapshotKey(uid,scope){return 'snapshot:'+uid+':'+scope;}
  async function cached(uid,scope) {
    if(!uid)return null;
    const v=await get(snapshotKey(uid,scope));
    return v && v.tables && v.revisions ? v : null;
  }
  // Only use the cached identity if the SDK has not removed its saved session.
  // This is for local display, never for authorizing network requests.
  function savedUid(projectRef) {
    try {
      const obj=JSON.parse(localGet('sb-'+projectRef+'-auth-token')||'null');
      return obj&&obj.user&&obj.user.id?String(obj.user.id):null;
    }catch(_){return null;}
  }
  async function rpc(db,name,args,sync=false) {
    guard();const ctl=new AbortController(),timer=setTimeout(()=>ctl.abort(),20000);
    let response;
    try {
      response=await db.rpc(name,args).abortSignal(ctl.signal);
      if(response.error) {
        const error=new Error(response.error.message||'Database request failed');
        error.status=response.status;error.code=response.error.code;noteError(error);
        throw error;
      }
      record(response.data,sync);return response.data;
    } finally {clearTimeout(timer);}
  }
  async function snapshot(db,uid,scope,tables,previous) {
    const old=previous||await cached(uid,scope);
    const known={};
    for(const t of tables)if(old&&Array.isArray(old.tables[t])&&old.revisions[t])known[t]=old.revisions[t];
    const data=await rpc(db,'pord_sync_snapshot',{p_tables:tables,p_known:known},true);
    if(!data||typeof data!=='object')throw Error('Invalid PORD snapshot');
    const next={tables:{},revisions:{},at:Date.now()},missing=[];
    let changed=!old;
    for(const t of tables) {
      const entry=data[t];
      if(!entry||typeof entry.revision!=='string')throw Error('Incomplete PORD snapshot: '+t);
      if(entry.missing)missing.push(t);
      if(Array.isArray(entry.rows)) {
        next.tables[t]=entry.rows;changed=true;
      }else if(old&&known[t]===entry.revision) {
        next.tables[t]=old.tables[t];
      }else throw Error('Missing changed rows: '+t);
      next.revisions[t]=entry.revision;
    }
    // Persist even if unchanged, for an accurate last successful sync time.
    const durable=await put(snapshotKey(uid,scope),next);
    return {snapshot:next,changed,durable,missing};
  }
  async function background(db,uid,table,id,hash,cachedOnly=false) {
    if(!uid||!id||!hash)return null;
    const key='media:'+uid+':'+table+':'+id, version=key+':'+hash;
    const existing=await get(key);
    if(existing&&existing.hash===hash)return existing.value;
    if(cachedOnly)return null;
    if(inflightImages.has(version))return inflightImages.get(version);
    if((photoErrors.get(version)||0)>Date.now())throw Error('Photo retry delayed');
    const pending=(async()=>{
      try {
        if(!db)throw Error('Offline');
        const value=await rpc(db,'pord_read_background',{p_table:table,p_id:String(id),p_hash:hash});
        if(typeof value!=='string'||!/^data:image\//i.test(value))throw Error('Invalid photo');
        await put(key,{hash,value});return value;
      }catch(e){photoErrors.set(version,Date.now()+5*60000);throw e;}
      finally{inflightImages.delete(version);}
    })();
    inflightImages.set(version,pending);
    return pending;
  }
  global.PordSync={cached,savedUid,snapshot,background,guard,noteError,pauseUntil,resumeAfterRestoration,stats,DAY_LIMIT};
})(window);
