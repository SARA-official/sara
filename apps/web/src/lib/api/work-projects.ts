import { z } from 'zod'
import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

export const WorkProjectStatusSchema = z.enum(['active', 'paused', 'completed', 'cancelled'])
export type WorkProjectStatus = z.infer<typeof WorkProjectStatusSchema>

export const WorkProjectPageSchema = z.strictObject({
  items: z.array(
    z.strictObject({
      id: z.string().uuid(),
      name: z.string(),
      company: z.strictObject({ id: z.string().uuid(), label: z.string() }).nullable(),
      status: WorkProjectStatusSchema,
      created_at: z.string().datetime(),
      updated_at: z.string().datetime(),
    })
  ),
  page_info: z.strictObject({
    page: z.number().int().positive(),
    page_size: z.number().int().min(1).max(100),
    total: z.number().int().nonnegative(),
    has_next_page: z.boolean(),
  }),
})

export type WorkProject = z.infer<typeof WorkProjectPageSchema>['items'][number]
export type WorkProjectPage = z.infer<typeof WorkProjectPageSchema>

export class WorkProjectReadError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message)
    this.name = 'WorkProjectReadError'
  }
}

export async function getWorkProjectsPage(input: {
  page: number
  page_size: number
  status?: WorkProjectStatus
}): Promise<WorkProjectPage> {
  const params = new URLSearchParams({
    page: String(input.page),
    page_size: String(input.page_size),
    ...(input.status ? { status: input.status } : {}),
  })
  const response = await fetch(`${getApiBaseUrl()}/api/work/projects?${params}`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })
  if (!response.ok) {
    throw new WorkProjectReadError(
      `Work Projects could not be loaded (${response.status}).`,
      response.status
    )
  }
  return WorkProjectPageSchema.parse(await response.json())
}
