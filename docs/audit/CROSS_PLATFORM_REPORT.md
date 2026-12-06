# Platform doğrulaması

| Platform | Statik inceleme | Yerel derleme ve çalışma zamanı | Paket ve CI |
| --- | --- | --- | --- |
| CachyOS Linux x86_64, Xvfb/X11 | Linux cfg, GTK tepsisi, WebKitGTK ve yerel PTY | Linux 7.3.7, WebKitGTK 2.54.4. Rust kapıları ve gerçek Tauri Selenium çalıştırıldı. | İyileştirilmiş sürüm ikilisi ve amd64 DEB üretildi. Yükleyici kurulumu açık. |
| Arch Linux | PKGBUILD, üretim betiği ve masaüstü girdisi incelendi | CachyOS dışında ayrı dağıtım çalıştırılmadı | ShellCheck ve sentetik DEB ile PKGBUILD/.SRCINFO tutarlılığı geçti. Gerçek DEB kurulumuna eşdeğer bir kontrol değil. |
| Ubuntu/Debian ve Fedora | Tauri bağımlılıkları, DEB ve RPM yapılandırması | Yerel dağıtım veya konteyner paket testi yapılmadı | Ubuntu CI işi ve DEB/RPM hedefleri tanımlı. Bu dalda uzaktan CI sonucu yok. |
| Linux Wayland, KDE, GNOME | Tepsi kayıt ve pencere görünürlük yolları kaynakta incelendi | Yerel Wayland compositor, gerçek Secret Service ve panel yeniden başlatma testleri açık | AppImage kurulum testi açık |
| Windows x86_64 | WebView2, ConPTY, SSH agent, yollar ve NSIS koşulları kaynakta incelendi | Yerel Windows derlemesi veya çalışma zamanı yok | Rust CI ve NSIS kurulum doğrulama adımı tanımlı. Bu dalda yürütme kanıtı yok. |
| macOS Intel ve Apple Silicon | Dock yeniden açma, Keychain, macOS koşulları ve DMG yapılandırması kaynakta incelendi | Yerel macOS derlemesi veya çalışma zamanı yok | İki mimari için sürüm işi tanımlı. Rust e2e GTK/Tauri döngüsü macOS'ta devre dışı. |

Selenium ilk çağrıda beklediği debug ikilisini bulamadı. Üretim ikilisi açıkça verilerek ve D-Bus yalıtımı kullanılarak başlangıçtaki yedi Linux masaüstü testi geçti. Önceki yamalı koşularda profil CRUD sırasında WebDriver zaman aşımı gözlendi. Yeni oturum portlarıyla güncel ikilide profil CRUD dahil yedi senaryo iki kez geçti. Eski zaman aşımının kesin nedenini tek başına bu sonuç belirlemiyor.

Docker soketi kullanıcı için erişilebilir değildi. Ayrı dosya sistemi ve sentetik kullanıcıyla kurulan loopback OpenSSH üzerinde beş Rust protokol testi geçti. Güncel üretim ikilisiyle tam Selenium koşusunda yedi masaüstü, beş gerçek OpenSSH/SFTP ve bir WebDriver başlatma testi geçti.

DEB içeriğinde yürütülebilir dosya, Tauri'nin görünür başlatıcısı ve projenin ikinci masaüstü girdisi bulunuyor. Paket sürümü `0.9.0`, mimarisi `amd64`. Yerel deneme paketinde güncelleme imzası üretimi CLI yapılandırmasıyla kapatıldı.

Yeni oturum kaydı dosya açma yordamı, `x86_64-pc-windows-msvc` ve `x86_64-apple-darwin` hedefleri için yalıtılmış Rust metaveri derlemesini geçti. Tam çevrimdışı `cargo check` Windows'ta önbellekteki `bitflags 1.3.2`, macOS'ta `base64 0.21.7` eksikliği nedeniyle başlamadı. Her iki hedefin dosya paylaşımı davranışı yerel çalışma zamanında açık.

Linux tepsi yaşam döngüsündeki XPL-01 ve XPL-02 bulguları [hata raporunda](BUG_HUNT_REPORT.md). Pencereyi gizleme ve geri alma davranışının gerçek panel sunucusuyla doğrulanması bekliyor.
