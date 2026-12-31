import {
  hashAtomicUnitAu3Fixture,
  loadAtomicUnitAu3FixturePack,
} from './AtomicUnitAu3FixtureRegistry'
import { loadMemoryFirewallM11Pack } from '../memory/MemoryFirewallCalibrationFixtureRegistry'
import {
  hashRepresentativeEvidence,
  type RepresentativeCollectionEntryV2,
  type RepresentativePackBinding,
} from '../../src/services/atomic-units/promotion/RepresentativeEvidenceContracts'

const verifiedPackBindings = Symbol('verifiedRepresentativeEvidencePackBindings')

interface VerifiedFixtureBinding {
  readonly lane: RepresentativeCollectionEntryV2['lane']
  readonly fixture_key: string
  readonly fixture_version: string
  readonly fixture_hash: string
  readonly critical: boolean
}

export type VerifiedRepresentativeEvidencePackBindings = Readonly<{
  binding: RepresentativePackBinding
  assignments: ReadonlyMap<string, VerifiedFixtureBinding>
  [verifiedPackBindings]: true
}>

function fixtureIdentity(input: {
  readonly lane: RepresentativeCollectionEntryV2['lane']
  readonly fixture_key: string
  readonly fixture_version: string
}): string {
  return `${input.lane}\u001f${input.fixture_key}\u001f${input.fixture_version}`
}

export function assertVerifiedRepresentativeEvidencePackBindings(
  value: unknown
): asserts value is VerifiedRepresentativeEvidencePackBindings {
  if (
    value === null ||
    typeof value !== 'object' ||
    !(verifiedPackBindings in value) ||
    !(value as Partial<VerifiedRepresentativeEvidencePackBindings>).assignments
  ) {
    throw new Error('Representative collection requires lock-verified fixture pack bindings.')
  }
}

export function assertRepresentativeCollectionFixtureBinding(input: {
  readonly bindings: VerifiedRepresentativeEvidencePackBindings
  readonly entry: RepresentativeCollectionEntryV2
}): VerifiedFixtureBinding {
  assertVerifiedRepresentativeEvidencePackBindings(input.bindings)
  const fixture = input.bindings.assignments.get(fixtureIdentity(input.entry))
  if (!fixture || fixture.fixture_hash !== input.entry.fixture_hash) {
    throw new Error('Collection assignment is not bound to an exact locked fixture.')
  }
  if (fixture.critical !== input.entry.critical) {
    throw new Error('Collection assignment criticality differs from its locked fixture.')
  }
  return fixture
}

export async function loadVerifiedRepresentativeEvidencePackBindings(): Promise<VerifiedRepresentativeEvidencePackBindings> {
  const [{ pack: au3, content_hash: au3Hash }, { pack: m11, content_hash: m11Hash }] =
    await Promise.all([loadAtomicUnitAu3FixturePack(), loadMemoryFirewallM11Pack()])
  const assignments = new Map<string, VerifiedFixtureBinding>()
  for (const fixture of au3.fixtures) {
    const value = {
      lane: 'au3' as const,
      fixture_key: fixture.fixture_key,
      fixture_version: fixture.fixture_version,
      fixture_hash: hashAtomicUnitAu3Fixture(fixture),
      critical: fixture.critical,
    }
    assignments.set(fixtureIdentity(value), value)
  }
  for (const fixture of m11.fixtures) {
    const value = {
      lane: fixture.kind === 'identity' ? ('m11_identity' as const) : ('m11_memory' as const),
      fixture_key: fixture.fixture_key,
      fixture_version: fixture.fixture_version,
      fixture_hash: hashRepresentativeEvidence(fixture),
      critical: fixture.critical,
    }
    assignments.set(fixtureIdentity(value), value)
  }
  const result: VerifiedRepresentativeEvidencePackBindings = {
    binding: {
      au3: {
        pack_key: au3.pack_key,
        pack_version: au3.pack_version,
        pack_hash: au3Hash,
      },
      m11: {
        pack_key: m11.pack_key,
        pack_version: m11.pack_version,
        pack_hash: m11Hash,
      },
    },
    assignments,
    [verifiedPackBindings]: true,
  }
  Object.defineProperty(result, verifiedPackBindings, {
    configurable: false,
    enumerable: false,
    value: true,
    writable: false,
  })
  return Object.freeze(result)
}
