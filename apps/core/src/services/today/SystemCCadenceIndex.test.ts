import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {describe,expect,it} from 'vitest'

const read=(path:string)=>readFileSync(resolve(__dirname,path),'utf8')
const migration=read('../../../../../database/migrations/V20261219123000__today_system_c_cadence_start_index_v2.sql')
const service=read('./SystemCService.ts')
const reader=read('./SystemCRunReader.ts')
const compact=(sql:string)=>sql.replace(/\s+/gu,'').toLowerCase()

describe('System C cadence start index',()=>{
 it('keeps the partial index predicate aligned with lastCadenceStart',()=>{
  const predicate=compact(`
    split_part(coalesce(run->'limitations'->>0,''),':',1) NOT IN ('RUN_IN_PROGRESS','CLAIM_RELEASED')
    AND (run->>'model_requested'='true' OR run->>'state' IN ('unchanged','skipped_empty','deferred'))
  `)
  expect(compact(migration)).toContain(compact(predicate))
  expect(compact(service)).toContain(compact("(run->>'model_requested'='true' OR run->>'state' IN ('unchanged','skipped_empty','deferred'))"))
  expect(service).toContain('${systemCEditorialAttempt}')
  expect(compact(reader)).toContain(compact("split_part(coalesce(run->'limitations'->>0,''),':',1) NOT IN ('RUN_IN_PROGRESS','CLAIM_RELEASED')"))
  expect(migration).toContain('idx_today_system_c_cadence_start_v2')
  expect(migration).toContain('DROP INDEX IF EXISTS idx_today_system_c_cadence_start_v1')
 })
})
