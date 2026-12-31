import React from 'react'
import {describe,it,expect,vi} from 'vitest'
import {render,screen} from '@testing-library/react'
import type {TodayBriefWork} from '../contract/brief'
vi.mock('next-intl',()=>({useLocale:()=> 'de',useTranslations:()=> (key:string)=>key}))
vi.mock('@/design-system',()=>({
  Button:({children,...props}:any)=><button onClick={props.onClick}>{children}</button>,
  Card:({children}:any)=><div>{children}</div>,
  SaraIcon:({name,label}:any)=><svg data-icon={name} aria-label={label}/>,
  SectionHeading:({title,aside}:any)=><header>{title}{aside}</header>,
}))
vi.mock('./StandInfo',()=>({StandInfo:({children}:any)=><aside>{children}</aside>}))
import {WorkSection} from './WorkSection'
const row=(id:string,status:TodayBriefWork['status'],since=false):TodayBriefWork=>({id,line:id,since:'',status,is_since_last_visit:since})
describe('K2 work presentation',()=>{
  it('shows running and proven since-visit rows, even with stale cached buckets',()=>{
    render(<WorkSection id="work" rows={[row('running','running'),row('earlier','failed'),{...row('fresh','failed',true),bucket:'earlier'}]}/>)
    expect(screen.getByText('running')).toBeTruthy()
    expect(screen.getByText('fresh')).toBeTruthy()
    expect(screen.queryByText('earlier')).toBeNull()
  })
  it('uses an accessible failure icon and danger class, never a success icon for failure',()=>{
    const {container}=render(<WorkSection id="work" rows={[row('failure','failed',true)]}/>)
    const status=container.querySelector('[data-work-status="failed"]')!
    expect(status.className).toContain('failed')
    expect(status.querySelector('[data-icon="status.failed"]')).toBeTruthy()
    expect(status.querySelector('[data-icon="status.success"]')).toBeNull()
    expect(screen.getByLabelText('work.failed')).toBeTruthy()
  })
  it('does not manufacture a success state for paused or waiting work',()=>{
    const {container}=render(<WorkSection id="work" rows={[row('paused','paused',true),row('waiting','needs_input',true)]}/>)
    expect(container.querySelector('[data-icon="status.paused"]')).toBeTruthy()
    expect(container.querySelector('[data-icon="status.warning"]')).toBeTruthy()
    expect(container.querySelector('[data-icon="status.success"]')).toBeNull()
  })
  it('renders no empty work heading for old terminal rows',()=>{
    const {container}=render(<WorkSection id="work" rows={[row('old','completed')]}/>)
    expect(container.innerHTML).toBe('')
  })
})
