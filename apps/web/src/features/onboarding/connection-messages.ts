import type { WelcomeLocale } from './model'

const calendarSyncCopy: Record<WelcomeLocale, readonly [pending: string, failed: string]> = {
  en: ['The first calendar sync is pending.', 'The calendar sync failed. Check the connection.'],
  de: ['Der erste Kalenderabgleich steht noch aus.', 'Der Kalenderabgleich ist fehlgeschlagen. Prüfe die Verbindung.'],
  'zh-Hans': ['日历尚未开始首次同步。', '日历同步失败。请检查连接。'],
  es: ['La primera sincronización del calendario está pendiente.', 'No se pudo sincronizar el calendario. Revisa la conexión.'],
  'pt-BR': ['A primeira sincronização do calendário está pendente.', 'O calendário não foi sincronizado. Verifique a conexão.'],
  fr: ['La première synchronisation de l’agenda est en attente.', 'La synchronisation de l’agenda a échoué. Vérifie la connexion.'],
  ja: ['カレンダーの初回同期はまだ始まっていません。', 'カレンダーを同期できませんでした。接続を確認してください。'],
  ko: ['캘린더 첫 동기화가 대기 중입니다.', '캘린더 동기화에 실패했습니다. 연결을 확인하세요.'],
  'zh-Hant': ['行事曆尚未開始首次同步。', '行事曆同步失敗。請檢查連線。'],
  ru: ['Первая синхронизация календаря ещё не началась.', 'Не удалось синхронизировать календарь. Проверь подключение.'],
  id: ['Sinkronisasi kalender pertama masih menunggu.', 'Sinkronisasi kalender gagal. Periksa koneksinya.'],
  tr: ['Takvimin ilk eşitlemesi bekliyor.', 'Takvim eşitlenemedi. Bağlantıyı kontrol et.'],
  it: ['La prima sincronizzazione del calendario è in attesa.', 'La sincronizzazione del calendario non è riuscita. Controlla la connessione.'],
  pl: ['Pierwsza synchronizacja kalendarza jeszcze się nie rozpoczęła.', 'Nie udało się zsynchronizować kalendarza. Sprawdź połączenie.'],
}

export function welcomeCalendarSyncMessage(locale: WelcomeLocale, state: 'pending' | 'failed') {
  return calendarSyncCopy[locale][state === 'pending' ? 0 : 1]
}
