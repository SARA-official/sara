import { randomUUID } from 'node:crypto'
import { lstat, open, readFile, rename, rm } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { guestFileName } from '@sara/contracts'

import { getDatabase } from '../../config/database'
import { isWellFormedServiceToken, sha256OfServiceToken } from '../../plugins/internal-service/service-token'
import { resolveDoorTenant } from '../work/doorTenant'
import { EXTERNAL_EMPLOYEES } from '../work/externalEmployees'

/**
 * Where the harnesses run on the same machine as SARA, SARA puts the key of an employee into the
 * file `sara-auftrag` reads, so nobody has to copy it. Configuration alone says where:
 *   SARA_GUEST_KEY_DIR   an existing folder of the user Core runs as, closed to everybody else
 *   SARA_GUEST_KEY_URL   the addresses of SARA on this machine, written into the file with the key
 * Without them, without the folder, in another tenant than the one of this server, or for somebody
 * who owns no order project there, the key is shown once, as everywhere else. Nothing here ever logs a key, a path or the content of a file.
 */

/** Name of the file and of `SARA_GUEST`. The employees SARA knows keep theirs when somebody renames them. */
export function guestFileOf(agent: { agent_key: string; name: string }): string {
  return guestFileName(EXTERNAL_EMPLOYEES.find((known) => known.key === agent.agent_key)?.name ?? agent.name)
}

function warn(event: string, error?: unknown): void {
  console.warn('[guestKeyFile]', { event, code: (error as { code?: string } | undefined)?.code })
}

export class GuestKeyFolder {
  private constructor(private readonly folder: string, private readonly addresses: string) {}

  /** The folder for this tenant, or null. The files belong to the tenant of this server: another one must not name them. */
  static async of(tenantId: string): Promise<GuestKeyFolder | null> {
    const folder = process.env.SARA_GUEST_KEY_DIR?.trim()
    const addresses = process.env.SARA_GUEST_KEY_URL?.trim().split(/\s+/u) ?? []
    if (!folder || !isAbsolute(folder) || !addresses.length) return null
    if (!addresses.every((address) => /^(?:https:\/\/|http:\/\/(?:127\.0\.0\.1|localhost)[:/])[^\s"'\\]+$/u.test(address))) {
      warn('address_not_usable')
      return null
    }
    try {
      const found = await lstat(folder)
      if (!found.isDirectory() || found.uid !== process.getuid?.() || (found.mode & 0o077) !== 0) {
        warn('folder_not_private')
        return null
      }
    } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT') warn('folder_not_readable', error)
      return null
    }
    return (await resolveDoorTenant())?.tenantId === tenantId ? new GuestKeyFolder(folder, addresses.join(' ')) : null
  }

  /**
   * The folder to put a key into. The harnesses do what the orders say, so whose key they find here
   * is up to the owner of the orders; another administrator gets his key shown.
   */
  static async forOwner(tenantId: string, userId: string): Promise<GuestKeyFolder | null> {
    const folder = await GuestKeyFolder.of(tenantId)
    const owns = folder && await getDatabase().selectFrom('initiative')
      .innerJoin('user_profiles as profile', (join) => join
        .onRef('profile.id', '=', 'initiative.owner_user_profile_id').onRef('profile.tenant_id', '=', 'initiative.tenant_id'))
      .select('initiative.id').where('initiative.tenant_id', '=', tenantId).where('initiative.order_rules', '=', true)
      .where('profile.user_id', '=', userId).limit(1).executeTakeFirst()
    return owns ? folder : null
  }

  /** Only for the employees SARA knows by their key, so a made-up employee called "Claude" cannot replace his file. */
  private path(agent: { agent_key: string; name: string }): string | null {
    return EXTERNAL_EMPLOYEES.some((known) => known.key === agent.agent_key) ? join(this.folder, `${guestFileOf(agent)}.env`) : null
  }

  /** Does the file hold exactly the key with this hash? */
  async holds(agent: { agent_key: string; name: string }, sha256: string | null): Promise<boolean> {
    const path = this.path(agent)
    if (!path || !sha256) return false
    try {
      const key = /^SARA_GUEST_KEY="([A-Za-z0-9_-]+)"$/mu.exec(await readFile(path, 'utf8'))?.[1]
      return key !== undefined && isWellFormedServiceToken(key) && sha256OfServiceToken(key).toString('hex') === sha256
    } catch {
      return false
    }
  }

  /** Writes or replaces the file in one step, readable by its owner only. false: it has to be shown instead. */
  async place(agent: { agent_key: string; name: string }, key: string): Promise<boolean> {
    const path = this.path(agent)
    if (!path) return false
    const fresh = `${path}.${randomUUID()}`
    try {
      const file = await open(fresh, 'wx', 0o600)
      try {
        await file.writeFile(`SARA_BASE_URL="${this.addresses}"\nSARA_GUEST_KEY="${key}"\n`)
        await file.sync()
      } finally {
        await file.close()
      }
      await rename(fresh, path)
      return true
    } catch (error) {
      warn('not_written', error)
      await rm(fresh, { force: true }).catch(() => undefined)
      return false
    }
  }

  /** The key counts no longer; a file that stays behind opens nothing. */
  async remove(agent: { agent_key: string; name: string }): Promise<void> {
    const path = this.path(agent)
    if (path) await rm(path, { force: true }).catch((error: unknown) => warn('not_removed', error))
  }
}
