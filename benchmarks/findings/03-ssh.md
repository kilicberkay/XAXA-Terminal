# 03: SSH bağlantı yolu performansı (src-tauri/src/ssh.rs, russh 0.65.4)

## Yöntem
- Sunucu: kullanıcı modunda OpenSSH 10.6p2 sshd (`benchmarks/ssh/sshd-up.sh`, 127.0.0.1, geçici host anahtarı, sahte ed25519
  istemci anahtarı, `UsePAM no`, `StrictModes no`). Uzak kabuk fish (`cmd` → `fish -c`), iki istemcide de aynı.
- İstemci A: `/usr/bin/ssh` (OpenSSH 10.6p2). İstemci B: `benchmarks/ssh/russh-bench`, XAXA yolunun kopyası.
  `ssh.rs` AppHandle istediği için doğrudan çağrılamadı. Kopyalanan kısımlar: `Hop::connect` Config'i
  (window 16 MiB, nodelay, keepalive 30 s/3, varsayılan maximum_packet_size 32 KiB ve channel_buffer_size 100),
  ProxyJump (`channel_open_direct_tcpip` + `into_stream`), `ssh_open_shell` PTY isteği ve `shell_reader`
  tamponlaması (64 KiB / 8 ms). Bunlara ek olarak aynı Cargo.lock ve aynı release profili (opt "s", LTO, kripto crate'leri opt 3) kullanıldı.
- Algoritmalar iki tarafta zorlandı: kex `curve25519-sha256` (strict-kex/ext-info korunur), host key `ssh-ed25519`,
  şifre `chacha20-poly1305@openssh.com` ve `aes256-gcm@openssh.com`. Host anahtarı known_hosts ile katı doğrulanır.
  Yanlış anahtarla bağlantının reddedildiği de doğrulandı.
- Yük: 202,6 MB base64(urandom) dosyası, `cat` ile. Her senaryo 5 kez, dönüşümlü sırayla (ABAB) koşuldu, her koşu
  bench.lock altında. Asıl sayılar `results/03/ssh-vs-russh-run2.*` dosyasından (load ~1). İlk koşu
  (`ssh-vs-russh.*`) load 40 altında yapıldı ve çok gürültülü; yalnız arşiv için duruyor.
- Disk dolması (/tmp "No space") yalnız birim testi derlemesini bozdu. O derleme diskte yeniden yapıldı. Hiçbir ölçüm bundan etkilenmedi.

## Ölçüm özeti (medyan, run2)
| Senaryo | OpenSSH | russh (XAXA yolu) |
|---|---|---|
| bağlan + `true`, chacha (süreç duvar saati) | 126 ms | 38,9 ms |
| bağlan + `true`, aes256-gcm | 84,8 ms | 38,5 ms |
| bağlan + `true`, ProxyJump | 157 ms | 62,2 ms |
| toplu, PTY yok, chacha | 593 MB/s | 682 MB/s |
| toplu, PTY yok, aes256-gcm | 1333 MB/s | 2090 MB/s |
| toplu, PTY, chacha | 106 MB/s | 125 MB/s |
| toplu, PTY, aes256-gcm | 124 MB/s | 126 MB/s |
| toplu, ProxyJump, chacha | **572 MB/s** | **386 MB/s** |

russh aşamaları (yerel): TCP <1 ms, kex bitişi 8 ms, kimlik doğrulama bitişi 24 ms, kanal 24,5 ms. Exec'ten ilk bayta kadar
yaklaşık 14 ms geçiyor; bunun büyük kısmı fish açılışı.
50 ms RTT'de (kullanıcı modu `delay_proxy.py`, `results/03/rtt-50ms.json`): OpenSSH 492 ms, russh 435 ms. russh dökümü:
kex 156 ms (vekil bağlantısı dahil yaklaşık 3 RTT), kimlik doğrulama +162 ms (yaklaşık 3 RTT), kanal +51 ms (1 RTT), exec yanıtı +66 ms.
PTY isteği ile shell/exec isteği russh'ta cevap beklenmeden ardışık gönderiliyor; ek RTT eklemiyor.

## Bulgular (önem sırasıyla)

### 1. Etkileşimli çıktıya sabit 8 ms gecikme ekleniyor (tuş yankısı). Yama: patches/03-1.diff
- Yer: `src-tauri/src/ssh.rs:2031-2061` (`shell_reader`).
- Sorun: Boşta gelen ilk veri parçası bile hemen gönderilmiyor; önce 8 ms'lik zamanlayıcı kuruluyor. Bu yüzden her tuş yankısı ve
  her prompt, xterm'e en az 8 ms geç ulaşıyor.
- Kök neden: Birleştirme penceresi yalnız arkadan tetikleniyor (trailing-edge).
- Öneri: Önden tetikleme (leading-edge). Son boşaltmadan beri 8 ms geçtiyse ve zamanlayıcı kurulu değilse parça hemen
  gönderilir. Sonraki parçalar eskisi gibi 8 ms içinde birleşir; 64 KiB sınırı aynı kalır. Kontrol saf bir `flush_due`
  yardımcısında duruyor ve `flush_due_leading_edge` birim testiyle (duraklatılmış tokio saati) sınanıyor.
- Ölçülen (`results/03/flush-ab.json`, PTY, 50 ms arayla 40 satır, 5×ABAB). Gecikme, verinin varışından IPC'ye
  verilmesine kadar geçen süre:
  - Mevcut kod: medyan 9,1 ms, en çok 9,2 ms.
  - Yamalı: medyan 0,01 ms, en çok 0,11 ms.
  - Toplu PTY (200 MB) etkilenmiyor: 117 → 120 MB/s, parça sayısı aynı (3041), CPU 0,89 → 0,87 s.
- Risk: düşük. Bir parça artı birleştirme davranışı korunuyor. Sınama: yamalı ağaçta `cargo test --lib ssh::tests`
  13/13, e2e `ssh::e2e::conn` 13/13 (xvfb-run), clippy'de ssh.rs için uyarı yok.
- Not: IPC ve xterm tarafındaki maliyet bu ölçüme dahil değil; tüketici olarak mpsc kullanıldı.

### 2. ProxyJump aktarımı OpenSSH'ın yaklaşık %67'sinde. Yama: patches/03-2.diff
- Yer: `src-tauri/src/ssh.rs:1295-1302` (`Hop::connect` Config, `maximum_packet_size` varsayılanı 32 KiB).
- Sorun: İç oturumun yaklaşık 32 KiB'lik SSH paketleri, atlama oturumunun 32 KiB'lik kanal paketlerine sığmıyor. Her paket ikiye
  bölünüyor ve paket ile mesaj sayısı ikiye katlanıyor.
- Öneri: Yalnız atlama (HOP_JUMP) oturumunda `maximum_packet_size: 256 KiB`. Doğrudan bağlantılar değişmiyor.
- Ölçülen (`results/03/cfg-ab-jump.*`, `patch03-2-ab.*`, 7×ABAB):

  | Varyant | Medyan | min–max |
  |---|---|---|
  | mevcut | 363–417 MB/s | — |
  | yama 03-2 (yalnız dış oturum 256 KiB) | **569 MB/s (+%36)** | 499–631 |
  | iki oturumda da 256 KiB | 648 MB/s | — |
  | yalnız 64 KiB | 474 MB/s | — |

  Bayt sayıları her koşuda tam (202 631 579). Doğrudan bağlantıda 256 KiB'nin etkisi yok (679 ve 693 MB/s, gürültü içinde).
- Risk: düşük. RFC 4254'e göre alıcı, kabul ettiği en büyük paketi kendisi bildirir. OpenSSH sunucusuyla çalıştığı ölçüldü.
  Paket başına bellek 256 KiB'ye çıkıyor. Diğer SSH sunucu yazılımlarıyla denenmedi.
- **Üç değerli yeniden ölçüm** (koordinatör isteği; `results/03/jump-maxpkt-3way.*`): yalnız dış oturum, ProxyJump, 200 MB,
  kilit altında 5×ABAB, load ~0,5. Bayt sayıları üç varyantta da tam (202 631 579).

  | Değer | Medyan | min–max |
  |---|---|---|
  | 32 KiB (taban) | 393 MB/s | 321–453 |
  | 65535 | 336 MB/s | 293–488 |
  | 256 KiB | 608 MB/s (+%55) | 485–643 |

  65535 tabandan farklı değil; aralıklar örtüşüyor ve medyanı daha düşük. Önceki koşuda iki oturumda da 64 KiB 474 MB/s vermişti; o koşu iç
  oturumu da değiştirdiği için bununla karşılaştırılamaz.
- Neden 65535 yetmiyor (doğrulanmadı): iç oturumun yaklaşık 32 KiB'lik paketleri artı başlıkları,
  sshd'nin direct-tcpip okuma parçalarıyla 64 KiB sınırında hâlâ bölünüyor olabilir.
- Uyarı mesajı: russh `client/mod.rs:1232`'deki 65535 kontrolü yalnız `error!` günlüğü yazıyor, davranışı değiştirmiyor.
  256 KiB'de aktarım bütün koşularda doğru tamamlandı.
- Öneri: kazanç isteniyorsa 256 KiB, yalnız HOP_JUMP için. Günlük kirliliği istenmiyorsa 32 KiB'de kalın.
  65535'in ölçülen bir faydası yok.

### 3. Pencere 16 MiB, ProxyJump'ta 2 MiB'den yavaş (bilgi, yama yok)
- Ölçülen: atlama oturumunda russh varsayılanı 2 MiB pencere 534 MB/s, XAXA'nın 16 MiB'i 363 MB/s. Doğrudan bağlantıda fark yok
  (677 ve 693 MB/s).
- Yerelde (RTT yaklaşık 0) ölçüldü. 16 MiB pencere yüksek gecikmeli hatlarda (BDP) işe yarar; bunu ölçemedim, çünkü root/tc yok
  ve Python vekili toplu aktarım için çok yavaş.
- Öneri: 03-2 uygulandıktan sonra değiştirme. 256 KiB paket ile 2 MiB pencerenin birlikte kullanımı (532 MB/s), yalnız 256 KiB'den (648 MB/s)
  daha kötü. Düşük öncelik.

### 4. channel_buffer_size, nodelay, Nagle: darboğaz yok
- `nodelay: true` ve `TcpStream::set_nodelay` zaten açık (`ssh.rs:893,902,1299`).
- `CHANBUF=1024` ölçüldü: doğrudan 679 MB/s, atlama 366 MB/s; ikisi de değişmedi.
- Öneri yok.

### 5. PTY aktarımının sınırı sunucu tarafında (bilgi)
- PTY'de sshd, pty'den küçük parçalar okuyor: 200 MB için 111k–150k mesaj, mesaj başına yaklaşık 1,4 KB. PTY olmadan 6184 mesaj
  (32 KiB). OpenSSH istemcisi de aynı tavanda (106–124 MB/s). russh'ın CPU'su PTY'de 0,84 s, PTY'siz 0,25 s.
- İstemciden düzeltilemez. `shell_reader`'ın 64 KiB birleştirmesi IPC parça sayısını zaten 3041'e indiriyor.

### 6. Şifreli anahtar çözme (bcrypt-pbkdf): sorun yok
- `bcrypt-pbkdf` ve `blowfish` opt-level 3 listesinde değil. A/B sonucu (`results/03/keyload.json`): opt "s" 166,8 ms,
  opt 3 171,4 ms, `ssh-keygen -y` 156 ms. Kazanç yok, yama önerilmiyor.
- Çözme zaten `spawn_blocking` içinde (`ssh.rs:1183,1208`).

### 7. Bağlantı kurulumu: sorun yok
- russh, OpenSSH'tan hızlı: yerelde 39 ve 85–126 ms (OpenSSH süreç açılışı dahil); 50 ms RTT'de 435 ve 492 ms.
- Atlama sunucuları sırayla bağlanıyor; bu zorunlu.
- Sıkıştırma isteğe bağlı ve varsayılanı kapalı (`ProfileDialog.svelte:353`). Ölçülmedi; düşük öncelik.
- Kapanış (`Conn::disconnect`) yalnız mesaj gönderiyor, beklemiyor.

## Ölçülmeyenler
- Gerçek XAXA ikilisi ve webview IPC ile xterm maliyeti: tüketici mpsc ile taklit edildi.
- Yüksek RTT'de toplu aktarım ve pencere etkisi.
- Sıkıştırma.
- Agent ve şifreyle kimlik doğrulama gecikmesi.

## Dosyalar
- Betikler: `benchmarks/ssh/`:
  - `sshd-up.sh`: geçici sshd.
  - `bench.py`: ssh ile russh karşılaştırması.
  - `flush_ab.py`: yama 03-1 A/B.
  - `cfg_ab.py`: Config A/B; `VARIANTS` ile alt küme seçilir.
  - `rtt.py` ve `delay_proxy.py`: gecikmeli hat ölçümü.
  - `keyload.py`: şifreli anahtar çözme süresi.
  - `russh-bench/`: ortam değişkenleri `WINDOW`, `MAXPKT`, `CHANBUF`, `JUMP_MAXPKT`, `LEADING`, `SINK`.
- Ham sonuçlar: `benchmarks/results/03/`.
- Yamalar: `benchmarks/findings/patches/03-1.diff` (shell_reader + test), `03-2.diff` (atlama maxpkt). İkisi de `git apply`
  ile tek tek ve birlikte uygulanabiliyor.
