// Who may change notes: a member whose role in the workspace writes. `viewer` only reads.
import type { FastifyReply, FastifyRequest } from 'fastify'

const WRITING_ROLES = ['admin', 'user']
export const writesNotes = (role: string | null | undefined) => WRITING_ROLES.includes(role ?? '')
export const NOTE_WRITE_FORBIDDEN = 'Your role in this workspace can only read notes. Changing them needs the user or admin role.'

/** `preHandler` after `requireAuth` on every route that changes a note, a folder or a link, or writes text for one. */
export async function requireNoteWriter(request: FastifyRequest, reply: FastifyReply) {
  if (writesNotes(request.tenantRole ?? request.user?.tenant_role)) return
  return reply.code(403).send({ error: NOTE_WRITE_FORBIDDEN, code: 'FORBIDDEN' })
}
