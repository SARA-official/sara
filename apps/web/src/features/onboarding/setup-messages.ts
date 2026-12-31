import type { WelcomeLocale } from './model'

export const welcomeSetupWaitingMessages: Record<WelcomeLocale, { prompt: string; retry: string }> = {
  en: { prompt: 'Open setup from the installer to get started.', retry: 'Setup could not open. Open it again from the installer to resume.' },
  de: { prompt: 'Öffne die Einrichtung über den Installer.', retry: 'Die Einrichtung konnte nicht geöffnet werden. Öffne sie erneut über den Installer, um fortzufahren.' },
  'zh-Hans': { prompt: '请从安装程序打开设置以开始。', retry: '无法打开设置。请从安装程序重新打开以继续。' },
  es: { prompt: 'Abre la configuración desde el instalador para empezar.', retry: 'No se pudo abrir la configuración. Vuelve a abrirla desde el instalador para continuar.' },
  'pt-BR': { prompt: 'Abra a configuração pelo instalador para começar.', retry: 'Não foi possível abrir a configuração. Abra-a novamente pelo instalador para continuar.' },
  fr: { prompt: 'Ouvre la configuration depuis le programme d’installation.', retry: 'La configuration n’a pas pu s’ouvrir. Relance-la depuis le programme d’installation pour reprendre.' },
  ja: { prompt: 'インストーラーからセットアップを開いてください。', retry: 'セットアップを開けませんでした。続けるにはインストーラーから開き直してください。' },
  ko: { prompt: '설치 프로그램에서 설정을 열어 시작하세요.', retry: '설정을 열 수 없었어요. 설치 프로그램에서 다시 열어 계속하세요.' },
  'zh-Hant': { prompt: '請從安裝程式開啟設定以開始。', retry: '無法開啟設定。請從安裝程式重新開啟以繼續。' },
  ru: { prompt: 'Чтобы начать, открой настройку из программы установки.', retry: 'Не удалось открыть настройку. Открой её снова из программы установки, чтобы продолжить.' },
  id: { prompt: 'Buka penyiapan dari penginstal untuk memulai.', retry: 'Penyiapan tidak dapat dibuka. Buka kembali dari penginstal untuk melanjutkan.' },
  tr: { prompt: 'Başlamak için kurulumu yükleyiciden aç.', retry: 'Kurulum açılamadı. Devam etmek için yükleyiciden yeniden aç.' },
  it: { prompt: 'Apri la configurazione dal programma di installazione per iniziare.', retry: 'Impossibile aprire la configurazione. Riaprila dal programma di installazione per riprendere.' },
  pl: { prompt: 'Otwórz konfigurację z poziomu instalatora, aby zacząć.', retry: 'Nie udało się otworzyć konfiguracji. Otwórz ją ponownie z instalatora, aby kontynuować.' },
}

const setupKeys = [
  'setupTitle', 'accountTitle',
  'accountPrompt', 'createAccount', 'emailHint', 'otherAddress',
] as const

type SetupMessageKey = (typeof setupKeys)[number]
type TextRow<T extends readonly string[]> = { [K in keyof T]: string }
export type WelcomeSetupMessages = Record<SetupMessageKey, string>

const catalog: Record<WelcomeLocale, TextRow<typeof setupKeys>> = {
  en: [
    'Set up SARA', 'Your SARA account',
    'Create your account to keep this conversation and continue in SARA.', 'Create account',
    'Check the address. No confirmation email is sent.',
    'Setup already began with a different email address, and it has to be that same one. Reload the page to see it in the field, then create the account.',
  ],
  de: [
    'SARA einrichten', 'Dein SARA-Konto',
    'Lege dein Konto an, um dieses Gespräch zu behalten und mit SARA weiterzumachen.', 'Konto anlegen',
    'Prüfe die Adresse. Es kommt keine Bestätigungsmail.',
    'Die Einrichtung hat schon mit einer anderen E-Mail-Adresse begonnen, und es muss dieselbe sein. Lade die Seite neu, dann steht sie im Feld. Lege danach dein Konto an.',
  ],
  'zh-Hans': [
    '设置 SARA', '你的 SARA 账号',
    '创建账号以保留这段对话，并在 SARA 中继续。', '创建账号',
    '请检查地址。不会发送确认邮件。',
    '设置已经使用另一个邮箱地址开始，必须使用同一个地址。重新加载页面，它就会显示在输入框中，然后创建账号。',
  ],
  es: [
    'Configura SARA', 'Tu cuenta de SARA',
    'Crea tu cuenta para conservar esta conversación y continuar en SARA.', 'Crear cuenta',
    'Revisa la dirección. No se envía ningún correo de confirmación.',
    'La configuración ya empezó con otra dirección de correo y tiene que ser la misma. Recarga la página para verla en el campo y luego crea la cuenta.',
  ],
  'pt-BR': [
    'Configure a SARA', 'Sua conta SARA',
    'Crie sua conta para guardar esta conversa e continuar na SARA.', 'Criar conta',
    'Confira o endereço. Nenhum e-mail de confirmação é enviado.',
    'A configuração já começou com outro endereço de e-mail, e precisa ser o mesmo. Recarregue a página para vê-lo no campo e depois crie a conta.',
  ],
  fr: [
    'Configurer SARA', 'Ton compte SARA',
    'Crée ton compte pour conserver cette conversation et continuer dans SARA.', 'Créer un compte',
    'Vérifie l’adresse. Aucun e-mail de confirmation n’est envoyé.',
    'La configuration a déjà commencé avec une autre adresse e-mail, et il faut utiliser la même. Recharge la page pour la voir dans le champ, puis crée le compte.',
  ],
  ja: [
    'SARA を設定', 'SARA アカウント',
    'アカウントを作成すると、この会話を保存し、SARA で続けられます。', 'アカウントを作成',
    'アドレスを確認してください。確認メールは送信されません。',
    'セットアップはすでに別のメールアドレスで始まっており、同じアドレスを使う必要があります。ページを再読み込みすると入力欄に表示されるので、そのままアカウントを作成してください。',
  ],
  ko: [
    'SARA 설정', 'SARA 계정',
    '계정을 만들면 이 대화를 저장하고 SARA에서 이어갈 수 있어요.', '계정 만들기',
    '주소를 확인하세요. 확인 이메일은 발송되지 않아요.',
    '설정이 이미 다른 이메일 주소로 시작되었고, 같은 주소를 사용해야 해요. 페이지를 새로고침하면 입력란에 표시돼요. 그다음 계정을 만드세요.',
  ],
  'zh-Hant': [
    '設定 SARA', '你的 SARA 帳號',
    '建立帳號即可保留這段對話，並在 SARA 中繼續。', '建立帳號',
    '請檢查地址。不會寄出確認郵件。',
    '設定已經使用另一個電子郵件地址開始，必須使用同一個地址。重新載入頁面，它就會顯示在欄位中，然後建立帳號。',
  ],
  ru: [
    'Настройка SARA', 'Твой аккаунт SARA',
    'Создай аккаунт, чтобы сохранить этот разговор и продолжить его в SARA.', 'Создать аккаунт',
    'Проверь адрес. Письмо для подтверждения не отправляется.',
    'Настройка уже началась с другим адресом электронной почты, и нужен тот же самый. Обнови страницу, и он появится в поле. Затем создай аккаунт.',
  ],
  id: [
    'Siapkan SARA', 'Akun SARA-mu',
    'Buat akun untuk menyimpan percakapan ini dan melanjutkannya di SARA.', 'Buat akun',
    'Periksa alamatnya. Tidak ada email konfirmasi yang dikirim.',
    'Penyiapan sudah dimulai dengan alamat email lain, dan harus memakai alamat yang sama. Muat ulang halaman untuk melihatnya di kolom, lalu buat akun.',
  ],
  tr: [
    'SARA’yı kur', 'SARA hesabın',
    'Bu sohbeti saklamak ve SARA’da devam etmek için hesabını oluştur.', 'Hesap oluştur',
    'Adresi kontrol et. Onay e-postası gönderilmez.',
    'Kurulum zaten başka bir e-posta adresiyle başladı ve aynı adres kullanılmalı. Sayfayı yenile, adres alanda görünür. Sonra hesabı oluştur.',
  ],
  it: [
    'Configura SARA', 'Il tuo account SARA',
    'Crea il tuo account per conservare questa conversazione e continuare in SARA.', 'Crea account',
    'Controlla l’indirizzo. Non viene inviata nessuna e-mail di conferma.',
    'La configurazione è già iniziata con un altro indirizzo e-mail e deve essere lo stesso. Ricarica la pagina per vederlo nel campo, poi crea l’account.',
  ],
  pl: [
    'Skonfiguruj SARA', 'Twoje konto SARA',
    'Utwórz konto, aby zachować tę rozmowę i kontynuować ją w SARA.', 'Utwórz konto',
    'Sprawdź adres. Nie wysyłamy wiadomości z potwierdzeniem.',
    'Konfiguracja zaczęła się już z innym adresem e-mail i musi to być ten sam. Odśwież stronę, a pojawi się w polu. Potem utwórz konto.',
  ],
}

export function welcomeSetupMessages(locale: WelcomeLocale): WelcomeSetupMessages {
  const row = catalog[locale]
  return Object.fromEntries(setupKeys.map((key, index) => [key, row[index]])) as WelcomeSetupMessages
}
