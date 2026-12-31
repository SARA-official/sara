import { describe, expect, test } from 'vitest'
import { capabilitySandboxService } from './CapabilitySandboxService'

function sandboxRuntimeUnavailable(error: string | null): boolean {
  return (
    /spawn bwrap ENOENT/i.test(error || '') ||
    /bwrap:.*(?:operation not permitted|permission denied|no permissions)/i.test(error || '')
  )
}

describe('CapabilitySandboxService static policy', () => {
  test('rejects Python network and subprocess imports', () => {
    const result = capabilitySandboxService.analyzePython(`
import json
import sys
import requests
import subprocess

payload = json.loads(sys.stdin.read() or "{}")
print(json.dumps(payload))
`)

    expect(result.passed).toBe(false)
    expect(result.issues).toContain('forbidden_import')
  })

  test('accepts Python JSON stdin/stdout contract without unsafe patterns', () => {
    const result = capabilitySandboxService.analyzePython(`
import json
import sys

payload = json.loads(sys.stdin.read() or "{}")
print(json.dumps({"status": "ok", "data": payload, "confidence": 1, "warnings": [], "metadata": {}}))
`)

    expect(result.passed).toBe(true)
  })

  test('persists bounded redacted stdout and stderr logs for Python runs', async ({ skip }) => {
    const result = await capabilitySandboxService.runPython({
      content: `
import json
import sys

payload = json.loads(sys.stdin.read() or "{}")
print(json.dumps({"status": "ok", "data": payload, "confidence": 1, "warnings": [], "metadata": {}}))
print("token=super-secret-token", file=sys.stderr)
`,
      inputJson: { sample: true },
    })

    if (sandboxRuntimeUnavailable(result.error)) skip()

    expect(result.success).toBe(true)
    expect(result.logs_ref).toMatch(/^capability-sandbox-log:\/\//)

    const logs = await capabilitySandboxService.readSandboxLogs(result.logs_ref || '')
    expect(logs?.stdout).toContain('"sample": true')
    expect(logs?.stderr).toContain('token=[REDACTED]')
    expect(logs?.stderr).not.toContain('super-secret-token')
    expect(logs?.stdout_truncated).toBe(false)
    expect(logs?.stderr_truncated).toBe(false)
  })

  test('rejects SQL without tenant scope and limit', () => {
    const result = capabilitySandboxService.validateReadonlySql('select * from contact')

    expect(result.passed).toBe(false)
    expect(result.issues).toContain('sql_missing_tenant_scope')
    expect(result.issues).toContain('sql_missing_limit')
  })

  test('accepts tenant-scoped limited read-only SQL', () => {
    const result = capabilitySandboxService.validateReadonlySql(
      'select id from contact where tenant_id = $1 order by created_at desc limit $2'
    )

    expect(result.passed).toBe(true)
  })
})
