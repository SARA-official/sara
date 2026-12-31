import { describe, it, expect, vi } from 'vitest'
import { PreparedWorkspaceService } from '../../services/PreparedWorkspaceService'

describe('PreparedWorkspaceService tenant isolation', () => {
  it('scopes queries by tenant_id and user_id', async () => {
    const builder: any = {
      selectAll: vi.fn(() => builder),
      where: vi.fn(() => builder),
      orderBy: vi.fn(() => builder),
      limit: vi.fn(() => builder),
      execute: vi.fn(async () => []),
    }

    const db: any = {
      selectFrom: vi.fn(() => builder),
    }

    const service = new PreparedWorkspaceService(db)
    await service.getLatestPreparedEmails({
      tenant_id: 'tenant-abc',
      user_id: 'user-xyz',
      limit: 10,
    })

    expect(builder.where).toHaveBeenCalledWith('tenant_id', '=', 'tenant-abc')
    expect(builder.where).toHaveBeenCalledWith('user_id', '=', 'user-xyz')
  })
})
