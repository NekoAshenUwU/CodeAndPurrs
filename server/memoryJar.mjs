import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import https from 'node:https';

const digest = (category, text) => createHash('sha256').update(JSON.stringify([category.trim(), text.trim()])).digest('hex');
const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(id);
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
function clean(item) {
  if (!validId(item?.id) || typeof item.text !== 'string' || !item.text.trim() || item.text.length > 20000 ||
      typeof item.category !== 'string' || item.category.length > 100) throw fail('记忆格式不正确');
  return { id: item.id, text: item.text.trim(), category: item.category.trim() || '其它',
    source: ['ai', 'user', 'legacy'].includes(item.source) ? item.source : 'legacy',
    createdAt: Number.isSafeInteger(item.createdAt) && item.createdAt > 0 ? item.createdAt : Date.now() };
}
export function createJarStore(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, 'memories.sqlite'));
  chmodSync(join(directory, 'memories.sqlite'), 0o600);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY, text TEXT NOT NULL, category TEXT NOT NULL, source TEXT NOT NULL,
      createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 1,
      locked INTEGER NOT NULL DEFAULT 1 CHECK(locked=1), deletedAt INTEGER);
    CREATE TABLE IF NOT EXISTS revisions (
      id TEXT NOT NULL, version INTEGER NOT NULL, text TEXT NOT NULL, category TEXT NOT NULL,
      changedAt INTEGER NOT NULL, PRIMARY KEY(id,version));
    CREATE TABLE IF NOT EXISTS blocked (digest TEXT PRIMARY KEY);
    PRAGMA user_version=1;`);
  const active = () => db.prepare('SELECT * FROM memories WHERE deletedAt IS NULL ORDER BY createdAt DESC,id').all()
    .map(({ deletedAt, locked, ...m }) => ({ ...m, locked: true, sync: 'saved' }));
  const state = () => ({ items: active(),
    tombstones: db.prepare('SELECT id FROM memories WHERE deletedAt IS NOT NULL').all().map(m => m.id),
    blocked: db.prepare('SELECT digest FROM blocked').all().map(m => m.digest) });
  const backup = reason => {
    const name = reason === 'daily' ? new Date().toISOString().slice(0,10) : Date.now()+'-'+randomBytes(4).toString('hex');
    const folder = join(directory, 'backups'); mkdirSync(folder, { recursive: true, mode: 0o700 });
    const path = join(folder, reason+'-'+name+'.sqlite');
    if (!existsSync(path)) { db.prepare('VACUUM INTO ?').run(path); chmodSync(path, 0o600); }
  };
  const transact = fn => { db.exec('BEGIN IMMEDIATE'); try { const r=fn();db.exec('COMMIT');return r; } catch(e) {db.exec('ROLLBACK');throw e;} };
  return {
    state, close: () => db.close(),
    append(input) {
      if (!Array.isArray(input) || input.length > 200) throw fail('每批最多保存 200 条');
      const items=input.map(clean);
      const accepted=transact(() => items.map(m => {
        const existing=db.prepare('SELECT * FROM memories WHERE id=?').get(m.id);
        if (existing) return { inputId:m.id, id:existing.deletedAt ? null : existing.id };
        const d=digest(m.category,m.text);
        if(db.prepare('SELECT 1 FROM blocked WHERE digest=?').get(d)) return {inputId:m.id,id:null};
        const duplicate=db.prepare('SELECT id FROM memories WHERE category=? AND text=? AND deletedAt IS NULL').get(m.category,m.text);
        if(duplicate) return {inputId:m.id,id:duplicate.id};
        const now=Date.now();
        db.prepare('INSERT INTO memories(id,text,category,source,createdAt,updatedAt) VALUES(?,?,?,?,?,?)')
          .run(m.id,m.text,m.category,m.source,m.createdAt,now);
        db.prepare('INSERT INTO revisions VALUES(?,?,?,?,?)').run(m.id,1,m.text,m.category,now);
        return {inputId:m.id,id:m.id};
      }));
      backup('daily');
      return {...state(),accepted};
    },
    owner(id, action, body) {
      if(!validId(id)) throw fail('记忆编号不正确');
      const old=db.prepare('SELECT * FROM memories WHERE id=? AND deletedAt IS NULL').get(id);
      if(!old) throw fail('这条记忆已删除或不存在',404);
      if(body.version !== old.version) throw fail('另一窗口已修改，请刷新后再操作',409);
      const revised=action==='revise' ? clean({...old,...body,id}) : null;
      backup('before-owner-change');
      transact(() => {
        // Block old content too: a stale browser may try to re-import it under another ID.
        for(const row of db.prepare('SELECT text,category FROM revisions WHERE id=?').all(id))
          db.prepare('INSERT OR IGNORE INTO blocked VALUES(?)').run(digest(row.category,row.text));
        const now=Date.now();
        if(action==='delete') {
          db.prepare("UPDATE memories SET text='',category='',deletedAt=?,updatedAt=?,version=version+1 WHERE id=?").run(now,now,id);
          db.prepare('DELETE FROM revisions WHERE id=?').run(id);
        } else {
          db.prepare('UPDATE memories SET text=?,category=?,updatedAt=?,version=version+1 WHERE id=?')
            .run(revised.text,revised.category,now,id);
          db.prepare('INSERT INTO revisions VALUES(?,?,?,?,?)').run(id,old.version+1,revised.text,revised.category,now);
        }
      });
      return state();
    }
  };
}

// Reuse the site's existing Basic login. The fixed, local nginx request checks the
// protected static entry, not an API route; no credentials in code, logs or URLs.
export function verifyJarAccess(req) {
  const authorization=String(req.headers.authorization || '');
  if(!authorization.startsWith('Basic ') || authorization.length>4096) return Promise.resolve(false);
  return new Promise(resolve => {
    const check=https.request({ hostname:'127.0.0.1',port:443,servername:'nekopurrs.uk',
      path:'/index.html',method:'HEAD',headers:{Host:'nekopurrs.uk',Authorization:authorization} },
      response => {response.resume();resolve(response.statusCode===200);});
    check.setTimeout(4000,()=>check.destroy());
    check.on('error',()=>resolve(false));check.end();
  });
}
export function createJarHandler({ directory='/var/lib/codeandpurrs/memory-jar', verify=verifyJarAccess }={}) {
  let store;
  const approvals=new Map();
  const reply=(res,status,body) => {res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(body));};
  return async (req,res,url) => {
    try {
      if(!await verify(req)) {res.writeHead(401,{'WWW-Authenticate':'Basic realm="neko purrs"','Cache-Control':'no-store'});res.end();return;}
      if(req.method!=='GET') {
        if(req.headers['x-memory-jar']!=='1' || (req.headers.origin && !['https://nekopurrs.uk','https://www.nekopurrs.uk'].includes(req.headers.origin)) ||
          req.headers['sec-fetch-site']==='cross-site') throw fail('请从记忆罐头页面操作',403);
        if(!String(req.headers['content-type']||'').startsWith('application/json')) throw fail('需要 JSON 请求',415);
      }
      store ||= createJarStore(directory);
      if(url.pathname==='/api/memory-jar' && req.method==='GET') {reply(res,200,store.state());return;}
      let raw=''; for await(const chunk of req) {raw+=chunk; if(Buffer.byteLength(raw)>5_000_000) throw fail('请求过大',413);}
      const body=raw ? JSON.parse(raw) : {};
      if(url.pathname==='/api/memory-jar/append' && req.method==='POST') {reply(res,200,store.append(body.items));return;}
      if(url.pathname==='/api/memory-jar/owner-intent' && req.method==='POST') {
        if(!validId(body.id) || !['delete','revise'].includes(body.action)) throw fail('操作不正确');
        for(const [k,v] of approvals) if(v.expires<Date.now()) approvals.delete(k);
        if(approvals.size>1000) throw fail('请稍后再试',429);
        const token=randomBytes(24).toString('hex');
        const principal=createHash('sha256').update(String(req.headers.authorization||'')).digest('hex');
        approvals.set(token,{id:body.id,action:body.action,principal,expires:Date.now()+60000});
        reply(res,200,{token});return;
      }
      const match=url.pathname.match(/^\/api\/memory-jar\/([a-zA-Z0-9_-]+)\/(delete|revise)$/);
      if(match && req.method==='POST') {
        const approval=approvals.get(body.token);approvals.delete(body.token);
        const principal=createHash('sha256').update(String(req.headers.authorization||'')).digest('hex');
        if(!approval || approval.expires<Date.now() || approval.principal!==principal ||
          approval.id!==match[1] || approval.action!==match[2]) throw fail('请在页面确认后再操作',403);
        reply(res,200,store.owner(match[1],match[2],body));return;
      }
      throw fail('记忆罐头不支持此操作',405);
    } catch(error) {
      const status=error.status || (error instanceof SyntaxError ? 400 : 503);
      reply(res,status,{error:status===503 ? '服务器存档暂时不可用，记忆仍待同步，请勿清除本地数据' : error.message});
    }
  };
}
export const handleMemoryJarRequest=createJarHandler();
