import {sql,type Kysely} from 'kysely'
import {getDatabase,type Database} from '../config/database'
import { listStoredImapReadFolders, listStoredImapReadRows } from '../db/repositories/emailMessage'
import {imapMailboxService} from './ImapMailboxService'
import {integrationAccountService,type IntegrationAccountRecord} from './IntegrationAccountService'

/**
 * Flag-only phase of the existing IMAP sync; no second job, import, body fetch or provider write.
 *
 * Every run asks each folder which mails are unread (one SEARCH, supported by every server) and reads
 * flags and rows only for mails whose stored state disagrees. There is no client checkpoint that a break,
 * a new UIDVALIDITY or another mailbox could make stale, and local drift is corrected like a server change.
 */
export async function refreshStoredImapReadState(account:IntegrationAccountRecord,db:Kysely<Database>=getDatabase()){
  const current=await db.selectFrom('integration_account').select('id').where('tenant_id','=',account.tenant_id)
    .where('user_id','=',account.user_id).where('id','=',account.id).where('status','=','active').where('provider','=','imap')
    .where('deleted_at','is',null).executeTakeFirst()
  if(!current)return {checked:0,changed:0,concurrent:0,missing:0,complete:false,error_code:'IMAP_ACCOUNT_UNAVAILABLE'}
  const scope={tenantId:account.tenant_id,userId:account.user_id,accountId:account.id}
  const groups=new Map<string,Array<Awaited<ReturnType<typeof listStoredImapReadFolders>>[number]>>()
  let missing=0,checked=0,changed=0,concurrent=0
  for(const row of await listStoredImapReadFolders(db,scope)){
    if(!row.folder||!row.validity){missing+=row.mails;continue}
    missing+=row.mails-row.located
    if(!row.located)continue
    const group=groups.get(row.folder)??[];group.push(row);groups.set(row.folder,group)
  }
  if(!groups.size)return {checked,changed,concurrent,missing,complete:missing===0&&concurrent===0}
  const secret=await integrationAccountService.getImapSecret(account.id)
  const client=await imapMailboxService.createClient({host:String(secret.metadata.host),port:Number(secret.metadata.port||993),
    secure:secret.metadata.secure!==false,username:String(secret.metadata.username||account.account_email),password:secret.password})
  try{
    await client.connect()
    for(const [folder,group] of groups){
      let lock
      try{lock=await client.getMailboxLock(folder,{readOnly:true})}
      catch{for(const generation of group)missing+=generation.located;continue}
      try{
        const validity=client.mailbox?String(client.mailbox.uidValidity):''
        let stored:(typeof group)[number]|undefined
        for(const generation of group){
          if(generation.validity===validity)stored=generation
          else missing+=generation.located
        }
        if(!stored)continue
        const unseen=await client.search({seen:false},{uid:true})
        // A failed search proves nothing about these mails.
        if(!unseen){missing+=stored.located;continue}
        checked+=stored.located
        const unread=new Set(unseen),notUnread=new Set(stored.not_unread)
        const unreadUids=unseen.filter(uid=>notUnread.has(uid))
        // "Not listed as unread" also covers expunged mails: read their flags before marking them read.
        const candidates=[...new Set(stored.not_read)].filter(uid=>!unread.has(uid)),readUids:number[]=[]
        let lost=0
        // All differing identities are covered. Batches bound commands, not the result population.
        for(let offset=0;offset<candidates.length;offset+=500){
          const batch=candidates.slice(offset,offset+500),received=new Set<number>()
          for await(const message of client.fetch(batch,{uid:true,flags:true},{uid:true})){
            received.add(message.uid)
            if(message.flags?.has('\\Seen')===true)readUids.push(message.uid)
          }
          for(const uid of batch)if(!received.has(uid))lost++
        }
        missing+=lost;checked-=lost
        if(!unreadUids.length&&!readUids.length)continue
        const observations=(await listStoredImapReadRows(db,scope,{folder,validity,readUids,unreadUids}))
          .map(row=>({row,seen:row.server_seen}))
        // Never issue STORE/UPDATE commands inside the IMAP fetch iterator.
        for(const {row,seen} of observations){
          const patch=JSON.stringify({seen})
          const result=await db.updateTable('email_message').set({
            flags:sql`coalesce(flags,'{}'::jsonb)||${patch}::jsonb`,
            provider_flags:sql`coalesce(provider_flags,'{}'::jsonb)||${patch}::jsonb`,last_synced_at:new Date(),updated_at:new Date(),
          }).where('tenant_id','=',account.tenant_id).where('user_id','=',account.user_id).where('source_account_id','=',account.id)
            // Compare the database text: a JavaScript Date drops the microseconds and would never match.
            .where('id','=',row.id).where(sql<boolean>`updated_at = ${row.updated_token}::timestamptz`).executeTakeFirst()
          if(Number(result.numUpdatedRows))changed++;else concurrent++
        }
      }finally{lock.release()}
    }
  }finally{await client.logout().catch(()=>client.close())}
  return {checked,changed,concurrent,missing,complete:missing===0&&concurrent===0}
}
