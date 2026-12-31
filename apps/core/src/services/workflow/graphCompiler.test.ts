import { describe, expect, it } from 'vitest'
import {
  compileWorkflowGraph,
  validateWorkflowGraph,
  type WorkflowGraph,
  type WorkflowValidationContext,
} from './graphCompiler'

const context: WorkflowValidationContext = {
  nodeDefinitions: [
    {
      type_key: 'trigger.manual',
      display_name: 'Trigger',
      category: 'trigger',
      input_ports: [],
      output_ports: ['next'],
      params_schema_json: {},
      compile_rule: 'trigger',
    },
    {
      type_key: 'trigger.event',
      display_name: 'Trigger Event',
      category: 'trigger',
      input_ports: [],
      output_ports: ['next'],
      params_schema_json: {},
      compile_rule: 'trigger',
    },
    {
      type_key: 'source.prepared_feed',
      display_name: 'Feed',
      category: 'observe',
      input_ports: ['in'],
      output_ports: ['next'],
      params_schema_json: {},
      compile_rule: 'ir',
    },
    {
      type_key: 'for_each_item',
      display_name: 'For each',
      category: 'control',
      input_ports: ['in'],
      output_ports: ['next'],
      params_schema_json: {},
      compile_rule: 'ir',
    },
    {
      type_key: 'if_else',
      display_name: 'If else',
      category: 'control',
      input_ports: ['in'],
      output_ports: ['true', 'false'],
      params_schema_json: {},
      compile_rule: 'ir',
    },
    {
      type_key: 'ai.decide_to_proposal',
      display_name: 'Decide',
      category: 'decide',
      input_ports: ['in'],
      output_ports: ['next'],
      params_schema_json: {},
      compile_rule: 'ai',
    },
    {
      type_key: 'gate.approval',
      display_name: 'Approval',
      category: 'guard',
      input_ports: ['in'],
      output_ports: ['next'],
      params_schema_json: {},
      compile_rule: 'guard',
    },
    {
      type_key: 'tool.call',
      display_name: 'Tool',
      category: 'act',
      input_ports: ['in'],
      output_ports: ['next'],
      params_schema_json: {},
      compile_rule: 'system',
    },
    {
      type_key: 'stop',
      display_name: 'Stop',
      category: 'control',
      input_ports: ['in'],
      output_ports: [],
      params_schema_json: {},
      compile_rule: 'ir',
    },
  ],
  tools: [
    { tool_key: 'task.create', risk_level: 'mutation' },
    { tool_key: 'timeline.append', risk_level: 'low' },
  ],
}

describe('graphCompiler', () => {
  it('compiles a valid graph and mirrors trigger/guards/actions', () => {
    const graph: WorkflowGraph = {
      nodes: [
        { id: 'n1', type: 'trigger.manual', data: {} },
        { id: 'n2', type: 'source.prepared_feed', data: { limit: 20 } },
        { id: 'n3', type: 'for_each_item', data: { max: 20 } },
        { id: 'n4', type: 'ai.decide_to_proposal', data: { hat_id: 'hat-1' } },
        { id: 'n5', type: 'gate.approval', data: { required: true } },
        { id: 'n6', type: 'tool.call', data: { tool_key: 'task.create' } },
        { id: 'n7', type: 'stop', data: {} },
      ],
      edges: [
        { id: 'e1', source: 'n1', target: 'n2' },
        { id: 'e2', source: 'n2', target: 'n3' },
        { id: 'e3', source: 'n3', target: 'n4' },
        { id: 'e4', source: 'n4', target: 'n5' },
        { id: 'e5', source: 'n5', target: 'n6' },
        { id: 'e6', source: 'n6', target: 'n7' },
      ],
    }

    const compiled = compileWorkflowGraph('automation-1', graph, context)
    expect(compiled.compiled_ir.entry).toBe('n1')
    expect(compiled.compiled_ir.default_hat_id).toBe('hat-1')
    expect(compiled.mirror.trigger?.trigger_type).toBe('manual')
    expect(compiled.mirror.guards.some((guard) => guard.guard_type === 'requires_approval')).toBe(
      true
    )
    expect(
      compiled.mirror.actions.some(
        (action) => action.action_type === 'system' && action.system_action_key === 'task.create'
      )
    ).toBe(true)
  })

  it('fails validation when graph has multiple trigger nodes', () => {
    const graph: WorkflowGraph = {
      nodes: [
        { id: 'n1', type: 'trigger.manual', data: {} },
        { id: 'n2', type: 'trigger.manual', data: {} },
      ],
      edges: [],
    }

    const validation = validateWorkflowGraph(graph, context)
    expect(validation.ok).toBe(false)
    expect(validation.errors.join(' | ')).toContain('exactly one trigger node')
  })

  it('fails validation when risky tool has no upstream approval gate', () => {
    const graph: WorkflowGraph = {
      nodes: [
        { id: 'n1', type: 'trigger.manual', data: {} },
        { id: 'n2', type: 'ai.decide_to_proposal', data: { agent_id: 'agent-1' } },
        { id: 'n3', type: 'tool.call', data: { tool_key: 'task.create' } },
      ],
      edges: [
        { id: 'e1', source: 'n1', target: 'n2' },
        { id: 'e2', source: 'n2', target: 'n3' },
      ],
    }

    const validation = validateWorkflowGraph(graph, context)
    expect(validation.ok).toBe(false)
    expect(validation.errors.join(' | ')).toContain('requires a gate.approval node upstream')
  })

  it('fails validation for if_else without true/false branch labels', () => {
    const graph: WorkflowGraph = {
      nodes: [
        { id: 'n1', type: 'trigger.manual', data: {} },
        { id: 'n2', type: 'if_else', data: { expr: 'x > 0' } },
        { id: 'n3', type: 'stop', data: {} },
        { id: 'n4', type: 'stop', data: {} },
      ],
      edges: [
        { id: 'e1', source: 'n1', target: 'n2' },
        { id: 'e2', source: 'n2', target: 'n3' },
        { id: 'e3', source: 'n2', target: 'n4' },
      ],
    }

    const validation = validateWorkflowGraph(graph, context)
    expect(validation.ok).toBe(false)
    expect(validation.errors.join(' | ')).toContain('requires branch labels true/false')
  })

  it('rejects internal-only/unsupported event keys for trigger.event nodes', () => {
    const graph: WorkflowGraph = {
      nodes: [
        { id: 'n1', type: 'trigger.event', data: { event_key: 'heartbeat.tick' } },
        { id: 'n2', type: 'stop', data: {} },
      ],
      edges: [{ id: 'e1', source: 'n1', target: 'n2' }],
    }

    const validation = validateWorkflowGraph(graph, context)
    expect(validation.ok).toBe(false)
    expect(validation.errors.join(' | ')).toContain('unsupported event_key')
    expect(validation.errors.join(' | ')).toContain('heartbeat.tick')
  })

  it('rejects a registered action node that has no workflow runtime executor', () => {
    const graph: WorkflowGraph = {
      nodes: [
        { id: 'n1', type: 'trigger.manual', data: {} },
        { id: 'n2', type: 'agent.delegate', data: { title: 'hand off' } },
        { id: 'n3', type: 'stop', data: {} },
      ],
      edges: [
        { id: 'e1', source: 'n1', target: 'n2' },
        { id: 'e2', source: 'n2', target: 'n3' },
      ],
    }
    const withDelegate: WorkflowValidationContext = {
      ...context,
      nodeDefinitions: [
        ...context.nodeDefinitions,
        {
          type_key: 'agent.delegate',
          display_name: 'Delegate',
          category: 'act',
          input_ports: ['in'],
          output_ports: ['next'],
          params_schema_json: {},
          compile_rule: 'system',
        },
      ],
    }

    const validation = validateWorkflowGraph(graph, withDelegate)
    expect(validation.ok).toBe(false)
    expect(validation.errors.join(' | ')).toContain(
      'Node "n2" of type "agent.delegate" has no workflow runtime executor'
    )
  })
})
