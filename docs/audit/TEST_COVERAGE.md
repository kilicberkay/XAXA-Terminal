# Test kapsamı

## Karşılaştırma

| Kapı | Başlangıç `d0270e3` | Yamalı çalışma kopyası |
| --- | --- | --- |
| `npm ci` | 148 paket kuruldu | Manifest ve lockfile aynı |
| `npm run check` | 0 hata, 0 uyarı | 0 hata, 0 uyarı |
| `npm test` | 51 dosya, 1289 geçti | 51 dosya, 1302 geçti. |
| `npm run build` | Geçti | Geçti. Vite büyük parça uyarısı iki sürümde mevcut. |
| `cargo fmt --all -- --check` | Geçti | Geçti |
| `cargo check --all-targets --locked` | Geçti | Geçti |
| `cargo clippy --all-targets --locked -- -D warnings` | Geçti | Geçti |
| `cargo test --all-targets --locked` | 215 geçti, 1 geçici editör hatası, 49 göz ardı edilen protokol testi | 219 geçti, 59 protokol testi ayrı çalıştırıldı. Editör düzeltmesinden sonraki 12 önceki tekrar da geçti. |
| Xvfb, süreç içi russh, SFTP ve loopback FTP | 49 geçti | 59 geçti |
| Yalıtılmış yerel OpenSSH | Ayrı başlangıç koşusu yok | Önceki turda parola, anahtar, kabuk, SFTP ve yerel tünel olmak üzere 5 protokol testi geçti. Her senaryo süreç içi sunucuya da bağlandı. |
| Üretim Tauri ve DEB | `tauri build --no-bundle` geçti | Üretim derlemesi ve DEB üretimi yapıldı. |
| Selenium, Linux/Xvfb | Derleme sonrası 7 masaüstü testi geçti | Güncel üretim ikilisinde 13/13 geçti. Yedi masaüstü, beş yalıtılmış gerçek OpenSSH/SFTP ve bir sürücü regresyonu. Profil menüsü önceki üç koşuda zaman aşımına uğramıştı, güncel iki koşuda geçti. |
| Selenium süreç yalıtımı | Sabit port ve eksik sürücü hatasında bekleme | Eksik sürücü regresyonu geçti. İki eşzamanlı gerçek WebView oturumu bağımsız depolama değerlerini korudu. |
| npm danışma taraması ve Arch şablonu | npm 0 bildirim. ShellCheck, Bash sözdizimi ve sentetik paket meta verisi karşılaştırması geçti. | Bağımlılık ve şablonlar aynı |

## Özellik ve kanıt matrisi

| Özellik | Uygulama | Doğrulanan kapsam | Açık kapsam |
| --- | --- | --- | --- |
| Yerel terminal, sekme, bölme, zoom, Multi-Exec, arama ve kopyalama | [local.rs](../../src-tauri/src/local.rs), [term.rs](../../src-tauri/src/term.rs), [TerminalPane.svelte](../../src/components/TerminalPane.svelte), [TerminalTab.svelte](../../src/components/TerminalTab.svelte) | Vitest terminal ve sekme davranışları, Rust gerçek PTY, Selenium yerel arama ve başlangıç sürümünde oturum geri yükleme. Ayrı üretim WebView senaryosunda 3×3 ve dokuz yerel kabuğa Multi-Exec girişi geçti. | Platform kabuklarının tamamı, uzun süreli 3×3 stres, WebGL bağlam kaybı |
| Seri, Telnet, oturum kaydı | [serial.rs](../../src-tauri/src/serial.rs), [telnet.rs](../../src-tauri/src/telnet.rs), [session_log.rs](../../src-tauri/src/session_log.rs) | Seri kapanış kuyruk testi, loopback Telnet, kayıt dosyası ve ANSI ayrıştırma. Linux'ta aynı dosyaya çakışan kayıtlar ve sabit bağlantı kontrolü. | Seri donanım, gerçek Telnet istemci etkileşimi, Windows/macOS'ta çakışan kayıtlar |
| SSH oturumları, anahtar yönetimi, ProxyJump | [ssh.rs](../../src-tauri/src/ssh.rs), [keygen.rs](../../src-tauri/src/keygen.rs), [api.ts](../../src/lib/api.ts) | Parola, şifreli ve şifresiz anahtar, 2FA, agent, değişen host anahtarı, kopma ve timeout fikstürleri. Vitest bağlantı ve yaşam döngüsü. | Sertifika, agent forwarding ve gerçek ağ değişimleri |
| SFTP, FTP ve yerel dosyalar | [sftp.rs](../../src-tauri/src/sftp.rs), [ftp.rs](../../src-tauri/src/ftp.rs), [fs_local.rs](../../src-tauri/src/fs_local.rs), [FileManager.svelte](../../src/components/FileManager.svelte) | SFTP paralel aktarım, sürdürme, iptal, izin, kesinti, symlink, uzak kopya, arşiv ve harici editör. Eşit metadata ile farklı içerik, değiştirilmiş geçici parçalar, sağlam parça ofseti ve alt sistem reddi sonrası ortak oturum. FTP ayrıştırma, girdi ve yerel aktarım yaşam döngüsü. | FTPS ve FTPES çalışma zamanı, gerçek disk doluluğu |
| Kasa, OS anahtarlığı, TOTP, içe aktarma | [vault.rs](../../src-tauri/src/vault.rs), [totp.rs](../../src-tauri/src/totp.rs), [importers.rs](../../src-tauri/src/importers.rs), [sshconfig.rs](../../src-tauri/src/sshconfig.rs) | Şifreli format, parola, yedek, bozuk veri, TOTP RFC vektörleri, importer fikstürleri | Gerçek anahtarlık, güç kaybıyla yazım testi |
| Tüneller ve izleme | [forward.rs](../../src-tauri/src/forward.rs), [stats.rs](../../src-tauri/src/stats.rs), [ForwardsView.svelte](../../src/components/ForwardsView.svelte) | Süreç içi lokal, uzak ve dinamik yönlendirme, port yeniden kullanımı, SOCKS5, bağlantı kopması, uzak durdurma reddi ve zaman aşımı. Bileşen testinde geçici izleme hatasından toparlanma. | IPv4/IPv6 gerçek ağ matrisi, uzak tünel başlatma temizliğinin tüm hata dalları, Linux dışı gerçek SSH istatistikleri |
| Dil, tema, masaüstü | [locales](../../src/locales), [settings.svelte.ts](../../src/lib/settings.svelte.ts), [lib.rs](../../src-tauri/src/lib.rs) | 10 dilde 1200 anahtar, 22 yerelleştirme testi, İngilizce/Arapça/Türkçe geçişi, tema ve ayar kalıcılığı | 20 dil/tema birleşiminin WebView kontrolü, Wayland ve yerel tepsi ortamı |
| Komut paleti, kısayollar, snippets, ayarlar, menüler ve diyaloglar | [App.svelte](../../src/App.svelte), [components](../../src/components) | Bileşen testleri, profil CRUD, kasa kilidi, yerleşim odak regresyonu | Her etkileşim için gerçek WebView klavye, ekran boyutu ve erişilebilirlik matrisi |

Unix protokol testleri her koşu için ayrı `TMPDIR` altında Xvfb ile, `--ignored --test-threads=1` seçeneğiyle çalıştırıldı. Selenium da ayrı D-Bus oturumu ve geçici kullanıcı yapılandırması kullandı.

## Belirli hata senaryolarının kanıtı

| Davranış | Çalışan test | Doğrulanmayan koşul |
| --- | --- | --- |
| Ağ gecikmesi, bağlantı kesilmesi ve yanlış kimlik bilgisi | `connect_errors`, `keepalive_detects_silent_server`, `auth_rejections`, `interactive_auth_expires` | SSH ilk kimlik doğrulama yanıtı gelmezken bekleme, fiziksel Ethernet/Wi-Fi değişimi ve sistem uyku döngüsü |
| SFTP aktarımı sırasında izin ve bağlantı hatası | `sftp_permission_denied`, `sftp_server_disconnect_mid_transfer`, `sftp_transfer_cancel_while_planning` | Fiziksel diskin dolması, gerçek uzak salt okunur bağlama ve uygulama kapatılırken süren transfer |
| SFTP kaynak ve hedef içerik bütünlüğü | `sftp_resume_checks_existing_targets_with_equal_metadata`, `sftp_transfer_pause_and_resume`, `transfer_rebind_and_discard`, `sftp_remote_copy_between_servers` | Aktarım sırasında aynı açık dosya tanıtıcısı üzerinden eşzamanlı dış yazma |
| FTP/FTPS/FTPES bağlantı ve aktarım | FTP ayrıştırma ve girdi birim testleri. Loopback FTP'de elle kapatma, 30 saniye hareketsizlik, sunucu kapanışı ve başarılı indirme/yükleme. Ön yüz testi kapanan FTP sekmesinden yeniden bağlanmayı kapsıyor. [Tauri protokol fikstürleri](../../src-tauri/tests/e2e/files.rs) | FTPS ve FTPES TLS oturumu, FTP yüklemesinin kesinti sonrası uzak hedef bütünlüğü |
| Terminal ham fare baytları | Bileşende Multi-Exec açıkken hedef ayrımı, API argüman sözleşmesi ve Rust byte eşitliği | WebView'dan gerçek X10 fare raporunu kullanan etkileşimli terminal uygulaması |
