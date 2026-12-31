import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdtemp, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setupCredentialPattern } from './setupSession'

export async function writeSetupLaunchForm(origin: string, token: string): Promise<string> {
  if (!setupCredentialPattern.test(token)) throw new Error('Invalid setup launch credential')

  const submit = 'document.forms[0].submit()'
  const scriptHash = createHash('sha256').update(submit).digest('base64')
  const directory = await mkdtemp(join(tmpdir(), 'sara-onboarding-'))
  await chmod(directory, 0o700)
  const file = join(directory, 'welcome.html')
  await writeFile(file, `<!doctype html>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${scriptHash}'; form-action ${origin}; base-uri 'none'">
<title>Open SARA setup</title>
<form action="${origin}/api/onboarding/setup" method="post" enctype="application/x-www-form-urlencoded">
  <input type="hidden" name="token" value="${token}">
</form>
<script>${submit}</script>
`, { mode: 0o600, flag: 'wx' })
  return file
}

export async function openSetupDestination(destination: string): Promise<boolean> {
  const opener = process.platform === 'darwin' ? 'open'
    : process.env.DISPLAY || process.env.WAYLAND_DISPLAY ? 'xdg-open' : undefined
  if (!opener || process.env.SSH_CONNECTION) return false
  return new Promise(resolve => {
    const child = spawn(opener, [destination], { detached: true, stdio: 'ignore' })
    child.once('error', () => resolve(false))
    child.once('spawn', () => {
      child.unref()
      resolve(true)
    })
  })
}

export function setupLaunchFileLocation(file: string, opened: boolean): string {
  if (opened || !process.env.SSH_CONNECTION) return file
  return `Copy ${file} from ${hostname()} over your existing SSH connection, then open it in your browser.`
}
