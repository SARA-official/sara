import {AsyncLocalStorage} from 'node:async_hooks'
import {getDatabaseTenantContext} from './DatabaseTenantContext'
import {OperationError} from '../utils/errors'

type Open={tenantId:string;userId:string;accountId:string;messageId:string;requestId:string}
const scope=new AsyncLocalStorage<Open>()
/** Authenticated POST/open and its leased durable consumer restore this exact-message scope; GETs never do. */
export const runWithHumanMailOpen=<T>(identity:Open,work:()=>T)=>{
  if(getDatabaseTenantContext()?.canonicalAgentOperation)throw new OperationError('Human mail-open required.','HUMAN_MAIL_OPEN_REQUIRED',403)
  return scope.run(Object.freeze({...identity}),work)
}
export function requireHumanMailOpen(identity:Open){
  const current=scope.getStore()
  if(getDatabaseTenantContext()?.canonicalAgentOperation||!current||Object.entries(identity).some(([key,value])=>current[key as keyof Open]!==value))
    throw new OperationError('Only a human mail-open action may change provider read state.','HUMAN_MAIL_OPEN_REQUIRED',403)
}
