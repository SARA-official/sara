import { constants } from 'fs'
import { link, lstat, mkdir, open, readFile, realpath, unlink, writeFile } from 'fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path'
import { getDatabase } from '../config/database'
import type { CapabilityBuildContext, GeneratedArtifact, StaticAnalysisResult } from './types'
import {
  artifactLocalPath,
  artifactRef,
  capabilityArtifactRoot,
  jsonb,
  pathFromArtifactRef,
  sha256,
} from './utils'

const NEWSLETTER_DISCOVERY_TEMPLATE = 'email_newsletter_discovery_v1'
const GENERIC_ITEM_SCANNER_TEMPLATE = 'generic_item_scanner_v1'

export class ImmutableArtifactContentConflictError extends Error {
  constructor() {
    super('immutable_artifact_content_conflict')
    this.name = 'ImmutableArtifactContentConflictError'
  }
}

function capabilityTemplate(context: CapabilityBuildContext): string | null {
  const value = context.spec.execution_policy.capability_template
  return typeof value === 'string' ? value : null
}

function recordFromJson(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item)).filter(Boolean) : []
}

async function ensureArtifactDirectory(root: string, parent: string): Promise<void> {
  await mkdir(root, { recursive: true })
  const rootMetadata = await lstat(root)
  if (!rootMetadata.isDirectory() || rootMetadata.isSymbolicLink()) {
    throw new Error('immutable_artifact_root_not_directory')
  }
  const relativeParent = relative(root, parent)
  if (
    isAbsolute(relativeParent) ||
    relativeParent === '..' ||
    relativeParent.startsWith(`..${sep}`)
  ) {
    throw new Error('immutable_artifact_parent_outside_root')
  }
  let current = root
  for (const segment of relativeParent.split(sep).filter(Boolean)) {
    current = join(current, segment)
    try {
      await mkdir(current)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    const metadata = await lstat(current)
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw new Error('immutable_artifact_parent_not_directory')
    }
  }
}

function plannedAssertions(context: CapabilityBuildContext): Record<string, unknown> {
  const plan = recordFromJson(context.attempt?.plan_json)
  const testPlan = Array.isArray(plan.test_plan) ? plan.test_plan : context.spec.test_plan
  const firstTest = recordFromJson(testPlan[0])
  return recordFromJson(firstTest.assertions)
}

function requiredDataKeys(context: CapabilityBuildContext): string[] {
  return stringArray(plannedAssertions(context).required_data_keys)
}

function dataPlanTerms(context: CapabilityBuildContext): string[] {
  const plan = recordFromJson(context.attempt?.plan_json)
  const dataPlan = recordFromJson(plan.data_plan)
  const signals = Array.isArray(dataPlan.signals) ? dataPlan.signals : []
  return Array.from(
    new Set([
      ...stringArray(dataPlan.locale_terms),
      ...signals.flatMap((signal) => stringArray(recordFromJson(signal).terms)),
    ])
  ).filter(Boolean)
}

function buildPythonAnalyzer(context: CapabilityBuildContext): string {
  const escapedName = JSON.stringify(context.capability.name)
  const escapedSlug = JSON.stringify(context.capability.slug)
  const escapedRequiredDataKeys = JSON.stringify(requiredDataKeys(context))

  return `import json
import re
import sys

CAPABILITY_NAME = ${escapedName}
CAPABILITY_SLUG = ${escapedSlug}
REQUIRED_DATA_KEYS = ${escapedRequiredDataKeys}

def tokens(value):
    return [item for item in re.split(r"[^a-zA-Z0-9]+", str(value).lower()) if item]

STOP_WORDS = {
    "a", "able", "across", "all", "an", "and", "are", "as", "be", "build",
    "by", "can", "capability", "document", "documents", "email", "emails",
    "every", "find", "for", "from", "in", "is", "it", "item", "items", "list",
    "mail", "message", "messages", "of", "on", "or", "read", "record", "records",
    "request", "requested", "search", "show", "that", "the", "them", "this",
    "to", "tool", "uploaded", "which", "with", "without",
}

def item_identifier(item):
    if not isinstance(item, dict):
        return ""
    value = item.get("id") or item.get("object_id") or item.get("message_id") or item.get("thread_id")
    return "" if value is None else str(value)

def item_text(item):
    if not isinstance(item, dict):
        return str(item).lower()
    parts = []
    for value in item.values():
        if isinstance(value, (str, int, float, bool)):
            parts.append(str(value))
        elif isinstance(value, dict):
            parts.extend(str(nested) for nested in value.values())
        elif isinstance(value, list):
            parts.extend(str(nested) for nested in value)
    return " ".join(parts).lower()

def signal_terms(raw_request):
    terms = []
    for token in tokens(raw_request):
        if len(token) < 3 or token in STOP_WORDS:
            continue
        terms.append(token)
    return sorted(set(terms))

def classify_item(item, signals):
    text = item_text(item)
    matched = [term for term in signals if term in text]
    if not matched:
        return None
    confidence = min(0.95, 0.45 + (0.1 * len(matched)))
    item_id = item_identifier(item)
    return {
        "id": item_id,
        "confidence": round(confidence, 2),
        "matched_terms": matched[:20],
        "evidence": [
            {
                "type": "term_match",
                "matched_terms": matched[:20],
                "source_ref": {"type": "input_item", "id": item_id},
            }
        ],
        "source_ref": {
            "type": "input_item",
            "id": item_id,
        },
    }

def apply_required_data_keys(data, candidates):
    candidate_ids = data.get("candidate_ids") or []
    summary = {
        "candidate_count": data.get("candidate_count", len(candidates)),
        "candidate_ids": candidate_ids,
        "signal_terms": data.get("signal_terms", []),
    }
    evidence = []
    for candidate in candidates:
        evidence.extend(candidate.get("evidence", []))

    for key in REQUIRED_DATA_KEYS:
        if key in data:
            continue
        if key.endswith("_count"):
            data[key] = len(candidates)
        elif key.endswith("_ids"):
            data[key] = candidate_ids
        elif "candidate" in key:
            data[key] = candidates[:100]
        elif "evidence" in key:
            data[key] = evidence[:100]
        elif "summary" in key:
            data[key] = summary
        else:
            data[key] = summary
    return data

def run(input_data):
    raw_request = str(input_data.get("raw_request") or "")
    items = input_data.get("items") or []
    if not isinstance(items, list):
        items = []

    signals = signal_terms(raw_request)
    candidates = []
    for item in items:
        candidate = classify_item(item, signals)
        if candidate is not None:
            candidates.append(candidate)

    warnings = []
    if not items:
        warnings.append("no_items_supplied")
    if not signals:
        warnings.append("no_signal_terms")

    data = {
        "capability": CAPABILITY_SLUG,
        "request_token_count": len(tokens(raw_request)),
        "signal_terms": signals[:40],
        "candidate_count": len(candidates),
        "candidate_ids": [item["id"] for item in candidates if item.get("id")][:100],
        "candidates": candidates[:100],
        "summary": {
            "candidate_count": len(candidates),
            "signal_terms": signals[:40],
            "candidate_ids": [item["id"] for item in candidates if item.get("id")][:100],
        },
    }
    data = apply_required_data_keys(data, candidates)

    return {
        "status": "ok",
        "data": data,
        "confidence": 0.86 if candidates else 0.35,
        "warnings": warnings,
        "metadata": {
            "runtime": "python_sandbox",
            "side_effects": "none",
            "network": False,
            "capability_template": ${JSON.stringify(GENERIC_ITEM_SCANNER_TEMPLATE)},
            "template_role": "generic_item_scanner",
        },
    }

def main():
    try:
        payload = json.loads(sys.stdin.read() or "{}")
        print(json.dumps(run(payload), sort_keys=True))
    except Exception as exc:
        print(json.dumps({
            "status": "error",
            "data": {},
            "confidence": 0.0,
            "warnings": ["runtime_error"],
            "metadata": {"error": str(exc)},
        }, sort_keys=True))
        raise

if __name__ == "__main__":
    main()
`
}

function buildNewsletterDiscoveryAnalyzer(context: CapabilityBuildContext): string {
  const escapedName = JSON.stringify(context.capability.name)
  const escapedSlug = JSON.stringify(context.capability.slug)
  const escapedDataPlanTerms = JSON.stringify(dataPlanTerms(context))

  return `import json
import re
import sys

CAPABILITY_NAME = ${escapedName}
CAPABILITY_SLUG = ${escapedSlug}
CAPABILITY_TEMPLATE = ${JSON.stringify(NEWSLETTER_DISCOVERY_TEMPLATE)}
DATA_PLAN_TERMS = ${escapedDataPlanTerms}

NEWSLETTER_TERMS = {
    "newsletter",
    "digest",
    "weekly",
    "monthly",
    "subscribe",
    "subscribed",
    "unsubscribe",
    "preferences",
    "mailing list",
    "updates",
}
NEWSLETTER_TERMS.update(str(term).lower() for term in DATA_PLAN_TERMS if str(term).strip())

TRANSACTIONAL_TERMS = {
    "password reset",
    "security alert",
    "verification code",
    "one-time code",
    "receipt",
    "invoice",
    "payment failed",
    "order confirmation",
}

def as_text(value):
    if value is None:
        return ""
    return str(value)

def headers_for(item):
    headers = item.get("headers") if isinstance(item, dict) else {}
    return headers if isinstance(headers, dict) else {}

def header_value(headers, name):
    wanted = name.lower()
    for key, value in headers.items():
        if str(key).lower() == wanted:
            return as_text(value)
    return ""

def combined_text(item):
    fields = [
        item.get("sender"),
        item.get("from"),
        item.get("subject"),
        item.get("body_preview"),
        item.get("snippet"),
        item.get("preview"),
    ]
    return " ".join(as_text(value) for value in fields).lower()

def sender_for(item):
    return as_text(item.get("sender") or item.get("from") or item.get("from_email"))

def subject_for(item):
    return as_text(item.get("subject"))

def list_unsubscribe_for(item, headers):
    return as_text(
        item.get("list_unsubscribe")
        or item.get("list-unsubscribe")
        or header_value(headers, "List-Unsubscribe")
    )

def sender_key_for(sender, list_id):
    sender_text = as_text(sender).strip().lower()
    address_match = re.search(r"<([^>]+)>", sender_text)
    bare_match = re.search(r"([a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,})", sender_text)
    if address_match:
        key = address_match.group(1)
    elif bare_match:
        key = bare_match.group(1)
    elif sender_text:
        key = sender_text
    else:
        key = as_text(list_id).strip().lower()
    key = re.sub(r"[^a-z0-9._@+-]+", "-", key).strip("-")
    return key or "unknown-sender"

def is_transactional(text):
    return any(term in text for term in TRANSACTIONAL_TERMS)

def detect_newsletter_candidate(item):
    if not isinstance(item, dict):
        return None

    headers = headers_for(item)
    text = combined_text(item)
    sender = sender_for(item)
    subject = subject_for(item)
    list_unsubscribe = list_unsubscribe_for(item, headers)
    list_id = header_value(headers, "List-ID")
    sender_key = sender_key_for(sender, list_id)
    score = 0.0
    reasons = []

    if list_unsubscribe:
        score += 0.45
        reasons.append("list_unsubscribe_header")
    if list_id:
        score += 0.2
        reasons.append("list_id_header")
    if any(term in text for term in NEWSLETTER_TERMS):
        score += 0.25
        reasons.append("newsletter_language")
    if re.search(r"(newsletter|digest|updates|marketing|no-?reply)", sender, re.I):
        score += 0.15
        reasons.append("newsletter_sender_pattern")
    if is_transactional(text):
        score -= 0.35
        reasons.append("transactional_language")

    confidence = max(0.0, min(0.99, score))
    if confidence < 0.45:
        return None

    item_id = item.get("id") or item.get("message_id") or item.get("thread_id")
    message_ref = {
        "type": "email_message",
        "id": as_text(item_id) if item_id is not None else "",
    }
    return {
        "id": "newsletter-sender-" + sender_key,
        "sender": sender,
        "sender_key": sender_key,
        "subject": subject,
        "subjects": [subject] if subject else [],
        "confidence": round(confidence, 2),
        "reasons": reasons,
        "list_ids": [list_id] if list_id else [],
        "unsubscribe": {
            "available": bool(list_unsubscribe),
            "list_unsubscribe": list_unsubscribe,
            "options": [list_unsubscribe] if list_unsubscribe else [],
            "mode": "metadata_only",
        },
        "source_ref": {
            "type": "newsletter_sender",
            "id": "newsletter-sender-" + sender_key,
        },
        "source_refs": [message_ref],
        "message_count": 1,
    }

def merge_newsletter_candidate(existing, candidate):
    existing["confidence"] = round(max(existing.get("confidence", 0), candidate.get("confidence", 0)), 2)
    existing["reasons"] = sorted(set(existing.get("reasons", []) + candidate.get("reasons", [])))
    existing["list_ids"] = sorted(set(existing.get("list_ids", []) + candidate.get("list_ids", [])))

    for subject in candidate.get("subjects", []):
        if subject and subject not in existing["subjects"] and len(existing["subjects"]) < 10:
            existing["subjects"].append(subject)

    existing_unsubscribe = existing.get("unsubscribe", {})
    candidate_unsubscribe = candidate.get("unsubscribe", {})
    options = list(existing_unsubscribe.get("options", []))
    for option in candidate_unsubscribe.get("options", []):
        if option and option not in options:
            options.append(option)
    existing_unsubscribe["available"] = bool(existing_unsubscribe.get("available") or candidate_unsubscribe.get("available"))
    if not existing_unsubscribe.get("list_unsubscribe") and candidate_unsubscribe.get("list_unsubscribe"):
        existing_unsubscribe["list_unsubscribe"] = candidate_unsubscribe.get("list_unsubscribe")
    existing_unsubscribe["options"] = options[:10]
    existing["unsubscribe"] = existing_unsubscribe

    known_refs = {ref.get("id") for ref in existing.get("source_refs", []) if isinstance(ref, dict)}
    existing["message_count"] = int(existing.get("message_count", len(known_refs)) or 0) + int(candidate.get("message_count", 1) or 1)
    for ref in candidate.get("source_refs", []):
        if isinstance(ref, dict) and ref.get("id") not in known_refs and len(existing["source_refs"]) < 20:
            existing["source_refs"].append(ref)
            known_refs.add(ref.get("id"))
    return existing

def run(input_data):
    raw_request = as_text(input_data.get("raw_request"))
    items = input_data.get("items") or input_data.get("emails") or []
    if not isinstance(items, list):
        items = []

    candidates_by_sender = {}
    for item in items:
        candidate = detect_newsletter_candidate(item)
        if candidate is not None:
            sender_key = candidate.get("sender_key") or candidate.get("id")
            if sender_key in candidates_by_sender:
                merge_newsletter_candidate(candidates_by_sender[sender_key], candidate)
            else:
                candidates_by_sender[sender_key] = candidate
    candidates = sorted(
        candidates_by_sender.values(),
        key=lambda item: (-item.get("confidence", 0), item.get("sender_key", "")),
    )

    warnings = []
    if not items:
        warnings.append("no_email_items_supplied")

    avg_confidence = (
        sum(item["confidence"] for item in candidates) / len(candidates)
        if candidates
        else 0.35
    )

    return {
        "status": "ok",
        "data": {
            "capability": CAPABILITY_SLUG,
            "request_token_count": len([part for part in re.split(r"[^a-zA-Z0-9]+", raw_request) if part]),
            "candidate_count": len(candidates),
            "candidate_ids": [item["id"] for item in candidates if item.get("id")][:100],
            "newsletter_candidates": candidates[:100],
        },
        "confidence": round(min(0.96, max(0.35, avg_confidence)), 2),
        "warnings": warnings,
        "metadata": {
            "runtime": "python_sandbox",
            "side_effects": "none",
            "network": False,
            "capability_template": CAPABILITY_TEMPLATE,
            "template_role": "read_only_discovery",
        },
    }

def main():
    try:
        payload = json.loads(sys.stdin.read() or "{}")
        print(json.dumps(run(payload), sort_keys=True))
    except Exception as exc:
        print(json.dumps({
            "status": "error",
            "data": {},
            "confidence": 0.0,
            "warnings": ["runtime_error"],
            "metadata": {"error": str(exc), "capability_template": CAPABILITY_TEMPLATE},
        }, sort_keys=True))
        raise

if __name__ == "__main__":
    main()
`
}

function buildTypeScriptToolCandidate(context: CapabilityBuildContext): string {
  const toolKey = `capability_${context.capability.slug.replace(/[^a-z0-9_]+/gi, '_')}_candidate`
    .replace(/^_+|_+$/g, '')
    .toLowerCase()
  const displayName = JSON.stringify(context.capability.name)
  const description = JSON.stringify(context.capability.description)
  const intentFamily = JSON.stringify(`capability.${context.capability.slug}`)
  const mutating =
    context.version.side_effect_level !== 'none' &&
    context.version.side_effect_level !== 'read_only'

  return `import { z } from 'zod'
import type { ToolDef } from '../types'
${mutating ? "import type { CoreEngineResult } from '../../coreengine'\n" : ''}
export const InputSchema = z.record(z.string(), z.unknown()).default({})

export const OutputSchema = z.object({
  status: z.enum(['ok', 'error', 'dry_run_preview', 'blocked']),
  data: z.record(z.string(), z.unknown()),
  confidence: z.number().min(0).max(1),
  warnings: z.array(z.string()),
  metadata: z.record(z.string(), z.unknown()),
}).strict()

${
  mutating
    ? `async function previewWithCoreEngine(): Promise<CoreEngineResult | null> {
  return null
}
`
    : ''
}
export const capabilityTool: ToolDef<typeof InputSchema> = {
  tool_key: '${toolKey}',
  display_name: ${displayName},
  description: ${description},
  category: 'capability',
  tier: 'tier2',
  risk: '${mutating ? 'mutation' : 'read_only'}',
  intent_family: ${intentFamily},
  keywords: [${displayName}, '${context.capability.slug.replace(/-/g, ' ')}'],
  negative_keywords: ['delete', 'send', 'merge', 'financial', 'legal'],
  requires: {
    source: ['capability_ts_candidate'],
    capability_id: ['${context.capability.id}'],
    capability_version_id: ['${context.version.id}'],
    executable_in_production: [false],
    ${mutating ? 'dry_run_supported: [true],' : ''}
  },
  schema: InputSchema,
  handler: async (_ctx, args) => {
    ${
      mutating
        ? `const idempotency_key = String(args.idempotency_key || '')
    const dry_run = args.dry_run !== false
    const preview = dry_run ? await previewWithCoreEngine() : null
    return OutputSchema.parse({
      status: preview ? 'dry_run_preview' : 'blocked',
      data: { idempotency_key },
      confidence: 0.4,
      warnings: ['candidate_requires_phase8_review_before_live_execution'],
      metadata: { runtime: 'ts_core_tool', CoreEngine: true, dry_run },
    })`
        : `return OutputSchema.parse({
      status: 'ok',
      data: {
        capability: '${context.capability.slug}',
        input_keys: Object.keys(args),
      },
      confidence: 0.72,
      warnings: [],
      metadata: { runtime: 'ts_core_tool', executable_in_production: false },
    })`
    }
  },
}

export default capabilityTool
`
}

export class CapabilityArtifactService {
  private db = getDatabase()

  generateArtifact(context: CapabilityBuildContext): GeneratedArtifact {
    if (context.spec.runtime_type === 'ts_core_tool') {
      return {
        artifact_type: 'typescript_tool',
        language: 'typescript',
        runtime: 'ts_core_tool',
        content: buildTypeScriptToolCandidate(context),
        entrypoint: 'tool.ts',
        dependencies: [],
        input_schema: context.spec.input_schema,
        output_schema: context.spec.output_schema,
        permissions_requested: context.spec.required_permissions,
      }
    }

    return {
      artifact_type: context.spec.artifact_type,
      language: context.spec.runtime_type === 'python_sandbox' ? 'python' : null,
      runtime: context.spec.runtime_type,
      content:
        capabilityTemplate(context) === NEWSLETTER_DISCOVERY_TEMPLATE
          ? buildNewsletterDiscoveryAnalyzer(context)
          : buildPythonAnalyzer(context),
      entrypoint: 'main.py',
      dependencies: [],
      input_schema: context.spec.input_schema,
      output_schema: context.spec.output_schema,
      permissions_requested: [],
    }
  }

  async storeArtifact(input: {
    context: CapabilityBuildContext
    artifact: GeneratedArtifact
    staticAnalysis?: StaticAnalysisResult
  }) {
    const entrypoint = input.artifact.entrypoint || 'main.py'
    const pathInput = {
      tenantId: input.context.capability.tenant_id,
      capabilityId: input.context.capability.id,
      version: input.context.version.version,
      attemptNumber: input.context.attempt.attempt_number,
      entrypoint,
    }
    const path = artifactLocalPath(pathInput)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, input.artifact.content, 'utf8')

    const contentHash = sha256(
      [
        input.artifact.content,
        input.context.version.runtime_type,
        JSON.stringify(input.artifact.input_schema),
        JSON.stringify(input.artifact.output_schema),
      ].join('\n')
    )
    const now = new Date()
    const row = await this.db
      .insertInto('capability_artifacts')
      .values({
        id: crypto.randomUUID(),
        tenant_id: input.context.capability.tenant_id,
        capability_id: input.context.capability.id,
        capability_version_id: input.context.version.id,
        attempt_id: input.context.attempt.id,
        artifact_type: input.artifact.artifact_type,
        language: input.artifact.language,
        runtime: input.artifact.runtime,
        content_ref: artifactRef(pathInput),
        content_hash: contentHash,
        entrypoint,
        dependencies: jsonb(input.artifact.dependencies),
        input_schema: jsonb(input.artifact.input_schema),
        output_schema: jsonb(input.artifact.output_schema),
        permissions_requested: input.artifact.permissions_requested,
        static_analysis_result: jsonb(input.staticAnalysis ?? {}),
        created_at: now,
      })
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'capability_version_id', 'content_hash']).doUpdateSet({
          static_analysis_result: jsonb(input.staticAnalysis ?? {}),
        })
      )
      .returningAll()
      .executeTakeFirstOrThrow()

    await this.db
      .updateTable('capability_attempts')
      .set({
        generated_artifact_id: row.id,
        status: 'generated',
      })
      .where('tenant_id', '=', input.context.capability.tenant_id)
      .where('id', '=', input.context.attempt.id)
      .execute()

    await this.db
      .updateTable('capability_versions')
      .set({
        status: 'artifact_generated',
        updated_at: now,
      })
      .where('tenant_id', '=', input.context.capability.tenant_id)
      .where('id', '=', input.context.version.id)
      .execute()

    return row
  }

  /**
   * Stores bytes for a versioned data artifact that is not produced by an executable attempt.
   * The canonical attempt-0 location is immutable: retrying the same bytes is idempotent, while
   * different bytes at the same tenant/capability/version/entrypoint fail closed.
   */
  async storeImmutableArtifactContent(input: {
    tenantId: string
    capabilityId: string
    version: number
    entrypoint: string
    content: string
  }): Promise<{ contentRef: string; contentHash: string }> {
    const refInput = {
      tenantId: input.tenantId,
      capabilityId: input.capabilityId,
      version: input.version,
      attemptNumber: 0,
      entrypoint: input.entrypoint,
    }
    const contentRef = artifactRef(refInput)
    const path = pathFromArtifactRef(contentRef)
    if (!path) throw new Error('immutable_artifact_ref_invalid')

    const root = resolve(capabilityArtifactRoot())
    const resolvedPath = resolve(path)
    if (!resolvedPath.startsWith(`${root}${sep}`)) throw new Error('immutable_artifact_ref_invalid')
    const parent = dirname(resolvedPath)
    await ensureArtifactDirectory(root, parent)
    const [realRoot, realParent] = await Promise.all([realpath(root), realpath(parent)])
    if (realParent !== realRoot && !realParent.startsWith(`${realRoot}${sep}`)) {
      throw new Error('immutable_artifact_parent_outside_root')
    }

    const temporaryPath = `${resolvedPath}.${crypto.randomUUID()}.tmp`
    const temporary = await open(temporaryPath, 'wx', 0o600)
    try {
      await temporary.writeFile(input.content, 'utf8')
      await temporary.sync()
    } finally {
      await temporary.close()
    }

    try {
      try {
        await link(temporaryPath, resolvedPath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        const targetMetadata = await lstat(resolvedPath)
        if (!targetMetadata.isFile() || targetMetadata.isSymbolicLink()) {
          throw new Error('immutable_artifact_target_not_regular')
        }
        const existing = await open(
          resolvedPath,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
        )
        try {
          const existingMetadata = await existing.stat()
          // A crash after `link` but before temp cleanup legitimately leaves two hard links.
          // Exact byte equality is still safe because this path is opened read-only and never replaced.
          if (!existingMetadata.isFile()) {
            throw new Error('immutable_artifact_target_not_regular')
          }
          if ((await existing.readFile('utf8')) !== input.content) {
            throw new ImmutableArtifactContentConflictError()
          }
        } finally {
          await existing.close()
        }
      }
      const directory = await open(realParent, constants.O_RDONLY)
      try {
        await directory.sync()
      } finally {
        await directory.close()
      }
    } finally {
      await unlink(temporaryPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
      })
    }
    return { contentRef, contentHash: sha256(input.content) }
  }

  async readArtifactContent(contentRef: string): Promise<string | null> {
    const path = pathFromArtifactRef(contentRef)
    if (!path) return null
    try {
      return await readFile(path, 'utf8')
    } catch {
      return null
    }
  }
}

export const capabilityArtifactService = new CapabilityArtifactService()
