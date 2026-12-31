import { countStoredInboxMessages } from '../db/repositories/emailMessage'
import {sql} from 'kysely'
import {getDatabase} from '../config/database'
import {integrationAccountService,type IntegrationAccountRecord} from './IntegrationAccountService'
import {createMicrosoftGraphClient} from './MicrosoftEmailService'
import {GmailService} from './GmailService'
import {imapMailboxService} from './ImapMailboxService'

/** Called only inside the existing mail sync. GET reads the persisted observation. */
export async function captureInboxUnreadCount(account:IntegrationAccountRecord){
  let observation:Record<string,unknown>
  let stored:Record<string,unknown>
  try{
    const result = await countStoredInboxMessages({
      tenantId: account.tenant_id, userId: account.user_id, accountId: account.id,
    })
    stored={...result.rows[0],as_of:new Date().toISOString(),error:null}
  }catch{stored={error:'STORED_INBOX_COUNT_UNAVAILABLE',last_attempt_at:new Date().toISOString()}}
  try{
    let unread:unknown,total:unknown
    if(account.provider==='google'){
      const token=await integrationAccountService.getValidAccessToken(account)
      const counts=await new GmailService().getInboxCounts(token)
      unread=counts.unread;total=counts.total
    }else if(account.provider==='microsoft'){
      const token=await integrationAccountService.getValidAccessToken(account)
      const folder=await createMicrosoftGraphClient(token).api('/me/mailFolders/inbox')
        .select('unreadItemCount,totalItemCount').get()
      unread=folder.unreadItemCount;total=folder.totalItemCount
    }else if(account.provider==='imap'){
      const secret=await integrationAccountService.getImapSecret(account.id)
      const client=await imapMailboxService.createClient({host:String(secret.metadata.host),port:Number(secret.metadata.port||993),
        secure:secret.metadata.secure!==false,username:String(secret.metadata.username||account.account_email),password:secret.password})
      try{
        await client.connect()
        const status=await client.status('INBOX',{unseen:true,messages:true})
        unread=status.unseen;total=status.messages
      }finally{await client.logout().catch(()=>client.close())}
    }else return
    if(!Number.isSafeInteger(unread)||!Number.isSafeInteger(total)||Number(unread)<0||Number(total)<Number(unread))
      throw new Error('INBOX_COUNTER_UNAVAILABLE')
    observation={unread,total,as_of:new Date().toISOString(),last_error:null}
  }catch{
    // Keep the last successful count and its original clock; never substitute a stored partial count.
    observation={last_attempt_at:new Date().toISOString(),last_error:'INBOX_COUNTER_UNAVAILABLE'}
  }
  await sql`UPDATE integration_account SET delta_cursor=jsonb_set(coalesce(delta_cursor,'{}'::jsonb),
    '{__inbox_count}',coalesce(delta_cursor->'__inbox_count','{}'::jsonb)||${JSON.stringify(observation)}::jsonb||
      jsonb_build_object('stored',coalesce(delta_cursor#>'{__inbox_count,stored}','{}'::jsonb)||${JSON.stringify(stored)}::jsonb),true)
    WHERE tenant_id=${account.tenant_id}::uuid AND user_id=${account.user_id}::uuid AND id=${account.id}::uuid
      AND status='active' AND deleted_at IS NULL`.execute(getDatabase())
  return observation
}
