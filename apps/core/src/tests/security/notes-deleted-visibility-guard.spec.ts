import { readFile } from 'fs/promises'
import path from 'path'
import { describe, expect, it } from 'vitest'
import { repositoryPath } from '../repositoryPath'

const repoRoot = repositoryPath()
const noteServiceFile = path.join(repoRoot, 'apps/core/src/services/NoteService.ts')

/**
 * Regression guard for the "deleted notes stay readable" defect class.
 *
 * `getById` used to return soft-deleted notes: it filtered neither `status` nor `deleted_at`,
 * while the very same function filtered `deleted_at` on the joined `note_folder` row. The route
 * `GET /api/notes/:id` and the `ai-action` existence check inherited the leak, and every mutating
 * method returns through the same read, so a naive filter would have turned "delete" into a 404.
 * The fix split the read: `getById` (route-facing) excludes deleted notes, `getByIdInternal`
 * (post-mutation returns) may include them.
 *
 * These assertions are source-contract guards in the style of `route-auth-guard.spec.ts`: they
 * pin the shape of the split so the leak cannot silently return.
 */
describe('notes deleted-visibility contract', () => {
  it('getById is route-facing and excludes deleted notes', async () => {
    const source = await readFile(noteServiceFile, 'utf8')

    expect(source).toContain(
      'async getById(tenantId: string, noteId: string): Promise<any> {\n' +
        '    return this.getByIdInternal(tenantId, noteId, false)\n' +
        '  }'
    )
  })

  it('getByIdInternal applies both deleted filters unless explicitly told otherwise', async () => {
    const source = await readFile(noteServiceFile, 'utf8')
    const start = source.indexOf('async getByIdInternal(')
    expect(start).toBeGreaterThan(-1)
    const body = source.slice(start, source.indexOf('\n  async ', start))

    expect(body).toContain('includeDeleted = false')
    expect(body).toContain('if (!includeDeleted)')
    expect(body).toContain(".where('status', '!=', 'deleted')")
    expect(body).toContain(".where('deleted_at', 'is', null)")
  })

  it('no internal read bypasses the split by calling getById directly', async () => {
    const source = await readFile(noteServiceFile, 'utf8')
    // Every in-service read must go through getByIdInternal; the public getById is only for
    // routes. A bare this.getById( here means a mutation return or internal read would start
    // 404ing (or, if someone reverts the split, leaking deleted notes again).
    expect(source.match(/this\.getById\(/g)).toBeNull()
  })

  it('getContent refuses deleted notes', async () => {
    const source = await readFile(noteServiceFile, 'utf8')
    const start = source.indexOf('async getContent(')
    expect(start).toBeGreaterThan(-1)
    const body = source.slice(start, source.indexOf('\n  async ', start))

    expect(body).toContain(".where('status', '!=', 'deleted')")
    expect(body).toContain(".where('deleted_at', 'is', null)")
  })

  it('restoreVersion never restores empty content when the text index is missing', async () => {
    const source = await readFile(noteServiceFile, 'utf8')
    const start = source.indexOf('async restoreVersion(')
    expect(start).toBeGreaterThan(-1)
    const body = source.slice(start, source.indexOf('\n  async ', start))

    // The old defect: `const content = targetVersion.text_plain || ''` silently wiped
    // preview_text/word_count when no asset_text row existed for the target version.
    expect(body).not.toContain("text_plain || ''")
    expect(body).toContain('this.downloadMarkdown(')
    expect(body).toContain("'Version content is unavailable in both the text index and storage'")
  })
})
