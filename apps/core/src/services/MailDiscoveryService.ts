import { Resolver } from 'node:dns/promises'
import type { SrvRecord } from 'node:dns'
import { domainToASCII } from 'node:url'
import https from 'node:https'
import { XMLParser, XMLValidator } from 'fast-xml-parser'
import { mailSetupDiscoveryRequestSchema, type MailSetupDiscoveryResponse } from '@sara/contracts'
import { getMailSetupProviderProfile } from './mailSetupProviderProfiles'
import { planMailServerConnection, findMailServerConnectError } from './mailServerConnectGuard'

type Candidate = MailSetupDiscoveryResponse['candidates'][number]
type Probe = MailSetupDiscoveryResponse['probes'][number]
interface DiscoveryPorts {
  fetchConfig?: (url: URL, signal: AbortSignal) => Promise<{status:number;body:string}>
  srv?: (name:string, signal:AbortSignal) => Promise<SrvRecord[]>
  plan?: typeof planMailServerConnection
}
const MAX_XML_BYTES=256*1024
const array=(value:any):any[]=>value===undefined?[]:Array.isArray(value)?value:[value]
const failure=(code:'MAIL_DISCOVERY_BLOCKED'|'MAIL_DISCOVERY_INVALID'|'MAIL_DISCOVERY_UNAVAILABLE')=>Object.assign(new Error(code),{code})
function publicConfigUrl(value:string|URL):URL {
  const url=new URL(value)
  if(url.protocol!=='https:'||url.username||url.password||url.hash||url.search||url.port&&url.port!=='443')throw failure('MAIL_DISCOVERY_BLOCKED')
  return url
}
/** A discovery deadline must also bound DNS, before any socket may be created. */
function bounded<T>(work:Promise<T>,signal:AbortSignal):Promise<T> {
  return new Promise((resolve,reject)=>{
    const abort=()=>{cleanup();reject(failure('MAIL_DISCOVERY_UNAVAILABLE'))}
    const cleanup=()=>signal.removeEventListener('abort',abort)
    if(signal.aborted){work.catch(()=>undefined);abort();return}
    signal.addEventListener('abort',abort,{once:true})
    work.then(value=>{cleanup();resolve(value)},error=>{cleanup();reject(error)})
  })
}
/** Fixed HTTPS reads only; the existing mail guard supplies the pinned IP and TLS hostname. */
export async function fetchMailAutoconfig(url:URL,signal:AbortSignal):Promise<{status:number;body:string}> {
  let current=publicConfigUrl(url)
  for(let redirects=0;redirects<=3;redirects++){
    signal.throwIfAborted()
    const plan=await bounded(planMailServerConnection({protocol:'autoconfig',host:current.hostname,port:443,secure:true}),signal)
    signal.throwIfAborted()
    const response=await new Promise<{status:number;body:string;location?:string}>((resolve,reject)=>{
      const req=https.request({host:plan.host,port:443,servername:plan.servername,method:'GET',path:current.pathname,
        headers:{host:current.hostname,accept:'application/xml,text/xml;q=0.9','accept-encoding':'identity'},
        rejectUnauthorized:true,minVersion:'TLSv1.2',agent:false,signal},res=>{
        if(res.statusCode&&res.statusCode>=300&&res.statusCode<400){res.destroy();resolve({status:res.statusCode,body:'',location:typeof res.headers.location==='string'?res.headers.location:undefined});return}
        if(res.headers['content-encoding']&&res.headers['content-encoding']!=='identity'){res.destroy();reject(failure('MAIL_DISCOVERY_INVALID'));return}
        const declared=Number(res.headers['content-length']??0)
        if(declared>MAX_XML_BYTES){res.destroy();reject(failure('MAIL_DISCOVERY_INVALID'));return}
        let bytes=0;const chunks:Buffer[]=[]
        res.on('data',(chunk:Buffer)=>{bytes+=chunk.length;if(bytes>MAX_XML_BYTES){res.destroy(failure('MAIL_DISCOVERY_INVALID'));return}chunks.push(chunk)})
        res.on('error',reject)
        res.on('end',()=>resolve({status:res.statusCode??0,body:Buffer.concat(chunks).toString('utf8')}))
      })
      req.on('error',reject);req.end()
    })
    if(response.status>=300&&response.status<400){
      if(!response.location||redirects===3)throw failure('MAIL_DISCOVERY_INVALID')
      current=publicConfigUrl(new URL(response.location,current));continue
    }
    return response
  }
  throw failure('MAIL_DISCOVERY_INVALID')
}
async function mailSrv(name:string,signal:AbortSignal):Promise<SrvRecord[]> {
  const resolver=new Resolver({timeout:3000,tries:1}),cancel=()=>resolver.cancel()
  if(signal.aborted)throw failure('MAIL_DISCOVERY_UNAVAILABLE')
  signal.addEventListener('abort',cancel,{once:true})
  try{return await bounded(resolver.resolveSrv(name),signal)}finally{signal.removeEventListener('abort',cancel)}
}
/** Parse data fields only. DTD/entities are rejected before the existing XML parser is invoked. */
export function parseMailAutoconfig(body:string,email:string):{candidates:Candidate[];rejected:number} {
  if(Buffer.byteLength(body,'utf8')>MAX_XML_BYTES||/<!DOCTYPE|<!ENTITY/i.test(body)||XMLValidator.validate(body)!==true)throw failure('MAIL_DISCOVERY_INVALID')
  const doc=new XMLParser({ignoreAttributes:false,parseTagValue:false,processEntities:false,maxNestedTags:32}).parse(body)
  const domain=domainToASCII(email.slice(email.lastIndexOf('@')+1)).toLowerCase(),local=email.slice(0,email.lastIndexOf('@'))
  const candidates:Candidate[]=[];let rejected=0
  for(const provider of array(doc.clientConfig?.emailProvider))for(const server of array(provider.incomingServer)){
    if(server['@_type']!=='imap')continue
    const host=String(server.hostname??'').trim().replace(/\.$/,'').toLowerCase(),port=Number(server.port),mode=String(server.socketType??'')
    const username=String(server.username??'').replaceAll('%EMAILADDRESS%',email).replaceAll('%EMAILLOCALPART%',local).replaceAll('%EMAILDOMAIN%',domain)
    const auth=array(server.authentication).map(String)
    if(!host||!username||username!==email&&username!==local||!auth.some(value=>value==='password-cleartext'||value==='password-encrypted')||
      !(port===993&&mode==='SSL'||port===143&&mode==='STARTTLS')){rejected++;continue}
    candidates.push({host,port:port as 143|993,secure:mode==='SSL',username,source:'autoconfig',priority:null})
  }
  return {candidates,rejected}
}
function outcome(error:unknown):Probe['outcome'] {
  const code=(error as {code?:unknown})?.code
  if(findMailServerConnectError(error)||code==='MAIL_DISCOVERY_BLOCKED')return 'blocked'
  if(code==='MAIL_DISCOVERY_INVALID')return 'invalid'
  if(code==='ENOTFOUND'||code==='ENODATA')return 'not_found'
  return 'unavailable'
}
const empty=():MailSetupDiscoveryResponse=>({status:'manual',profile_id:null,profile_revision:null,oauth_provider:null,imap:null,password_hint:null,source:'none',candidates:[],limitations:[],probes:[]})
function select(candidates:Candidate[]):Candidate|null {
  const tls=candidates.filter(candidate=>candidate.secure),secured=tls.length?tls:candidates
  const priority=Math.min(...secured.map(candidate=>candidate.priority??0))
  const preferred=secured.filter(candidate=>(candidate.priority??0)===priority)
  return new Set(preferred.map(candidate=>`${candidate.host}:${candidate.port}:${candidate.username}`)).size===1?(preferred[0]??null):null
}
/** Profile -> published HTTPS config/ISPDB -> SRV. No guessed mail hosts, MX or credentials. */
export class MailDiscoveryService {
  constructor(private readonly ports:DiscoveryPorts={}){}
  async discover(address:string,parentSignal?:AbortSignal):Promise<MailSetupDiscoveryResponse>{
    const email=mailSetupDiscoveryRequestSchema.parse({email:address}).email
    const domain=domainToASCII(email.slice(email.lastIndexOf('@')+1)).toLowerCase()
    if(!domain||!domain.includes('.')||!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]+$/.test(domain))throw failure('MAIL_DISCOVERY_INVALID')
    const result=empty(),profile=getMailSetupProviderProfile(domain)
    if(profile)return {...result,status:profile.status,profile_id:profile.profile_id,profile_revision:profile.profile_revision,
      oauth_provider:profile.oauth_provider,imap:profile.imap?{...profile.imap,username:email}:null,password_hint:profile.password_hint,
      source:'profile',limitations:profile.imap?['Stored provider preset only; connection, certificate and authentication are checked by the existing connect path.']:[]}
    const deadline=AbortSignal.timeout(20000),signal=parentSignal?AbortSignal.any([parentSignal,deadline]):deadline
    const plan=this.ports.plan??planMailServerConnection
    const admit=async(candidates:Candidate[])=>{
      const admitted:Candidate[]=[];let blocked=0
      for(const candidate of candidates){
        try{signal.throwIfAborted();await bounded(plan({protocol:'imap',host:candidate.host,port:candidate.port,secure:candidate.secure}),signal);admitted.push(candidate)}catch{blocked++}
      }
      if(blocked)result.limitations.push(`${blocked} of ${candidates.length} advertised IMAP candidates not admitted by current address/TLS/deadline policy; no login attempted.`)
      const unique=new Map<string,Candidate>()
      for(const candidate of admitted){const key=`${candidate.host}:${candidate.port}:${candidate.username}`,previous=unique.get(key);if(!previous||(candidate.priority??0)<(previous.priority??0))unique.set(key,candidate)}
      return [...unique.values()]
    }
    const finish=(candidates:Candidate[],source:'autoconfig'|'srv')=>{
      const chosen=select(candidates)
      return {...result,source,candidates,status:chosen?'ready' as const:'manual' as const,
        imap:chosen?{host:chosen.host,port:chosen.port,secure:chosen.secure,username:chosen.username}:null,
        limitations:[...result.limitations,chosen?'Configuration found, not connected; connect rechecks DNS/TLS before authentication.':`${candidates.length} admitted candidates are ambiguous; explicit server selection is required, no arbitrary host chosen.`]}
    }
    const urls=[`https://autoconfig.${domain}/mail/config-v1.1.xml`,`https://${domain}/.well-known/autoconfig/mail/config-v1.1.xml`,`https://autoconfig.thunderbird.net/v1.1/${domain}`]
    for(const sourceUrl of urls){
      if(signal.aborted)break
      const perSource=AbortSignal.any([signal,AbortSignal.timeout(5000)])
      try{
        const response=await bounded((this.ports.fetchConfig??fetchMailAutoconfig)(new URL(sourceUrl),perSource),perSource)
        if(response.status===404){result.probes.push({method:'autoconfig',outcome:'not_found'});continue}
        if(response.status!==200){result.probes.push({method:'autoconfig',outcome:'unavailable'});continue}
        const parsed=parseMailAutoconfig(response.body,email)
        if(parsed.rejected)result.limitations.push(`${parsed.rejected} advertised IMAP configurations have unsupported login/authentication or insecure transport; not guessed or downgraded.`)
        const candidates=await admit(parsed.candidates)
        result.probes.push({method:'autoconfig',outcome:candidates.length?'found':'invalid'})
        if(candidates.length){result.limitations.push(sourceUrl===urls[2]?'Using published Thunderbird ISPDB configuration; later sources not queried.':'Using the first usable standard domain-autoconfig source; later sources not queried.');return finish(candidates,'autoconfig')}
      }catch(error){result.probes.push({method:'autoconfig',outcome:outcome(error)})}
    }
    const srvCandidates:Candidate[]=[]
    for(const [service,secure,expectedPort]of [['_imaps._tcp',true,993],['_imap._tcp',false,143]] as const){
      if(signal.aborted)break
      try{
        const records=await bounded((this.ports.srv??mailSrv)(`${service}.${domain}`,signal),signal)
        let unsupported=0
        for(const record of records){if(record.name==='.'||record.port!==expectedPort){unsupported++;continue}srvCandidates.push({host:record.name.replace(/\.$/,''),port:expectedPort,secure,username:email,source:'srv',priority:record.priority})}
        if(unsupported)result.limitations.push(`${unsupported} of ${records.length} SRV records denote service unavailable or unsupported transport/port; not guessed or downgraded.`)
        result.probes.push({method:'srv',outcome:records.length?'found':'not_found'})
      }catch(error){result.probes.push({method:'srv',outcome:outcome(error)})}
    }
    const candidates=await admit(srvCandidates)
    if(candidates.length){result.limitations.push('SRV specifies server/transport, not the login name; the supplied email address is a proposed login and may be edited.');return finish(candidates,'srv')}
    result.limitations.push(signal.aborted?'Discovery deadline reached; unqueried sources are not evidence of absence. Manual server entry remains available.':'No supported public configuration found at the standard sources; manual server entry remains available. No guessed host or credential probe.')
    return result
  }
}
export const mailDiscoveryService=new MailDiscoveryService()
