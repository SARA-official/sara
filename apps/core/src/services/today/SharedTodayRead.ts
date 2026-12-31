import type { TodayBriefComposer } from './TodayBriefComposer'

const SHARED_READ_TTL_MS = 15_000
const SHARED_READ_MAX_AGE_MS = 120_000
const SHARED_READ_REVISION_ATTEMPTS = 4
type StoredToday = Awaited<ReturnType<TodayBriefComposer['read']>>
type SharedRead<T> = {at:number;revision:string;value?:T;pending?:Promise<T>}

/** One owner/scope entry; expired content is served only with an unchanged current-policy fence. */
export function createSharedTodayRead<T = StoredToday>() {
  const entries=new Map<string,SharedRead<T>>()
  return async (key:string,revision:string,read:()=>Promise<{value:T;revision:string}>,onRefreshError:(error:unknown)=>void) => {
    const now=Date.now()
    for(const [other,entry] of entries)if(other!==key&&!entry.pending&&now-entry.at>=SHARED_READ_MAX_AGE_MS)entries.delete(other)
    let entry=entries.get(key)
    if(!entry||entry.revision!==revision){
      entry={at:now,revision}
      entries.set(key,entry)
    }
    const current=entry
    const refresh=()=>{
      if(current.pending)return current.pending
      const started=Date.now()
      current.pending=Promise.resolve().then(async()=>{
        // The authority revision (wiki admission epoch + calendar containers) moves in bursts while projections run
        // (measured 2026-11-13: ~1 per second); a read that straddles a bump is repeated against the new revision
        // instead of failing the whole Today page. Still fails (409) when the revision keeps moving for all attempts.
        let fresh=await read()
        for(let attempt=1;fresh.revision!==current.revision&&attempt<SHARED_READ_REVISION_ATTEMPTS;attempt++){
          current.revision=fresh.revision
          fresh=await read()
        }
        return fresh
      }).then(fresh=>{
        // Decided 2026-11-13: never an error for data that changed while it was being read. If the revision still
        // moves after the bounded repeats, serve the latest complete read under its own revision (the next request
        // re-checks against the then-current revision); the fence keeps guarding every request that starts afterwards.
        if(fresh.revision!==current.revision)current.revision=fresh.revision
        if(entries.get(key)===current){current.value=fresh.value;current.at=started}
        return fresh.value
      }).finally(()=>{
        current.pending=undefined
        if(!current.value&&entries.get(key)===current)entries.delete(key)
      })
      return current.pending
    }
    if(current.value&&now-current.at<SHARED_READ_MAX_AGE_MS){
      if(now-current.at>=SHARED_READ_TTL_MS)void refresh().catch(onRefreshError)
      return current.value
    }
    return refresh()
  }
}
