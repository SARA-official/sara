import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import dotenv from 'dotenv'

import { redactSensitiveErrorMessage } from '../../src/services/logging/SensitiveLogRedaction'
import { runWithDatabaseTenantContext } from '../../src/services/DatabaseTenantContext'
import { writeImmutableRepresentativeArtifact } from '../atomic-units/RepresentativeEvidenceArtifactStore'
import { RepresentativeEvidenceCollectionService } from '../atomic-units/RepresentativeEvidenceCollectionService'
import {
  representativeCollectionRequestAnySchema,
  type RepresentativeCollectionRequest,
  type RepresentativeCollectionRequestV2,
} from '../../src/services/atomic-units/promotion/RepresentativeEvidenceContracts'
import { loadVerifiedRepresentativeEvidencePackBindings } from '../atomic-units/RepresentativeEvidencePackBinding'
import {
  BoundedSemanticRepresentativeRedactor,
  DatabaseRepresentativeSourceReader,
  HashOnlyRepresentativeRedactor,
} from '../atomic-units/RepresentativeEvidenceSourceAdapters'

dotenv.config({ path: resolve(process.cwd(), '../../.env'), override: false, quiet: true })
dotenv.config({ path: resolve(process.cwd(), '../../.env.local'), override: false, quiet: true })

const MAX_COLLECTION_REQUEST_BYTES = 4 * 1024 * 1024

function option(name: string): string | null {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1]?.trim() || null : null
}

function requiredOption(name: string): string {
  const value = option(name)
  if (!value) throw new Error(`${name} is required.`)
  return value
}

async function boundedJson(path: string): Promise<unknown> {
  const bytes = await readFile(resolve(path))
  if (bytes.byteLength > MAX_COLLECTION_REQUEST_BYTES) {
    throw new Error(`Collection request exceeds ${MAX_COLLECTION_REQUEST_BYTES} bytes.`)
  }
  return JSON.parse(bytes.toString('utf8'))
}

function printHelp(): void {
  process.stdout.write(
    'Usage: pnpm atomic-units:au3:collect --tenant-id ID --request PATH --output PATH [--user-id ID]\n'
  )
}

async function main(): Promise<void> {
  if (process.argv.includes('--help')) {
    printHelp()
    return
  }
  const tenantId = requiredOption('--tenant-id')
  const userId = option('--user-id')
  const request = representativeCollectionRequestAnySchema.parse(
    await boundedJson(requiredOption('--request'))
  )
  if (request.tenant_id !== tenantId || request.user_id !== userId) {
    throw new Error('Collection request tenant or user scope does not match CLI scope.')
  }

  const { closeDatabase, getDatabase } = await import('../../src/config/database')
  try {
    const isV2 = request.schema === 'sara.atomic-unit.representative-collection-request.v2'
    if (!isV2 && !process.argv.includes('--allow-legacy-v1')) {
      throw new Error(
        'New collection requires the v2 lock-bound reviewable contract; --allow-legacy-v1 is historical compatibility only.'
      )
    }
    const packBindings = isV2 ? await loadVerifiedRepresentativeEvidencePackBindings() : undefined
    const collected = await runWithDatabaseTenantContext(
      { tenantId, userId, tenantRole: 'admin', isPlatformAdmin: false },
      () => {
        const reader = new DatabaseRepresentativeSourceReader(getDatabase())
        return isV2
          ? new RepresentativeEvidenceCollectionService(
              reader,
              new BoundedSemanticRepresentativeRedactor(),
              packBindings
            ).collect(request as RepresentativeCollectionRequestV2)
          : new RepresentativeEvidenceCollectionService(
              reader,
              new HashOnlyRepresentativeRedactor()
            ).collect(request as RepresentativeCollectionRequest)
      }
    )
    const artifactSchema =
      collected.manifest.schema === 'sara.atomic-unit.representative-source-manifest.v2'
        ? 'sara.atomic-unit.representative-source-manifest-artifact.v2'
        : 'sara.atomic-unit.representative-source-manifest-artifact.v1'
    const artifact = await writeImmutableRepresentativeArtifact({
      path: requiredOption('--output'),
      value: {
        schema: artifactSchema,
        manifest_hash: collected.manifest_hash,
        manifest: collected.manifest,
      },
    })
    process.stdout.write(
      `${JSON.stringify({
        schema: isV2
          ? 'sara.atomic-unit.au3-collect-result.v2'
          : 'sara.atomic-unit.au3-collect-result.v1',
        status: 'collected',
        manifest_hash: collected.manifest_hash,
        source_count: collected.manifest.entries.length,
        raw_payload_persisted: false,
        reviewable_semantics: isV2,
        artifact_path: artifact.path,
        artifact_file_hash: artifact.file_hash,
      })}\n`
    )
  } finally {
    await closeDatabase()
  }
}

void main().catch((error) => {
  process.stderr.write(`${redactSensitiveErrorMessage(error)}\n`)
  process.exitCode = 1
})
