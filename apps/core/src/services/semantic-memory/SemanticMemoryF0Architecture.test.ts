import { readdirSync, readFileSync, statSync } from 'node:fs'
import { relative, resolve, sep } from 'node:path'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import { AI_WORKLOAD_CATALOG, AI_WORKLOAD_RESERVATIONS } from '../../ai-runtime/workloads/catalog'
import {
  internalToolBrokerCapabilityRefs,
  reservedDisabledSemanticCapabilityRefs,
} from '../../toolbroker/capabilities/InternalCapabilityCards'
import { getToolBrokerCapabilityOwner } from '../../toolbroker/governance/CapabilityOwnershipRegistry'

const sourceRoot = resolve(process.cwd(), 'src')
const semanticMemoryRoot = resolve(sourceRoot, 'services/semantic-memory')
const registryPaths = [
  'services/semantic-memory/registries/SemanticSourceAdapterRegistry.ts',
  'services/semantic-memory/registries/VirtualUnitProviderRegistry.ts',
  'services/semantic-memory/registries/ObjectWikiProjectionRegistry.ts',
] as const
const reviewedF1EncryptionModulePaths = [
  'security/AuthenticatedJsonPayloadCipher.ts',
  'services/atomic-units/AtomicUnitPayloadCipherAdapter.ts',
  'services/atomic-units/AtomicUnitPayloadRowCodec.ts',
  'services/atomic-units/AtomicUnitProjectionContentRowCodec.ts',
  'services/atomic-units/AtomicUnitProjectionPayloadAdapter.ts',
  'services/semantic-memory/security/SemanticMemoryPayloadLimits.ts',
  'services/semantic-memory/security/SemanticPerspectivePayloadAdapter.ts',
  'services/semantic-memory/security/SemanticWikiRevisionPayloadAdapter.ts',
] as const
/**
 * Time-limited, owner-named exceptions to the <600 physical/logical line bound this spec enforces
 * on every module in the frozen inventory.
 *
 * This list is NOT a way to raise the bound. Raising the bound would delete what the fence measures
 * for every member, permanently. An entry here names one file, records the exact breach at the
 * moment it was granted, names who brings it back under the bound, and carries a date after which
 * the spec FAILS — the same mechanism as `review_by` on the validation baselines, which is what
 * turns a carve-out into a debt with a deadline.
 *
 * Extending an entry requires a new explicit decision, recorded in the technical-debt register.
 * Editing the date in place is the quiet way of raising the bound and is exactly what this shape
 * exists to prevent.
 */
// TD-038 (`admission/SemanticSourceAdmissionRuleService.ts`, granted at 775 physical / 720 logical
// lines, expiring 2026-09-14) is gone from this list because the module is back under the bound —
// 540 physical lines — not because the grant was renewed. Its declarations and pure translations
// moved verbatim to `SemanticSourceAdmissionRuleContracts.ts` and its four executor-taking,
// `this`-free current-revision reads to `SemanticSourceAdmissionRuleQueries.ts`. That is the exit
// this shape asks for: once a file is under, the entry is dead weight and must be deleted rather
// than left to rot into a silent permanent carve-out.
const OVERSIZE_MODULE_EXCEPTIONS: readonly {
  readonly path: string
  readonly physical_lines_at_grant: number
  readonly logical_lines_at_grant: number
  readonly debt_id: string
  readonly owner: string
  readonly expires: string
}[] = []

const semanticMemoryProductionPaths = [
  ...registryPaths,
  'services/semantic-memory/admission/KyselySemanticSourceAdmissionReadRepository.ts',
  'services/semantic-memory/admission/SemanticSourceAdmissionContracts.ts',
  // Added by `ff511a0ea feat(core): govern email source admission` (the consolidated email-AU
  // stack), which did not update this frozen inventory in the same change — so the
  // assertion has been failing on `dev` itself, surfacing on whichever unrelated PR ran next.
  // It belongs here on the same terms as its siblings: a production `.ts` module under
  // `services/semantic-memory/`, 537 physical lines against the <600 bound this list enforces on
  // every member, and not a member of `reviewedF1EncryptionModulePaths`, whose stricter
  // no-database/no-AI-service constraints do not apply to it.
  'services/semantic-memory/admission/SemanticSourceAdmissionControlPlaneService.ts',
  'services/semantic-memory/admission/SemanticSourceAdmissionEvaluator.ts',
  'services/semantic-memory/admission/SemanticSourceAdmissionPolicyIdentity.ts',
  'services/semantic-memory/admission/SemanticSourceAdmissionReadContracts.ts',
  // The two halves TD-038 was granted instead of: the rule row, the database slice, the
  // request/audit schemas, the error taxonomy and the pure row/audit translations in the first,
  // the four executor-taking current-revision reads in the second. Both moved verbatim out of
  // `SemanticSourceAdmissionRuleService.ts` when its exception expired, and both belong here on
  // the same terms as their siblings: production `.ts` modules under `services/semantic-memory/`,
  // 211 and 82 physical lines against the <600 bound this list enforces on every member, and not
  // members of `reviewedF1EncryptionModulePaths`, whose stricter no-database/no-AI-service
  // constraints do not apply to them.
  'services/semantic-memory/admission/SemanticSourceAdmissionRuleContracts.ts',
  'services/semantic-memory/admission/SemanticSourceAdmissionRuleQueries.ts',
  'services/semantic-memory/admission/SemanticSourceAdmissionRuleService.ts',
  'services/semantic-memory/admission/SemanticSourceAdmissionService.ts',
  'services/semantic-memory/admission/SemanticSourceCoverageService.ts',
  'services/semantic-memory/security/SemanticMemoryPayloadLimits.ts',
  'services/semantic-memory/security/SemanticPerspectivePayloadAdapter.ts',
  'services/semantic-memory/security/SemanticWikiRevisionPayloadAdapter.ts',
  'services/semantic-memory/sources/EmailAtomicUnitEvidenceMapper.ts',
  'services/semantic-memory/sources/EmailAtomicUnitMaterializationIdentity.ts',
  'services/semantic-memory/sources/EmailAttachmentSemanticSourceAdapter.ts',
  'services/semantic-memory/sources/EmailAttachmentSemanticSourceContracts.ts',
  'services/semantic-memory/sources/EmailAttachmentSemanticSourceIdentity.ts',
  'services/semantic-memory/sources/EmailAttachmentSemanticSourcePreparation.ts',
  'services/semantic-memory/sources/EmailContactAttributionService.ts',
  'services/semantic-memory/sources/EmailMessageSemanticSourceAdapter.ts',
  'services/semantic-memory/sources/EmailSemanticSourceAdmissionTrigger.ts',
  'services/semantic-memory/sources/EmailSemanticSourceContracts.ts',
  // Owns the one rule that makes a keyset cursor safe to persist: the discovery cursor every email
  // repository orders and filters on is truncated to the millisecond a checkpoint can hold, so the
  // value Postgres compares is the value the checkpoint stores back. It exists as its own module
  // because the message, thread and attachment repositories each build their own cursor expression
  // and all three must obey it; a microsecond that survived in one of them stalled email discovery
  // for three days. 24 physical lines against the <600 bound this list enforces
  // on every member, no database or AI-service access, and not a member of
  // `reviewedF1EncryptionModulePaths`.
  'services/semantic-memory/sources/EmailSemanticSourceDiscoveryCursor.ts',
  'services/semantic-memory/sources/EmailSemanticSourcePersistenceContracts.ts',
  'services/semantic-memory/sources/EmailSemanticSourcePolicyMatcher.ts',
  'services/semantic-memory/sources/EmailSemanticSourceRegistrationService.ts',
  'services/semantic-memory/sources/EmailThreadSemanticSourceAdapter.ts',
  'services/semantic-memory/sources/KyselyEmailAttachmentEvidenceMapper.ts',
  'services/semantic-memory/sources/KyselyEmailAttachmentRowMapper.ts',
  'services/semantic-memory/sources/KyselyEmailAttachmentSemanticSourceQuery.ts',
  'services/semantic-memory/sources/KyselyEmailAttachmentSemanticSourceRepository.ts',
  'services/semantic-memory/sources/KyselyEmailMessageSemanticSourceRepository.ts',
  'services/semantic-memory/sources/KyselyEmailSemanticSourceRegistrationRepository.ts',
  'services/semantic-memory/sources/KyselyEmailThreadSemanticSourceRepository.ts',
  // Contacts/W08-W11 introduced these production wiki modules. Keep all four in the frozen
  // inventory so the architecture fence covers compensation, contact presentation, and evidence peeks.
  'services/semantic-memory/wiki/compensation/ObjectWikiCompensation.ts',
  'services/semantic-memory/wiki/contact-presentation/ContactWikiCollectionPager.ts',
  'services/semantic-memory/wiki/contact-presentation/ContactWikiPresentation.ts',
  'services/semantic-memory/wiki/evidence-peek/WikiEvidencePeekReader.ts',
  // The company family (plan item AU6.company-wiki, added 2026-10-08 order). A vocabulary
  // module on the same terms as its two siblings below: words only, one type import from
  // `ObjectWikiProjectionContracts`, 41 physical lines, no database or AI-service access.
  'services/semantic-memory/wiki/CompanyWikiProjection.ts',
  'services/semantic-memory/wiki/UserWikiProjection.ts',
  'services/semantic-memory/wiki/ContactWikiProjection.ts',
  'services/semantic-memory/wiki/InitiativeWikiProjection.ts',
  'services/semantic-memory/wiki/KyselyObjectWikiRevisionHistoryStore.ts',
  'services/semantic-memory/wiki/KyselyObjectWikiRevisionPersistence.ts',
  // The about-subject marker a `person.*` unit carries. Split out of
  // `ObjectWikiProjectionContracts.ts` rather than added to it: that module sat at 577 of the
  // 600-line bound this list enforces on every member, and the marker would have pushed it to
  // 672 — an exception bought for a question that is cleanly separable. 74 physical lines, it
  // imports only the Atomic Unit qualifier schema, and it is not a member of
  // `reviewedF1EncryptionModulePaths`, whose stricter constraints do not apply to it.
  'services/semantic-memory/wiki/ObjectWikiAboutSubject.ts',
  // Which units a page admits and in what order. Split out of
  // `ObjectWikiInputAssembler.ts` for the reason `ObjectWikiSectionMap.ts` was split out of the
  // contracts module: the assembler reached 657 physical lines against the 600-line bound this
  // list enforces on every member once the second AU4 read landed, and the admission question is
  // separable — it needs a unit's recency and whether it is contested, nothing else about the
  // page. It imports one budget constant from `ObjectWikiProjectionContracts` and nothing else,
  // its candidate type is structural so the dependency runs one way, and it is not a member of
  // `reviewedF1EncryptionModulePaths`.
  'services/semantic-memory/wiki/ObjectWikiAdmission.ts',
  // The family-vocabulary lookup, split out of `ObjectWikiProjectionService.ts` when the third
  // family arrived: the service sat at 599 of the 600 physical lines this list enforces on every
  // member and needed a third vocabulary import. It replaces a two-way ternary with a
  // `Record<ObjectWikiObjectType, …>`, so a family without a vocabulary no longer compiles, and
  // it asserts at load that every family is registered `enabled` under the schema it writes. It
  // imports the three vocabulary modules, the projection registry and one contracts type.
  'services/semantic-memory/wiki/ObjectWikiFamilyVocabularies.ts',
  'services/semantic-memory/wiki/ObjectWikiGenerationValidator.ts',
  'services/semantic-memory/wiki/ObjectWikiInputAssembler.ts',
  'services/semantic-memory/wiki/ObjectWikiItemActionContracts.ts',
  'services/semantic-memory/wiki/ObjectWikiItemActionService.ts',
  // Revert orchestration is separate so the item-action service stays within the 600-line bound;
  // it reuses the same wiki ports, fences, and compensation contracts.
  'services/semantic-memory/wiki/ObjectWikiRevertService.ts',
  // Hashing and the two shared identifiers, split out when the 0851 generation-identity hash
  // pushed the contracts module past the 600-line bound below.
  // The generating half, split from the service by the same 600-line bound: this module is the
  // only place a page is written, and nothing a request touches may call it.
  'services/semantic-memory/wiki/ObjectWikiGenerationRun.ts',
  'services/semantic-memory/wiki/ObjectWikiIdentity.ts',
  'services/semantic-memory/wiki/ObjectWikiProjectionKeys.ts',
  'services/semantic-memory/wiki/ObjectWikiProjectionContracts.ts',
  'services/semantic-memory/wiki/ObjectWikiProjectionGenerator.ts',
  'services/semantic-memory/wiki/ObjectWikiProjectionPersistence.ts',
  'services/semantic-memory/wiki/ObjectWikiPageAssembler.ts',
  // Which threads a subject takes part in, which of them the page could read, and the census that
  // reports the difference. Split out of `ObjectWikiInputAssembler.ts` on the
  // same terms as `ObjectWikiAdmission.ts` was: the completeness accounting took the assembler to
  // 693 physical lines against the 600-line bound this list enforces on every member, and the
  // question is separable — it needs the resolver's answer and the subject's own ref, nothing else
  // about the page. It imports one budget constant and the subject type from
  // `ObjectWikiProjectionContracts` and nothing else, so the dependency runs one way, and it is
  // not a member of `reviewedF1EncryptionModulePaths`, whose stricter constraints do not apply.
  'services/semantic-memory/wiki/ObjectWikiParticipation.ts',
  'services/semantic-memory/wiki/ObjectWikiPayloadCompaction.ts',
  'services/semantic-memory/wiki/ObjectWikiProjectionService.ts',
  // The queue CONTRACT the read path enqueues into. Its `prepared_job`
  // implementation and the worker runner deliberately live in `services/atomic-units/` instead:
  // both need `prepared-work`, and this fence forbids a semantic-memory module from importing it.
  'services/semantic-memory/wiki/ObjectWikiRegenerationQueue.ts',
  // The cheap staleness signal the served read uses instead of assembling every unit.
  'services/semantic-memory/wiki/ObjectWikiStalenessProbe.ts',
  // The cheap signals' failure policy: none of them may throw into a read, and none may
  // decide on its own that a page is behind.
  'services/semantic-memory/wiki/ObjectWikiStalenessSignals.ts',
  'services/semantic-memory/wiki/ObjectWikiRenderer.ts',
  'services/semantic-memory/wiki/ObjectWikiRevisionContracts.ts',
  'services/semantic-memory/wiki/ObjectWikiRevisionRowCodec.ts',
  // The page's section map — which section is a unit's home. Split out of
  // `ObjectWikiProjectionContracts.ts` for the same reason `ObjectWikiAboutSubject.ts` was: that
  // module sits just under the 600-line bound this list enforces on every member, and this table
  // grows with the label vocabulary. It imports one type from `@sara/contracts` and one from
  // `atomic-units/AtomicUnitTypes`, nothing from the wiki, and it is not a member of
  // `reviewedF1EncryptionModulePaths`.
  'services/semantic-memory/wiki/ObjectWikiSectionMap.ts',
  'services/semantic-memory/wiki/ObjectWikiSourceCitationResolver.ts',
  // The virtual-unit seam (AU6.initiative-wiki, Wave-1 spec §12.1/§12.2): reads the stored AU4
  // context and an `enabled` registry provider side by side and merges the unit lists, so an
  // initiative page — which has no thread fan-in — gets a supply through the SAME admission,
  // budget, citation and render path as a contact page. Imports the registry and the assembler;
  // the production provider lives in `atomic-units/` and satisfies the port structurally.
  'services/semantic-memory/wiki/ObjectWikiVirtualUnits.ts',
] as const
const reviewedSemanticMemoryConsumerPaths = [
  'routes/object-wiki.ts',
  'routes/settings-semantic-memory.ts',
  // Imports `admission/SemanticSourceAdmissionContracts` (selector/overrides normalization and the
  // rule-key/selector-hash derivations) and `admission/SemanticSourceAdmissionRuleService` (the
  // canonical immutable-revision rule writer) to seed the owner-authorized Nora Sonntag waiver's
  // two sender-exact include rules. An operator seed script writing admission rules through the
  // boundary's ONE sanctioned writer is submitting to the boundary, not reaching around it; the
  // scope it seeds comes from the code-registered waiver record, not from arguments. Revocable
  // alone once the waiver is removed.
  'scripts/atomic-units-seed-nora-email-waiver.ts',
  'scripts/atomic-units-seed-wiki-item-action-governance.ts',
  'scripts/atomic-units-seed-wiki-rollout.ts',
  // Imports four symbols from `wiki/ObjectWikiProjectionContracts`: `computeObjectWikiHeadKeyHash`
  // and `OBJECT_WIKI_WORKSPACE_KEY`, which together are the identity the writer stores its head row
  // under, plus `OBJECT_WIKI_WORKLOAD_KEY` and `OBJECT_WIKI_MODEL_MAX_TOKENS`, the workload it
  // filters provider attempts by and the output budget it reports. A verifier that instead matched
  // the head row on its denormalized columns, or copied the workspace key and projection type in as
  // literals, would hold a SECOND definition of "the current page for this subject" -- and the day
  // the head-key schema moves it would print "no current projection" as a green-looking absence
  // instead of failing. Deriving the key through the boundary's own function is what makes its
  // verdict a statement about production rather than about itself. What it reaches for is the pure
  // contracts module -- constants, zod schemas and `createHash` derivations over `@sara/contracts`,
  // `zod` and `atomic-units/AtomicUnitTypes`; no admission, repository, registry or AI surface is
  // reachable through it -- and the projection runtime and the database stay behind the script's
  // dynamic imports. Revocable alone once the script is retired.
  'scripts/atomic-units-verify-wiki-page-regeneration.ts',
  'server.ts',
  'settings/paretoRegistry.ts',
  'services/atomic-units/AtomicContextService.ts',
  // Imports only `admission/SemanticSourceAdmissionService` (the boundary's sanctioned admission
  // entry) so relation-candidate writes are gated on the same source admission as every other
  // Atomic Unit producer (AU `gate relation candidate writes on memory shadow`, 93e9eb744). It
  // reads no wiki, retrieval or encryption module. Landed without this entry because the guard is
  // only selected when a semantic-memory path changes.
  'services/atomic-units/AtomicUnitRelationCandidateService.ts',
  'services/atomic-units/EmailSemanticSourceProductionFactory.ts',
  'services/atomic-units/EmailAtomicUnitMaterializationContract.ts',
  // The two halves of the background regeneration lane. They sit HERE rather
  // than under `semantic-memory/wiki/` on purpose: both need `prepared-work` -- the queue writes
  // `prepared_job` through `PreparedWorkLedgerService`, the runner renews its claim lease through
  // the shared keeper -- and the owner-import rule below forbids a semantic-memory module from
  // importing it. They consume the wiki's contracts and its `regenerate`; they add no admission,
  // repository, registry or retrieval surface.
  'services/atomic-units/KyselyObjectWikiRegenerationQueue.ts',
  'services/atomic-units/KyselyObjectWikiStalenessProbe.ts',
  'services/atomic-units/ObjectWikiRegenerationRunner.ts',
  'services/atomic-units/ObjectWikiProjectionRuntime.ts',
  // TD-039 review, 2026-08-31. Each entry below was judged individually against this spec's own
  // boundary rules; each justification stands alone and can be revoked alone. The other four
  // TD-039 candidates are absent because their crossing was REMOVED, not admitted: they imported
  // only `sources/EmailAtomicUnitMaterializationIdentity`, which
  // `EmailAtomicUnitMaterializationContract` above already re-exports and which each of them
  // already loaded transitively, so re-pointing the specifier was binding-identical and added zero
  // modules to their import closure -- the same fix the tenth candidate got.
  //
  // Imports `sources/EmailSemanticSourceContracts` for the participant-ref / independence-group
  // derivations and the generation schema it replays against. Read-only zod contracts and pure
  // derivation functions; no admission, repository or registry surface is reachable through it.
  '../eval/atomic-units/AtomicUnitEmailExtractionReplayRunner.ts',
  // Imports only `EmailExtractionCandidateSchema` from `sources/EmailSemanticSourceContracts`, to
  // parse its own deterministic attachment output into the canonical candidate envelope. Validating
  // against the owning boundary's schema is the sanctioned direction, not a bypass of it.
  'services/prepared-work/DeterministicEmailAttachmentExtractor.ts',
  // Imports `sources/EmailAtomicUnitEvidenceMapper` (the mapper class) and
  // `sources/EmailSemanticSourceContracts`. The mapper is the boundary's own evidence authority --
  // it re-parses the envelope and refuses model-emitted offsets, source identities and authorship
  // -- so constructing it is submitting to that authority rather than reaching around it. It holds
  // no database, admission or registry dependency.
  'services/prepared-work/EmailAtomicUnitSemanticCompiler.ts',
  // Admitted for ONE type-only import: `type EmailSemanticSourceFamily` from
  // `sources/EmailSemanticSourceContracts`, which has no re-exporting reviewed seam. Its identity
  // constants were re-pointed to `EmailAtomicUnitMaterializationContract` in the same change, so
  // this is the whole of the remaining crossing.
  'services/prepared-work/EmailAtomicUnitSemanticExtractor.ts',
  // Imports `type EmailAtomicUnitEvidenceBasis` from `sources/EmailAtomicUnitEvidenceMapper`,
  // type-only. It reads the trusted basis the mapper produced and never constructs one; the
  // module holds no runtime dependency on semantic-memory at all.
  'services/prepared-work/EmailAtomicUnitSemanticPromptBasis.ts',
  'services/prepared-work/GovernedEmailAtomicUnitPolicy.ts',
  'services/prepared-work/GovernedEmailAtomicUnitRuntime.ts',
  'services/prepared-work/KyselyGovernedEmailAtomicUnitContextRepository.ts',
  'services/prepared-work/KyselyPreparedAtomicUnitEmailExecutionRepository.ts',
  'services/prepared-work/KyselyPreparedAtomicUnitEmailSourceRepository.ts',
  'services/prepared-work/PreparationLaneRegistry.ts',
  'services/prepared-work/PreparedAtomicUnitEmailExecutionMapping.ts',
  'services/prepared-work/PreparedAtomicUnitEmailMaterializationPipelineService.ts',
  'services/prepared-work/PreparedAtomicUnitEmailProductionFactory.ts',
  'services/prepared-work/PreparedAtomicUnitEmailSourceMapping.ts',
  'toolbroker/governance/CapabilityOwnershipRegistry.ts',
] as const

function source(relativePath: string): string {
  return readFileSync(resolve(sourceRoot, relativePath), 'utf8')
}

function sourceFile(relativePath: string): ts.SourceFile {
  return ts.createSourceFile(
    relativePath,
    source(relativePath),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  )
}

function dependencySpecifiers(file: ts.SourceFile): string[] {
  const dependencies: string[] = []
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      dependencies.push(node.moduleSpecifier.text)
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      if (ts.isStringLiteral(node.moduleSpecifier)) dependencies.push(node.moduleSpecifier.text)
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      dependencies.push(node.moduleReference.expression.text)
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      dependencies.push(node.arguments[0].text)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return dependencies
}

function constructedTypes(file: ts.SourceFile): string[] {
  const constructors: string[] = []
  const visit = (node: ts.Node) => {
    if (ts.isNewExpression(node)) constructors.push(node.expression.getText(file))
    ts.forEachChild(node, visit)
  }
  visit(file)
  return constructors
}

function logicalLineCount(text: string): number {
  let inBlockComment = false
  return text.split('\n').filter((line) => {
    const trimmed = line.trim()
    if (!trimmed) return false
    if (inBlockComment) {
      if (trimmed.includes('*/')) inBlockComment = false
      return false
    }
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) inBlockComment = true
      return false
    }
    return !trimmed.startsWith('//')
  }).length
}

function physicalLineCount(text: string): number {
  return text.endsWith('\n') ? text.split('\n').length - 1 : text.split('\n').length
}

function productionTypeScriptFiles(root: string): string[] {
  return readdirSync(root).flatMap((name) => {
    if (['node_modules', 'build', 'dist', '.next', 'coverage'].includes(name)) return []
    const path = resolve(root, name)
    if (statSync(path).isDirectory()) return productionTypeScriptFiles(path)
    if (!path.endsWith('.ts') || /\.(?:test|spec)\.ts$/.test(path) || path.endsWith('.d.ts')) {
      return []
    }
    return [path]
  })
}

function sourceRelativePath(path: string): string {
  return relative(sourceRoot, path).split(sep).join('/')
}

describe('Semantic Memory F0 architecture', () => {
  it('keeps reservation registries declarative and below the review threshold', () => {
    for (const path of registryPaths) {
      const text = source(path)
      const file = sourceFile(path)
      const imports = dependencySpecifiers(file)
      const constructors = constructedTypes(file)

      expect(imports).not.toEqual(
        expect.arrayContaining([
          expect.stringMatching(
            /(?:^|[/.-])(kysely|database|ai-service|ai-model|provider|toolbroker)(?:$|[/.-])/i
          ),
        ])
      )
      expect(
        constructors.filter((constructor) => !['Error', 'Map', 'Set'].includes(constructor))
      ).toEqual([])
      expect(text).not.toMatch(
        /\b(?:getDatabase|createAIService|selectFrom|insertInto|updateTable|deleteFrom)\b|sql`/
      )
      expect(logicalLineCount(text)).toBeLessThan(600)
    }
  })

  it('recognizes imports, re-exports, import-equals, and dynamic imports as dependencies', () => {
    const fixture = ts.createSourceFile(
      'dependency-fixture.ts',
      [
        "import './imported'",
        "export * from './re-exported'",
        "import equal = require('./import-equals')",
        "void import('./dynamic')",
      ].join('\n'),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS
    )

    expect(dependencySpecifiers(fixture)).toEqual([
      './imported',
      './re-exported',
      './import-equals',
      './dynamic',
    ])
  })

  it('keeps reserved workloads outside the active resolver catalog', () => {
    expect(AI_WORKLOAD_RESERVATIONS.length).toBeGreaterThan(0)
    for (const reservation of AI_WORKLOAD_RESERVATIONS) {
      expect(reservation.state).toBe('reserved_disabled')
      expect(Object.prototype.hasOwnProperty.call(AI_WORKLOAD_CATALOG, reservation.key)).toBe(false)
    }
  })

  it('keeps semantic capability reservations fixture-only and non-callable', () => {
    for (const capability of reservedDisabledSemanticCapabilityRefs) {
      expect(capability.state).toBe('reserved_disabled')
      expect(capability.instruction_authority).toBe(false)
      expect(internalToolBrokerCapabilityRefs).not.toContainEqual({
        capability_id: capability.capability_id,
        capability_version: capability.capability_version,
      })
      expect(
        getToolBrokerCapabilityOwner(capability.capability_id, capability.capability_version)
      ).toMatchObject({
        exposure: 'fixture_only',
        execution_entrypoints: [],
      })
    }
  })

  it('freezes consumer, retrieval, retry-owner, and production-module boundaries', () => {
    const productionFiles = productionTypeScriptFiles(sourceRoot)
    const semanticMemoryFiles = productionFiles
      .filter(
        (path) => path === semanticMemoryRoot || path.startsWith(`${semanticMemoryRoot}${sep}`)
      )
      .sort()

    expect(semanticMemoryFiles.map(sourceRelativePath)).toEqual(
      [...semanticMemoryProductionPaths].sort()
    )

    for (const path of semanticMemoryFiles) {
      const relative = sourceRelativePath(path)
      const text = readFileSync(path, 'utf8')
      const exception = OVERSIZE_MODULE_EXCEPTIONS.find((entry) => entry.path === relative)

      if (!exception) {
        expect(physicalLineCount(text), `${relative} physical lines`).toBeLessThan(600)
        expect(logicalLineCount(text), `${relative} logical lines`).toBeLessThan(600)
        continue
      }

      // A granted exception is a debt with a deadline, not a raised bound. It asserts three
      // things the plain bound did not, so the fence measures MORE here, not less:
      //
      // 1. the breach has not grown since it was granted (a ratchet, not a licence),
      // 2. the grant has not expired,
      // 3. the file is still over the bound at all -- once it is under, the exception is dead
      //    weight and must be deleted rather than left to rot into a silent permanent carve-out.
      expect(
        physicalLineCount(text),
        `${relative} grew past its recorded exception (${exception.physical_lines_at_grant}); an exception is a ratchet, not a licence to keep growing`
      ).toBeLessThanOrEqual(exception.physical_lines_at_grant)
      expect(
        logicalLineCount(text),
        `${relative} logical lines grew past its recorded exception (${exception.logical_lines_at_grant})`
      ).toBeLessThanOrEqual(exception.logical_lines_at_grant)
      expect(
        Date.parse(exception.expires) > Date.now(),
        `${relative}: the <600-line exception (${exception.debt_id}, owner ${exception.owner}) EXPIRED on ${exception.expires}. Bring the module under the bound, or record a NEW explicit decision with a new date. Do not edit the date in place.`
      ).toBe(true)
      expect(
        physicalLineCount(text),
        `${relative} is now under the bound -- delete its exception entry instead of leaving a permanent carve-out`
      ).toBeGreaterThanOrEqual(600)
    }

    for (const path of reviewedF1EncryptionModulePaths) {
      const text = source(path)
      const imports = dependencySpecifiers(sourceFile(path))
      expect(logicalLineCount(text)).toBeLessThan(600)
      expect(imports).not.toEqual(
        expect.arrayContaining([
          expect.stringMatching(
            /(?:^|[/.-])(?:kysely|database|settings|toolbroker|retrieval|workplanner|prepared-work|queues?|heartbeat|bullmq)(?:$|[/.-])/i
          ),
        ])
      )
      expect(text).not.toMatch(
        /\b(?:getDatabase|selectFrom|insertInto|updateTable|deleteFrom|createAIService)\b|sql`/
      )
    }

    const externalConsumers = [
      ...productionFiles,
      resolve(sourceRoot, '../eval/atomic-units/AtomicUnitEmailExtractionReplayRunner.ts'),
    ]
      .filter(
        (path) => path !== semanticMemoryRoot && !path.startsWith(`${semanticMemoryRoot}${sep}`)
      )
      .filter((path) =>
        dependencySpecifiers(
          ts.createSourceFile(
            path,
            readFileSync(path, 'utf8'),
            ts.ScriptTarget.Latest,
            true,
            ts.ScriptKind.TS
          )
        ).some((specifier) => /(?:^|\/)semantic-memory(?:\/|$)/.test(specifier))
      )
      .map(sourceRelativePath)
      .sort()

    // `reviewedSemanticMemoryConsumerPaths` means "reviewed and permitted to cross this boundary".
    // TD-039's parallel "present, unreviewed, expiring" list is GONE, not expired-and-extended:
    // every entry was reviewed on 2026-08-31, four had their crossing removed and five were
    // admitted above with a standalone justification. A consumer that is not on this list is a
    // failure, which is what keeps the weaker claim from reappearing implicitly.
    expect(externalConsumers).toEqual([...reviewedSemanticMemoryConsumerPaths].sort())

    const forbiddenOwnerImports = semanticMemoryFiles.flatMap((path) =>
      dependencySpecifiers(
        ts.createSourceFile(
          path,
          readFileSync(path, 'utf8'),
          ts.ScriptTarget.Latest,
          true,
          ts.ScriptKind.TS
        )
      )
        .filter((specifier) =>
          /(?:^|[/.-])(?:retrieval|workplanner|prepared-work|queues?|heartbeat|bullmq|runtime)(?:$|[/.-])/i.test(
            specifier
          )
        )
        .map((specifier) => `${sourceRelativePath(path)} -> ${specifier}`)
    )

    expect(forbiddenOwnerImports).toEqual([])
  })

  it('freezes the current Atomic Context compatibility import allowlist', () => {
    const imports = productionTypeScriptFiles(sourceRoot)
      .filter((path) =>
        dependencySpecifiers(
          ts.createSourceFile(
            path,
            readFileSync(path, 'utf8'),
            ts.ScriptTarget.Latest,
            true,
            ts.ScriptKind.TS
          )
        ).some((specifier) => specifier.endsWith('/AtomicContextReadCapability'))
      )
      .map((path) => relative(sourceRoot, path).split(sep).join('/'))
      .sort()

    expect(imports).toEqual([
      'ai-employees/canonical/tools/executor/atomicContextTools.ts',
      'ai-employees/canonical/tools/surfaces/atomicContextReadGates.ts',
      'routes/atomic-context.ts',
      // Imports only AtomicContextReadDisabledError for HTTP error mapping; opens no read path.
      'routes/memory-inspection.ts',
      'scripts/atomic-units-activate-live.ts',
      // Seeds the AU4 read cells next to the object-wiki rows; same pattern as activate-live.
      'scripts/atomic-units-seed-wiki-rollout.ts',
      'services/atomic-units/AtomicUnitProductionRuntime.ts',
    ])
  })
})
