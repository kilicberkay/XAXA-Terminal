# Rakip analizi

Sınıflandırma: **[1]** yerelde ölçüldü, **[2]** resmi belge veya kaynak kod, **[3]** üçüncü taraf ölçümü, **[4]** mimari çıkarım, **[5]** doğrulanamadı. Yalnız [1] sınıfı kontrollü karşılaştırma olarak kullanılabilir.

## Yerelde ölçülen karşılaştırmalar [1]

| Senaryo | XAXA | Rakip | Ortam |
| --- | --- | --- | --- |
| SSH bağlan + `true` | 39 ms (russh yolu) | OpenSSH 85–126 ms | Yerel sshd, aynı algoritmalar, 5 koşu |
| SSH bağlan + `true`, ProxyJump | 62 ms | OpenSSH 157 ms | Aynı |
| SSH 200 MB, PTY yok, aes256-gcm | 2 090 MB/s | OpenSSH 1 333 MB/s | Aynı |
| SSH 200 MB, ProxyJump | 0.9.0: 386–417 MB/s; 0.9.1: 608 MB/s (medyan) | OpenSSH 572 MB/s | Aynı; 0.9.1 değeri 256 KiB atlama paketiyle |
| Yerel terminal `yes \| head -c 200M` | 0.9.0: bitmedi; 0.9.1: 32–34 sn | alacritty 20,9 sn, konsole 29,4 sn | Xvfb; rakipler kabuğun kendi `time` ölçümü, tanım birebir aynı değil |
| Yerel terminal `seq 1 2000000` | 0.9.0: 4,2 sn; 0.9.1: 0,95 sn | alacritty 0,45–0,53 sn, konsole ~0,69 sn | Aynı uyarı |
| SFTP | [FileZilla karşılaştırması](FILEZILLA_COMPARISON.md) | | |

SSH ölçümleri `ssh.rs` yolunun birebir kopyasıyla alındı (`benchmarks/ssh/russh-bench`), çünkü komut fonksiyonları `AppHandle` gerektiriyor. Ayrıntılar: [`benchmarks/findings/03-ssh.md`](../../benchmarks/findings/03-ssh.md), [`05-terminal.md`](../../benchmarks/findings/05-terminal.md).

## Web araştırması (ajan 11)

Yöntem: yalnızca web okuma (WebFetch/WebSearch). Yerel ölçüm yok. Kaynak kodundan alıntılar, WebFetch'in küçük modelinin özetinden geçtiği için "birebir alıntı" değil "özet"tir; kritik sayılar (OpenSSH, PuTTY, Alacritty, xterm.js, kitty) ham dosyadan çekildi.

Sınıflar: **[2]** resmi belge/kaynak kod, **[3]** üçüncü taraf benchmark/forum ölçümü, **[4]** mimari çıkarım, **[5]** doğrulanamadı.
Lisans notu: GPL/AGPL kodu kopyalanmaz; yalnızca fikir/sayı referansı. Hiçbir kod kopyalama önerilmiyor.

## 1. SFTP istek pipelining: somut sayılar (en değerli bölüm)

| İstemci | Bekleyen istek | Parça (blok) | Kaynak | Sınıf |
|---|---|---|---|---|
| OpenSSH `sftp` | **64** (`-R`, `DEFAULT_NUM_REQUESTS`); indirmede pencere 1'den başlar, her DATA yanıtında +1 artar, 64'te durur | **32768 B** (`-B`, `DEFAULT_COPY_BUFLEN`); sunucu `limits@openssh.com` bildirirse `min(limits.read_length, SFTP_MAX_MSG_LENGTH-1024)`; v0 sunucuda 20480 B tavan; kısa okumada `buflen` küçülür | https://raw.githubusercontent.com/openssh/openssh-portable/master/sftp-client.c , https://man.openbsd.org/sftp | [2] |
| PuTTY `psftp`/`pscp` | bayt bazlı pencere: `req_maxsize = 1048576` (1 MiB uçuştaki veri) => 32 KiB bloklarla ≈ **32 istek** | `rr->len = 32768` | https://raw.githubusercontent.com/github/putty/master/sftp.c (özet) | [2] |
| FileZilla `fzsftp` | psftp tabanlı (man: "based on the psftp component of PuTTY"); bakımcı: kısa-tampon tespiti PSFTP ile birebir aynı; istemci 32 KB sabit tampon varsayıyor. Kesin pencere sayısı **doğrulanamadı** (kaynak ağacına erişilemedi). Yukarıdaki PuTTY mantığından 32x32 KiB çıkarımı yapılabilir ama FileZilla'nın yaması farklı olabilir. | 32 KB | https://man.archlinux.org/man/fzsftp.1.en , https://trac.filezilla-project.org/ticket/12102 (403, arama özeti) , https://putty.cs.utah.edu/wishlist/fxp-short-reads.html | [2] (köken) / [5] (sayı) |
| WinSCP | `SftpDownloadQueue` varsayılan **32** (güncel sürümde; eski 4); upload kuyruğu için ayrı ayar; "Optimize connection buffer size" (`SendBuf`) varsayılan açık, önerilen 262144 | belgeden doğrulanamadı | https://www.winscp.net/forum/viewtopic.php?p=88719 (geliştirici Martin'in yanıtı), https://winscp.net/eng/docs/rawsettings (SendBuf=262144) | [3] (forum; resmî belgede kuyruk uzunluğu yok) |
| Diğer SFTP kitaplıkları (referans) | SecureBlackbox `PipelineLength` varsayılan 32; Devart 32; EnterpriseDT `SSHMaxQueuedReadRequests` 32 | - | https://docs.devart.com/sbridge/tscsftpclient_pipelinelength.htm | [2] |

Ek bulgular
- WinSCP forum ölçümü (tek kullanıcı, v6.3.6, yüksek gecikmeli hat): indirme kuyruğu 10 -> 1,1 MB/s; 50 -> 5,8; 100 -> 9,2; 1000 -> 11,3; 1500 -> 12,6; 5000 -> 1,6 MB/s (aşırı büyük değerde çöküş). Aynı konuda OpenSSH sftp 6 MB/s, FileZilla 11,5 MiB/s. Tek ölçüm, koşullar kontrolsüz: yönü gösterir, mutlak sayıya güvenme. [3] https://www.winscp.net/forum/viewtopic.php?p=88719
- Aynı konuda "bağlantı tamponu optimizasyonunu kapatınca" 0,55->2,8, 0,3->10,9, 0,75->35 MB/s gibi raporlar var; kullanıcıdan kullanıcıya çelişkili. [3]
- PuTTY, SFTP'nin yavaşlığını "her blok için onay" ile açıklar ve bunun çözümü olarak çoklu blok kuyruklamayı belirtir. [2] https://putty.cs.utah.edu/wishlist/sftp-slow.html
- Kuyruk derinliği tek başına yetmez: SSH kanal penceresi de bant genişliği-gecikme çarpımını (BDP) karşılamalı. PuTTY wishlist'i sabit 16k pencere sorununu not eder. [2] https://putty.cs.utah.edu/wishlist/flow-control.html
- russh `client::Config` alanları (`window_size`, `maximum_packet_size`, `channel_buffer_size`) belgelenmiş, ama varsayılan değerler docs.rs sayfasında yazmıyor; XAXA'da gerçek değer `Config::default()` kaynağından okunmalı. [5] https://docs.rs/russh/latest/russh/client/struct.Config.html

## 2. Terminal çıktı batching / render stratejileri

| Proje | Strateji | Sayılar | Kaynak | Sınıf |
|---|---|---|---|---|
| **Alacritty** | PTY okuma ayrı iş parçacığında; terminal kilidi alınamazsa okumaya devam edip biriktirir; kilitliyken en fazla 64 KiB okur ve bırakır (render aç kalmasın); yalnız `processed>0` ise `Wakeup`; senkron güncelleme (DECSET 2026) içinde yeniden çizim yok | `READ_BUFFER_SIZE = 0x10_0000` (1 MiB), `MAX_LOCKED_READ = u16::MAX` (65535) | https://raw.githubusercontent.com/alacritty/alacritty/master/alacritty_terminal/src/event_loop.rs | [2] |
| **kitty** | çocuk programla etkileşim ayrı iş parçacığı; VT ayrıştırma SIMD; glif GPU'da önbellekli. Çizim `repaint_delay` ile, girdi `input_delay` ile geciktirilir ve birleştirilir; 1 KB'dan az bekleyen veride gecikme uygulanır, tampon dolmaya yakınsa uygulanmaz | `repaint_delay=10 ms` (~100 FPS), `input_delay=3 ms`, `sync_to_monitor=yes`. Kendi iddiası: 134,55 MB/s (sonraki ~62), render kapalı ölçüm | https://sw.kovidgoyal.net/kitty/conf/ , https://sw.kovidgoyal.net/kitty/performance/ | [2] (varsayılanlar) / [3]-benzeri üretici benchmark (kendi) |
| **Ghostty** | ayrı render, IO-yazma ve okuma iş parçacıkları; okunan tüm dilim tek kilitle `nextSlice` ile ayrıştırılır, render isteği kuyruğa alınır (bayt başına değil); render bir `xev.Async` uyandırmasıyla tetiklenir, uyandırmalar birleşir; yeniden boyutlandırma 25 ms'de birleştirilir; görünmez yüzeyde kare atlanır | resize birleştirme 25 ms, `sync_reset_ms=1000`, imleç 600 ms. Exec.zig'den özetlenen "64 KiB x 4 tampon, 3 ms gather bütçesi" **doğrulanamadı** (özet güvenilmez). | https://raw.githubusercontent.com/ghostty-org/ghostty/main/src/termio/Termio.zig , .../renderer/Thread.zig , .../termio/Thread.zig | [2] / [5] (gather detayı) |
| **WezTerm** | GPU (varsayılan OpenGL; WebGpu seçilebilir; yazılım yedeği), `max_fps` varsayılan 60, Wayland'de kompozitör kare bilgisi kullanılır | 60 fps | https://wezterm.org/config/lua/config/max_fps.html , .../front_end.html | [2] |
| **Warp** | Rust, kendi UI çatısı; yalnız dikdörtgen/görüntü/glif çizen ~200 satır gölgelendirici; Alacritty ızgara kodu çatallanmış, komut başına ayrı ızgara; iddia: 144+ FPS, ortalama 1,9 ms yeniden çizim | - | https://www.warp.dev/blog/how-warp-works | [2] (üretici iddiası) |
| **Tabby** | xterm.js; "FlowControl": her ~128K karakterde geri çağrı iliştirir, bekleyen geri çağrı >10 ise yazmayı bloklar, <5'te açar; WebGL eklentisi ayrı sınıf, bağlam kaybında en çok 3 kurtarma denemesi, sonra DOM renderer | `bytesThreshold=131072`, high 10, low 5 | https://raw.githubusercontent.com/Eugeny/tabby/master/tabby-terminal/src/frontends/xtermFrontend.ts (özet) | [2] (özet) |
| **xterm.js (resmi rehber)** | yazma tamponu sabit 50 MB, aşan veri atılır; `write(data, cb)` geri çağrısı parça işlenince; zaman dilimli işleme (kare başına <16 ms); önerilen HIGH=100000/LOW=10000 bayt veya CALLBACK_BYTE_LIMIT=100000, HIGH=5/LOW=2; HIGH ≤ ~500K tutulmalı (Ctrl-C tepkisi) | bkz. sol | https://xtermjs.org/docs/guides/flowcontrol/ | [2] |

Not: Warp ve Alacritty/Kitty/Ghostty yerel GPU, XAXA ise WebKitGTK içinde xterm.js; doğrudan sayı karşılaştırması anlamsız. Burada karşılaştırılabilir olan **kontrol akışı kalıbıdır** (okuma/ayrıştırma/çizim ayrımı, geri basınç, kare başına toplama).

## 3. Her rakip: yığın, oturum, eşzamanlılık, aktarım, başlangıç, bakım

| Ürün | Yığın / render | Oturum yönetimi | Eşzamanlılık | Dosya aktarımı | Başlangıç / bakım | Lisans | Kaynak, sınıf |
|---|---|---|---|---|---|---|---|
| FileZilla | C++, wxWidgets, libfilezilla; SFTP **ayrı süreç** (`fzsftp`, PuTTY psftp tabanlı, "non-blocking communication with SFTP process") | Site yöneticisi | Aktarım başına varsayılan eşzamanlı sayı 2 (1-10 aralığı); site/yön başına sınırlar | Bkz. §1 | Süreç başına izolasyon bakımı kolaylaştırır ama PuTTY çatalına bağımlılık (eski kodu uyarlama yükü) | GPL (belge doğrulanmadı) [5] | https://man.archlinux.org/man/fzsftp.1.en ; https://forum.filezilla-project.org/viewtopic.php?p=170098 [2/3] ; iç iş parçacığı modeli [5] |
| WinSCP | Windows yerel (.NET kitaplığı da var); PuTTY kodu kullanır | Site, oturum, arka plan aktarım | Arka plan aktarım: "en çok eşzamanlı aktarım" ayarı (varsayılan sayısı belgede yok [5]); büyük toplu işte "tek aktarım için çoklu bağlantı" (yeni bağlantılar açılır) | SFTP kuyruğu 32 [3], SendBuf | Windows'a bağlı | GPLv3 (belgeden doğrulanmadı) [5] | https://winscp.net/eng/docs/ui_pref_background [2] |
| PuTTY/psftp | C, tek iş parçacıklı olay döngüsü benzeri | yok (tek oturum) | tek | bkz. §1 | küçük, çok olgun | MIT [5] | https://putty.cs.utah.edu/wishlist/sftp-slow.html |
| OpenSSH sftp | C, tek oturum, tek iş parçacığı | yok | tek; pipelining ile ağ gecikmesi gizlenir | bkz. §1 | olgun | BSD [5] | man.openbsd.org/sftp [2] |
| MobaXterm | kapalı kaynak; gömülü X.org X sunucusu, SFTP tarayıcı kenar çubuğunda otomatik açılır, multi-exec | yan çubukta kayıtlı oturumlar | detay yok [5] | sürükle-bırak SFTP | kapalı | Ticari | https://mobaxterm.mobatek.net/features.html [2] |
| Termius | Üçüncü taraf tarama: Electron (v21.4.4, beta) [3, güvenilirlik düşük]; ofis dışı yayınlanmış mimari yok | Kasa + uçtan uca şifreli senkron (istemcide parolayla türetilen anahtar), "offline-first", TLS 1.2 | [5] | [5] | Electron => yüksek bellek; kasa/senkron modeli XAXA'ya benzer | Ticari | https://termius.com/security [2]; https://desktopinsights.com/apps/termius [3] |
| Tabby | Electron + Angular + TypeScript + Webpack, eklenti = Angular NgModule, xterm.js (+WebGL) | Bağlantı yöneticisi, jump host, X11, ajan yönlendirme | Node tek iş parçacığı + xterm FlowControl | SFTP dahili değil (Zmodem; `sftp-tab` eklentisi) | Eklenti yapısı bakım yükü getirir; SSH kitaplığı package.json'dan doğrulanamadı [5] | MIT | https://github.com/Eugeny/tabby ; HACKING.md [2] |
| Ghostty | Zig çekirdek (libghostty), GTK4 (Linux)/SwiftUI (macOS) | sekme/bölme | okuma + IO-yazma + render ayrı iş parçacıkları | yok | yerel hızlı başlangıç | MIT | https://ghostty.org/docs/about [2] |
| Alacritty | Rust, OpenGL, vte; sekme/bölme bilerek yok | yok | PTY iş parçacığı + render | yok | minimal bakım yüzeyi | Apache-2.0 | README, Cargo.toml [2] |
| WezTerm | Rust, OpenGL/WebGpu, mux sunucu; SSH domain'leri libssh2 ile, uzak mux, TLS domain'i yeniden bağlanır | domain (yerel/unix/ssh/tls) + sekme/bölme | mux ayrık; GUI istemcisi | yok | geniş özellik = geniş bakım | MIT | https://wezterm.org/multiplexing.html [2] |
| kitty | C + Python, OpenGL | sekme/pencere/kitten | çocuk etkileşimi ayrı iş parçacığı | `kitten transfer` (doğrulanmadı) [5] | - | GPLv3 | kitty docs [2] |
| Warp | Rust, Metal/özel UI çatısı, bulut hesabı | bloklar | - | yok | kapalı/bulut bağımlı | Ticari (belgede yok [5]) | warp.dev blog [2] |
| Royal TS | .NET ağırlıklı olduğu doğrulanmadı [5]; bileşenler: Rebex.net, PuTTY (SSH), FreeRDP, TightVNC | doküman tabanlı (taşınabilir, paylaşım/bulut senkronu, SQL gerekmez), kimlik nesnesi + klasör kalıtımı, dinamik kimlik bilgisi | - | FTP/SFTP/SCP bağlantı türü | Lite: 10 bağlantı | Ticari | https://www.royalapps.com/ts/win/features [2] |

## 4. XAXA için somut dersler (öncelik sırasıyla)

1. **SFTP okuma/yazma pipelining'i XAXA'da var mı kontrol et; yoksa en yüksek getirili iş.** Referans: OpenSSH 64 istek x 32 KiB (uçuştaki ≈ 2 MiB, yavaş başlatma: 1'den büyüyen pencere), PuTTY ≈ 1 MiB uçuşta veri, WinSCP 32 istek. XAXA için başlangıç noktası 32-64 istek x 32 KiB; sunucu `limits@openssh.com` bildirirse blok boyutu ondan türetilsin (OpenSSH kalıbı, [2]). Beklenen etki yüksek RTT'de doğrusal (BDP'ye kadar); yerel/LAN'da küçük. Ölçülmedi.
2. **Aşırı derin kuyruk zarar verir** (WinSCP tek ölçüm: 5000'de 1,6 MB/s'a düşüş [3]): üst sınırı koy (örn. 64-128) ve sunucu `max_open_handles`/bellek sınırlarını hesaba kat.
3. **SSH kanal penceresi ≥ BDP olmalı.** Pipelining kanal penceresi küçükse işe yaramaz. russh `window_size`/`maximum_packet_size` varsayılanlarını koddan oku [5]; bu araştırma değerini veremedi.
4. **Terminal yoluna geri basınç ve kare başına toplama:** (a) Rust tarafında PTY/SSH çıktısını tek mesajda birleştir (kitty: 1 KB eşiğinin altında gecikme, 3 ms/10 ms; Alacritty: kilit boyunca ≤64 KiB sonra serbest bırak). (b) Ön yüzde `requestAnimationFrame` başına bir `xterm.write` (veya Tabby gibi ~128K'da geri çağrı sayacı: high 10 / low 5; xterm resmî önerisi HIGH 100000 / LOW 10000 bayt, ≤500K). (c) Geri basınç Rust tarafına taşınmalı (PTY okumayı durdur/devam), yoksa xterm'in 50 MB tamponu aşılınca veri **atılır** [2]. XAXA'nın mevcut yolunun bunu yapıp yapmadığı ajan 11 kapsamında ölçülmedi: kod okuması diğer ajanlarda.
5. **Senkron güncelleme (DECSET 2026) farkındalığı**: Alacritty senkron blok içinde Wakeup göndermez. xterm.js 5.x bunu destekliyorsa ek iş gerekmez; desteği doğrula [5].
6. **Yeniden boyutlandırma birleştirme (Ghostty 25 ms)**: pencere sürüklenirken PTY resize + xterm fit çağrılarını 25 ms'ye düşür. Düşük öncelik, yalnızca sürükleme sırasında.
7. **WebGL bağlam kaybı kurtarma (Tabby: ≤3 deneme, ardından DOM renderer)**: WebKitGTK'de WebGL kararsızsa yedek kalıbı; XAXA'nın mevcut renderer seçimi başka ajanın alanı.
8. **Eşzamanlı aktarım**: FileZilla varsayılan 2 (1-10), WinSCP arka plan aktarımlarında yeni bağlantı açar, sunucu başına oturum sınırı hataları raporlanır (FileZilla forumunda 8'in hata verdiği anekdotu [3]). XAXA'da varsayılan 2-3 paralel aktarım + tek aktarım için ayrı SFTP alt-kanalı önerilir; `MaxSessions`/`MaxStartups` sınırlarını belgele.
9. **Süreç izolasyonu**: FileZilla SFTP'yi ayrı süreçte koşar (çökme izolasyonu, [2]); XAXA zaten tokio görevleri kullanıyor, çökme izolasyonu gerekirse (panic=abort ayarı) bunu bilinçli kabul et. [4]
10. **Başlangıç stratejisi**: Tauri (WebKitGTK) rakip Electron'dan (Tabby, Termius) küçük; yerel GPU terminalleriyle (Ghostty/Alacritty/kitty) yarışılmaz. Dürüst konumlandırma: SSH+SFTP+kasa bütünleşik. Başlangıç süresi kıyası bu araştırmada **ölçülmedi** ve kaynak bulunamadı [5].

## 5. Doğrulanamayanlar (açıkça)
- fzsftp'nin kesin bekleyen istek sayısı ve blok boyutu (kaynak ağacına erişilemedi; trac 403).
- WinSCP upload kuyruğu ve blok boyutu varsayılanları, resmî belgede yok.
- WinSCP/FileZilla/PuTTY/OpenSSH/Royal TS/Warp lisansları: bu oturumda belgeden okunmadı (Tabby MIT, Alacritty Apache-2.0, WezTerm MIT, Ghostty MIT, kitty GPLv3 okundu).
- Ghostty `Exec.zig` ayrıntıları (gather iş parçacığı sayıları) özet çelişkili, kullanma.
- Termius/MobaXterm iç mimarisi: yayımlanmış belge yok; Electron bilgisi üçüncü taraf taramasından.
- Tüm sayılar yerel XAXA ölçümü değil; XAXA'ya etkisi ayrıca ölçülmeli.
