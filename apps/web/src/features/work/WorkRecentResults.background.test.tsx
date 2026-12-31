import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { WorkRecentResults } from './WorkRecentResults'
vi.mock('@/features/artifacts/ArtifactCard',()=>({ArtifactCard:()=>null}))
vi.mock('@/components/ui/use-toast',()=>({useToast:()=>({toast:{error:vi.fn()}})}))
vi.mock('@/lib/api/notifications',()=>({markNotificationRead:vi.fn()}))
vi.mock('@/components/notifications/NotificationProvider',()=>({useNotifications:()=>({refreshNotifications:vi.fn()})}))
vi.mock('@/lib/supabase/auth-context',()=>({useAuth:()=>({user:null,loading:false})}))
vi.mock('@/lib/user-preferences-query',()=>({useUserPreferencesQuery:()=>({isSuccess:false})}))
vi.mock('@/lib/locale-cookie',()=>({readDeviceTimezone:()=> 'Europe/Vienna'}))
vi.mock('next-intl',()=>({useTranslations:()=> (key:string)=>key,useFormatter:()=>({dateTime:()=> '03.11.'})}))
vi.mock('next/link',()=>({default:({href,children,...props}:any)=><a href={href} {...props}>{children}</a>}))
describe('9.8 recent background work origin',()=>{
  it('labels the actor and preserves prepared versus executed without a false sent claim',()=>{
    const sources={scopeReady:true,scopeLoading:false,completedPage:0,completed:{isPending:false,isError:false,isFetching:false,data:{items:[{
      id:'action',source:'background_action',title:'TEST 9.8 task',result:null,kind:'result',who_label:'SARA im Hintergrund',
      closed_at:'2026-11-03T07:43:00Z',href:'/tasks?task=test',notification_ids:[],held:false,partial:false,background_outcome:'prepared',
    }],has_more:false,next_cursor:null}},nextCompleted:vi.fn(),previousCompleted:vi.fn()}
    render(<WorkRecentResults sources={sources as never} testTasksOpen={false} onTestTasksOpenChange={vi.fn()}/>)
    expect(screen.getByText('recent.doneBySara')).toBeInTheDocument()
    expect(screen.getByText('recent.backgroundOutcome.prepared')).toBeInTheDocument()
    expect(screen.queryByText('flow.resultUnavailable')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
  it('replaces withheld rows by one count line linking to Proactive settings, never a tool name',()=>{
    const row=(id:string,extra:object)=>({id,source:'background_action',title:'Arbeit erledigt · Details nicht verfügbar',result:null,kind:'result',who_label:'SARA im Hintergrund',tool:'task_create',
      closed_at:'2026-11-03T07:43:00Z',href:'/settings/sara/proactive',notification_ids:[],held:false,partial:false,background_outcome:'executed',...extra})
    const sources={scopeReady:true,scopeLoading:false,completedPage:0,completed:{isPending:false,isError:false,isFetching:false,data:{items:[row('w1',{source_detail_state:'withheld'}),row('w2',{source_detail_state:'withheld'}),row('n1',{source_detail_state:'none',title:'Planner report'})],has_more:false,next_cursor:null}},nextCompleted:vi.fn(),previousCompleted:vi.fn()}
    render(<WorkRecentResults sources={sources as never} testTasksOpen={false} onTestTasksOpenChange={vi.fn()}/>)
    expect(screen.queryByText('Arbeit erledigt · Details nicht verfügbar')).not.toBeInTheDocument()
    expect(screen.getByRole('link',{name:'recent.withheld'})).toHaveAttribute('href','/settings/sara/proactive')
    expect(screen.queryByText('Planner report')).not.toBeInTheDocument()
    expect(screen.getByText('recent.noObject')).toBeInTheDocument()
    expect(screen.queryByText(/task_create/)).not.toBeInTheDocument()
  })
  it('groups none rows that are not reports into one line and keeps planner reports as ordinary rows without a link',()=>{
    const row=(id:string,extra:object)=>({id,source:'background_action',title:'x',result:null,kind:'result',who_label:'SARA im Hintergrund',
      closed_at:'2026-11-03T07:43:00Z',href:null,notification_ids:[],held:false,partial:false,background_outcome:'executed',...extra})
    const sources={scopeReady:true,scopeLoading:false,completedPage:0,completed:{isPending:false,isError:false,isFetching:false,data:{items:[
      row('r1',{kind:'planner_report',source_detail_state:'none',title:'Fehler an die Entwicklung gemeldet: Mailabruf'}),
      row('n1',{source_detail_state:'none',title:'No object A'}),row('n2',{source_detail_state:'none',title:'No object B'}),
      row('w1',{source_detail_state:'withheld',title:'Withheld A',href:'/settings/sara/proactive'}),
      row('k1',{source_detail_state:'readable',title:'Readable A',href:'/tasks?task=a'})],has_more:false,next_cursor:null}},nextCompleted:vi.fn(),previousCompleted:vi.fn()}
    render(<WorkRecentResults sources={sources as never} testTasksOpen={false} onTestTasksOpenChange={vi.fn()}/>)
    expect(screen.getByText('Fehler an die Entwicklung gemeldet: Mailabruf')).toBeInTheDocument()
    expect(screen.queryByRole('link',{name:'Fehler an die Entwicklung gemeldet: Mailabruf'})).not.toBeInTheDocument()
    expect(screen.getByRole('link',{name:'Readable A'})).toHaveAttribute('href','/tasks?task=a')
    expect(screen.queryByText(/No object/)).not.toBeInTheDocument()
    expect(screen.queryByText('Withheld A')).not.toBeInTheDocument()
    expect(screen.getByText('recent.noObject')).toBeInTheDocument()
    expect(screen.getByRole('link',{name:'recent.withheld'})).toHaveAttribute('href','/settings/sara/proactive')
  })
  it('shows no object line when only planner reports are none rows',()=>{
    const sources={scopeReady:true,scopeLoading:false,completedPage:0,completed:{isPending:false,isError:false,isFetching:false,data:{items:[{id:'r',source:'background_action',kind:'planner_report',source_detail_state:'none',title:'Report',result:null,who_label:'SARA im Hintergrund',closed_at:'2026-11-03T07:43:00Z',href:null,notification_ids:[],held:false,partial:false,background_outcome:'executed'}],has_more:false,next_cursor:null}},nextCompleted:vi.fn(),previousCompleted:vi.fn()}
    render(<WorkRecentResults sources={sources as never} testTasksOpen={false} onTestTasksOpenChange={vi.fn()}/>)
    expect(screen.getByText('Report')).toBeInTheDocument()
    expect(screen.queryByText('recent.noObject')).not.toBeInTheDocument()
    expect(screen.queryByRole('link',{name:'recent.withheld'})).not.toBeInTheDocument()
  })
  it('shows no inline loading, error or retry text; a failed read renders nothing in the list',()=>{
    const sources={scopeReady:true,scopeLoading:false,completedPage:0,completed:{isPending:false,isError:true,isFetching:false,data:undefined,refetch:vi.fn()},nextCompleted:vi.fn(),previousCompleted:vi.fn()}
    const {container}=render(<WorkRecentResults sources={sources as never} testTasksOpen={false} onTestTasksOpenChange={vi.fn()}/>)
    expect(container).toBeEmptyDOMElement()
    expect(screen.queryByText('reads.failed')).not.toBeInTheDocument()
    expect(screen.queryByText('tasks.retry')).not.toBeInTheDocument()
  })
})
