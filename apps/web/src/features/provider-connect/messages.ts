import type { WelcomeLocale } from '@/features/onboarding/model'

const keys = [
  'otherProvider', 'allThree', 'email', 'appleId', 'password', 'appPassword', 'appPasswordHint', 'appPasswordLink',
  'details', 'server', 'port', 'encrypted', 'loginName', 'serverNeeded', 'icloudAddress', 'icloudHint', 'calendarOnly',
  'connect', 'back', 'retry', 'mail', 'calendar', 'contacts',
  'connected', 'needsYes', 'notFound', 'refused', 'unreachable', 'skipped',
  'confirmQuestion', 'confirmYes', 'calendarAddressQuestion', 'contactsAddressQuestion', 'davAddress',
  'davLoginQuestion', 'davUser', 'davUnreachable',
  'mailRefused', 'mailUnreachable', 'signInWith', 'failed', 'findCalendar', 'moreOptions',
  'contactsLoginQuestion', 'bothLoginQuestion', 'passwordNeeded', 'addressInvalid', 'slow',
] as const

export type ProviderConnectMessages = Record<(typeof keys)[number], string>
/** One text per key, in the same order: a missing or extra one is a type error. */
type Texts<Keys extends readonly string[]> = { [K in keyof Keys]: string }
type Row = Texts<typeof keys>

const catalog: Record<WelcomeLocale, Row> = {
  en: [
    'Other provider', 'Mail, calendar and contacts', 'Email address', 'Apple ID', 'Password', 'App password', 'iCloud needs an app password, not your Apple password.', 'How to create one at Apple',
    'Server details', 'Mail server', 'Port', 'Encrypted from the start (TLS)', 'Sign-in name, if it differs', 'We could not find the mail server. Please enter it.', 'iCloud email address', 'Mail signs in with your iCloud address, for example name@icloud.com.', 'Calendar only, without mailbox',
    'Connect', 'Back', 'Try again', 'Mail', 'Calendar', 'Contacts',
    'Connected', 'Waiting for your yes', 'Not found', 'Sign-in refused', 'Not reachable', 'Not connected',
    'Found at {host}. That is a different provider than your mail. Should your password be sent there?', 'Yes, connect', 'We found no calendar. If you know its address, enter it.', 'We found no contacts. If you know their address, enter it.', 'Address of calendar or contacts',
    'The calendar refused this sign-in. Enter the user name and password for the calendar.', 'User name', 'The calendar cannot be reached right now.',
    'The sign-in was refused. Check the address and password.', 'The mail server cannot be reached. Check the server details.', 'This address signs in with {provider}. Go back and choose {provider}.', 'That did not work. Please try again.', 'Find calendar and contacts', 'More options', 'The contacts refused this sign-in. Enter the user name and password for the contacts.', 'Calendar and contacts refused this sign-in. Enter the user name and password for them.', '{host} is a different provider than your mail. Your saved password does not go there by itself. Enter it to send it there.', 'Only https addresses without a port can be used.', 'Not everything answered in time. Please try again.',
  ],
  de: [
    'Anderer Anbieter', 'E-Mail, Kalender und Kontakte', 'E-Mail-Adresse', 'Apple-ID', 'Passwort', 'App-Passwort', 'iCloud braucht ein App-Passwort, nicht dein Apple-Passwort.', 'So erstellst du eines bei Apple',
    'Server-Angaben', 'Mailserver', 'Port', 'Von Anfang an verschlüsselt (TLS)', 'Anmeldename, falls abweichend', 'Wir haben den Mailserver nicht gefunden. Bitte trage ihn ein.', 'iCloud-E-Mail-Adresse', 'Für E-Mails meldest du dich mit deiner iCloud-Adresse an, zum Beispiel name@icloud.com.', 'Nur den Kalender, ohne Postfach',
    'Verbinden', 'Zurück', 'Erneut versuchen', 'E-Mail', 'Kalender', 'Kontakte',
    'Verbunden', 'Wartet auf dein Ja', 'Nicht gefunden', 'Anmeldung abgelehnt', 'Nicht erreichbar', 'Nicht verbunden',
    'Gefunden bei {host}. Das ist ein anderer Anbieter als bei deiner E-Mail. Soll dein Passwort dorthin gesendet werden?', 'Ja, verbinden', 'Wir haben keinen Kalender gefunden. Wenn du seine Adresse kennst, trage sie ein.', 'Wir haben keine Kontakte gefunden. Wenn du ihre Adresse kennst, trage sie ein.', 'Adresse von Kalender oder Kontakten',
    'Der Kalender hat diese Anmeldung abgelehnt. Gib den Benutzernamen und das Passwort für den Kalender ein.', 'Benutzername', 'Der Kalender ist gerade nicht erreichbar.',
    'Die Anmeldung wurde abgelehnt. Prüfe Adresse und Passwort.', 'Der Mailserver ist nicht erreichbar. Prüfe die Server-Angaben.', 'Diese Adresse meldet sich über {provider} an. Geh zurück und wähle {provider}.', 'Das hat nicht geklappt. Bitte versuche es noch einmal.', 'Kalender und Kontakte suchen', 'Weitere Angaben', 'Die Kontakte haben diese Anmeldung abgelehnt. Gib den Benutzernamen und das Passwort für die Kontakte ein.', 'Kalender und Kontakte haben diese Anmeldung abgelehnt. Gib den Benutzernamen und das Passwort dafür ein.', '{host} ist ein anderer Anbieter als bei deiner E-Mail. Dein gespeichertes Passwort geht nicht von selbst dorthin. Gib es ein, um es dorthin zu senden.', 'Es gehen nur https-Adressen ohne Port.', 'Nicht alles hat rechtzeitig geantwortet. Bitte versuche es noch einmal.',
  ],
  'zh-Hans': [
    '其他服务商', '邮件、日历和联系人', '电子邮件地址', 'Apple ID', '密码', 'App 专用密码', 'iCloud 需要 App 专用密码，而不是您的 Apple 密码。', '如何在 Apple 创建',
    '服务器设置', '邮件服务器', '端口', '全程加密（TLS）', '登录名（如不同）', '未找到邮件服务器，请手动填写。', 'iCloud 邮件地址', '邮件需使用您的 iCloud 地址登录，例如 name@icloud.com。', '仅日历，不添加邮箱',
    '连接', '返回', '重试', '邮件', '日历', '联系人',
    '已连接', '等待您确认', '未找到', '登录被拒绝', '无法访问', '未连接',
    '在 {host} 找到。它与您的邮件服务商不同。要将您的密码发送到那里吗？', '是的，连接', '未找到日历。如果您知道地址，请填写。', '未找到联系人。如果您知道地址，请填写。', '日历或联系人地址',
    '日历拒绝了此次登录。请输入日历的用户名和密码。', '用户名', '目前无法访问日历。',
    '登录被拒绝。请检查地址和密码。', '无法访问邮件服务器。请检查服务器设置。', '此地址通过 {provider} 登录。请返回并选择 {provider}。', '操作失败，请重试。', '查找日历和联系人', '更多选项', '联系人拒绝了此次登录。请输入联系人的用户名和密码。', '日历和联系人拒绝了此次登录。请输入它们的用户名和密码。', '{host} 与您的邮件服务商不同。已保存的密码不会自动发送到那里。请输入密码以发送。', '仅支持不带端口的 https 地址。', '部分内容未能及时响应。请重试。',
  ],
  es: [
    'Otro proveedor', 'Correo, calendario y contactos', 'Dirección de correo', 'Apple ID', 'Contraseña', 'Contraseña de app', 'iCloud necesita una contraseña de app, no tu contraseña de Apple.', 'Cómo crearla en Apple',
    'Datos del servidor', 'Servidor de correo', 'Puerto', 'Cifrado desde el inicio (TLS)', 'Nombre de usuario, si es distinto', 'No encontramos el servidor de correo. Escríbelo.', 'Dirección de correo de iCloud', 'El correo usa tu dirección de iCloud, por ejemplo nombre@icloud.com.', 'Solo el calendario, sin buzón',
    'Conectar', 'Atrás', 'Reintentar', 'Correo', 'Calendario', 'Contactos',
    'Conectado', 'Esperando tu confirmación', 'No encontrado', 'Acceso rechazado', 'No disponible', 'Sin conectar',
    'Encontrado en {host}. Es un proveedor distinto al de tu correo. ¿Enviamos tu contraseña allí?', 'Sí, conectar', 'No encontramos ningún calendario. Si conoces su dirección, escríbela.', 'No encontramos contactos. Si conoces su dirección, escríbela.', 'Dirección del calendario o los contactos',
    'El calendario rechazó el acceso. Escribe el usuario y la contraseña del calendario.', 'Usuario', 'No se puede acceder al calendario ahora mismo.',
    'Se rechazó el acceso. Revisa la dirección y la contraseña.', 'No se puede acceder al servidor de correo. Revisa los datos del servidor.', 'Esta dirección inicia sesión con {provider}. Vuelve atrás y elige {provider}.', 'No ha funcionado. Inténtalo de nuevo.', 'Buscar calendario y contactos', 'Más opciones', 'Los contactos rechazaron el acceso. Escribe el usuario y la contraseña de los contactos.', 'El calendario y los contactos rechazaron el acceso. Escribe su usuario y contraseña.', '{host} es un proveedor distinto al de tu correo. Tu contraseña guardada no se envía allí sola. Escríbela para enviarla allí.', 'Solo se admiten direcciones https sin puerto.', 'No todo respondió a tiempo. Inténtalo de nuevo.',
  ],
  'pt-BR': [
    'Outro provedor', 'E-mail, agenda e contatos', 'Endereço de e-mail', 'ID Apple', 'Senha', 'Senha de app', 'O iCloud exige uma senha de app, não a sua senha Apple.', 'Como criar uma na Apple',
    'Dados do servidor', 'Servidor de e-mail', 'Porta', 'Criptografado desde o início (TLS)', 'Nome de usuário, se for diferente', 'Não encontramos o servidor de e-mail. Informe-o.', 'Endereço de e-mail do iCloud', 'O e-mail usa o seu endereço do iCloud, por exemplo nome@icloud.com.', 'Só a agenda, sem caixa de entrada',
    'Conectar', 'Voltar', 'Tentar novamente', 'E-mail', 'Agenda', 'Contatos',
    'Conectado', 'Aguardando seu sim', 'Não encontrado', 'Acesso recusado', 'Indisponível', 'Não conectado',
    'Encontrado em {host}. É um provedor diferente do seu e-mail. Enviar a sua senha para lá?', 'Sim, conectar', 'Não encontramos uma agenda. Se você souber o endereço, informe-o.', 'Não encontramos contatos. Se você souber o endereço, informe-o.', 'Endereço da agenda ou dos contatos',
    'A agenda recusou o acesso. Informe o usuário e a senha da agenda.', 'Usuário', 'A agenda não está acessível no momento.',
    'O acesso foi recusado. Verifique o endereço e a senha.', 'O servidor de e-mail não está acessível. Verifique os dados do servidor.', 'Este endereço entra com {provider}. Volte e escolha {provider}.', 'Não deu certo. Tente novamente.', 'Procurar agenda e contatos', 'Mais opções', 'Os contatos recusaram o acesso. Informe o usuário e a senha dos contatos.', 'A agenda e os contatos recusaram o acesso. Informe o usuário e a senha deles.', '{host} é um provedor diferente do seu e-mail. Sua senha salva não vai para lá sozinha. Digite-a para enviá-la.', 'Só são aceitos endereços https sem porta.', 'Nem tudo respondeu a tempo. Tente novamente.',
  ],
  fr: [
    'Autre fournisseur', 'E-mail, agenda et contacts', 'Adresse e-mail', 'Identifiant Apple', 'Mot de passe', 'Mot de passe d’application', 'iCloud demande un mot de passe d’application, pas votre mot de passe Apple.', 'Comment en créer un chez Apple',
    'Paramètres du serveur', 'Serveur de messagerie', 'Port', 'Chiffré dès le début (TLS)', 'Identifiant de connexion, s’il diffère', 'Serveur de messagerie introuvable. Veuillez le saisir.', 'Adresse e-mail iCloud', 'La messagerie utilise votre adresse iCloud, par exemple nom@icloud.com.', 'Seulement l’agenda, sans boîte mail',
    'Connecter', 'Retour', 'Réessayer', 'E-mail', 'Agenda', 'Contacts',
    'Connecté', 'En attente de votre accord', 'Introuvable', 'Connexion refusée', 'Injoignable', 'Non connecté',
    'Trouvé sur {host}. C’est un autre fournisseur que celui de votre messagerie. Y envoyer votre mot de passe ?', 'Oui, connecter', 'Aucun agenda trouvé. Si vous connaissez son adresse, saisissez-la.', 'Aucun contact trouvé. Si vous connaissez leur adresse, saisissez-la.', 'Adresse de l’agenda ou des contacts',
    'L’agenda a refusé la connexion. Saisissez l’identifiant et le mot de passe de l’agenda.', 'Identifiant', 'L’agenda est injoignable pour le moment.',
    'La connexion a été refusée. Vérifiez l’adresse et le mot de passe.', 'Le serveur de messagerie est injoignable. Vérifiez les paramètres du serveur.', 'Cette adresse se connecte avec {provider}. Revenez et choisissez {provider}.', 'Cela n’a pas fonctionné. Veuillez réessayer.', 'Chercher agenda et contacts', 'Plus d’options', 'Les contacts ont refusé la connexion. Saisissez l’identifiant et le mot de passe des contacts.', 'L’agenda et les contacts ont refusé la connexion. Saisissez leur identifiant et mot de passe.', '{host} est un autre fournisseur que celui de votre messagerie. Votre mot de passe enregistré n’y est pas envoyé de lui-même. Saisissez-le pour l’y envoyer.', 'Seules les adresses https sans port sont acceptées.', 'Tout n’a pas répondu à temps. Veuillez réessayer.',
  ],
  ja: [
    'その他のプロバイダ', 'メール、カレンダー、連絡先', 'メールアドレス', 'Apple ID', 'パスワード', 'アプリ用パスワード', 'iCloud には Apple のパスワードではなく、アプリ用パスワードが必要です。', 'Apple での作成方法',
    'サーバー設定', 'メールサーバー', 'ポート', '最初から暗号化（TLS）', 'ログイン名（異なる場合）', 'メールサーバーが見つかりませんでした。入力してください。', 'iCloud メールアドレス', 'メールには iCloud のアドレス（例: name@icloud.com）でサインインします。', 'カレンダーのみ（メールボックスなし）',
    '接続', '戻る', '再試行', 'メール', 'カレンダー', '連絡先',
    '接続済み', '確認待ち', '見つかりません', 'サインイン拒否', '接続できません', '未接続',
    '{host} で見つかりました。メールとは別のプロバイダです。パスワードをそこへ送信しますか？', 'はい、接続する', 'カレンダーが見つかりませんでした。アドレスが分かれば入力してください。', '連絡先が見つかりませんでした。アドレスが分かれば入力してください。', 'カレンダーまたは連絡先のアドレス',
    'カレンダーがサインインを拒否しました。カレンダーのユーザー名とパスワードを入力してください。', 'ユーザー名', '現在カレンダーに接続できません。',
    'サインインが拒否されました。アドレスとパスワードを確認してください。', 'メールサーバーに接続できません。サーバー設定を確認してください。', 'このアドレスは {provider} でサインインします。戻って {provider} を選んでください。', 'うまくいきませんでした。もう一度お試しください。', 'カレンダーと連絡先を検索', 'その他のオプション', '連絡先がサインインを拒否しました。連絡先のユーザー名とパスワードを入力してください。', 'カレンダーと連絡先がサインインを拒否しました。ユーザー名とパスワードを入力してください。', '{host} はメールとは別のプロバイダです。保存されたパスワードは自動では送信されません。送信するには入力してください。', 'ポートなしの https アドレスのみ使用できます。', '時間内に応答がないものがありました。もう一度お試しください。',
  ],
  ko: [
    '다른 제공업체', '메일, 캘린더, 연락처', '이메일 주소', 'Apple ID', '비밀번호', '앱 암호', 'iCloud에는 Apple 비밀번호가 아닌 앱 암호가 필요합니다.', 'Apple에서 만드는 방법',
    '서버 설정', '메일 서버', '포트', '처음부터 암호화(TLS)', '로그인 이름(다른 경우)', '메일 서버를 찾지 못했습니다. 직접 입력해 주세요.', 'iCloud 이메일 주소', '메일은 iCloud 주소(예: name@icloud.com)로 로그인합니다.', '메일함 없이 캘린더만',
    '연결', '뒤로', '다시 시도', '메일', '캘린더', '연락처',
    '연결됨', '확인 대기 중', '찾을 수 없음', '로그인 거부됨', '연결할 수 없음', '연결 안 됨',
    '{host}에서 찾았습니다. 메일과 다른 제공업체입니다. 비밀번호를 그곳으로 보낼까요?', '예, 연결', '캘린더를 찾지 못했습니다. 주소를 알면 입력해 주세요.', '연락처를 찾지 못했습니다. 주소를 알면 입력해 주세요.', '캘린더 또는 연락처 주소',
    '캘린더가 로그인을 거부했습니다. 캘린더의 사용자 이름과 비밀번호를 입력해 주세요.', '사용자 이름', '지금은 캘린더에 연결할 수 없습니다.',
    '로그인이 거부되었습니다. 주소와 비밀번호를 확인해 주세요.', '메일 서버에 연결할 수 없습니다. 서버 설정을 확인해 주세요.', '이 주소는 {provider}(으)로 로그인합니다. 뒤로 가서 {provider}을(를) 선택해 주세요.', '실패했습니다. 다시 시도해 주세요.', '캘린더와 연락처 찾기', '추가 옵션', '연락처가 로그인을 거부했습니다. 연락처의 사용자 이름과 비밀번호를 입력해 주세요.', '캘린더와 연락처가 로그인을 거부했습니다. 사용자 이름과 비밀번호를 입력해 주세요.', '{host}은(는) 메일과 다른 제공업체입니다. 저장된 비밀번호는 자동으로 전송되지 않습니다. 보내려면 입력해 주세요.', '포트가 없는 https 주소만 사용할 수 있습니다.', '일부가 제때 응답하지 않았습니다. 다시 시도해 주세요.',
  ],
  'zh-Hant': [
    '其他服務商', '郵件、行事曆和聯絡人', '電子郵件地址', 'Apple ID', '密碼', 'App 專用密碼', 'iCloud 需要 App 專用密碼，而不是您的 Apple 密碼。', '如何在 Apple 建立',
    '伺服器設定', '郵件伺服器', '連接埠', '全程加密（TLS）', '登入名稱（如不同）', '找不到郵件伺服器，請手動填寫。', 'iCloud 郵件地址', '郵件需使用您的 iCloud 地址登入，例如 name@icloud.com。', '僅行事曆，不新增信箱',
    '連接', '返回', '重試', '郵件', '行事曆', '聯絡人',
    '已連接', '等待您確認', '找不到', '登入遭拒', '無法連線', '未連接',
    '在 {host} 找到。它與您的郵件服務商不同。要將您的密碼傳送到那裡嗎？', '是的，連接', '找不到行事曆。如果您知道地址，請填寫。', '找不到聯絡人。如果您知道地址，請填寫。', '行事曆或聯絡人地址',
    '行事曆拒絕了此次登入。請輸入行事曆的使用者名稱和密碼。', '使用者名稱', '目前無法連線到行事曆。',
    '登入遭拒。請檢查地址和密碼。', '無法連線到郵件伺服器。請檢查伺服器設定。', '此地址透過 {provider} 登入。請返回並選擇 {provider}。', '操作失敗，請重試。', '尋找行事曆和聯絡人', '更多選項', '聯絡人拒絕了此次登入。請輸入聯絡人的使用者名稱和密碼。', '行事曆和聯絡人拒絕了此次登入。請輸入它們的使用者名稱和密碼。', '{host} 與您的郵件服務商不同。已儲存的密碼不會自動傳送到那裡。請輸入密碼以傳送。', '僅支援不含連接埠的 https 位址。', '部分內容未能及時回應。請重試。',
  ],
  ru: [
    'Другой провайдер', 'Почта, календарь и контакты', 'Адрес эл. почты', 'Apple ID', 'Пароль', 'Пароль приложения', 'Для iCloud нужен пароль приложения, а не пароль Apple.', 'Как создать его в Apple',
    'Параметры сервера', 'Почтовый сервер', 'Порт', 'Шифрование с самого начала (TLS)', 'Имя для входа, если отличается', 'Не удалось найти почтовый сервер. Укажите его.', 'Адрес почты iCloud', 'Для почты используется адрес iCloud, например name@icloud.com.', 'Только календарь, без почты',
    'Подключить', 'Назад', 'Повторить', 'Почта', 'Календарь', 'Контакты',
    'Подключено', 'Нужно ваше согласие', 'Не найдено', 'Вход отклонён', 'Недоступно', 'Не подключено',
    'Найдено на {host}. Это другой провайдер, не тот, что у вашей почты. Отправить туда ваш пароль?', 'Да, подключить', 'Календарь не найден. Если знаете его адрес, введите его.', 'Контакты не найдены. Если знаете их адрес, введите его.', 'Адрес календаря или контактов',
    'Календарь отклонил вход. Введите имя пользователя и пароль для календаря.', 'Имя пользователя', 'Календарь сейчас недоступен.',
    'Вход отклонён. Проверьте адрес и пароль.', 'Почтовый сервер недоступен. Проверьте параметры сервера.', 'Для этого адреса вход выполняется через {provider}. Вернитесь и выберите {provider}.', 'Не получилось. Попробуйте ещё раз.', 'Найти календарь и контакты', 'Дополнительно', 'Контакты отклонили вход. Введите имя пользователя и пароль для контактов.', 'Календарь и контакты отклонили вход. Введите имя пользователя и пароль для них.', '{host} — другой провайдер, не тот, что у вашей почты. Сохранённый пароль сам туда не отправляется. Введите его, чтобы отправить.', 'Подходят только https-адреса без порта.', 'Не всё ответило вовремя. Попробуйте ещё раз.',
  ],
  id: [
    'Penyedia lain', 'Email, kalender, dan kontak', 'Alamat email', 'Apple ID', 'Kata sandi', 'Kata sandi aplikasi', 'iCloud memerlukan kata sandi aplikasi, bukan kata sandi Apple Anda.', 'Cara membuatnya di Apple',
    'Detail server', 'Server email', 'Port', 'Terenkripsi sejak awal (TLS)', 'Nama masuk, jika berbeda', 'Server email tidak ditemukan. Silakan masukkan.', 'Alamat email iCloud', 'Email masuk dengan alamat iCloud Anda, misalnya nama@icloud.com.', 'Hanya kalender, tanpa kotak surat',
    'Hubungkan', 'Kembali', 'Coba lagi', 'Email', 'Kalender', 'Kontak',
    'Terhubung', 'Menunggu persetujuan Anda', 'Tidak ditemukan', 'Masuk ditolak', 'Tidak dapat dijangkau', 'Tidak terhubung',
    'Ditemukan di {host}. Itu penyedia yang berbeda dari email Anda. Kirim kata sandi Anda ke sana?', 'Ya, hubungkan', 'Kalender tidak ditemukan. Jika Anda tahu alamatnya, masukkan.', 'Kontak tidak ditemukan. Jika Anda tahu alamatnya, masukkan.', 'Alamat kalender atau kontak',
    'Kalender menolak proses masuk ini. Masukkan nama pengguna dan kata sandi kalender.', 'Nama pengguna', 'Kalender saat ini tidak dapat dijangkau.',
    'Proses masuk ditolak. Periksa alamat dan kata sandi.', 'Server email tidak dapat dijangkau. Periksa detail server.', 'Alamat ini masuk dengan {provider}. Kembali dan pilih {provider}.', 'Tidak berhasil. Silakan coba lagi.', 'Cari kalender dan kontak', 'Opsi lainnya', 'Kontak menolak proses masuk ini. Masukkan nama pengguna dan kata sandi kontak.', 'Kalender dan kontak menolak proses masuk ini. Masukkan nama pengguna dan kata sandinya.', '{host} adalah penyedia yang berbeda dari email Anda. Kata sandi tersimpan tidak dikirim ke sana dengan sendirinya. Masukkan untuk mengirimnya.', 'Hanya alamat https tanpa port yang dapat digunakan.', 'Tidak semuanya menjawab tepat waktu. Silakan coba lagi.',
  ],
  tr: [
    'Diğer sağlayıcı', 'E-posta, takvim ve kişiler', 'E-posta adresi', 'Apple Kimliği', 'Parola', 'Uygulama parolası', 'iCloud, Apple parolanızı değil bir uygulama parolası ister.', 'Apple’da nasıl oluşturulur',
    'Sunucu bilgileri', 'E-posta sunucusu', 'Bağlantı noktası', 'Baştan itibaren şifreli (TLS)', 'Farklıysa oturum açma adı', 'E-posta sunucusu bulunamadı. Lütfen girin.', 'iCloud e-posta adresi', 'E-posta, iCloud adresinizle oturum açar, örneğin ad@icloud.com.', 'Yalnızca takvim, posta kutusu olmadan',
    'Bağlan', 'Geri', 'Yeniden dene', 'E-posta', 'Takvim', 'Kişiler',
    'Bağlandı', 'Onayınız bekleniyor', 'Bulunamadı', 'Oturum reddedildi', 'Ulaşılamıyor', 'Bağlı değil',
    '{host} üzerinde bulundu. Bu, e-postanızdan farklı bir sağlayıcı. Parolanız oraya gönderilsin mi?', 'Evet, bağlan', 'Takvim bulunamadı. Adresini biliyorsanız girin.', 'Kişiler bulunamadı. Adresini biliyorsanız girin.', 'Takvim veya kişiler adresi',
    'Takvim oturumu reddetti. Takvimin kullanıcı adını ve parolasını girin.', 'Kullanıcı adı', 'Takvime şu anda ulaşılamıyor.',
    'Oturum reddedildi. Adresi ve parolayı kontrol edin.', 'E-posta sunucusuna ulaşılamıyor. Sunucu bilgilerini kontrol edin.', 'Bu adres {provider} ile oturum açar. Geri dönüp {provider} seçin.', 'İşlem başarısız oldu. Lütfen yeniden deneyin.', 'Takvim ve kişileri bul', 'Diğer seçenekler', 'Kişiler oturumu reddetti. Kişilerin kullanıcı adını ve parolasını girin.', 'Takvim ve kişiler oturumu reddetti. Kullanıcı adını ve parolayı girin.', '{host}, e-postanızdan farklı bir sağlayıcı. Kayıtlı parolanız oraya kendiliğinden gönderilmez. Göndermek için girin.', 'Yalnızca bağlantı noktası içermeyen https adresleri kullanılabilir.', 'Her şey zamanında yanıt vermedi. Lütfen yeniden deneyin.',
  ],
  it: [
    'Altro provider', 'Email, calendario e contatti', 'Indirizzo email', 'ID Apple', 'Password', 'Password per le app', 'iCloud richiede una password per le app, non la password Apple.', 'Come crearne una su Apple',
    'Dati del server', 'Server di posta', 'Porta', 'Cifrato fin dall’inizio (TLS)', 'Nome di accesso, se diverso', 'Server di posta non trovato. Inseriscilo.', 'Indirizzo email iCloud', 'La posta accede con il tuo indirizzo iCloud, per esempio nome@icloud.com.', 'Solo il calendario, senza casella',
    'Collega', 'Indietro', 'Riprova', 'Email', 'Calendario', 'Contatti',
    'Collegato', 'In attesa del tuo sì', 'Non trovato', 'Accesso rifiutato', 'Non raggiungibile', 'Non collegato',
    'Trovato su {host}. È un provider diverso da quello della tua posta. Inviare lì la tua password?', 'Sì, collega', 'Nessun calendario trovato. Se conosci il suo indirizzo, inseriscilo.', 'Nessun contatto trovato. Se conosci l’indirizzo, inseriscilo.', 'Indirizzo di calendario o contatti',
    'Il calendario ha rifiutato l’accesso. Inserisci nome utente e password del calendario.', 'Nome utente', 'Il calendario al momento non è raggiungibile.',
    'Accesso rifiutato. Controlla indirizzo e password.', 'Server di posta non raggiungibile. Controlla i dati del server.', 'Questo indirizzo accede con {provider}. Torna indietro e scegli {provider}.', 'Non ha funzionato. Riprova.', 'Cerca calendario e contatti', 'Altre opzioni', 'I contatti hanno rifiutato l’accesso. Inserisci nome utente e password dei contatti.', 'Calendario e contatti hanno rifiutato l’accesso. Inserisci il loro nome utente e la password.', '{host} è un provider diverso da quello della tua posta. La password salvata non viene inviata lì da sola. Inseriscila per inviarla.', 'Sono validi solo indirizzi https senza porta.', 'Non tutto ha risposto in tempo. Riprova.',
  ],
  pl: [
    'Inny dostawca', 'Poczta, kalendarz i kontakty', 'Adres e-mail', 'Apple ID', 'Hasło', 'Hasło do aplikacji', 'iCloud wymaga hasła do aplikacji, a nie hasła Apple.', 'Jak je utworzyć w Apple',
    'Dane serwera', 'Serwer poczty', 'Port', 'Szyfrowanie od początku (TLS)', 'Nazwa logowania, jeśli inna', 'Nie znaleźliśmy serwera poczty. Wpisz go.', 'Adres e-mail iCloud', 'Poczta loguje się adresem iCloud, na przykład nazwa@icloud.com.', 'Tylko kalendarz, bez skrzynki',
    'Połącz', 'Wstecz', 'Spróbuj ponownie', 'Poczta', 'Kalendarz', 'Kontakty',
    'Połączono', 'Czeka na Twoją zgodę', 'Nie znaleziono', 'Logowanie odrzucone', 'Niedostępne', 'Niepołączone',
    'Znaleziono pod {host}. To inny dostawca niż Twojej poczty. Czy wysłać tam Twoje hasło?', 'Tak, połącz', 'Nie znaleźliśmy kalendarza. Jeśli znasz jego adres, wpisz go.', 'Nie znaleźliśmy kontaktów. Jeśli znasz ich adres, wpisz go.', 'Adres kalendarza lub kontaktów',
    'Kalendarz odrzucił logowanie. Podaj nazwę użytkownika i hasło do kalendarza.', 'Nazwa użytkownika', 'Kalendarz jest teraz niedostępny.',
    'Logowanie odrzucone. Sprawdź adres i hasło.', 'Serwer poczty jest niedostępny. Sprawdź dane serwera.', 'Ten adres loguje się przez {provider}. Wróć i wybierz {provider}.', 'Nie udało się. Spróbuj ponownie.', 'Szukaj kalendarza i kontaktów', 'Więcej opcji', 'Kontakty odrzuciły logowanie. Podaj nazwę użytkownika i hasło do kontaktów.', 'Kalendarz i kontakty odrzuciły logowanie. Podaj nazwę użytkownika i hasło do nich.', '{host} to inny dostawca niż Twojej poczty. Zapisane hasło nie jest tam wysyłane samo. Wpisz je, aby je wysłać.', 'Działają tylko adresy https bez portu.', 'Nie wszystko odpowiedziało na czas. Spróbuj ponownie.',
  ],
}

export function providerConnectMessages(locale: string): ProviderConnectMessages {
  const row = catalog[locale as WelcomeLocale] ?? catalog.en
  return Object.fromEntries(keys.map((key, index) => [key, row[index]])) as ProviderConnectMessages
}
