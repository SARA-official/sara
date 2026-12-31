import {describe,it,expect} from 'vitest'
import {runWithHumanMailOpen,requireHumanMailOpen} from './mailHumanOpen'
import {runWithDatabaseTenantContext} from './DatabaseTenantContext'
const scope={tenantId:'tenant',userId:'user',accountId:'account',messageId:'message',requestId:'request'}
describe('human mail-open authority',()=>{
  it('rejects background/detail service calls without the exact open scope',()=>{
    expect(()=>requireHumanMailOpen(scope)).toThrow('human mail-open')
    runWithHumanMailOpen(scope,()=>{
      expect(()=>requireHumanMailOpen(scope)).not.toThrow()
      for(const changed of [{tenantId:'other'},{userId:'other'},{accountId:'other'},{messageId:'other'},{requestId:'other'}])
        expect(()=>requireHumanMailOpen({...scope,...changed})).toThrow('human mail-open')
    })
  })
  it('cannot be granted from a canonical model operation even with the user identity',()=>{
    runWithDatabaseTenantContext({tenantId:'tenant',userId:'user',canonicalAgentOperation:{} as never},()=>{
      expect(()=>runWithHumanMailOpen(scope,()=>requireHumanMailOpen(scope))).toThrow('Human mail-open required')
    })
  })
})
