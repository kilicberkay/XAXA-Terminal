# Changelog

All notable changes to XAXA Terminal are documented in this file.

## [Unreleased]

## [0.9.22]

### Bildirimler

- Arka planda biten aktarımlar artık dosya başına bildirim göndermez. Kuyruk boşalınca tek bildirim gelir: tek aktarımda dosya adı, fazlasında “N aktarım tamamlandı”. Art arda gelen hatalar tek uyarıda ve tek bildirimde toplanır. Geçmiş’e her toplu iş için tek kayıt eklenir.
- Birkaç saniye içinde art arda gelen bağlantı kopması, komut bitti ve zil bildirimleri tek bildirimde birleşir (“3 bağlantı koptu”, “3 sekmede komut tamamlandı”, “3 sekmede zil çaldı”).
- Aynı anda kopan bağlantılar tek hata uyarısında listelenir. Yeniden bağlanan bağlantı listeden çıkar. Bağlantı yeniden kurulunca FTP, S3, WebDAV, RDP ve VNC hata uyarıları kapanır.
- FTP, RDP ve VNC bağlantılarının kopması da SSH gibi masaüstü bildirimi gönderir. X11 uyarısı her yeniden bağlanmada değil, uygulama açıkken profil başına bir kez gösterilir. Başlatılamayan kayıtlı tüneller tek uyarıda toplanır.
- Durum çubuğu, bağlantı paneli, komut paleti, bildirim ayarları ve güncelleme uyarısı artık yalnızca SSH’den söz etmez; güncelleme uyarısı tüm açık bağlantıları sayar. SCP hataları “SFTP hatası” yerine “SCP hatası” olarak gösterilir.

### Terminal

- Sekme menüsündeki yeni “Bana bildir” alt menüsü yeni çıktı gelince, çıktı 30 sn durunca veya komut bitince bildirir. Seçimler yalnızca o oturum için geçerlidir ve kaydedilmez. Komutun bitişi OSC 133 destekleyen kabuklarda kesin olarak, diğerlerinde çıktının durmasıyla algılanır.
- 2 sn içinde 5 kereden fazla çalan zil, sekme 10 sn sessiz kalana kadar susturulur. Yeni “Zil çalınca görev çubuğunu yanıp söndür” ayarı pencere arka plandayken görev çubuğu düğmesini yanıp söndürür.
- SSH profillerinde yeni “Terminal klasörünü otomatik izle” seçeneği bağlandıktan sonra kabuğa klasörünü bildiren tek satırlık bir komut yazar (OSC 7), dosya paneli de klasörü izler. bash, zsh ve fish desteklenir; komut `set -u` altında hata vermez.

### Dosya aktarımı

- Veri kaybı düzeltmesi: WebDAV’da bir klasörü taşımak klasörü tek dosya gibi indirip ardından sunucudaki klasörü silebiliyordu. S3 ve WebDAV klasör aktaramadığı için klasörler artık tek uyarıyla atlanır ve “Klasör yükle” bu protokollerde gizlenir.
- Veri kaybı düzeltmesi: Var olan bir dosyanın üzerine FTP yüklemesi iptal edilir veya başarısız olursa sunucudaki dosya artık silinmez. Yüklemeleri geçici adla saklayan sunucularda özgün dosya korunur.
- FTP’de kopan aktarım oturumları otomatik olarak yeniden denenir ve kaldığı yerden sürer. “Çok fazla bağlantı” yanıtı da yeniden denenir. İndirilen dosyalar sunucudaki değiştirilme zamanını korur, böylece “daha yeniyse” kuralı her şeyi yeniden indirmez.
- FTP’de listelenen boyuttan az veri gelirse indirme başarısız sayılır, yeniden denenir ve kaldığı yerden sürer; büyüyen dosyalar (ör. günlükler) etkilenmez. Klasör indirmede sembolik bağlar atlanmak yerine izlenir; döngü oluşturan veya kırık bağlar atlanıp bildirilir.
- FTP’de sunucu MDTM desteklemese de boyutu bilinen indirmeler duraklatılıp sürdürülebilir. Boyutu bilinmeyen dosyada duraklatma reddedilir ve indirme sürer; önceden duraklamış görünüp baştan başlıyordu.
- S3 ve WebDAV hataları FTP/SFTP ile aynı açıklamaları kullanır (erişim reddedildi, bulunamadı, kilitli, sunucu meşgul, yer yok). Geçici hatalar ve bağlantı kopmaları otomatik olarak yeniden denenir. 60 sn boyunca veri akmayan indirme ve yüklemeler kesilip yeniden denenir; gövdesi gönderilmiş bir yükleme için sunucunun yanıtı 10 dakikaya kadar beklenir. Aktarım hız sınırları artık S3 ve WebDAV’da da uygulanır.
- Zayıf ETag (`W/"…"`) bildiren WebDAV sunucularında kaydetme ve üzerine yazan yüklemeler artık her seferinde çakışma hatası vermez.
- Bağlantı koptuğunda süren S3 ve WebDAV aktarımları duraklatılır ve yeniden bağlanınca baştan başlar. Bu protokollerde “Kaldığı yerden sürdür” kuralı seçiliyse uygulama sessizce üzerine yazmak yerine sorar.

### Aktarım listesi

- Başlıkta onaylı “Tümünü iptal et” ve iş bitince “Bitenleri temizle” düğmeleri bulunur. Bir satırda `Ctrl+A` listelenen tüm aktarımları seçer.
- Genel ilerleme çubuğu liste açıkken de görünür ve başlıkta “x/N tamamlandı” sayacı gösterilir. Sırada bekleyen dosyaların bilinen boyutları genel ilerlemeye baştan katılır.
- Liste en fazla 300 satır gösterir; kalanlar için filtre veya arama önerilir. Aktarım kaydı kırpılırken önce eski tamamlanmış işler silinir, hatalar korunur.
- Hız sınırı kayıtlıysa durum çubuğundaki düğme sınırı uygulama yeniden başlatılana kadar duraklatır. Kayıtlı değerler değişmez.
- Profillerde eşzamanlı aktarım sayısı (1–10) sunucu başına ayarlanabilir; FTP klasör indirmeleri de bu sınıra uyar. Boş bırakılırsa uygulama ayarı kullanılır.

### Dosya yöneticisi

- Toplu silme, taşıma, kopyalama ve izin/sahip değiştirme hataları tek uyarıda toplanır (“M öğeden N tanesi başarısız”). Birden fazla öğe sorunsuz işlenince kısa bir başarı mesajı gösterilir.
- Yeni çakışma kuralları: “Boyut farklıysa üzerine yaz” ve “Boyut farklı veya kaynak daha yeniyse üzerine yaz”. Boyutu veya tarihi bilinmeyen dosya farklı ya da daha yeni sayılmaz. İndirmeler ve yüklemeler için ayrı varsayılan kural seçilebilir; eski ayar ikisine de aktarılır.
- Çakışma sorusunu `Esc` veya X ile kapatmak bu öğeyi ve kalan tüm çakışmaları atlar; başka çakışma varsa pencere bunu belirtir.
- Eşitleme önizlemesinde “Hariç tut” alanı adlara veya `*`/`?` kalıplarına göre öğeleri atlar. Hariç tutulan öğeler ne kopyalanır ne silinir. Hedefte silinecek öğeler artık uygulama içi pencerede sayı ve ilk 50 yolla listelenir.
- Yerel panelde kopyalama ve taşıma “Kopyalanıyor… n/m” ilerlemesi ve Durdur düğmesiyle gösterilir.
- Windows’ta uzak dosyalar Gezgin’e sürüklendiğinde iki kez kopyalanmaz. Gezgin dosya listesini hemen alır ve dosyaları indirilirken okur. Kuyruğun yeniden deneme, sürdürme ve hız sınırı özellikleri korunur. Gezgin’de iptal edilen, duraklatılan veya bağlantısı kopan bir bırakma Gezgin’i bekletmeden sonlanır ve kalan indirmeler durdurulur.
- Harici düzenleyici artık FTP/FTPS, WebDAV ve S3’te de kullanılabilir (UTF-8 metin, en fazla 5 MiB). Yüklemeden önce dosyanın sunucuda değişip değişmediği denetlenir; değiştiyse farklar incelemeye açılır. İkili ve büyük dosyalar yalnızca SFTP’de harici düzenlenebilir.

### Oturumlar ve kimlikler

- Kullanıcı adı, kimlik doğrulama yöntemi, anahtar ve parola bir kimlik olarak kasada saklanıp oturumlara bağlanabilir. Kimliği düzenlemek bağlı tüm oturumları günceller. “Bağlantıyı kaldır” oturumda bir kopya bırakır. Silinen kimliğin bilgileri onu kullanan oturumlara kopyalanır, böylece oturum bilgisi kaybolmaz.
- Gruplar için varsayılan kullanıcı adı, kimlik, atlama sunucusu ve KeepAlive aralığı tanımlanabilir (grup menüsü → “Grup varsayılanları…”). Boş bırakılan alanlar en yakın gruptan alınır ve profil penceresinde yer tutucu olarak gösterilir. Kullanıcı adı ve kimlik yalnızca SSH ve RDP oturumlarına devredilir; FTP ve WebDAV’da boş kullanıcı adı anonim girişi ifade etmeye devam eder. Oturum listesi, komut paleti, “ssh komutunu kopyala” ve atlama sunucusu seçimi devralınan kullanıcı adını gösterir. Bir grup kaldırıldığında oturumları gruptan aldıkları değerleri korur.

### Pano geçmişi

- xaxa’da kopyalanan veya yapıştırılan metinler kasa anahtarıyla şifreli olarak yalnızca bu cihazda saklanır ve hiçbir zaman eşitlenmez veya dışa aktarılmaz. Panel durum çubuğundan, komut paletinden veya `Ctrl+Alt+Shift+V` ile açılır. Arama, kaynağa göre süzme, yeniden kopyalama, terminale yapıştırma, komut olarak kaydetme ve sabitleme sunar.
- En fazla 200 girdi 30 gün, 50 sabitlenmiş girdi süresiz saklanır. Ayarlar → Güvenlik ve Kasa bölümünden kapatılabilir veya temizlenebilir.
- Parolalar, özel anahtarlar, belirteçler, tek kullanımlık kodlar, komut içindeki kimlik bilgileri, parola istemine yapıştırılan metinler ve parola yöneticilerinin gizli işaretlediği pano içerikleri kaydedilmez. GNOME Wayland’de bu denetim yapılamadığı için başka uygulamalardan yapıştırılan metinler kaydedilmez; uygulama içi kopyalar kaydedilir.

### Güvenlik

- Profil düzenleyicide kopyalanan TOTP kodu, pano hâlâ aynı kodu tutuyorsa 30 sn sonra panodan silinir.
- Güvenilmeyen bir dosyadan içe aktarılan grup varsayılanları bu kasadaki bir kimliği kullanamaz. İçe aktarılan sunucular yerel kimlik bilgilerini alamaz.

### Uyumluluk

- Kasa daha eski bir sürümle açılıp kaydedilirse hiçbir oturuma bağlı olmayan kimlikler, grup varsayılanları ve kullanıcı adını yalnızca gruptan alan oturumların oturum bilgileri kaybolur. Kimliğe bağlı oturumlar bilgilerin bir kopyasını tuttuğundan eski sürümde de bağlanır, yalnızca bağlantı kaybolur.

## [0.9.21]

### Güncellemeler

- Bir güncelleme indirilirken, indirildikten sonra veya kurulduktan sonra yapılan denetim artık sunucuya da sorar. Sonradan yayımlanan sürüm yeniden başlatmadan bulunur.
- İndirilmiş ama kurulmamış paketin yerini daha yeni sürüm alır. Arka planda indirme açıksa yeni sürüm indirilir. Süren indirme kesilmez, denetim indirme bitince yapılır.
- Güncelleme kurulduktan sonra daha yeni bir sürüm çıktıysa pencere ve Ayarlar bu sürümün yeniden başlattıktan sonra sunulacağını belirtir.
- Güncelleme penceresindeki metin pencere kenarından taşmaz, alt satıra geçer. Sürüm notları Markdown işaretleri olmadan gösterilir ve uzun bağlantılar bölünür. İndirme çubuğu temaya uyar.

### Bağlantılar

- Sunucu istatistiklerinde dinlenen portların `-L` düğmesi, 1024 altındaki bir portu (ör. 80, 443) yerelde dinleme izni yoksa port + 8000 üzerinde açar (80 → 8080, 443 → 8443). Düğme kullanılan yerel adresi gösterir. Port kullanımda gibi diğer hatalar eskisi gibi bildirilir.

### Dosya sürümleri

- Yerleşik veya harici düzenleyicide kaydedilen uzak dosyaların önceki içeriği saklanır. Her düzenleme oturumu Geçmiş’te “Dosya düzenlendi” kaydı olarak, eklenen ve silinen satır sayısıyla görünür.
- Geri yükle, sunucudaki güncel dosyayı geri dönülecek sürümle yan yana karşılaştırır. Dosya sonradan başka biri tarafından değiştirildiyse, silindiyse, ikili dosyaya dönüştüyse, oturum başka bir sunucuyu gösteriyorsa veya yalnızca satır sonları farklıysa bu belirtilir. Geri yükleme de Geçmiş’e eklenir ve geri alınabilir.
- Sürümler kasa anahtarıyla şifreli olarak yalnızca bu cihazda 30 gün saklanır. Ayarlar → Dosyalar ve Aktarımlar → Dosya sürümleri bölümünden kapatılabilir veya temizlenebilir.

### Geçmiş

- Geçmiş’teki her geri yükleme (sekme, ayar, oturum, oturum düzenlemesi, kod parçası, grup) önce neyin değişeceğini gösterip onay ister. Parola ve anahtar değerleri gösterilmez.
- Farklar yan yana gösterilir ve 500 satır sınırı kaldırıldı. Değişmemiş satırlar daraltılır.

### Dosya yöneticisi

- Bir klasörü Enter ile açtıktan hemen sonra filtrelemek için yazılan harfler artık kaybolmaz. Yazılan metin yeni klasör yüklenince ona uygulanır.
- Yerleşik düzenleyici artık CRLF satır sonlarını ve BOM’u korur. Önceden her kayıt dosyayı LF’ye çeviriyordu.
- FTP, S3 ve sudo ile kaydetmeden önce dosyanın sunucuda değişip değişmediği denetlenir. Değiştiyse iptal, yeniden yükleme veya üzerine yazma seçilebilir.
- Harici düzenleyiciyle (SFTP) düzenlenen dosya sunucuda değiştiyse artık sessizce üzerine yazılmaz. Otomatik yükleme durur ve farklar incelemeye açılır. İkili dosyalarda üzerine yazmak veya düzenlemeyi bitirmek seçilebilir.
- Yeni “Uzak dosyalar için düzenleyici” ayarı çift tıklama ve Enter’ın dosyayı yerleşik düzenleyicide mi, harici düzenleyicide mi açacağını belirler ya da her seferinde sorar. Yerleşik düzenleyicideki “Harici düzenleyicide aç” düğmesi kaydedilmemiş değişiklikleri sorar.

## [0.9.20]

### Dosya aktarımı

- Eşitleme önizlemesinde alt klasörleri yerelden uzağa veya uzaktan yerele karşılaştırabilirsiniz. SFTP’de hedefteki fazla öğeleri silmek ayrıca onay gerektirir.
- SFTP ve FTP/FTPS aktarımından sonra SHA-256 değerlerini karşılaştırabilirsiniz. Sunucuda SFTP için `sha256sum` veya `shasum`, FTP için SHA-256 destekli `HASH` gerekir.
- Kayıtlı profillerin yarım kalan aktarımları yeniden açılışta onayla kuyruğa alınır. Yüklemeler baştan başlar. Taşımanın silme adımı geri yüklenmez.
- SSH profillerinde 64 MiB ve üzeri tek dosya yüklemeleri için bir, iki veya dört SFTP kanalı seçilebilir. Varsayılan tek kanaldır. Yarım kalan dosyalar tek kanalla devam eder.
- SFTP’de sunucu destekliyorsa dosya değiştirilmeden önce `fsync` çağrılır. Uyumluluk modu daha küçük paketler ve tek kanal kullanır. Yerel ve SFTP kopyalarında güvenli göreli sembolik bağlar isteğe bağlı korunur.
- SFTP ve WebDAV boş alanı gösterebilir. WebDAV, destekleyen sunucularda ETag denetimi ve değişiklik zamanı aktarımı yapar. Nextcloud’da büyük yeni dosyalar parçalar halinde yüklenir. Taşıma sırasında yeni oluşan hedefin üzerine yazılmaz.
- S3 geçici hatalarda yeniden dener, toplu siler ve büyük dosyaları parçalı yükleyip kopyalar. HTTPS kullanan kayıtlı profillerde yerel AWS kimlik bilgileri onayla kullanılabilir.
- S3 liste sınırı, uzak aramada kesilen sonuçlar ve SFTP’de işlenemeyen dosya adları bildirilir. FTP profillerinde Latin-1 seçilebilir.

### Terminal ve bağlantılar

- Yerel ve SSH terminallerinde ZMODEM isteği algılanır. Aktarım için düğmeye basıp tek dosya seçmeniz gerekir. CRC-16 kullanılır, 4 GiB altındaki dosyalar desteklenir. İndirme mevcut dosyayı değiştirmez.

- OSC 133 kullanan kabuklarda `Ctrl+Shift+Up` ve `Ctrl+Shift+Down` komutlar arasında geçiş yapar. Son komutun çıktısı kopyalanabilir ve başarısız komutlar işaretlenir.
- Sekmeler OSC 9;4 ilerlemesini gösterir. OSC 9 ve 777 bildirimleri, Unicode grafemleri, Sixel ve iTerm2 görüntüleri isteğe bağlıdır. Mod 2031 destekleyen uygulamalar tema değişimini alabilir.
- Komut taslağını seçili sekmelere veya profil etiketine göre gönderebilirsiniz. Kaydırma geçmişi isteğe bağlı olarak yerelde şifreli saklanır.
- SSH sekmesi aynı bağlantıda çoğaltılabilir. Sunucu sertifikaları `known_hosts` yetkililerine göre doğrulanır. Anahtar değişim yöntemi araç çubuğunda görünür. Yönlendirilen SSH ajanında her imza için onay gerekir.
- OpenSSH ile yerel FIDO2 anahtarları üretilebilir. Bağlantıda kullanmak için anahtarı SSH ajanına yükleyin.
- Tünellerde canlı trafik sayaçları bulunur. Dinamik yönlendirme SOCKS5 ve HTTP CONNECT kabul eder.
- Seri bağlantılarda özel baud, Linux by-id yolları, yeniden bağlanma, onaltılık görünüm, satır sonu seçimi, yerel yankı ve hat denetimleri eklendi. Linux ve Windows’ta Mark/Space paritesi seçilebilir.
- Telnet profillerinde TTYPE, NEW-ENVIRON USER ve RFC 2217 ayarlanabilir. AYT, IP ve BRK komutlarına terminal menüsünden erişilir.

## [0.9.19]

- **VNC**: with a lossy (JPEG) quality, the screen is refreshed once losslessly after 1.5 s without changes, so text is sharp again. A blinking text cursor does not count as a change.
- **RDP multi-monitor**: a remote window can now be dragged from one monitor to another; before, the pointer stopped at the edge of the monitor where the drag started. With monitors of different scaling the pointer may drift during the drag and snaps back on release.
- **RDP**: FreeRDP composes the screen again by default, to stop stale or overlapping text after fast scrolling. GPU H.264 decoding is now an experimental setting (Settings, Terminal, Remote desktop).
- **RDP**: a session that no tab, wall preview, recording or monitor window shows asks the server to stop sending frames, which saves bandwidth and CPU.
- **Remote desktop**: new setting to invert the scroll direction in RDP and VNC.
- **RDP profiles**: choose the security protocol (automatic, NLA only or TLS only; `.rdp` files map `enablecredsspsupport:i:0` to TLS) and allow legacy TLS for Windows 7 / Server 2008 hosts with the FreeRDP 3 engine.
- **RDP profiles**: RD Gateway (signs in with the session credentials; its certificate must be trusted by the system, and it cannot be combined with a jump host or the IronRDP engine), printer and smart card redirection, admin (console) session, start program and load balance info for the FreeRDP 3 engines, also read from and written to `.rdp` files.
- **RDP multi-monitor**: with the FreeRDP 3 engine, a multi-monitor profile now starts the session with the full monitor layout instead of resizing after connect, so servers without Display Control (Windows 7, some xrdp) also get one window per monitor. Importing a `.rdp` file that sets a gateway, start program, admin session or device redirection shows a reminder to review them.

## [0.9.18]

- **RDP and VNC**: fixes dropped key releases, drags, clipboard, reconnects and recording shutdown under heavy traffic. Locking the vault now stops remote display, input and clipboard transfer.
- **VNC**: optional VeNCrypt X.509 support in profiles. The client now handles the server-side cursor and, on supported single-screen sessions, resolution changes. Fewer needless full-screen refreshes in Tight streams.
- **RDP**: the Linux DEB and RPM packages ship a FreeRDP 3 bridge; when it cannot be loaded the tab opens with IronRDP. Fixes multi-monitor layout, hardware decoding and device redirection in view-only mode. Monitor windows now receive only their own area for H.264 (YUV) and batched frames too.
- **Session info** shows the display queue, dropped messages and percentiles of the time from input to the first painted frame.
- **Remote desktop**: background RDP/VNC tabs no longer upload frames to the GPU or decode JPEG tiles; the screen is repainted once when the tab (or the desktop wall) shows it again. Native RDP audio keeps at most 250 ms queued, so latency cannot build up.
- **Theme**: switching between light and dark no longer crashes the window on WebKitGTK 2.54 with `WEBKIT_DISABLE_DMABUF_RENDERER=1` (common on NVIDIA and in VMs); the switch uses a CSS transition instead of the View Transitions API.

- **Desktop keyboard**: Alt+Tab, Super and other system shortcuts now reach the remote desktop right after entering fullscreen (the remote screen gets focus; before, it needed a click first). Shortcuts are captured in windowed mode too, and in multi-monitor windows. Fullscreen now uses the app window, so Escape and the F key no longer leave fullscreen and reach the remote instead. One desktop tab can no longer release another tab's capture, and a failed capture is reported once.
- **Desktop keyboard**: Ctrl+Alt+Home works again in the real app (it releases the keyboard and, in fullscreen, focuses the toolbar).
- **RDP**: fixes torn, partly stale screens under heavy screen activity (0.9.17 regression with the built-in engine): once a frame has to be dropped, the stream now skips frames until it catches up and then repaints the whole screen, instead of letting new frames in so the repaint never came.
- **RDP**: a held key (e.g. Alt in Alt+Tab) no longer sends a release on every auto-repeat with the built-in engine; key releases are no longer dropped when the input queue is full (no stuck keys); with the "Auto" keyboard layout, the layout is now picked from the system language instead of the server default, so Turkish and AltGr characters come out right.

## [0.9.17]

Remote desktop reliability and VNC performance: VNC Tight (with JPEG) and ZRLE encodings, automatic VNC image quality, UTF-8 VNC clipboard, a self-healing RDP frame stream, smoother touchpad scrolling and more session stats. Existing profiles and vaults load unchanged.

- **VNC**:
  - Tight (JPEG, palette, gradient, fill) and ZRLE encodings use far less bandwidth than Zlib/Raw. JPEG tiles are decoded by the WebView off the main thread and drawn in arrival order.
  - Image quality follows the measured link speed (lossless, high, low bandwidth) and can be fixed per session from the session info popover.
  - The clipboard is sent as UTF-8 when the server supports the extended clipboard (for example TigerVNC), so non-Latin text arrives intact in both directions.
  - Session info shows server updates per second, wire bandwidth, encoding and quality.
- **RDP**:
  - A full frame queue no longer closes the loopback stream: frames are dropped and the whole screen is repainted once the queue drains. If the stream does close, it reconnects with backoff.
  - Monitor windows receive only their own area of the remote desktop, and their resources are released when the window closes.
  - The DPI scale follows the window to a monitor with another scale factor.
  - View-only is enforced for input, recording errors are reported, and the embedded-engine fallback is explained.
- **Input**: touchpad scrolling accumulates small movements instead of sending a full wheel notch each time; a new **Scroll speed (RDP/VNC)** setting.
- **Stats & fullscreen**: latency, jitter and stream reconnects in session info. The fullscreen toolbar shows FPS and latency, has a shortcut-capture toggle, and `Ctrl+Alt+Home` moves keyboard focus to it.
- **Recording**: browser recordings are written to disk while recording instead of being held in memory.
- **Development**: `npm run dev:isolated` runs a separate dev app (own identifier, port and keychain entry) next to the installed app.

## [0.9.16]

Major Remote Desktop (RDP & VNC) upgrade: embedded 60 FPS hardware-accelerated `libfreerdp3` H.264/AVC444 engine with native audio, multi-monitor span, bidirectional text & image clipboard, dynamic resolution, WebGL2 GPU YUV rendering, screen recording and screenshot annotation, and full UI/UX polish. Existing profiles and vaults load unchanged.

- **High-performance embedded RDP engine (`libfreerdp3` + WebGL2 GPU YUV)**:
  - In-tab RDP sessions automatically use embedded `libfreerdp3` when installed (Linux/macOS, with automatic pure-Rust `ironrdp` fallback on Windows or when `libfreerdp3` is absent).
  - Supports MS-RDPEGFX `AVC444v2` / `AVC444` / `AVC420` H.264 decoding via `libavcodec` (with optional VA-API / CUDA / VDPAU / VideoToolbox / D3D11VA hardware decode and automatic CPU fallback) rendered directly to WebGL2 via GPU YUV420/YUV444 FBO shaders and zero-copy vectored localhost WebSocket streaming.
  - Pixel-exact `REGION16` dirty-surface synchronization keeps `SurfaceToCache`, `CacheToSurface`, `SolidFill`, `ClearCodec`, and GPU `SurfaceToSurface` scrolling artifact-free and strictly ordered.
  - Real wire network bandwidth, server frame rate, active codec, and hardware-decode status are shown in the session info popover.
- **Audio & microphone**:
  - Native Windows 11 / Server RDP audio playback (`rdpsnd` SVC & `AUDIO_PLAYBACK_DVC` DVC) and optional microphone redirection (`audin`) with zero-click per-tab mute/unmute.
- **Multi-monitor & dynamic resolution**:
  - Automatic display resize (`DISP` dynamic resolution) matches the tab or fullscreen viewport, with HiDPI scaling presets and smart zoom/pan.
  - Span RDP sessions across multiple real local monitors (secondary monitor windows use GPU UV cropping with matched monitor geometry and clean exit).
- **Clipboard, files & input**:
  - Bidirectional text and image (`PNG` / Windows `CF_DIB`) clipboard sync (`CLIPRDR`), plus shared folder mapping (`RDPDR`) and `.rdp` file import/export.
  - Fullscreen keyboard capture grabs `Alt+Tab`, `Win+L`, and system shortcuts cleanly (with `Ctrl+Alt+Home` release hint), plus server cursor shapes (`rdpPointer`), Shift+Right-Click lock sync, and extended special-key menu.
- **Capture, recording & UI/UX**:
  - Configurable default media save directory in Settings (with OS Videos default) and clickable save toast to open captures immediately.
  - Built-in MP4 screen recording (`ffmpeg`), screenshot annotation overlay, multi-session Desktop Wall overview, pop-out & dock-back tab controls, and full localization across all 10 languages.

## [0.9.15]

New protocols and remote AI agent support: S3, WebDAV/WebDAVS, VNC and RDP sessions (VNC and RDP optionally through an SSH jump host), pasting clipboard images into SSH sessions, custom SSH ProxyCommand, private keys stored in the vault, container and service tabs in server stats, and many transfer and UI fixes. Existing profiles and vaults load unchanged.

- **Security**:
  - RDP verifies the server's TLS certificate. An untrusted certificate is shown with its host, reason and SHA-256 fingerprint and, once confirmed, pinned for that host and port in the vault (like FTPS); a changed certificate shows a warning that must be confirmed.
  - VNC and RDP view-only mode is enforced by the backend too: while it is on, pointer, keyboard and clipboard input never reaches the remote desktop.
- **S3 and WebDAV**: new S3 / S3-compatible (AWS Signature V4, custom endpoint and region, optional bucket, path-style addressing for MinIO and self-hosted servers) and WebDAV / WebDAVS (optional base path) profiles open in the dual-pane file manager with the transfer queue. Secret keys and passwords can be saved in the vault.
- **VNC and RDP**: new remote desktop profiles open as tabs, directly or through a saved SSH profile as jump host (tunnelled in memory, no local port is opened). RDP supports an optional Windows domain and Network Level Authentication; VNC supports password authentication. The toolbar has Fit / 1:1 scaling, view-only, special keys (Ctrl+Alt+Del, Super), screenshot to PNG and fullscreen; VNC can also send the clipboard and refresh the screen.
- **Protocol picker and quick connect**: the new session dialog groups protocols into Terminal, File transfer and Remote desktop. Quick connect and the command palette accept `s3://`, `webdav://`, `webdavs://`, `vnc://` and `rdp://`.
- **Images for AI agents over SSH**: pasting an image (with no text) into an SSH pane uploads it to `/tmp/xaxa-paste-<id>.<ext>` on the server (owner-only permissions) and pastes that path into the same pane, so AI coding agents on the server can open it. The uploaded files are deleted when the connection closes. With Windows-style `Ctrl+C` / `Ctrl+V` on, `Ctrl+V` in a local pane with no text on the clipboard now reaches the program, so a local agent can read a clipboard image itself.
- **SSH**:
  - Custom ProxyCommand per profile (for example `cloudflared access ssh --hostname %h`, AWS SSM or `nc`), with `%h`, `%p`, `%r` and `%%`. `~/.ssh/config` import now keeps other ProxyCommands too (`ssh -W` still becomes a jump host).
  - A private key can be imported or pasted into the encrypted vault, so the profile works on every device that opens the vault without a local key file. Storing only the key path remains the default.
  - X11 forwarding also reaches local X servers that only listen on the Linux abstract socket (for example WSLg, where `/tmp/.X11-unix` is read-only).
  - The "Install public key" (`ssh-copy-id`) button is back, and it can no longer hang while opening the channel.
- **Server stats**: Containers (Docker / Podman) and Services (systemd) tabs with one-click Shell and Logs buttons that run the command in the terminal.
- **Editor**: saving a remote file without write permission offers "Save with sudo".
- **Fixes**:
  - S3 and WebDAV downloads write to a part file and replace the target only when complete, so a failed or cancelled download no longer truncates the existing local file. Cancel stops S3 and WebDAV transfers, and Pause is no longer offered for them because they cannot resume. Relative local paths are rejected.
  - Command history is no longer wiped when the history file cannot be read, including during a password change.
  - VNC and RDP sessions that close right after connecting no longer leave their SSH jump connection open.
  - A write error from a replaced or stopped session log no longer marks the new recording as failed.
  - SCP download part file names stay within the file name length limit.
  - IPv6 hosts are shown in brackets in S3 endpoints and `host:port` tab titles.
  - The blue pane color stripe is visible again; dragging a file manager column edge ends cleanly when the pointer is lost; key generation inputs survive the panel being reopened.
- **UI and accessibility**: loading states of file panes, history and SSH config import are announced to screen readers, every profile field error is announced, and missing SFTP, WebDAV, S3, VNC and RDP error messages are translated in all 10 languages.
- **Dependencies**: added `ironrdp` (RDP), `reqwest` and `quick-xml` (S3 and WebDAV) and `des` (VNC authentication); the hand-written SHA-1 used for TOTP and hashed `known_hosts` is replaced by the `hmac` and `sha1` crates. `ironrdp` 0.13 still pulls in older `rsa`, `crypto-bigint` and `curve25519-dalek` versions with known advisories (RUSTSEC-2023-0071, RUSTSEC-2026-0387, RUSTSEC-2026-0620); none of the affected code paths is used by the password-based RDP client or built with a stable compiler, and they will go away with the next `ironrdp` release.
- Quality: shared code paths for connections, transfers and dialogs (no intended behavior change), many new app tests, and a faster parallel end-to-end test suite.

## [0.9.14]

Security and polish release: resetting the vault now closes every live session, FTPS certificates are pinned by fingerprint, SFTP saves never truncate a file in place, deb/rpm installs learn about new versions, and many sidebar, settings and status bar fixes. Existing profiles and vaults load unchanged.

- **Security**:
  - Resetting the vault from the lock screen closes all open terminals, SSH, SFTP and FTP sessions, port forwards, X11 forwarding and external edits. Before, reset followed by creating a new vault gave access to the previous owner's live sessions without the old password.
  - FTPS/FTPES: accepting an invalid certificate now pins its SHA-256 fingerprint for that host and port (stored in the vault, like SSH host keys) instead of accepting any certificate for the rest of the tab. The prompt shows the host, the reason (unknown CA, expired, wrong hostname) and the fingerprint; a changed certificate shows a warning that must be confirmed. Valid certificates still connect without a prompt.
  - SFTP: saving a text file into a folder that is not writable is refused and the file stays unchanged, instead of being overwritten in place (a disconnect mid-write could leave it empty or partial). When a replace fails and its rollback fails too, the error names the backup file.
- **Updates on Linux packages**: `.deb` and `.rpm` installs now check for updates (with the same consent and setting) and show the new version with an "Open release page" button to download the new package. They still never download or install by themselves.
- **Report a bug**: a bug button in the status bar (and the command palette action) opens a prefilled GitHub issue form with only the app version and OS. Nothing is sent automatically.
- **Sidebar**: a plain click selects a single host without opening the bulk bar, which now appears for two or more selected rows (Ctrl/Cmd+click, Shift+click, Shift+arrows, Ctrl+A). Clicking empty space clears the selection, hidden rows (search, collapsed group, deleted) leave it, and arrow keys reach collapsed group headers. The session list shows a loading state and an error with Retry.
- **Settings**: the settings dialog keeps one fixed size across categories; only its content scrolls, starting at the top for each category.
- **Context menus**: only long menus (more than 15 items) show the filter box; short menus such as the session menu open without it. Focused menus support first-letter type-ahead.
- **Undo and workspaces**: Undo toasts for resetting all shortcuts, deleting a highlight rule or a file manager bookmark, and clearing recent sessions. Workspaces are deleted with Shift+Enter (with Undo) instead of Shift+click, a taken name gets a number instead of being overwritten, and the toast says when the 20-workspace limit dropped the oldest one.
- **Status bar and UI**: the status bar fits narrow tab windows (text truncates, secondary buttons hide), multi-exec buttons say what they do, and the "connection lost" toast closes once auto-reconnect succeeds. Workspace, expect rule and status bar texts are translated in all languages, expect rule fields have accessible names, and right-to-left layouts mirror forwarding arrows and the toast timer.
- **Dependencies**: updated `russh` (0.66; same key exchange and cipher order, no CBC or SHA-1 key exchange), `aes`, `sha2` and `windows`.
- Release and CI hardening: releases are built only from commits on main that passed CI.

## [0.9.13]

Command line and link launcher, workspaces, serial, SCP and expect support, UX guardrails for production servers, and portable and package-manager builds. Existing profiles and vaults load unchanged.

- **Launcher**: open sessions from the command line (`--profile <name>` with optional `--sftp`, `--local`, or `ssh` / `sftp` followed by `user@host[:port]` with `-p`, `-l`, `-i`) or from `ssh://`, `sftp://`, `ftp://`, `ftps://`, `ftpes://` and `telnet://` links. XAXA Terminal registers as a handler for `ssh://`, `sftp://` and `telnet://` links (on Windows without overriding the current default). Requests wait until the vault is unlocked.
- **Workspaces**: save the open tabs and pane layout as a named workspace and reopen or delete it from the command palette.
- **Serial profiles**: serial ports can be saved as profiles (baud rate, data bits, parity, stop bits, flow control) and logged automatically like SSH and Telnet.
- **Expect / auto-respond**: per-profile rules send a response when a text pattern appears in SSH, Telnet or serial output, once or repeatedly.
- **SCP fallback**: the SFTP side panel falls back to SCP on devices without an SFTP subsystem.
- **Production guardrails**: panes of red-tagged hosts show an accent bar, are not added to multi-exec automatically, and confirm risky or multi-line pastes.
- **Server stats**: listening TCP ports are listed with one-click `-L` port forwarding.
- **Terminal path actions**: open a selected remote path in the external editor or download it over SFTP.
- **Identity presets and snippets**: the profile dialog offers the username, authentication and key of existing profiles as reusable identity presets; snippets that match the host's tags or group are ranked first.
- **Synced vault**: external changes to `vault.xaxa` (for example from a sync folder) are merged and reloaded live.
- **UI/UX**: refreshed look across the sidebar, tabs, dialogs, transfers and toasts ("Dismiss all"), theme changes use a View Transition (skipped with reduced motion), a resizable transfer list with retry counts, and a "Load into form" action for port forwards. The interface size and accent color settings were removed.
- **Packaging**: a Windows portable zip (the vault and history stay in a `data` folder next to the executable; in-app updates are off), and Homebrew, Scoop and Winget manifests attached to each release. A SignPath.io code signing step is prepared but not active yet, so 0.9.13 builds are unsigned.

## [0.9.12]

UX release: bulk actions, tags and notes for hosts, a footer drawer (snippets, history, transfers, connections, What's new), an encrypted local history with Restore, terminal tabs that move to their own window, and many file manager, keyboard and accessibility improvements. Existing profiles and vaults load unchanged.

- **Changed shortcuts**: Ctrl+Shift+W closes the tab and the new Ctrl+Shift+X closes the pane; Ctrl+Shift+D always splits right and Ctrl+Shift+O splits down; Ctrl+Shift+Y reopens the last closed tab. Also new: rename tab (Ctrl+Shift+F2), move tab (Ctrl+Shift+PageUp/PageDown) and the shortcut list (Ctrl+Shift+H). Shortcuts you changed yourself win over new defaults.
- **Sidebar and hosts**:
  - Select several hosts to open them all (as tabs or tiled), edit shared fields and tags, move them to a group or delete them, from an Actions… button, group menus or keyboard shortcuts.
  - Host tags and notes, shown as chips and searchable with `tag:`.
  - Deleting a profile no longer asks for confirmation: it hides at once and an Undo toast (or Ctrl+Z) brings it back. Deleted profiles also go to a profile trash.
  - Context menus have submenus, disabled items and a filter for long menus. Home has a getting-started checklist and can clear recent sessions.
- **Footer drawer**: Snippets, History, Transfers, Connections, What's new (with a release notes link) and GitHub open from the status bar. Snippets moved here from the sidebar.
- **History and restore**: activity is recorded to an encrypted local history in the vault and can be restored from the History panel (a disabled Restore says why). Vault exports include settings; importing applies them only when you opt in.
- **Tabs and terminal**:
  - Drag a terminal tab out to move it to a new window with its live session, and back. Tab windows are not restored on the next launch.
  - Tabs keep the session name; titles set by programs (OSC) are opt-in and off by default.
  - Telnet hosts open in split panes. Pasted bracketed-paste markers are stripped, and OSC 8 links go through the same Ctrl/Cmd+click check as other links.
- **File manager**: keyboard navigation with type-ahead, compare, bookmarks with a star in the path bar, better drag and drop, owner ids, symlink targets and "Show in file manager". Ctrl+D and Tab stay in the file manager. Images can be previewed over FTP (size-capped), and quick look previews local images.
- **Settings and app**: a settings file with reset, UI scale, accent color and setting search. SFTP/FTP tabs show why they disconnected, and the vault locks after the OS sleeps.
- **Accessibility**: dialogs are named by their heading and start focus in their content; error toasts stay until dismissed and have a Copy button.
- **Security**: connect once to an unknown host without saving its key, and host key prompts name the jump host they belong to. Updated `p521` and `ecdsa` for a published advisory.
- **Protocol fixes**:
  - FTP: a download's part file is kept on 425/426 and synced before the rename; names keep leading and trailing spaces in LIST output; names skipped as unsafe in a folder download are reported, like SFTP.
  - SFTP: an upload cut off mid-write keeps its part file; temp and part file names stay within 255 bytes.
  - Folder transfers report links and special files they skip.
  - Telnet: a bare CR is sent as CR NUL, and TCP keepalive ends sessions whose peer vanished.

## [0.9.11]

Feature release: SSH sessions can forward X11 (`-X` / `-Y`, with an X server such as VcXsrv or X410 on Windows), SSH and Telnet sessions can be logged automatically to timestamped files, and keyword highlighting colors matches in terminal output with optional notifications from background tabs. All three are off by default; existing profiles and vaults load unchanged.

- **Automatic session logs**: SSH and Telnet sessions have a new "Log sessions automatically" option (off by default). Every connection is recorded from its first byte to `<session name>_<YYYY-MM-DD_HH-MM-SS>.log` in the log folder (Settings › Terminal, which shows the full path; default `logs/sessions` in the app's local data folder), as plain text with an optional `[YYYY-MM-DD HH:MM:SS]` prefix per line (on by default) or raw output. Each reconnect or restart starts a new file; existing files are never overwritten. If the log file can't be created within 10 seconds, the shell doesn't open and the error names the folder and how to fix it. The recording badge's tooltip shows the log file. Logs are not encrypted and may contain sensitive output; on Linux and macOS they are readable only by you (0600). Serial ports have no saved sessions and are not logged automatically; manual recording works as before.
- **Keyword highlighting** (Settings › Terminal or the command palette, off by default): rules (comma-separated words with a whole-word option, or a regex; match case; a color from the terminal palette) color matching words in terminal output, with defaults for errors, warnings and success. Rules can be reordered (higher wins on overlap), errors are shown inline, and a preview line shows the result. Regexes run in a background worker: one that takes too long is turned off instead of freezing the terminal. A rule can also send a desktop notification when new output matches in a background tab (at most once per 30 s per tab). Output, copy, session logs and recordings are unchanged; full-screen programs (vim, less, htop) and text the program already colored are not recolored.
- **SSH X11 forwarding**: new per-profile "Forward X11 (-X)" option (off by default) with an optional "Trusted (-Y)" mode, like OpenSSH. The server only gets a random fake cookie; each X11 connection must present it before the real cookie (in -X mode an untrusted one from `xauth`, made once per connection) is passed to the local X server. -X never falls back to trusted access. Works through ProxyJump and in split panes. Unix sockets, TCP displays and XQuartz launchd sockets are supported. Windows has no built-in X server: install one such as VcXsrv, X410 or Xming (new "X11 display" setting, default `127.0.0.1:0.0`). On Windows, ticking X11 forwarding preselects trusted mode, because those X servers usually come without xauth, which untrusted mode needs. `ForwardX11` / `ForwardX11Trusted` from `~/.ssh/config` and PuTTY's X11 forwarding flag are imported (trusted preselected on Windows); trusted mode is cleared when importing a vault export.
- Home tagline is back to the brand signature "Your server. Direct." (Turkish: "Sunucun. Doğrudan.").

## [0.9.10]

Brand and fix release: the app moves to the XAXA brand v3 colors, logo and icons, the blank white window after Windows login or an update is fixed, and FileZilla imports no longer force TLS. No change to transfers, connections or the vault.

- **Windows: blank window at startup**: the main window could stay white after starting at login or relaunching after an update until the tray or taskbar icon was clicked. WebView2 native occlusion tracking is now disabled for the main window.
- **FileZilla import**: sites using FileZilla's default "Use explicit FTP over TLS if available" are imported as plain FTP instead of FTPES, so servers without TLS connect after import. "Require explicit FTP over TLS" still imports as FTPES.
- **Brand v3**:
  - UI colors follow the XAXA color system v3 (status tones, lines and washes, form control borders at 3:1 or more, Signal Pink focus and accents in dark). Connection dots, progress and strength bars, the broadcast ring and invalid field borders use the brand indicator tones.
  - New terminal ANSI palettes (Ink for light, Obsidian for dark); pink is only used for the cursor.
  - New logo geometry for the app icons, favicon, Home, lock screen and README.
  - Brand terminal, server, SFTP and info icons; SFTP/FTP sessions get their own icon in tabs, the sidebar, the command palette and Home.
  - Tray menu and close-to-tray help say "XAXA Terminal"; Home shows the tagline "Your terminal. Direct." (Turkish: "Terminalin. Doğrudan.").

## [0.9.9]

Layout fix release: the file manager, toolbars and dialogs no longer squash, cut or misalign controls in narrow windows and panes. No change to transfers, connections or the vault.

- **File manager**:
  - Fixed the Name column shrinking to a few letters in a narrow pane on Linux (WebKitGTK), a regression in 0.9.8.
  - Path breadcrumbs fold the leading folders into "…" (click to go there) and keep the current folder readable instead of cutting every segment.
  - The local and remote panes keep the same height and alignment: one row of actions and one row for the filter. In a narrow pane, New file/folder, Upload and Find on server move to a "⋯" menu.
  - Bookmarks (list, Open, Add, Remove) wrap as one group; the list is no longer squashed to two letters.
  - The transfer list takes less height in short windows.
- **Server stats bar** hides items that do not fit as a whole (in priority order) instead of cutting text such as uptime or speed in half; everything is still in the details popover.
- **Terminal**: the search bar and the "Connection lost" / reconnect cards fit in narrow split panes.
- **Tabs**: titles stay readable with many tabs open (the close button of inactive tabs shows on hover and takes no room), and the active tab scrolls into view when the window shrinks.
- **Sidebar**: the Snippets and Local terminal sections share at most 40% of the height, so the session list is no longer squeezed.
- **Home**: the action cards show their descriptions again instead of raw translation keys.
- **Dialogs**: Settings keeps one height across categories and aligns the shortcut list; port forwarding drops to one column in a narrow window; long context menu labels are cut with the full text on hover; the `~/.ssh/config` tab reads correctly in Arabic.
- **Primary buttons** use a deeper pink with white text (5.6:1 contrast).

## [0.9.8]

Transfer clarity release: failed uploads and downloads say what went wrong and what to do, the transfer panel shows queue state at a glance, and FTP folder uploads no longer stop at the first refused file. No change to integrity checks or the vault.

- **Readable errors (FTP, SFTP, local disk)**:
  - FTP replies are named instead of shown raw: 553 "server refused to create this file (no write permission or name not allowed)", 550 permission denied or not found, 552 quota, 452 server disk full, 450 file busy, 421 server closed the connection, 530 not logged in, 554 cannot resume. The server's own reply is kept next to the explanation. This applies everywhere errors appear (transfers, delete, rename, new folder, permissions).
  - SFTP servers reporting a full disk, quota or read-only file system get their own messages; a full local disk and (Windows) a file locked by another program are named too.
- **Transfer panel**:
  - Filters: All / Active / Queued / Failed / Completed with counts; the header shows overall progress, live speed and time left, and a failed count.
  - A folder transfer where only some files failed is shown as partial ("4,267/4,273 · 6 failed") with the reasons grouped ("Permission denied ×4 · Quota exceeded ×2") instead of a red error.
  - Expanding a row shows the explanation, the server reply, the failed files and actions: retry only these files, retry from zero, show in folder, copy details for support.
  - Busy-server, temporary server errors and dropped connections retry automatically (2 s, 8 s, 30 s) with a countdown; permanent errors never do. Rows waiting for a reconnect say so.
  - Right-click menu, multi-select (Ctrl/Shift), keyboard navigation (arrows, Enter, Delete, R), remove single finished or failed transfers, clear completed / failed / all finished.
  - The transfer log can be filtered to errors or skipped items, searched and copied.
  - Several failures at once produce one notification instead of a toast each; failures also notify the system when the window is in the background.
  - Server-to-server copies show in both connections' panels.
- **FTP folder uploads** skip files the server refuses (550/553/450) and continue with the rest, then list what was skipped and why. A full disk, quota or session error still stops the upload, and a file that existed on the server before the upload is never deleted.
- **Conflict dialog**: marks the newer and larger side and shows how many conflicts remain for "apply to all"; files skipped by the rule are counted on the transfer.
- **Status bar** shows a transfer summary (active count, progress, failures); the command palette can retry failed and clear finished transfers.
- **File manager**: fixed names shrinking to a few letters in a narrow pane with more than 200 entries (for example after showing hidden files).
- **Windows**: the first two minutes of startup are written to `%LOCALAPPDATA%\com.xaxa.terminal\logs\startup.log` (local only) to diagnose the white window some users still see after an update.

## [0.9.7]

Adaptive networking release: transfers and connections adjust to the server and the link instead of fixed guesses, plus Windows fixes for startup and drag-out. No change to integrity checks or the vault.

- **FTP / FTPS / FTPES**:
  - Passive or active data mode is picked automatically: after connecting, a background probe times both on the transfer connection and the faster one is used and remembered per server until the app quits. A profile with active mode turned on still forces active mode.
  - Transfer connections are pooled: transfers on one server run in parallel (Settings > Transfers), and folder downloads fetch small files over several sessions. When a server refuses extra logins (421/530), the pool stays at the number it accepted. 1000 small files at 20 ms: 47 s → 15 s.
  - The global speed limit now applies to FTP as well as SFTP.
  - Fixed: after one session fell back to active mode the other stayed passive and could close the connection on its next error. The mode probe gives up on active mode after 2 s, so servers that cannot connect back keep passive mode.
  - The idle transfer connection is kept alive, the control connection uses Happy Eyeballs, and system root certificates are loaded once per run.
- **SFTP**:
  - Folder transfers keep their parallel small-file workers when a speed limit is set.
  - Recursive delete, chmod/chown, folder planning and server-to-server copies run in parallel (100 ms link: chmod 14.7 s → 2.9 s, delete 13.8 s → 2.7 s, server-to-server copy 85 s → 11 s).
  - Long links get 64 reads in flight and a 32 MiB window (100 MiB download at 20 ms: 229 → 346 MiB/s); concurrent large uploads get their own channel (4 uploads at 20 ms: 42 → 150 MiB/s total).
  - Request timeout raised from 60 s to 300 s, so downloads over very slow links no longer fail.
- **SSH and terminals**:
  - SSH, proxy, telnet and FTP connect with Happy Eyeballs (RFC 8305): a host whose IPv6 address is silently dropped connects over IPv4 within 250 ms instead of timing out.
  - SSH shell output is flow-controlled like local terminals, so large outputs no longer lose data in the terminal; beyond a 16 MiB backlog the oldest output is dropped, so Ctrl+C on a flood shows the prompt within seconds.
  - AES-256-GCM is preferred over ChaCha20-Poly1305 on x86_64 and aarch64.
  - Terminals in background tabs stop rendering until the tab is shown.
  - Server stats polling slows down for servers that answer slowly.
- **Transfers**:
  - The parallel transfer limit applies per connection, so one busy server no longer holds back the others.
  - Finished transfers show file count, size and duration; clicking a transfer opens its details (paths, status, speed, transferred files).
  - The file list refreshes once per batch of finished transfers instead of after each one.
- **Windows**:
  - Fixed the white window after starting with Windows or after an update: the window is shown once the page has loaded, and WebView2 visibility is resynced on the first show.
  - Remote files and folders (SFTP and FTP) can be dragged straight to Explorer or the desktop: the download starts on drop, shows in the transfer list and can be cancelled. Paths too long for the drag API show an error instead of closing the app.

## [0.9.6]

Performance release: transfer settings tuned from measurements against local in-process SFTP and FTP/FTPS servers. No change to integrity checks, timeouts or the vault.

- **SFTP**: folder transfers move up to 12 small files at once instead of 6; on a 20 ms link, 1000 small files transfer about twice as fast.
- **FTP / FTPS / FTPES**: transfers read and write in 256 KiB chunks instead of 64 KiB; single-file throughput on fast links roughly doubles.
- **FTP connect on firewalled servers**: when a server's passive data ports are silently dropped, the switch to active mode now happens after 5 s instead of the OS connect timeout (~21 s on Windows, 30 s elsewhere), and later connections to the same server start in active mode until the app quits.
- **Benchmarks**: ignored `cargo test` benchmarks for SFTP and FTP/FTPS, with results and method in `benchmarks/findings/13-*` and `14-*`.

## [0.9.5]

Brand release: XAXA Terminal moves to the XAXA brand system v1.0 (new mark, colors, terminal palette and icons). No change to connections, transfers or the vault.

- **Identity**:
  - New mark with an open vertical channel between the chevrons, drawn in three size tiers; app, window, tray and installer icons use it, with a hand-aligned 16 px version.
  - The home screen shows the XAXA Terminal lockup; the lock screen plays the brand opening motion once (skipped with reduced motion).
- **Colors**:
  - Ink and Paper neutrals replace the previous grays; Signal Pink is the single accent; success, warning, danger and focus colors follow the brand tokens.
  - Primary buttons, checkboxes and badges use Ink text on pink (white on pink is only 3.3:1).
- **Terminal**: XAXA Dark palette on an Ink background, pink block cursor, selection in deep pink.
- **Interface**:
  - Icons are drawn in the brand style (1.5 px stroke, square ends, sharp corners); terminal, server, check and key icons come from the brand set.
  - Section labels are lowercase mono instead of spaced capitals; motion uses the brand easing.
  - Turkish text consistently addresses the user as "sen".
- **Docs**: README header, social preview and product descriptions follow the brand ("No account. No cloud. No telemetry.").

## [0.9.4]

Feature release: FTP transfer resume and active mode, proxy passwords, TOTP autofill, more key types, serial line settings and a richer `~/.ssh/config` import.

- **FTP**:
  - Paused, retried and interrupted FTP/FTPS/FTPES transfers continue where they stopped (`REST`/`APPE`), falling back to a full transfer when the server refuses; a part is only resumed onto the same unchanged source.
  - Per-profile active mode, imported from FileZilla (`data_mode_override` and the older `PasvMode`).
  - A server that refuses `AUTH TLS` gets a clear "server does not support TLS (FTPES)" message instead of a raw reply; there is no silent downgrade to plain FTP.
- **SSH**:
  - HTTP CONNECT and SOCKS5 proxies accept a password, saved in the vault and only sent to the profile's own proxy; a missing or rejected proxy password is asked for.
  - A TOTP secret per profile fills one-time-code keyboard-interactive prompts automatically (once per attempt) and shows the current code in the profile and verification dialogs.
  - The key generator creates RSA (3072/4096) and ECDSA (P-256/P-384/P-521) keys besides Ed25519.
- **Import**: `~/.ssh/config` `LocalForward`, `RemoteForward` and `DynamicForward` become saved tunnels; `ProxyCommand ssh -W %h:%p …` becomes a ProxyJump; unsupported entries are listed per host.
- **Serial**: data bits, parity, stop bits and flow control (default 8N1, no flow control), kept on reconnect and session restore.
- **Transfers**: folder transfers skip entries that fail on their own (access denied, vanished, invalid names) and report how many were skipped.
- **Terminal**: in programs that use the mouse (tmux, vim, mc…), right-click goes to the program; Shift+right-click opens the XAXA menu.
- **Fixes**:
  - Tray Quit no longer flashes the hidden window when there is nothing to confirm; a failing confirmation dialog no longer quits over pending work.
  - Closing an FTP tab deletes a paused upload's partial file before disconnecting.

## [0.9.3]

Reliability and security release: a full audit of connection, transfer, import and vault code, with fixes for data-loss, security and platform-specific bugs.

- **Security**:
  - Remote archive extraction fails closed: listing errors, truncated listings and archives with symlinks or hard links are rejected.
  - A saved password is only used over its profile's own protocol (an SSH or FTPS password never goes out over plain FTP).
  - Known RSA host keys prefer rsa-sha2-512/256 over SHA-1 `ssh-rsa` (no false "host key changed" warning on OpenSSH 8.8+).
  - known_hosts import rejects wildcard, negated, `@cert-authority` and `@revoked` lines; `[host]:22` matches `host`.
  - Connection dialogs reset the password, save option and host-key confirmation for every queued prompt.
  - Locking the vault closes dialogs holding decrypted passwords (import, sessions, snippets) and cancels pending prompts.
  - UNC paths (`\\server\share`) are rejected for imports, the vault folder and ssh config `Include`/`IdentityFile`.
  - Server-provided names are checked before recursive delete, chmod and download; downloads no longer follow local symlinked folders.
- **Data safety**:
  - Unsaved remote editor text is counted in tab, pane and quit confirmations, including text kept after a connection drop; closing without saving no longer leaves a stale warning.
  - Quit confirmation covers macOS Cmd+Q from the app menu, counts offline external edits and saves the session before quitting.
  - Changing the vault password keeps changes synced from another device.
  - Renaming a file onto a hard link or a case variant no longer silently does nothing or overwrites another file; copying a folder into itself through a symlink is refused.
  - Parallel downloads to names that differ only in case no longer write the same file on Windows/macOS.
- **SSH**:
  - Multi-hop ProxyJump chains ask for and send each jump host's own password.
  - Dead connections are no longer reported alive after sleep or a network change; focus probes are throttled and skipped offline.
  - Disconnecting and quitting no longer hang on unreachable servers; server stats wait at most 5 s.
  - `ssh-copy-id` keeps the last key intact when `authorized_keys` has no trailing newline.
- **FTP**:
  - Implicit FTPS sends `PBSZ 0`/`PROT P`; IPv6 servers use EPSV.
  - Strict servers that ignore or reject `LIST -a` show folder contents; MLSD falls back to LIST; connection errors during login are reported.
  - Partial uploads are deleted under the transfer lock and not over a dead connection; real errors (e.g. disk full) are no longer shown as "Cancelled".
  - Long file names download correctly; refused subfolders are not created locally.
- **Transfers**:
  - Transfers resume after a reconnect even when they failed just before the disconnect, after a manual reconnect, and only once both sides of a server-to-server copy are back.
  - Speed and ETA are correct for restarted FTP transfers.
  - Files dropped on a terminal go through the transfer queue (progress, cancel, quit protection), one drop at a time.
- **Terminal**:
  - A lost flow-control acknowledgement no longer slows the local terminal down permanently.
  - Resize events apply in order; writer tasks no longer spin the CPU after a session ends.
  - Broadcast input asks before multi-line pastes and snippets.
  - Serial sessions survive a slow device and reopen reliably on Windows.
- **Keyboard and UI**:
  - Ctrl+, works on Russian, Arabic and AZERTY layouts; Ctrl+Numpad* no longer zooms; macOS Cmd shortcuts work inside the terminal.
  - Shortcut hints show your own key bindings; IME composition no longer triggers shortcuts.
  - Switching the file manager between one and two panes keeps the remote folder.
- **Import**:
  - MobaXterm: groups from `.reg` exports, IPv6 gateways, 3-field Telnet lines and key paths; Telnet passwords are no longer decrypted; UTF-8 code page systems decode ANSI files correctly.
  - FileZilla: FTP and FTPES sites, and no false "locked password" warnings.
  - ssh config files with a UTF-8 BOM keep their first host.
- **Earlier fixes on this release** (FTP reliability, data-loss guards, Windows keyboard and import gaps):
  - FTP keeps the transfer queue across disconnects, lists dotfiles, keeps idle sessions alive and imports MobaXterm/FileZilla FTP sessions.
  - Confirmation before quitting or closing tabs with unfinished transfers or edits; files dropped on an SSH terminal ask before replacing remote files.
  - Alt+1..9 go to programs in the terminal; punctuation shortcuts follow the keyboard layout.

## [0.9.2]

User-feedback release: Windows terminal mouse support, FTP transfer rework, session grouping and many terminal and file manager fixes.

- **Terminal**:
  - Mouse input now reaches WSL/TUI apps (herdr, vim, tmux, htop) on Windows 10: the installer ships Microsoft's ConPTY (`conpty.dll` + `OpenConsole.exe`).
  - Restart/reconnect keeps the scrollback instead of clearing the terminal; an ended pane restarts with Enter or R.
  - Windows-style Ctrl+C (copy when text is selected) / Ctrl+V option, on by default on Windows; middle-click paste.
  - Multi-line paste confirmation is skipped when the program uses bracketed paste (bash 5.1+, fish, zsh, vim, Claude Code).
  - Ctrl+mouse wheel changes the font size (up to 36).
  - Closing a live pane asks for confirmation; keyboard focus returns to the terminal after closing tabs.
  - Inside terminals Ctrl+1..9 go to the program; Ctrl+Alt+1..9 switch tabs.
  - Renamed tab titles survive session restore; an "All tabs" list appears when tabs overflow.
  - App shortcuts are customizable in Settings; the command palette has terminal actions (find, clear, reset, font size, rename tab, split, close pane).
- **Sessions**:
  - Multi-select (Ctrl/Shift), drag sessions onto group headers, bulk move/ungroup/delete, group rename/remove.
  - Nested groups with `/` (e.g. MobaXterm `Staging/DB`), and a name / recently-used sort option.
  - New in-app group picker replaces the browser drop-down.
  - Search matches regardless of Turkish dotted/dotless I (`linux` finds `LINUX`).
  - Quick connect accepts `host`, `host:port`, `ssh -p/-i/-l …` and saved profile names, and tries the SSH agent before asking for a password.
  - Duplicate opens the copy in the editor (saved passwords are not copied).
  - Deleting a jump host that is still in use no longer removes its saved password.
  - Snippet editor asks before Esc discards changes.
- **Import**:
  - MobaXterm sessions load automatically on Windows from `MobaXterm.ini` or the registry; passwords are decrypted only when the MobaXterm master password is entered.
  - ssh config `ProxyJump` links to imported or saved jump hosts (with a warning when it can't).
  - Clear messages when a source has no sessions or rows need a username; a failed password save no longer duplicates the profile on retry.
- **FTP**:
  - Passive data connections use the server's control address (fixes listings timing out behind NAT); network errors show their real cause.
  - Transfers run in the transfer queue on a separate connection: progress, cancel and retry, and browsing stays responsive.
  - Folder upload/download, overwrite/skip/newer-only per file, and `SITE CHMOD` permissions.
- **Files**:
  - Ctrl+F opens the filter from anywhere in the file manager.
  - Local delete moves items to the Recycle Bin/Trash (Shift+Delete deletes permanently).
  - Cut/copy/paste (Ctrl+X/C/V), inline rename (F2), drag-to-folder move in the local pane.
  - Panes return to their last folders after reconnect; sort order is remembered.
  - SFTP folder transfers apply the overwrite choice to every file; folder scanning shows progress.
- **Reliability**:
  - Restarting a session log right after stopping it no longer fails with "in use" when another process starts at the same time.

## [0.9.1]

Bug-fix and performance release: deep bug hunt fixes plus measured terminal, SSH and startup improvements.

- **Performance**:
  - Local terminal output is coalesced into fewer IPC messages (~190,000 → ~1,000 messages for 68 MB of output).
  - Ack-based flow control between xterm and the local PTY: fast output (e.g. `yes`) no longer drops data or grows the webview to gigabytes; `seq 1 2000000` renders ~4× faster.
  - SSH keystroke echo is sent immediately instead of waiting for the 8 ms batch timer.
  - ProxyJump sessions use 256 KiB packets on the jump connection (+55% throughput in local tests).
  - Non-English languages load on demand; startup JavaScript drops from 1.7 MB to 1.06 MB.
  - Fewer round trips per uploaded file (attributes set in one request, with fallback): ~12% faster small-file uploads on high-latency links.
  - Smaller per-file buffers and fewer resume-state writes for many small SFTP files.
- **SSH & Networking**:
  - Shell/PTY/subsystem requests now wait for the server's reply; a refused shell is reported instead of opening a dead tab.
  - Authentication steps have timeouts; a stalled server no longer hangs the connect dialog.
  - Early disconnects, closed tabs during authentication and concurrent reconnects of shared sessions are handled correctly.
  - Remote port forward stop keeps the tunnel record until the server confirms; cancel requests are time-limited.
  - Server stats polling retries after transient errors.
- **Terminal**:
  - Keystrokes are delivered in order (terminal writes no longer race on worker threads).
  - Automatic terminal replies and mouse input go only to the source terminal in Multi-Exec.
  - Resizes during terminal startup are no longer lost; hidden panes are excluded from Multi-Exec targets.
  - Serial port writer stops on close; session log files are locked against a second writer.
- **Files**:
  - SFTP resume verifies existing bytes before skipping or appending.
  - FTP transfers have progress-based timeouts and can be cancelled by closing the session.
  - Editor uploads detect truncated streams before replacing the target.
  - Local file operations no longer block the async runtime.
- **Security & Vault**:
  - Vault lock policy check and unlock happen under one lock.
  - All vault reads and writes are size-capped.
- **UI**:
  - Focus returns to the trigger after the layout picker and context menus close; pane shortcuts are ignored while a dialog is open.
  - The save-as-profile dialog closes with its tab.
  - The window is shown if tray setup fails at startup; the Linux tray host is re-checked on close.

## [0.9.0]

New protocols, proxy/certificate support, WinSCP import, and security/reliability hardening.

- **New Protocols & Connections**:
  - **FTP / FTPS / FTPES** file manager client with atomic `.xaxa-part` downloads, per-operation timeouts, NUL-byte text checks, and unencrypted protocol warnings.
  - **Telnet** terminal client with RFC 854/1143 option negotiation (`NAWS`, `TTYPE`, `SGA`, `ECHO`, `DONT`/`WONT` acknowledgements) and unencrypted protocol warnings.
  - **OpenSSH User Certificates** (`CertificateFile`) support in SSH profiles.
  - **HTTP CONNECT & SOCKS5 Proxy** support for SSH connections.
  - **WinSCP** (`WinSCP.ini`) session importer.
- **Security & Vault**:
  - Own synced vault merges (`vault::update`) now preserve `startup_command`, `tunnels`, and `forward_agent`, while untrusted `vault_import` files continue to strip them.
  - Rejected UNC paths in custom vault folder selection and pointer loading; removed unzeroized intermediate copy in `hex_encode`.
  - Removed `ssh_stats` from the locked-vault IPC allowlist.
  - Added Zip Slip / Tar Path Traversal checks before `ssh_remote_extract` and glob metacharacter escaping in `ssh_remote_find`.
  - Localized session log symlink refusal (`err.log.symlink`).
- **SSH, Forwarding & Platform**:
  - Added timeouts to remote port forwarding (`tcpip_forward` / `cancel_tcpip_forward`).
  - Improved Windows SSH agent named pipe handling (`ERROR_PIPE_BUSY` retry and fallback from non-pipe `SSH_AUTH_SOCK`).
  - Added macOS `RunEvent::Reopen` handler so windows hidden to tray restore when clicking the Dock icon.
- **Frontend & File Manager**:
  - Command Palette now requires two-step confirmation before broadcasting an auto-executing snippet while Multi-Exec is active.
  - Split-pane launcher filters to SSH profiles instead of attempting to open FTP/Telnet profiles over SSH.
  - Multiline paste confirmation modal blocks background global shortcuts; shared `AudioContext` with cooldown prevents bell storms.
  - Local file pane now supports right-click Rename/Delete and double-click open; FTP sessions hide unsupported folder uploads; RTL search highlight alignment fixed in `TextEditor`.
  - Fixed `Home` recent list formatting/icons for FTP/Telnet and updated `Ctrl+K / Ctrl+Shift+P` shortcut hint.
- **Docs, i18n & CI**:
  - Updated all 10 locales (`err.log.symlink`, `profile.unencryptedWarning`; removed unused keys), `README.md`, `SECURITY.md`, and `CONTRIBUTING.md`.
  - Added weekly scheduled security audit (`cron`) to CI and `cargo fmt --check` to release preflight.

## [0.8.0]

Full-codebase audit release: verified and fixed findings across the backend, frontend, i18n, tests and CI.

- **Security & Vault**:
  - Backend now rejects every non-essential IPC command while the vault is locked (central invoke guard), so file system, shell, SSH/SFTP and importer commands cannot run behind the lock screen.
  - "Remember on this device" unlock only works at app start; after a lock the master password is required again. Dialogs, the profile editor and pending connection prompts close on lock.
  - External sync merging now also works after keychain unlock and vault creation; a vault changed with a different password is never silently overwritten. A corrupt primary no longer replaces a good `.bak`.
  - Changing the vault folder copies first and then switches; returning to the default folder carries current data instead of opening a stale copy (the stale copy is kept aside).
  - TOTP URI validation (rejects HOTP / unsupported parameters), zeroized secrets in TOTP, key generation and importers, no panic on OS RNG failure, `~/.ssh` created with 0700, whitespace-only master passwords rejected.
  - `@revoked` entries in `~/.ssh/known_hosts` are honored; replacing a host key no longer deletes other hosts on a shared line.
- **SSH, Terminal & Serial**:
  - Serial writes no longer deadlock or block the UI; session log stop no longer blocks the async runtime; `known_hosts` is read asynchronously.
  - Agent forwarding is bounded with a timeout; wrong passwords are not retried via keyboard-interactive; timeouts on channel/exec/SFTP setup; graceful SSH disconnect on exit.
  - Linux tray detection is retried instead of being cached as unavailable; Unix PTY close no longer signals a reused PID; `/bin/sh` fallback when no shell is found.
  - Buffered early terminal output until `termId` is assigned so terminal capability queries (e.g. `fish` DA1) when opening multiple panes at once are never dropped and no longer stall on a blank screen.
- **SFTP, Local Files & Forwarding**:
  - Local delete/rename can no longer target the root through `..`; atomic, permission-preserving local text writes; Windows junction removal fixed.
  - Resumed transfers restart when the source changed; `.part` files are matched by connection and created with 0600; recursive chmod applies directory modes after traversal.
  - Review-mode external edits survive reconnects; uploads stream instead of buffering in RAM.
  - IPv6 `[::1]` forwards, dial timeout, SOCKS5 port 0 rejection, no arbitrary fallback routing, bounded listener task growth.
  - `ssh_config` `Match all`, `IdentityFile` `%` tokens and `Include` inside `Host`; MobaXterm ANSI/UTF-16 files, password precedence and master-password decryption; sturdier FileZilla/PuTTY/KiTTY import.
- **Frontend & UI**:
  - Fixed a race where cancelling one pane's connection could close another pane's live session; SFTP tabs follow auto-reconnects; update checks no longer break a downloaded update.
  - Fixed ProfileDialog keepalive crash, local file manager create/rename/delete dialogs, terminal focus stealing, multi-line paste confirmation bypass (Shift+Insert), Find-in-file scrolling/highlighting and word-wrap overlay drift.
  - `Ctrl+Shift+W` and the Command Palette respect the close-tab confirmation; global shortcuts no longer fire behind open dialogs; keyboard navigation in the sidebar and import tabs.
- **i18n**: Added missing error and import keys in all 10 languages, translated remaining English strings, moved hardcoded Rust messages to error keys, RTL isolation for sizes, removed unused keys. Vault reset text now accurately says the old vault is kept as an encrypted backup.
- **Quality & CI**: New unit and e2e tests (remote forwarding, remote-to-remote copy, remote find/archive/extract, `ssh-copy-id`, TOTP, vault folder move, notifications); `cargo fmt` check in CI; GitHub Actions pinned to commit SHAs with least-privilege permissions; pre-release tags are published as pre-releases; README brought up to date.

## [0.7.0]

- **Desktop OS Integration**:
  - Launch on system startup (`tauri-plugin-autostart`) and no-flash start minimized to system tray (`--autostart`, `--minimized`, `--tray`).
  - Automatic window size, position, and maximized state persistence (`tauri-plugin-window-state`).
  - Background silent signed update downloads (`autoDownloadUpdates`) and automatic external package-manager detection on non-AppImage Linux installs.
  - Privacy-first native OS notifications (`tauri-plugin-notification`) for background SSH disconnects, completed SFTP transfers, and rate-limited terminal bells.
- **Privacy-First Sync & Security**:
  - Custom Vault Folder support (`vault_location_get` / `vault_location_set`) for zero-cloud BYO sync via Syncthing, Nextcloud, iCloud, or Git, with automatic external-change merging on save.
  - Encrypted Vault TOTP (RFC 6238 SHA-1) 2FA secret storage & live code generation (`totp_set` / `totp_clear` / `totp_code`) with Base32 and `otpauth://` URI parsing.
  - Persistent SFTP resume across app restarts (`sftp-parts.json`) and automatic `~/.ssh/id_*` default key discovery (`ssh_default_keys`).
- **Performance & UX**:
  - SFTP 1 MiB transfer buffer for true multi-packet pipelining, 64 KiB local PTY read buffer, zero-reallocation SSH output flush, cached Linux D-Bus tray availability check, and `ContextMenu` decoupled from `file-manager`.
  - Full Local File Manager CRUD (`fs_mkdir`, `fs_rename`, `fs_remove`, `fs_read_text`, `fs_write_text`) with `/` filter shortcut, type-ahead jump, and fixed virtualized scroll-to-row.
  - Terminal `@xterm/addon-unicode11` wide emoji/CJK/Nerd Font support, configurable `lineHeight`, `screenReaderMode`, macOS `macOptionIsMeta`, visual/audible `bellStyle`, optional live tab close confirmation (`confirmCloseTab`), double-click/`F2` tab rename, persisted pane split ratios & zoom, and expanded Command Palette actions.
- **Quality & CI**:
  - Added `npm audit` and `cargo-deny` to `release.yml` preflight, fixed `e2e-ui` focus flake (`silindi-42`), localized remaining Rust error strings, and added unit tests for `shell_quote`, `keygen` pubkey validation, `fs_local` CRUD, RFC 6238 TOTP, `LayoutPicker`, and `launchItems`.

## [0.6.0]

- **Terminal & Pane Layouts**: Grid pane layouts (up to 3×3 and main+stack) with an interactive hover Layout Picker, smart pane hiding when switching to a smaller layout, and per-pane independent sources (open different local shells or SSH profiles in each pane).
- **Local Shells**: Automatic detection of WSL distributions, PowerShell 7 (`pwsh`), and Git Bash on Windows, plus a configurable Default Shell setting.
- **Branding & Theme**: New XAXA pink logo pack across desktop icons and favicon, Linux `.desktop` WM icon support, dark terminal panes & lock screen in Light mode, and WCAG AA (4.5:1) minimum contrast in the default light theme.
- **Reliability & Networking**:
  - Dedicated non-blocking writer thread and `spawn_blocking` launch for local PTYs so slow/sleeping processes never stall the async runtime.
  - SFTP uploads and remote-to-remote copies now preserve and rebind `.part` state across disconnects and pane reconnects (`transfer_rebind_conn`), preventing orphan `.part` files.
  - Automatic reconnection for pane-owned SSH connections, concurrent `connectProfile` deduplication, early `term-exit` race handling, and `dstConnId` cleanup in transfer queues.
  - Multi-hop `ProxyJump` password routing fix (outermost-first), OpenSSH-compatible `HostKeyAlgorithms` preference to prevent false algorithm-mismatch MITM warnings, accurate unsupported-auth error reporting, PTY `IUTF8` mode, `ExitSignal` handling, and `-R` remote forwarding concurrency cap.
- **Security & Data Integrity**:
  - Single-instance desktop lock (`tauri-plugin-single-instance`) prevents concurrent instances from overwriting vault changes or cleaning up active external edit sessions.
  - Vault import now strips `forward_agent` and respects `~/.ssh/known_hosts` to prevent host key overrides; vault unlock no longer falls back to stale `.bak` on format/payload version mismatches; vault reset preserves backups safely on rename failure.
  - External edit upload size-check without silent truncation, symlink refusal on session log creation, and pre-open regular-file check to avoid blocking on FIFOs/devices.
- **UI, UX, Accessibility & i18n**:
  - Built-in Text Editor remote conflict detection (`err.editor.conflict`) with Reload / Overwrite actions, plus `Shift+Tab` keyboard escape.
  - Virtualized File Manager list rendering & debounced filtering for large directories, plus focus restoration after path Enter and tab rename.
  - Tightened OSC 52 clipboard read to focused panes only, debounced `copyOnSelect`, improved `LayoutPicker` ARIA attributes, and live re-checking in `updates.checkNow()`.
  - Added 14 missing translation keys across all 10 locales (`ar`, `de`, `en`, `es`, `fr`, `id`, `pt-BR`, `ru`, `tr`, `zh-CN`) and an automated i18n key-existence test.

## [0.5.0]

- **SSH & Networking**: Multi-hop `ProxyJump` chaining (up to 5 hops with cycle detection), SSH Agent Forwarding (`-A`, strictly blocked on jump hops), configurable per-profile KeepAlive intervals, and SSH compression (`-C`).
- **SFTP**: Zero-disk streaming remote-to-remote SFTP copy (`sftp_remote_copy`), recursive `chmod -R` and `chown` (symlink-safe), and symlink inspection/creation (`sftp_readlink` / `sftp_symlink`).
- **Terminal & UX**: Privacy-first OSC 52 clipboard support (`off` / `write` / `readwrite`, default `off`), refined minimalist Lock Screen, macOS `Cmd+C/V/F` terminal shortcuts, `Ctrl+Shift+B` side-panel toggle, multiline paste focus trap, Command Palette focus restoration, and improved ARIA accessibility.
- **Performance**: Offloaded blocking crypto/disk/keychain commands to `spawn_blocking` + `tokio::time::sleep`, 8 ms SSH output batching, active-tab-only WebGL lifecycle (≤4 live contexts), `Intl` formatter caching, line-cached syntax highlighting with undo-preserving `Tab`, mtime-guarded external edit watcher & streaming uploads, and Rollup chunk splitting.
- **Security & Reliability**: Fixed host-key algorithm-switch MITM downgrade, hardened vault import `known_hosts` merge against hashed/case/wildcard injection, fixed PuTTY `.reg` UTF-8 slicing panic, guarded Windows `.cmd`/`.bat` editor launches, fixed SFTP disconnect pause/resume state machine, `-R` ephemeral port 0 race, loopback-only unauthenticated SOCKS5, and full cleanup on app exit & PTY close.
- **CI/CD & Packaging**: Added `CHANGELOG.md`-driven release notes, `cargo-deny`, pre-release verification gate, `SHA256SUMS.txt` & SLSA build provenance, faster cached CI & Docker E2E, NSIS Indonesian language support, and English Linux package metadata.

## [0.4.0]

- **Power-user features**: Profile color tags, favorites, startup commands, saved auto-start tunnels, serial port terminal, SSH key generator, FileZilla XML & MobaXterm importers, and optional OS keychain "Remember on this device" vault unlock.
- **UX & UI**: Categorized settings with search, Command Palette (`Ctrl+K` / `Ctrl+Shift+P`), fixed breadcrumb overflow in File Manager, responsive Port Forwarding & Home layouts, native top-layer `<dialog>` Command Palette, improved keyboard navigation & contrast.
- **Security & Reliability**: Eliminated Windows URL shell injection (`rundll32`), hardened vault import (`known_hosts` & auto-run stripping, KDF cap), bound saved secrets to profile host/port/user, UNC `key_path` rejection, hashed `known_hosts` (`|1|`) support, SFTP owner/permission preservation & atomic fallback, cooperative folder transfer cancellation, non-blocking session logging, and multi-exec isolation for newly opened tabs.
- **i18n**: Completed 116+ missing translations across all 8 non-TR/EN locales (`ar`, `de`, `es`, `fr`, `id`, `pt-BR`, `ru`, `zh-CN`) and proper pluralization across all 10 locales.

## [0.3.0]

- View local and remote files side by side in the SFTP file manager, drag and drop between them, and check the source and target before a transfer.
- Compare folders, browse both panes in sync, and bookmark your frequently used locations.
- Pause, resume and retry transfers, and reorder the queue. Adjust the number of concurrent transfers and the speed limits.
- If a file with the same name exists at the destination, choose to overwrite it, save under a new name, or resume a partial transfer.
- File deletion and permission changes run in the background.
- The terminal follows the app's light and dark theme. Right-click menus were added for the terminal and tabs.
- On Windows, an NSIS-based `setup.exe` replaced the MSI package in the installer.
