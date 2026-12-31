import {describe,it,expect,vi} from 'vitest'
import {createRecordingKysely} from '../tests/recording-kysely'
vi.mock('../config/database',()=>({getDatabase:()=>({})}))
import {NotificationService} from './NotificationService'
const tenant='00000000-0000-4000-8000-000000000001',user='10000000-0000-4000-8000-000000000001',id='20000000-0000-4000-8000-000000000001'
describe('Brief uses the notification writer',()=>{
  it('does not mutate a missing or foreign recipient notice',async()=>{
    const f=createRecordingKysely(()=>[])
    await expect(new NotificationService(f.db).dismiss(tenant,user,id,{action:'done'})).rejects.toMatchObject({statusCode:404})
    expect(f.queries.some(query=>/update.*user_notification/is.test(query.sql))).toBe(false)
    expect(f.queries[0].parameters).toEqual(expect.arrayContaining([tenant,user,id]))
    await f.db.destroy()
  })
  it('refuses past defers and deferring a terminal notice',async()=>{
    const f=createRecordingKysely(()=>[{id,dismissed_at:new Date(),resolved_at:null}])
    const service=new NotificationService(f.db)
    await expect(service.dismiss(tenant,user,id,{action:'defer',defer_until:'2020-01-01T00:00:00Z'})).rejects.toMatchObject({statusCode:400})
    expect(f.queries).toHaveLength(0)
    await expect(service.dismiss(tenant,user,id,{action:'defer',defer_until:'2099-01-01T00:00:00Z'})).rejects.toMatchObject({statusCode:409})
    expect(f.queries.some(query=>/update.*user_notification/is.test(query.sql))).toBe(false)
    await f.db.destroy()
  })
})
