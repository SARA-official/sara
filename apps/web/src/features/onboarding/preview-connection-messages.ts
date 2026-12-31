import type { WelcomeLocale } from './model'

type Labels = readonly [account: string, mailbox: string, calendar: string, sync: string, disconnected: string, pending: string, unknown: string, synced: string, failed: string]

const previewConnectionLabels: Record<WelcomeLocale, Labels> = {
  en: ['Account', 'Mailbox', 'Calendar', 'First sync', 'Not connected', 'Pending', 'Unknown', 'Complete', 'Failed'],
  de: ['Konto', 'Postfach', 'Kalender', 'Erstabgleich', 'Nicht verbunden', 'Ausstehend', 'Unbekannt', 'Abgeschlossen', 'Fehlgeschlagen'],
  'zh-Hans': ['账号', '邮箱', '日历', '首次同步', '未连接', '等待中', '未知', '已完成', '失败'],
  es: ['Cuenta', 'Buzón', 'Calendario', 'Primera sincronización', 'Sin conexión', 'Pendiente', 'Desconocido', 'Completada', 'Error'],
  'pt-BR': ['Conta', 'Caixa de entrada', 'Calendário', 'Primeira sincronização', 'Sem conexão', 'Pendente', 'Desconhecido', 'Concluída', 'Falhou'],
  fr: ['Compte', 'Boîte mail', 'Calendrier', 'Première synchronisation', 'Non connecté', 'En attente', 'Inconnu', 'Terminée', 'Échec'],
  ja: ['アカウント', 'メールボックス', 'カレンダー', '初回同期', '未接続', '待機中', '不明', '完了', '失敗'],
  ko: ['계정', '메일함', '캘린더', '첫 동기화', '연결되지 않음', '대기 중', '알 수 없음', '완료', '실패'],
  'zh-Hant': ['帳號', '信箱', '行事曆', '首次同步', '未連線', '等待中', '未知', '已完成', '失敗'],
  ru: ['Аккаунт', 'Почта', 'Календарь', 'Первая синхронизация', 'Не подключено', 'Ожидается', 'Неизвестно', 'Завершена', 'Ошибка'],
  id: ['Akun', 'Kotak masuk', 'Kalender', 'Sinkronisasi pertama', 'Belum terhubung', 'Menunggu', 'Tidak diketahui', 'Selesai', 'Gagal'],
  tr: ['Hesap', 'Posta kutusu', 'Takvim', 'İlk eşitleme', 'Bağlı değil', 'Bekliyor', 'Bilinmiyor', 'Tamamlandı', 'Başarısız'],
  it: ['Account', 'Casella di posta', 'Calendario', 'Prima sincronizzazione', 'Non connesso', 'In attesa', 'Sconosciuto', 'Completata', 'Non riuscita'],
  pl: ['Konto', 'Skrzynka pocztowa', 'Kalendarz', 'Pierwsza synchronizacja', 'Nie połączono', 'Oczekuje', 'Nieznany', 'Zakończona', 'Niepowodzenie'],
}

export function previewConnectionMessages(locale: WelcomeLocale) {
  const [account, mailbox, calendar, sync, disconnected, pending, unknown, synced, failed] = previewConnectionLabels[locale]
  return { account, mailbox, calendar, sync, disconnected, pending, unknown, synced, failed }
}
