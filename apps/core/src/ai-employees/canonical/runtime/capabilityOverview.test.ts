import { expect, it } from 'vitest'
import { capabilityOverview } from './capabilityOverview'

const snapshot = {
  schema:'sara.runtime-capability-snapshot.v3',
  principal:{id:'private-principal'},
  capability_snapshot_ref:{graph_hash:'private-version'},
  inventory_index:{available_tool_keys:['list','show'],unavailable_tool_keys:['edit']},
  tools:{available:[{key:'list',read:true,description:'List records',schema_available:true}],unavailable:[]},
  operations:[],semantic_capabilities:{inventory_status:'complete'},
  pagination:{item_count:1,total_item_count:3,has_more:true,next_cursor:'private-position'},
}

it('keeps coverage, operations and schema access without exposing the process or snapshot', () => {
  const view=capabilityOverview(snapshot)
  for(const entry of ['1 of 3','List records','page next','show','edit','include_schemas=true']) expect(view).toContain(entry)
  expect(view).not.toMatch(/private-|broker_|graph_hash|principal/)
  expect(capabilityOverview({...snapshot,schema:'not a host catalogue'})).toBeUndefined()
})

it('preserves selected schemas, unavailability reasons, and the last page', () => {
  const view=capabilityOverview({...snapshot,pagination:{...snapshot.pagination,has_more:false},
    tools:{...snapshot.tools,available:[{key:'list',input_schema:{required:['range']}}],
      unavailable:[{key:'edit',reason:'No writer configured'}]}})
  expect(view).toContain('range')
  expect(view).toContain('No writer configured')
  expect(view).not.toContain('page next')
})

it('leaves the names of fields in a description as a call needs them', () => {
  const view=capabilityOverview({...snapshot,tools:{...snapshot.tools,available:[
    {key:'forget',write:true,description:'Pass the entry as unit_id and its source_ref.'},{key:'stop',description:'Needs broker_run_id.'}]}})
  expect(view).toContain('Pass the entry as unit_id and its source_ref.')
  expect(view).toContain('Needs broker_run_id.')
})
