import React from 'react'
import {describe,it,expect,vi} from 'vitest'
import {fireEvent,render,screen} from '@testing-library/react'
import type {TodayBriefPage} from '../contract/brief'
vi.mock('next-intl',()=>({useLocale:()=> 'de',useTranslations:()=> (key:string, values?:Record<string,number>)=>key === 'atHand.recentCount' ? `${values?.shown} / ${values?.total}` : key}))
vi.mock('next/navigation',()=>({useRouter:()=>({push:vi.fn()})}))
vi.mock('@tanstack/react-query',()=>({useQueryClient:()=>({invalidateQueries:vi.fn()})}))
vi.mock('@/lib/api/start',()=>({recordStartResume:vi.fn()}))
vi.mock('@/lib/api/tasks',()=>({updateTask:vi.fn()}))
vi.mock('@/design-system',()=>({
 Button:({children,onClick,asChild}:any)=>asChild?children:<button onClick={onClick}>{children}</button>,Avatar:()=>null,SaraIcon:()=>null,Checkbox:()=>null,Skeleton:()=>null,Progress:()=>null,
 Card:({children}:any)=><div>{children}</div>,
 PanelCard:({title,children}:any)=><section><h2>{title}</h2>{children}</section>,
}))
vi.mock('./StandInfo',()=>({StandInfo:()=>null}))
import {AtHandPanel} from './AtHandPanel'
const atHand=():TodayBriefPage['atHand']=>({resume:{title:'Old quick command',summary:'',prepared:'',stamp:'',href:'/chat?old',resume_write:{route:'/chat',entity_type:null,entity_id:null,timestamp:null}},recent:[],tasks:{total:0,items:[]},priorities:[]})
describe('K2 object-bound resume',()=>{
 it('hides a route-only cached quick command and its empty continuation heading',()=>{
  render(<AtHandPanel atHand={atHand()} itemIds={new Set()}/>)
  expect(screen.queryByText('Old quick command')).toBeNull()
  expect(screen.queryByText('atHand.leftOff')).toBeNull()
 })
 it('keeps an explicitly addressed object available',()=>{
  const data=atHand();data.resume.title='Saved object';data.resume.resume_write={route:'/notes/note',entity_type:'note',entity_id:'note',timestamp:null}
  render(<AtHandPanel atHand={data} itemIds={new Set()}/>)
  expect(screen.getByText('Saved object')).toBeTruthy()
  expect(screen.getByText('atHand.leftOff')).toBeTruthy()
 })
 it('retains recent objects under their own heading when no resume object exists',()=>{
  const data=atHand();data.recent=[{id:'note',kind:'note',title:'Recent note',detail:'',when:''}]
  render(<AtHandPanel atHand={data} itemIds={new Set()}/>)
  expect(screen.getByText('Recent note')).toBeTruthy()
  expect(screen.queryByText('atHand.leftOff')).toBeNull()
  expect(screen.getAllByText('atHand.recent')).toHaveLength(1)
 })
 it('keeps every recent object reachable in counted pages without dumping summary fragments',()=>{
  const data=atHand();data.recent=Array.from({length:13},(_,i)=>({id:`note:${i}`,kind:'note' as const,title:`Saved note ${i}`,detail:'Raw body fragment',when:'',href:`/notes/${i}`}))
  render(<AtHandPanel atHand={data} itemIds={new Set()}/>)
  expect(screen.getByText('6 / 13')).toBeTruthy()
  expect(screen.queryByText('Saved note 6')).toBeNull()
  expect(screen.queryByText('Raw body fragment')).toBeNull()
  fireEvent.click(screen.getByRole('button',{name:'showMore'}))
  expect(screen.getByText('12 / 13')).toBeTruthy()
  fireEvent.click(screen.getByRole('button',{name:'showMore'}))
  expect(screen.getByText('13 / 13')).toBeTruthy()
  expect(screen.getByRole('link',{name:'Saved note 12'})).toHaveAttribute('href','/notes/12')
  expect(screen.queryByRole('button',{name:'showMore'})).toBeNull()
  expect(screen.getByRole('link',{name:'atHand.fullHistory'})).toHaveAttribute('href','/history')
 })
})
