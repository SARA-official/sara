import {createTranslator} from 'next-intl'
import {describe,expect,it} from 'vitest'
import de from '../../../messages/de/chat.json'
import en from '../../../messages/en/chat.json'

describe('10.57 capacity notices preserve the same conversation',()=>{
 it.each(['de','en'] as const)('renders the actual %s ICU variants with retained partial output and no restart instruction',locale=>{
  const messages=locale==='de'?de:en
  const t=createTranslator({locale,messages:{chat:messages},namespace:'chat.notice'})
  for(const key of ['runFailed','runFailedWithLimit']){
   if(!(key in messages.notice))continue
   for(const partial of ['yes','no']){
    const rendered=t(key as 'runFailed',{reason:'context_capacity',limitValue:12,hasPartialReply:partial,partialReply:'TEST retained partial reply'})
    expect(rendered).not.toMatch(/neuen Chat|neues Gespräch|new chat|new conversation/i)
    expect(rendered).toContain(locale==='de'?'Nachrichten bleiben erhalten':'messages are retained')
    if(partial==='yes')expect(rendered).toContain('TEST retained partial reply')
    else expect(rendered).not.toContain('TEST retained partial reply')
   }
  }
 })
})
