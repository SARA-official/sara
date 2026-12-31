import { describe, expect, it } from 'vitest'
import {
  ATOMIC_LABEL_KEYS,
  ATOMIC_LABEL_REGISTRY,
  getAtomicLabelDefinition,
  requireAtomicLabelDefinition,
} from './AtomicLabelRegistry'

describe('Atomic Label Registry', () => {
  it('is closed, versioned, and covers the frozen pilot families', () => {
    expect(ATOMIC_LABEL_KEYS).toContain('initiative.proposed_target_date')
    expect(ATOMIC_LABEL_KEYS).toContain('document.signature_state')
    expect(ATOMIC_LABEL_KEYS).toContain('chat.confirmed_decision')
    expect(ATOMIC_LABEL_KEYS).toContain('user.scheduling_preference')
    expect(ATOMIC_LABEL_KEYS).toContain('user.weekly_priority')
    expect(ATOMIC_LABEL_KEYS).toContain('sara.working_note')
    expect(ATOMIC_LABEL_KEYS).toContain('user.owner_statement')
    expect(ATOMIC_LABEL_KEYS).toContain('contact.responsible_for')
    expect(ATOMIC_LABEL_KEYS).toContain('asset_version.author')
    expect(ATOMIC_LABEL_KEYS).toContain('asset_version.created_at')
    expect(ATOMIC_LABEL_KEYS).toContain('asset_version.modified_at')
    // Keep the closed-registry count aligned; every intentional addition is also named above.
    expect(ATOMIC_LABEL_REGISTRY.size).toBe(76)
    expect(
      ATOMIC_LABEL_KEYS.filter(
        (key) =>
          key.startsWith('initiative.') &&
          getAtomicLabelDefinition(key, 1)?.persistence_policy === 'virtual_only'
      )
    ).toHaveLength(16)
    expect(ATOMIC_LABEL_KEYS.filter((key) => key.startsWith('person.'))).toHaveLength(4)
    expect(getAtomicLabelDefinition('chat.current_goal', 1)?.status).toBe('active')
    expect(getAtomicLabelDefinition('chat.current_goal', 2)).toBeUndefined()
    expect(() => requireAtomicLabelDefinition('model.invented_label', 1)).toThrow(
      'Unknown Atomic Unit label'
    )
  })

  it('versions explicit source facts into unbounded current members without changing v1 history', () => {
    expect(ATOMIC_LABEL_KEYS.filter((key) => key === 'chat.source_fact')).toEqual([
      'chat.source_fact',
    ])
    expect(requireAtomicLabelDefinition('chat.source_fact', 1)).toMatchObject({
      version: 1,
      value_schema_id: 'chat.source_fact.value.v1',
      qualifier_schema_id: 'chat.source_fact.qualifiers.v1',
      renderer_id: 'chat.source_fact.renderer.v1',
      cardinality: { kind: 'historical_event' },
    })
    const current = requireAtomicLabelDefinition('chat.source_fact', 2)
    expect(current).toMatchObject({
      allowed_subject_types: ['chat_thread', 'contact', 'company', 'initiative'],
      allowed_unit_types: ['observation'],
      cardinality: { kind: 'multi_current', dimensions: ['value'] },
      conflict_strategy: 'require_resolution',
      persistence_policy: 'scoped',
      evidence_policy: { id: 'explicit-source-v1' },
      authority_policy_id: 'thread-semantic-v1',
    })
    expect(current.cardinality).not.toHaveProperty('max_members')
    expect(current.value_schema.safeParse({
      type: 'structured',
      schema_id: 'source_literal.v1',
      fields: { quote: 'Lea Probst schreibt ihre Rechnungen mit Moco.' },
    }).success).toBe(true)
  })

  it('registers statement values and optional unresolved subject metadata at v3', () => {
    const statement = requireAtomicLabelDefinition('chat.source_fact', 3)
    expect(statement.allowed_subject_types).toEqual(['chat_thread', 'contact', 'company', 'initiative', 'user'])
    expect(statement.allowed_scope_classes).toEqual(['message', 'turn', 'thread', 'object', 'user'])
    expect(statement.cardinality).toEqual({ kind: 'multi_current', dimensions: ['value'] })
    expect(statement.value_schema.parse({ type: 'string', value: 'Zoriva has two sites and 15 employees.' }))
      .toEqual({ type: 'string', value: 'Zoriva has two sites and 15 employees.' })
    expect(statement.qualifier_schema.parse({ schema_id: 'statement.v1', schema_version: 1,
      fields: { concept: 'Company details', subject_unresolved: { kind: 'company', name: 'Zoriva', candidate_count: 0 } },
    })).toMatchObject({ fields: { subject_unresolved: { candidate_count: 0 } } })
    expect(statement.qualifier_schema.safeParse({ schema_id: 'statement.v1', schema_version: 1,
      fields: { concept: 'x'.repeat(61) } }).success).toBe(false)
    expect(statement.qualifier_schema.safeParse({ schema_id: 'statement.v1', schema_version: 1,
      fields: { provenance: { source: 'owner' } } }).success).toBe(false)
    for (const version of [1, 2]) {
      expect(requireAtomicLabelDefinition('chat.source_fact', version).value_schema.safeParse({
        type: 'structured', schema_id: 'source_literal.v1', fields: { quote: 'Legacy original quote.' },
      }).success).toBe(true)
    }
  })

  it('registers unbounded tenant-scoped SARA working-method hints', () => {
    const note = requireAtomicLabelDefinition('sara.working_note', 1)
    expect(note).toMatchObject({
      allowed_subject_types: ['tenant'],
      allowed_scope_classes: ['tenant'],
      allowed_unit_types: ['observation'],
      cardinality: { kind: 'multi_current', dimensions: ['value.fields.note'] },
      persistence_policy: 'memory_firewall',
      authority_policy_id: 'sara-working-note-v1',
      canonical_state_role: 'observation_only',
      evidence_policy: {
        allowed_locator_types: ['whole_object', 'text_span'],
        require_current_source: true,
      },
    })
    expect(note.cardinality).not.toHaveProperty('max_members')
    expect(note.value_schema.safeParse({
      type: 'structured',
      schema_id: 'working_note.v1',
      fields: { note: 'Read the exact brief first.', reason: 'It prevents scope drift.',
        judgment: 'working_method_only' },
    }).success).toBe(true)
  })

  it('registers the email extraction pairs', () => {
    const expected = [
      ['email.confirmed_decision', 'decision', 'structured', 'historical_event'],
      ['email.commitment', 'commitment', 'structured', 'historical_event'],
      ['email.project_fact', 'fact', 'string', 'multi_current'],
      ['email.document_fact', 'fact', 'string', 'multi_current'],
      ['email.requirement', 'requirement', 'string', 'multi_current'],
      ['email.stated_constraint', 'constraint', 'string', 'multi_current'],
      ['email.open_question', 'open_question', 'string', 'multi_current'],
      ['email.pending_action', 'next_action', 'string', 'multi_current'],
      ['email.risk_or_blocker', 'risk', 'string', 'multi_current'],
      ['email.correction', 'correction', 'string', 'historical_event'],
    ] as const

    expect(ATOMIC_LABEL_KEYS.filter((key) => key.startsWith('email.'))).toEqual(
      expected.map(([key]) => key)
    )
    for (const [key, unit, valueType, cardinalityKind] of expected) {
      const definition = requireAtomicLabelDefinition(key, 1)
      expect(definition).toMatchObject({
        allowed_subject_types: ['email_thread', 'contact'],
        allowed_scope_classes: ['message', 'thread', 'object'],
        allowed_unit_types: [unit],
        persistence_policy: 'scoped',
        evidence_policy: { id: 'explicit-source-v1' },
        authority_policy_id: 'email-semantic-v1',
        canonical_state_role: 'observation_only',
        cardinality: { kind: cardinalityKind },
      })
      expect(definition.value_schema.safeParse({ type: valueType, value: 'value' }).success).toBe(
        valueType === 'string'
      )
    }
  })

  it('registers the four person-knowledge labels as user-explicit object knowledge', () => {
    const expected = [
      ['person.relation', 'relationship', 'multi_current', 'require_resolution'],
      ['person.attribute', 'fact', 'multi_current', 'require_resolution'],
      ['person.biography_event', 'observation', 'historical_event', 'coexist'],
      ['person.style_note', 'observation', 'multi_current', 'require_resolution'],
    ] as const

    expect(ATOMIC_LABEL_KEYS.filter((key) => key.startsWith('person.'))).toEqual(
      expected.map(([key]) => key)
    )
    for (const [key, unit, cardinalityKind, conflictStrategy] of expected) {
      const definition = requireAtomicLabelDefinition(key, 1)
      expect(definition).toMatchObject({
        // The chat thread is never the subject: an unbound chat proposal is dropped, not stored
        // against the conversation. `email_thread` is the deliberate email-producer fallback
        // (owner decision: recorded on the thread rather than withheld), and
        // `message` is the scope class the email materializer stamps on its source mail.
        allowed_subject_types: ['contact', 'company', 'email_thread'],
        allowed_scope_classes: ['message', 'thread', 'object', 'tenant'],
        allowed_unit_types: [unit],
        persistence_policy: 'scoped',
        evidence_policy: { id: 'explicit-source-v1' },
        authority_policy_id: 'thread-semantic-v1',
        canonical_state_role: 'no_canonical_mapping',
        cardinality: { kind: cardinalityKind },
        conflict_strategy: conflictStrategy,
      })
      expect(definition.allowed_subject_types).not.toContain('chat_thread')
      expect(definition.allowed_subject_types).not.toContain('initiative')
      expect(definition.value_schema.safeParse({ type: 'string', value: 'stated' }).success).toBe(
        true
      )
    }
  })

  it('keeps canonical and proposed Initiative state semantically separate', () => {
    const canonical = requireAtomicLabelDefinition('initiative.target_date', 1)
    const proposed = requireAtomicLabelDefinition('initiative.proposed_target_date', 1)
    expect(canonical).toMatchObject({
      canonical_state_role: 'canonical_current',
      persistence_policy: 'virtual_only',
      authority_policy_id: 'canonical-current-v1',
    })
    expect(proposed).toMatchObject({
      canonical_state_role: 'proposed_change',
      persistence_policy: 'scoped',
      authority_policy_id: 'proposed-change-v1',
    })
  })

  it('uses a visual-only policy for signature and stamp state', () => {
    const signature = requireAtomicLabelDefinition('document.signature_state', 1)
    expect(signature.evidence_policy).toMatchObject({
      required_roles: ['visual_confirmation'],
      allowed_locator_types: ['document_page'],
      require_visual_inspection: true,
    })
  })
})
