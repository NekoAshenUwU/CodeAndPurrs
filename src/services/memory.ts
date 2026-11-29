// Durable Memory Jar: browser cache + append-only server writes. Owner actions are explicit.
export type Memory = {
  id: string; text: string; category: string; createdAt: number; updatedAt: number;
  locked?: true; source?: 'ai'|'user'|'legacy'; version?: number; sync?: 'pending'|'saved';
};
type ServerState = { items: Memory[]; tombstones: string[]; accepted?: {inputId:string;id:string|null}[] };
type JarStatus = { phase: 'loading'|'saved'|'pending'|'error'; message: string; localError: boolean };
const KEY='codeandpurrs:memory-jar:items';
const EVENT='codeandpurrs:memory-jar';
let cache: Memory[]=[];
let status: JarStatus={phase:'loading',message:'正在连接服务器存档',localError:false};
let flight: Promise<void>|null=null;
let started=false;
function valid(value: unknown): value is Memory {
  const m=value as Memory;
  return !!m && typeof m.id==='string' && typeof m.text==='string' && typeof m.category==='string';
}
export function loadMemories(): Memory[] {
  if(status.localError && cache.length)return [...cache];
  try {
    const raw=localStorage.getItem(KEY);
    if(raw) {
      const parsed: unknown=JSON.parse(raw);
      if(!Array.isArray(parsed) || !parsed.every(valid)) throw new Error('invalid memory cache');
      cache=parsed.map(m=>({...m,locked:true,source:m.source||'legacy',sync:m.sync||'pending'}));
    }
  } catch {
    status={...status,localError:true,message:'本机记忆读取异常，正在尝试服务器副本'};
  }
  return [...cache];
}
function notify() { window.dispatchEvent(new Event(EVENT)); }
function persist(items: Memory[]) {
  cache=items;
  try {localStorage.setItem(KEY,JSON.stringify(items));status={...status,localError:false};}
  catch {status={...status,localError:true};}
  notify();
}
export const getMemoryStatus=()=>({...status});
export function subscribeMemories(fn:()=>void) {
  window.addEventListener(EVENT,fn);return ()=>window.removeEventListener(EVENT,fn);
}
async function request(path='',body?:unknown): Promise<ServerState & {token?:string}> {
  const response=await fetch('/api/memory-jar'+path,{
    credentials:'same-origin',cache:'no-store',signal:AbortSignal.timeout(15000),
    ...(body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json','X-Memory-Jar':'1'},body:JSON.stringify(body)}),
  });
  if(!response.ok) {
    const data=await response.json().catch(()=>({}));
    throw new Error(data.error || (response.status===401?'请重新登录网页后同步记忆':'服务器存档暂时无法连接'));
  }
  return response.json();
}
function merge(state:ServerState,submitted:string[]=[]) {
  if(!Array.isArray(state.items) || !state.items.every(valid) || !Array.isArray(state.tombstones)) throw new Error('服务器返回的记忆格式异常');
  const remote=new Set(state.items.map(m=>m.id)),dead=new Set(state.tombstones),done=new Set(submitted);
  const local=loadMemories().filter(m=>!remote.has(m.id)&&!dead.has(m.id)&&!done.has(m.id))
    .map(m=>({...m,locked:true as const,sync:'pending' as const}));
  persist([...state.items.map(m=>({...m,locked:true as const,sync:'saved' as const})),...local]
    .sort((a,b)=>b.createdAt-a.createdAt));
}
export function syncMemories():Promise<void> {
  if(flight)return flight;
  flight=(async()=>{
    try {
      merge(await request());
      // Batches preserve every legacy entry; there is no whole-list replacement endpoint.
      let pending=loadMemories().filter(m=>m.sync!=='saved');
      while(pending.length) {
        const batch=pending.slice(0,200);
        const state=await request('/append',{items:batch});
        merge(state,batch.map(m=>m.id));
        pending=loadMemories().filter(m=>m.sync!=='saved');
      }
      status={...status,phase:'saved',message:status.localError?'已存服务器；本机缓存不可用':'已存服务器 · 自动锁定'};
    } catch(error) {
      status={...status,phase:'error',message:(error as Error).message+'；待同步内容请保留此页面'};
    } finally {flight=null;notify();}
  })();
  return flight;
}
export function startMemorySync() {
  if(started)return;
  started=true;loadMemories();void syncMemories();
  window.addEventListener('online',()=>void syncMemories());
  window.addEventListener('focus',()=>void syncMemories());
  window.addEventListener('storage',e=>{if(e.key===KEY || e.key===null)void syncMemories();});
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)void syncMemories();});
  window.setInterval(()=>{if(!document.hidden && status.phase!=='saved')void syncMemories();},30000);
}
export function addMemory(category:string,text:string,source:'ai'|'user'='ai'):Memory|null {
  const body=text.trim();if(!body)return null;
  const cat=category.trim()||'其它',list=loadMemories();
  const dup=list.find(m=>m.category===cat&&m.text===body);
  if(dup){void syncMemories();return dup;}
  const now=Date.now();
  const item:Memory={id:crypto.randomUUID(),text:body,category:cat,source,createdAt:now,updatedAt:now,locked:true,sync:'pending'};
  status={...status,phase:'pending',message:'已锁定，正在存入服务器'};
  persist([item,...list]);void syncMemories();return item;
}
// These functions are only called from confirmed owner actions in MemoryJarPage.
// The AI's [记忆:...] parser only has addMemory; it cannot revise or delete.
async function ownerAction(id:string,action:'delete'|'revise',patch:Partial<Memory>={}) {
  await syncMemories();
  const item=loadMemories().find(m=>m.id===id);
  if(!item || item.sync!=='saved')throw new Error('请等这条记忆存入服务器后再操作');
  const intent=await request('/owner-intent',{id,action});
  const state=await request('/'+encodeURIComponent(id)+'/'+action,{...patch,version:item.version,token:intent.token});
  merge(state,[id]);status={...status,phase:'saved',message:'已存服务器 · 自动锁定'};notify();
}
export const updateMemory=(id:string,patch:Partial<Pick<Memory,'text'|'category'>>)=>ownerAction(id,'revise',patch);
export const removeMemory=(id:string)=>ownerAction(id,'delete');
export function listCategories(list:Memory[]):string[] {
  const count=new Map<string,number>();for(const m of list)count.set(m.category,(count.get(m.category)||0)+1);
  return [...count].sort((a,b)=>b[1]-a[1]).map(([c])=>c);
}
