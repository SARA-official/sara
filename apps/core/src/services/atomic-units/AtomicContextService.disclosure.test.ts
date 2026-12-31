import { afterEach, describe, expect, it, vi } from 'vitest'
vi.mock('../../config/env', () => ({ env: new Proxy({ SARA_CORE_API_ONLY: true }, { get: (target, key) => target[key as keyof typeof target] ?? false }), DEMO_ASSET_PROCESSING_TENANT_ID: '00000000-0000-4000-8000-000000000001' }))
import { SemanticSourceAdmissionService } from '../semantic-memory/admission/SemanticSourceAdmissionService'
import { createAtomicContextSourceDisclosureSnapshotReader, KyselyAtomicContextRepository } from './AtomicContextService'
afterEach(() => vi.restoreAllMocks())
const input = { tenantId: 'tenant', userId: 'actor', objectRefId: 'ref' }
function setup() {
  const admission = vi.spyOn(SemanticSourceAdmissionService.prototype, 'read').mockResolvedValue({
    admitted: true, policyRevision: 'policy1', policyHash: 'hash1',
    object: { sourceVersion: '7', sourceHash: 'a'.repeat(64) },
  } as never)
  const subject = vi.spyOn(KyselyAtomicContextRepository.prototype, 'resolveReadableSubject').mockResolvedValue({
    ref: { objectRefId: 'ref', objectType: 'email_message', objectId: 'mail' },
    sourceVersion: '7', sourceHash: 'a'.repeat(64), updatedAt: new Date(),
  })
  const access = vi.spyOn(KyselyAtomicContextRepository.prototype, 'readActorEmailSourceAccess').mockResolvedValue({
    activeMailboxCount: 1, readable: new Set(['email_message:mail']),
  })
  return { admission, subject, access, read: createAtomicContextSourceDisclosureSnapshotReader({} as never) }
}
describe('strict current source disclosure metadata', () => {
  it.each(['40001', '40P01', '25P02'])('propagates transaction abort %s without returning a missing source', async code => {
    const f = setup()
    const failure = Object.assign(new Error('private database detail'), { code })
    f.admission.mockRejectedValueOnce(failure)
    await expect(f.read(input)).rejects.toBe(failure)
    expect(f.subject).not.toHaveBeenCalled()
    expect(f.access).not.toHaveBeenCalled()
  })

  it('returns only admitted exact version/hash/policy metadata under current actor mailbox access', async () => {
    const f = setup()
    expect(await f.read(input)).toEqual({ object_ref_id: 'ref', source_version: '7', source_hash: 'a'.repeat(64),
      policy_revision: 'policy1', policy_hash: 'hash1' })
    expect(f.access).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant', userId: 'actor' }))
  })
  it('denies unknown/revoked/incomplete policies and source changes instead of inheriting the destructive fail-open probe', async () => {
    const f = setup()
    f.admission.mockResolvedValueOnce(undefined)
    expect(await f.read(input)).toBeNull()
    f.admission.mockResolvedValueOnce({ admitted: false } as never)
    expect(await f.read(input)).toBeNull()
    f.admission.mockResolvedValueOnce({ admitted: true, policyRevision: '', policyHash: '', object: {} } as never)
    expect(await f.read(input)).toBeNull()
    f.subject.mockResolvedValueOnce({ ref: { objectRefId: 'ref', objectType: 'email_message', objectId: 'mail' }, sourceVersion: '8', sourceHash: 'b'.repeat(64), updatedAt: new Date() })
    expect(await f.read(input)).toBeNull()
  })
  it('denies actor mailbox revocation, missing subject and failed policy reads', async () => {
    const f = setup()
    f.access.mockResolvedValueOnce({ activeMailboxCount: 0, readable: new Set() })
    expect(await f.read(input)).toBeNull()
    f.subject.mockResolvedValueOnce(undefined)
    expect(await f.read(input)).toBeNull()
    f.admission.mockRejectedValueOnce(new Error('private error'))
    expect(await f.read(input)).toBeNull()
    expect(await f.read({ ...input, userId: '' })).toBeNull()
  })
})

describe('invocation-bound canonical disclosure batch', () => {
  it('retains exact default snapshots while sharing subject/mail reads only for the declared actor population', async () => {
    const f = setup(), ids = ['ref', 'other-ref']
    const subjects = vi.spyOn(KyselyAtomicContextRepository.prototype, 'resolveReadableSubjects').mockResolvedValue(new Map(ids.map(id => [id,
      {ref:{objectRefId:id,objectType:'email_message' as const,objectId:'mail'},sourceVersion:'7',sourceHash:'a'.repeat(64),updatedAt:new Date()}])))
    const expected = await f.read(input)
    f.admission.mockClear(); f.access.mockClear()
    const read = createAtomicContextSourceDisclosureSnapshotReader({} as never, {tenantId:'tenant',userId:'actor',objectRefIds:ids})
    expect(await read(input)).toEqual(expected)
    expect(await read(input)).toEqual(expected)
    expect(await read({...input,objectRefId:'other-ref'})).toEqual({...expected,object_ref_id:'other-ref'})
    expect(subjects).toHaveBeenCalledTimes(1)
    expect(f.access).toHaveBeenCalledTimes(1)
    expect(f.admission).toHaveBeenCalledTimes(2)
    for (const changed of [{tenantId:'foreign'}, {userId:'foreign'}, {objectRefId:'outside'}]) expect(await read({...input,...changed})).toBeNull()
    expect(f.admission).toHaveBeenCalledTimes(2)
    f.admission.mockResolvedValueOnce({admitted:false} as never)
    expect(await createAtomicContextSourceDisclosureSnapshotReader({} as never,{tenantId:'tenant',userId:'actor',objectRefIds:ids})(input)).toBeNull()
  })
  it('cold factories recheck current version/hash, policy, noAI/deleted/visibility and actor mailbox denial', async () => {
    const f = setup(), subject = {ref:{objectRefId:'ref',objectType:'email_message' as const,objectId:'mail'},sourceVersion:'7',sourceHash:'a'.repeat(64),updatedAt:new Date()}
    const subjects = vi.spyOn(KyselyAtomicContextRepository.prototype, 'resolveReadableSubjects').mockResolvedValue(new Map([['ref',subject]]))
    const fresh = () => createAtomicContextSourceDisclosureSnapshotReader({} as never,{tenantId:'tenant',userId:'actor',objectRefIds:['ref']})(input)
    expect(await fresh()).not.toBeNull()
    subjects.mockResolvedValueOnce(new Map([['ref',{...subject,sourceVersion:'8'}]]))
    expect(await fresh()).toBeNull()
    subjects.mockResolvedValueOnce(new Map([['ref',{...subject,sourceHash:'b'.repeat(64)}]]))
    expect(await fresh()).toBeNull()
    subjects.mockResolvedValueOnce(new Map())
    expect(await fresh()).toBeNull()
    f.access.mockResolvedValueOnce({activeMailboxCount:0,readable:new Set()})
    expect(await fresh()).toBeNull()
    f.admission.mockRejectedValueOnce(new Error('policy unavailable'))
    expect(await fresh()).toBeNull()
    f.admission.mockResolvedValueOnce({admitted:true,policyRevision:'',policyHash:'',object:{}} as never)
    expect(await fresh()).toBeNull()
  })
  it('uses identical canonical row guards in bulk and single subject reads', async () => {
    const rows = [
      {id:'good',object_type:'contact',object_id:'contact',source_hash:'A'.repeat(64),source_version:1,visibility_scope:'tenant',no_ai_usage:false,deleted_at:null,updated_at:new Date()},
      {id:'own-user',object_type:'user',object_id:'actor',source_hash:'A'.repeat(64),source_version:1,visibility_scope:'scope',no_ai_usage:false,deleted_at:null,updated_at:new Date()},
      {id:'foreign-user',object_type:'user',object_id:'other-actor',source_hash:'A'.repeat(64),source_version:1,visibility_scope:'scope',no_ai_usage:false,deleted_at:null,updated_at:new Date()},
      {id:'noai',object_type:'contact',object_id:'contact',source_hash:'A'.repeat(64),source_version:1,visibility_scope:'tenant',no_ai_usage:true,deleted_at:null,updated_at:new Date()},
      {id:'deleted',object_type:'contact',object_id:'contact',source_hash:'A'.repeat(64),source_version:1,visibility_scope:'tenant',no_ai_usage:false,deleted_at:new Date(),updated_at:new Date()},
      {id:'hidden',object_type:'contact',object_id:'contact',source_hash:'A'.repeat(64),source_version:1,visibility_scope:'private',no_ai_usage:false,deleted_at:null,updated_at:new Date()},
    ]
    const predicates:any[]=[];const db:any={selectFrom:()=>{let id:string|undefined;const q:any={select:()=>q,where:(key:string,op:string,value:any)=>{predicates.push([key,op,value]);if(key==='id'&&op==='=')id=value;return q},execute:async()=>rows,executeTakeFirst:async()=>rows.find(row=>row.id===id)};return q}}
    const repository = new KyselyAtomicContextRepository(db)
    const batch = await repository.resolveReadableSubjects({tenantId:'tenant',userId:'actor',objectRefIds:rows.map(row=>row.id)})
    expect([...batch.keys()]).toEqual(['good', 'own-user'])
    for(const row of rows)expect(batch.get(row.id)).toEqual(await repository.resolveReadableSubject({...input,objectRefId:row.id}))
    expect(predicates.some(p=>p[0]==='tenant_id'&&p[2]==='tenant')).toBe(true)
  })
})
