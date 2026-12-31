// Preview follow-up replies are scripted. Match complete sample answers so a
// question or a qualified reply remains in the rehearsal conversation.
const declines = new Set([
  'no', 'no thanks', 'no thank you', "i don't have a website", 'i do not have a website',
  'nein', 'nein danke', 'ich habe keine website', 'ich habe keine webseite', 'keine website',
  '没有', '我没有网站', '沒有', '我沒有網站',
  'no gracias', 'no tengo sitio web', 'no tengo página web',
  'não', 'não obrigado', 'não obrigada', 'não tenho site',
  'non', 'non merci', "je n'ai pas de site web",
  'いいえ', 'ウェブサイトはありません',
  '아니요', '웹사이트가 없어요',
  'нет', 'нет спасибо', 'у меня нет сайта',
  'tidak', 'tidak terima kasih', 'saya tidak punya situs web',
  'hayır', 'hayır teşekkürler', 'web sitem yok',
  'no grazie', 'non ho un sito web',
  'nie', 'nie dziękuję', 'nie mam strony internetowej',
])

export function isScriptedWebsiteDecline(content: string): boolean {
  const phrase = content.normalize('NFKC').trim().toLowerCase()
    .replaceAll('’', "'").replace(/[,،、]\s*/gu, ' ').replace(/\s+/gu, ' ').replace(/[.!。]+$/u, '').trim()
  return declines.has(phrase)
}
