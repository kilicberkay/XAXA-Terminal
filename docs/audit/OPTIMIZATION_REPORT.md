# Optimizasyon raporu (0.9.1)

Dal `release/0.9.1`, taban `d0270e3` (v0.9.0). Codex'in hata düzeltmeleri `b40ecc7` commit'inde ([hata raporu](BUG_HUNT_REPORT.md)). Bu rapor sonraki performans ve sadeleştirme değişikliklerini kapsar. Ölçüm yöntemi [benchmark raporunda](BENCHMARK_REPORT.md).

## Kabul edilen değişiklikler

### 1. Yerel terminal çıktısının birleştirilmesi
- **Modül:** `term.rs` (`forward_coalesced`), `local.rs`
- **Sorun:** Her PTY okuması ayrı bir IPC mesajıydı; ortalama ~240 bayt. 67,8 MB çıktı 186 000–294 000 mesaj ediyordu. Tauri'de her mesaj ana iş parçacığında bir `eval` demek; 1 KiB altındaki veri JSON sayı dizisine çevriliyor.
- **Kök neden:** SSH okuyucusunda 8 ms / 64 KiB birleştirme vardı, yerel PTY'de yoktu.
- **Çözüm:** Okuyucu iş parçacığı parçaları sınırlı bir kuyruğa yazar. İkinci iş parçacığı bunları birleştirir:
  - Boştayken gelen ilk parça beklemeden gider; akış sürerken en çok 8 ms'de ya da 64 KiB'ta bir mesaj gönderilir.
  - Gönderim yavaşken kuyrukta biriken parçalar da aynı mesaja alınır.
- **Ölçülen:**
  - Mesaj sayısı: 67,8 MB'ta ~190 000 → 1 031.
  - `seq 1 5000000`, toparlanma: 12,6 sn → 3,9 sn.
  - `seq 1 5000000`, tepe toplam bellek: 1,9 GB → 680 MB.
  - `seq 1 5000000`, CPU: 27 sn → 4,4–4,9 sn.
- **Test:** `term::tests::coalesces_bursts_without_delaying_idle_output`
- **Ödünleşim:** Açık sekme başına bir iş parçacığı fazla.

### 2. Yerel terminalde ack tabanlı akış denetimi
- **Modül:** `term.rs` (`Flow`, `term_ack`), `local.rs`, `TerminalPane.svelte`, `api.ts`, `lib.rs`
- **Sorun:** Hızlı çıktıda arka uç webview'u beklemiyordu. xterm'in 50 MB yazma tamponu aşılınca parçalar sessizce düşüyordu. `yes | head -c 200M` 15 dakikada bitmedi, 5 milyon parça kayboldu, webview 8,9 GB belleğe çıktı.
- **Çözüm:**
  - Ön yüz, xterm'in işlediği baytları 128 KiB adımlarla `term_ack` ile bildirir.
  - Yerel PTY okuyucusu, onaylanmamış veri 4 MiB'ı geçince bekler. Onay gelmezse 2 sn sonra devam eder; böylece terminal donmaz.
  - PTY EOF'unda terminal, kuyruktaki çıktı ekrana ulaşmadan bitti sayılmaz.
  - `term_ack` kilitli kasa izin listesindedir: kilit ekranının arkasında oturumlar akmaya devam eder, ack bilgi sızdırmaz.
- **Ölçülen (05, 07; entegrasyon ikilisi):**

  | Senaryo | v0.9.0 | 0.9.1 |
  | --- | --- | --- |
  | `yes \| head -c 200M` | bitmedi (900 sn), 5 029 639 parça düştü | 32–34 sn, 0 parça düştü |
  | Aynı senaryo, tepe bellek (webview / uygulama) | 8,9 GB / 4,6 GB | 605 MiB / 198 MiB |
  | `seq 1 2000000`, ön plan | 4 214 ms | 947 ms |
  | `seq 1 2000000`, arka plan sekmesi | 7 277 ms | 994 ms |

- **Testler:**
  - `term::tests::flow_blocks_over_budget_until_ack_or_close`
  - `local::tests::pty::pty_exit_after_large_output_keeps_order`
  - `TerminalPane.test.ts`: "akış denetimi"
  - `api.test.ts`
- **Ödünleşim:** Kabuğun kendisi, çıktı ekran hızında aktığı için daha geç biter (1,6 → 2,1 sn). Kullanıcının fark ettiği bitiş süresi ise 3 kat kısaldı.
- **Bilinen sınır:** Sıra testi, düzeltme olmadan kırmızıya dönmedi; düzeltmenin kırmızı-yeşil kanıtı yok.

### 3. SSH tuş yankısının beklemeden gönderilmesi
- **Modül:** `ssh.rs` (`shell_reader`)
- **Sorun:** Boşta gelen ilk parça bile 8 ms zamanlayıcıyı bekliyordu.
- **Çözüm:** Son gönderimden 8 ms geçtiyse parça hemen gönderilir. Akış sürerken birleştirme değişmedi.
- **Ölçülen:**
  - Yankı (süreç içi sunucu): 9,3 ms → 0,25 ms.
  - Yankı (russh kopyası): 9,1 ms → 0,01 ms.
  - PTY toplu aktarım: 117 → 120 MB/s (değişmedi).

### 4. ProxyJump atlama oturumunda 256 KiB paket
- **Modül:** `ssh.rs` (`client::Config`)
- **Sorun:** İç oturum paketleri, atlama oturumunun 32 KiB sınırında ikiye bölünüyordu.
- **Çözüm:** Yalnız atlama oturumunda `maximum_packet_size` 256 KiB oldu. Şifreleme ve host doğrulama değişmedi.
- **Ölçülen (5'er koşu, ABAB):**
  - 32 KiB (taban): 393 MB/s.
  - 65535: 336 MB/s (kazanç yok).
  - 256 KiB: 608 MB/s (+%55).
  - OpenSSH: 572 MB/s.
  - Bayt sayıları her koşuda tam.
- **Ödünleşim:** russh, 65535 üstü için `error!` günlüğü yazıyor; uygulamada günlükleyici kurulu olmadığı için görünmüyor.

### 5. İngilizce dışındaki dillerin tembel yüklenmesi
- **Modül:** `i18n.svelte.ts`, `main.ts`, `src/locales/*/index.ts`
- **Sorun:** 10 dilin sözlükleri (~700 kB) açılışta yükleniyordu.
- **Çözüm:**
  - İngilizce pakette kalır; seçili dil ilk çizimden önce beklenir, böylece metin İngilizceden dile atlamaz.
  - Diğer diller seçilince dil başına tek parça olarak yüklenir.
  - Yeni dilde `index.ts` eksikse `i18n.test.ts` yakalar.
  - Dil yüklenemezse uygulama İngilizce açılır.
- **Ölçülen:**
  - Açılış JS: 1 704 kB → 1 057 kB.
  - DOMContentLoaded: 69 → 41 ms.
  - Arayüz hazır, soğuk: 320 → 297 ms.
  - Arayüz hazır, sıcak: 284 → 259 ms.
  - Not: bu ölçüm ajan 08'in eşdeğer yamasıyla alındı (o yamada 35 dosya/dil vardı).
- **Ödünleşim:** Release ikilisi 13 894 968 → 14 071 744 bayt (+%1,3; Codex'in eklemeleri dahil). Dil başına tek parça seçildi; dosya başına tembel glob 315 tane 50 baytlık cephe parçası üretiyordu.

### 6. SFTP küçük dosya iyileştirmeleri
- **Modül:** `sftp.rs`
- **Değişiklikler:**
  - Küçük dosya başına ayrılan 1 MiB'lık sıfırlanmış tampon artık dosya boyutuna göre (8 KiB – 1 MiB).
  - Değişmeyen sürdürme kaydı her dosyada diske yeniden yazılmaz.
- **Ölçülen:**
  - Tampon: dosya başına 1,44 µs (10 000 dosyada ~15 ms).
  - Kayıt yazımı: kasa yazımı medyan 4,2 ms. Klasör aktarımında dosya başına senkron disk yazımı kalktı, kazanç doğrudan ölçülmedi.

### 6b. SFTP yüklemede birleşik SETSTAT
- **Modül:** `sftp.rs` (`set_part_attrs`)
- **Sorun:** Küçük dosya yüklemesinde her dosya 8 tur gidip geliyordu; izin ve zaman iki ayrı istekle gönderiliyordu.
- **Çözüm:** İzin, sahip ve zaman tek istekte gönderilir. Sunucu reddederse eski ayrı istekler denenir.
- **Ölçülen (20 ms RTT, 3 tur):** 1000 dosya 28,01 → 24,54 sn (−%12,4); 100 dosya −%12,2; klasör ağacı −%9,6. Yerelde fark yok.
- **Test:** `sftp_upload_sets_attrs_even_when_combined_setstat_is_rejected` (geri dönüş yolu olmadan kırmızı).

### 7. Ana iş parçacığını ve tokio işçilerini bloklayan çağrılar
- **Modül:** `vault.rs`, `fs_local.rs`
- **Değişiklikler:**
  - `vault_location_get` ayrı iş parçacığında çalışır: Argon2 kasa kilidini tutarken arayüz donmaz.
  - Yerel dosya komutları `spawn_blocking` ile çalışır (RUST-05): yanıt vermeyen ağ diski tokio işçisini kilitleyip SSH/SFTP'yi durdurmaz.
- **Test:** `fs_local::tests::commands_run_on_blocking_pool`

## Reddedilen ya da geri alınan değişiklikler

| Öneri | Neden |
| --- | --- |
| SSH okuyucusunda akış denetimi beklemesi | russh 0.65.4, kanal kuyruğuna gönderirken bağlantının tek döngüsünü bekletiyor (`client/encrypted.rs:619`). Okuyucu beklerse aynı bağlantıdaki SFTP, tüneller ve diğer kabuklar da durur. Ajan 12 buldu, kaldırıldı. SSH'te geri basınç açık risk olarak kaldı. |
| Release profili `opt-level=3` / `lto="thin"` | İkili +%34 / +%21 büyüdü; başlangıç ve terminal ölçümünde kazanç yok. |
| `$state` yerine `$state.raw` (FilePane) | 50 000 girdide 119,0 ve 117,3 ms; fark gürültü içinde. |
| `MALLOC_ARENA_MAX=2` | Tepe belleği düşürmüyor. |
| SFTP okuma boru hattı değişikliği | Zaten 32 istek; gecikmeli indirmede OpenSSH'ın 3,1 katı. |
| 16 eşzamanlı SFTP yazma | Gecikmeli büyük yüklemede +%20, ama yerelde 10 MiB yüklemeye ~40 ms ekliyor; nedeni bulunamadı. |
| Küçük dosya indirmede `fsync` kaldırma | Çökmede yarım dosya kalmasını önlüyor; btrfs'te 1000 dosyada ~0,18 sn maliyet kabul edildi. |
| SettingsDialog / TextEditor / xterm tembel yükleme | Tahmini kazanç 1–5 ms, akış değişikliği gerektiriyor. |
| Pencere arka plan rengi (boş pencere ~170 ms) | Tema açık/koyu olabildiği için tek renk iki temadan birinde ters flaş yapar. |

## Açık riskler

- **SSH'te webview geri basıncı yok.** Çok hızlı SSH çıktısında webview belleği büyüyebilir; xterm 50 MB sınırında parça düşürebilir (v0.9.0 ile aynı davranış). Doğru çözüm russh'ta kanal bazlı pencere denetimi ya da ayrı tamponlu okuyucu.
- **Akış onayında kayma.** Onay sayacı kayarsa terminal donmaz ama ileti başına 2 sn yavaşlar. Kayma kaynağı bulunmadı.
- **Arka plan sekmeleri** DOM çizicisiyle çizmeye devam ediyor (05).
- **PERF-01:** Kabuk çıktıktan sonra PTY'yi açık tutan arka plan süreci olursa okuyucu iş parçacığı o süreç bitene ya da çıktı üretene kadar yaşar. Kaynak kullanımı süreçle sınırlı.
