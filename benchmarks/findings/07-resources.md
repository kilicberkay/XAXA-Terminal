# 07 — RAM, CPU ve kaynak yönetimi (süreç ağacı ölçümü)

Taban: v0.9.0 (d0270e3), `benchmarks/bin/baseline/xaxa-terminal` (tauri build --no-bundle, custom-protocol).
Ortam: Xvfb 1600x1000x24 (`GDK_BACKEND=x11`, GPU yok, Mesa yazılım GL), HOME/XDG_* geçici klasör, `SHELL=/bin/sh`,
tauri-driver + WebKitWebDriver (e2e-ui/helpers.mjs yardımcıları), güncelleme denetimi kapalı (ağ yok).
Ölçüm `/proc/<pid>/{status,smaps_rollup,stat,fd}` üzerinden; süreç ağacı = uygulama + WebKitWebProcess + WebKitNetworkProcess + kabuklar.
Tüm koşular `bench.lock` altında. Makine paylaşımlı (başka ajanlar CPU kullanıyor), bu yüzden süreler gürültülü.

**PSS notu:** PSS paylaşılan kitaplık sayfalarını paylaşan süreç sayısına böler. Aynı anda başka ajanların WebKit
örnekleri açılıp kapandığı için PSS koşudan koşuya ±100 MB oynadı (smoke koşusunda 282 MB, run1'de 377 MB, RSS ikisinde de 550 MB).
Karşılaştırmalarda bu yüzden **USS** (Private_Clean+Private_Dirty, başka süreçlerden etkilenmez) da verildi (run2 ve sonrası).

## Ölçüm özeti (taban)

| durum | app (Rust+GTK) | WebKitWebProcess | WebKitNetworkProcess | toplam |
|---|---|---|---|---|
| taze başlangıç, sekme yok: PSS / USS MB | 123 / 85 | 218 / 178 | 37 / 27 | **377 / 290** (RSS 554) |
| 1 yerel sekme açık: PSS / USS MB | 122 / 85 | 259 / 218 | 36 / 27 | **419 / 331** (+ sh 1,5) |
| iş parçacığı / fd (sekme yok) | 46 / 56 | 56 / 38 | 12 / 27 | 114 / 121 |
| boşta CPU, sekme yok, 60 sn | 0,02 % | 0,00–0,02 % | 0 | **0,02–0,03 %** |
| boşta CPU, 1 sekme, imleç yanıp söner (varsayılan), 60 sn | 0,17 % | 0,63 % | 0 | **0,80–0,86 %** |
| boşta CPU, 1 sekme, `cursorBlink:false`, 60 sn | 0,13 % | 0,17 % | 0 | **0,30 %** |

Kilit ekranına kadar: 574–667 ms (WebDriver oturumu dahil; 3 koşu). Sekme başına maliyet: web +~40 MB USS
(xterm + WebGL), app +3 iş parçacığı (okuyucu, yazıcı, bekleyici) ve +4 fd; kapatınca geri döner.
Ham veri: `benchmarks/results/07/run1-default.json`, `run2-noblink.json`, özet `summary.md`.

## Bulgular (önem sırasıyla)

### 1. Yerel PTY çıktısında uygulama ve webview belleği patlıyor — local.rs:498-517 (Yüksek, yama: 02-1)

- **Sorun:** `seq 1 5000000` (38,9 MB) çıktısında kabuk 1,6 sn'de bitiyor ama ön yüz 13 sn sonra sakinleşiyor. Bu sürede
  uygulama süreci 514 MB'a (PSS) çıkıyor, WebKitWebProcess 1,4 GB'a; toplam ağaç ~1,9–2,0 GB. Sekme kapandıktan 10 sn
  sonra bile app 420 MB USS tutuyor (taze: 85 MB).
- **Kök neden:** okuyucu iş parçacığı her `read()` sonucunu ayrı `Channel::send` ile yollar. Ajan 02'nin ölçümüne göre PTY
  okumaları ortalama ~240 bayt (`results/02/pty_chunks.jsonl`). Tauri 2.13 1 KiB altındaki ham gövdeleri webview'de ayrı
  `eval` betiğine çevirir, üstündekileri sınırsız `ChannelDataIpcQueue`'ya koyar (`tauri-2.13.0/src/ipc/channel.rs:36-38, 47-104`).
  Okuyucuda geri basınç olmadığı için yüz binlerce betik/kuyruk girdisi webview'in tüketme hızından çok daha hızlı birikir.
  Biriken bellek app'te glibc tarafından tutulur (tepe değerinde kalır).
- **Öneri:** `benchmarks/findings/patches/02-1.diff` (Ajan 02: 8 ms / 64 KiB paketleme + sınırlı `sync_channel(64)`). Bu
  yamayı ayrı bir kopyada derleyip (`~/.cache/xaxa-perf-targets/target-07`) aynı senaryoda ABAB ölçtüm:

| koşu (seq 1 5000000) | sakinleşme ms | tepe app PSS MB | tepe web PSS MB | tepe toplam MB | kapanınca toplam USS MB | app+web CPU-sn |
|---|---|---|---|---|---|---|
| taban 1 | 13 119 | 514 | 1 445 | 1 964 | 1 078 | 28,5 |
| **02-1 1** | **4 481** | **123** | **553** | **711** | **559** | **4,7** |
| taban 2 | 13 132 | 487 | 1 378 | 1 887 | 708 | 26,5 |
| **02-1 2** | **4 471** | **123** | **498** | **656** | **505** | **4,7** |

  Yani tepe bellek ~2,8 kat, ön yüzün işi bitirme süresi ~2,9 kat, CPU ~5,8 kat düşüyor; app süreci büyük çıktıda hiç
  büyümüyor (6,9 MB çıktıda da 80–84 MB USS'de kalıyor, tabanda 140–250 MB).
- **Risk:** düşük–orta: 8 ms ek gecikme yalnız ilk parçadan sonra oluyor; etkileşimli yankıda ölçülmedi (Ajan 02/01 kapsamı).
- **Kanıt:** `results/07/ab-{base,patch}-{1,2}.json`, `ab-big-summary.md`; düzenlenmemiş taban: `run3-big5m.json`;
  yamalı tam koşu (boşta, 20 döngü, tekrarlı büyük çıktı): `run5-patch02-1.json`; regresyon yok (fd/iş parçacığı/boşta CPU aynı).

### 2. App sürecinde tutulan bellek sızıntı değil, ayırıcı tutması (Bilgi)

- Tabanda 6,9 MB'lık çıktıyı 6 kez tekrarlayınca (sekme aç → `seq 1 1000000` → kapat) app USS 147 → 109 → 175 → 198 → …
  arasında oynuyor ve doğrusal artmıyor. `MALLOC_ARENA_MAX=2` ile 194 → 197 → 197 MB'da düz kalıyor (`run4-arena2.json`).
  Yani tepe değer glibc arenalarında tutuluyor; geri vermiyor ama her seferinde büyümüyor. `MALLOC_ARENA_MAX=2` tepeyi
  anlamlı düşürmedi (188 vs 194–200 MB), bu yüzden önerilmiyor. Kök çözüm bulgu 1 (02-1 ile app hiç büyümüyor).

### 3. WebKitWebProcess sekme aç/kapat ve büyük çıktı sonrası belleği geç bırakıyor (Orta, ölçüldü; kod yaması yok)

- 60 sekme aç/kapat (`run1`): web PSS her döngüde ~+0,35 MB, 60 döngüde +40 MB (iki yarıda da aynı eğim). 20 döngülü iki
  koşuda (`run2`, `run5`): ilk 10 döngüde +3,5–3,7 MB/döngü, sonra düz ya da hafif düşüş. Büyük çıktı tekrarında web USS
  bir adımda 160 MB düşüyor (`run5` bigRepeat 1) ya da 260 MB (`run1` bigRepeat 6). Sayfada `gc()` çağrılamadığı için kesin
  ayırt edilemedi, ama ani düşüşler bunun JS GC zamanlamasından (JSC çöp toplayıcısı) geldiğini gösteriyor; tutulan
  `Terminal` nesnesi kanıtı yok. Kod tarafında TerminalPane temizliği tam (`term.dispose`, `webgl.dispose`,
  `ro.disconnect`, olay dinleyicileri, `termClose`), Tauri `Channel` Rust tarafı düşünce `end` mesajıyla geri çağrısını siliyor.
- **Öneri:** yok (ölçülebilir sızıntı yok). Daha uzun koşu (≥300 döngü) yapılırsa plato kesinleşir; ölçülmedi.

### 4. İmleç yanıp sönmesi boşta CPU'nun büyük kısmı (Düşük)

- 1 sekme açıkken boşta toplam %0,80–0,86, `cursorBlink:false` ile %0,30 (web %0,63 → %0,17). Fark imlecin 600 ms'lik
  yeniden çizimi; Xvfb'de yazılım GL ile ölçüldü, gerçek GPU'da daha düşük olabilir (ölçülmedi). Varsayılan `cursorBlink: true`
  (settings.svelte.ts:92) yaygın terminal davranışı; değiştirmek UX kararı. Odak penceredeyken geçerli.

### 5. Kaynak sızıntısı yok: fd, iş parçacığı, süreç (Bilgi, olumlu)

- 60 sekme aç/kapat sonunda: app fd 57 → 57, web fd 38 → 38, toplam iş parçacığı 114 → 110 (sakin), artık kabuk süreci 0,
  zombi yok. Kapatırken iş parçacığı sayısı 400 ms sonra 45'te, birkaç sn sonra 43'te: `LocalTerm::close`'un 2 sn'lik
  SIGKILL iş parçacığı (local.rs:364) beklendiği gibi bitiyor.
- Büyük çıktı sonrası sekme kapanınca app 60 → 57 fd, 46 → 43 iş parçacığı.

## Statik denetim (zamanlayıcılar, haritalar, süreçler)

Periyodik işler, hepsi sınırlı ya da koşullu:
- `App.svelte:68` otomatik kilit `setInterval` 10 sn (ucuz karşılaştırma). `updates.svelte.ts:109-110` 10 sn sonra bir kez + 24 saatte bir.
- `TerminalPane.svelte:358` 500 ms geri sayım, yalnız `tab.reconnect` varken. `ServerStats.svelte:43-69` `setTimeout` zinciri,
  yalnız etkin+görünür SSH sekmesinde; üst üste binmeyi `inflight` engelliyor.
- `external_edit.rs:21,571` düzenleme başına 1 sn yoklama, düzenleme bitince duruyor. `sftp.rs:158` hız sınırı beklemesi (200 ms dilim).
- Ölçüm: sekme yokken 60 sn'de toplam 2–3 CPU tiki (%0,02–0,05), uyanma kaynağı yok denecek kadar az.

Haritalar ve ömür: `Terminals` (term.rs) `finished`/`term_close` ile siliniyor; `session_log::DETACHED` her eklemede
`retain(!is_finished)` ile budanıyor; SSH `close_conn` (ssh.rs:732-744) sftp/forward/stats/external_edit kayıtlarını birlikte
temizliyor; `ftp.sessions` `ftp_disconnect` ile, ön yüz sekme kapanınca çağırıyor (app.svelte.ts:620, 1249, 1263).
`sftp.parts` bilerek kalıcı (yarım aktarımı sürdürmek için). Ön yüz haritaları (`notify.ts` bekleme süresi budaması,
`earlyTermExits` 30 sn, `wakers`, `profileWaiters`, `paneReconnecting`) silme yollarına sahip. Sınırsız büyüyen harita bulunmadı.

Düşük öncelik (sıcak yol kanıtı yok, yama yok):
- `ssh.rs:2043` `flush` her gönderimde `Vec::with_capacity(64 KiB)` ayırıyor; tek tuş yankısında da 64 KiB kapasiteli Vec
  kuyruğa (≥1 KiB değilse eval'e) gidiyor. Geçici; ölçülebilir etkisi bu çalışmada test edilmedi (SSH koşusu yapılmadı).
- SSH çıktısında da webview'e geri basınç yok (Ajan 02 bulgu 3); SSH ile büyük çıktı belleği **ölçülmedi**. 64 KiB paketlediği
  için yerel taban kadar kötü olması beklenmez, ama Tauri kuyruğu sınırsız.

## Ölçülmeyenler

- Gerçek GPU / Wayland altında WebGL bellek ve CPU (yalnız Xvfb + yazılım GL).
- SSH/SFTP oturumu açık boşta CPU ve keepalive maliyeti; FTP/telnet/seri.
- ≥300 döngü uzun sızıntı koşusu; JS yığın anlık görüntüsü (WebKit denetçisi WebDriver ile açılamadı).

## Betikler ve ham veri

- `benchmarks/resources/measure.mjs`: Xvfb + tauri-driver (kendi portu) ile uygulamayı yalıtılmış başlatır; taze, boşta (sekmesiz/1 sekme),
  N sekme aç/kapat, büyük çıktı (`seq`, bitişi bayrak dosyasıyla), tekrarlı büyük çıktı. Seçenekler: `--app --out --cycles --idle --big --bigRepeat --settings '<json>' --port`.
- `benchmarks/resources/analyze.py`: JSON → markdown tablolar ve döngü eğimi (ilk/ikinci yarı).
- `benchmarks/resources/ab-big.sh` + `ab_summary.py`: taban/yamalı ABAB büyük çıktı karşılaştırması.
- `benchmarks/results/07/`: `run1-default` (60 döngü, 6 tekrar), `run2-noblink`, `run3-big5m`, `run4-arena2` (`MALLOC_ARENA_MAX=2`),
  `run5-patch02-1`, `ab-*`, `summary.md`, `ab-big-summary.md`.

Yeniden koşmak için:
```
flock <scratch>/bench.lock node benchmarks/resources/measure.mjs \
  --app benchmarks/bin/baseline/xaxa-terminal --out benchmarks/results/07/run.json --cycles 60 --idle 60 --big 1000000 --bigRepeat 6
python3 -I benchmarks/resources/analyze.py benchmarks/results/07/run.json
```

## Entegrasyon sonrası (benchmarks/bin/flow)

İkili: `benchmarks/bin/flow/xaxa-terminal` (çıktı paketleme, 02-1'e eşdeğer + ack tabanlı akış denetimi, 4 MiB onaysız sınır).
Taban: `benchmarks/bin/baseline/xaxa-terminal`. Kilit altında ABAB, ikişer koşu. Ham veri `benchmarks/results/07/flow/`
(`ab-patch-*` ve `life-patch-*` dosyaları = flow ikilisi). Betikler: `resources/ab-big.sh`, `resources/ab-life.sh`, `ab_summary.py`, `life_summary.py`.

### Büyük çıktı: seq 1 5000000 (38,9 MB)

| koşu | kabuk ms | sakin ms | tepe app PSS MB | tepe web PSS MB | tepe toplam MB | kapanınca toplam USS MB | app CPU-sn | web CPU-sn |
|---|---|---|---|---|---|---|---|---|
| taban 1 | 1 629 | 12 058 | 495 | 1 357 | 1 860 | 905 | 11,9 | 15,1 |
| **flow 1** | 2 117 | **3 942** | **127** | **517** | **680** | **544** | **1,8** | **2,6** |
| taban 2 | 1 627 | 13 104 | 509 | 1 386 | 1 915 | 1 031 | 12,3 | 15,3 |
| **flow 2** | 2 108 | **3 934** | **124** | **518** | **678** | **328** | **2,4** | **2,5** |

- Ön yüzün işi bitirme süresi 12,1–13,1 sn → 3,9 sn (~3,2 kat), tepe toplam bellek ~2,8 kat, app+web CPU ~5,5 kat düşüyor.
  Uygulama süreci büyümüyor (127 MB tepe, kapanınca 85–87 MB USS; tabanda 407–425 MB kalıyor).
- Kabuğun bitişi 1,6 → 2,1 sn: akış denetimi üreticiyi webview hızına bağlıyor (beklenen geri basınç; kullanıcıya görünen
  bitiş "sakin" sütunu, o da 3 kat kısa). 02-1'e göre (4,47 sn) sakinleşme biraz daha kısa, tepe bellek aynı düzeyde.

### Yaşam döngüsü: 20 sekme aç/kapat + boşta CPU (60 sn)

| koşu | taze USS MB | boşta CPU sekmesiz % | boşta CPU 1 sekme % | web USS döngü 0→20 MB | app fd 0→20 | toplam fd | iş parçacığı 0→sakin | artık kabuk |
|---|---|---|---|---|---|---|---|---|
| taban 1 | 281 | 0,03 | 0,88 | 202→236 | 57→57 | 122→122 | 113→110 | 0 |
| flow 1 | 266 | 0,00 | 0,93 | 182→205 | 57→57 | 122→122 | 109→108 | 0 |
| taban 2 | 272 | 0,02 | 0,86 | 196→225 | 57→57 | 122→122 | 111→108 | 0 |
| flow 2 | 261 | 0,02 | 0,98 | 176→202 | 57→57 | 122→122 | 110→110 | 0 |

- fd, iş parçacığı ve süreç sızıntısı yok; açık sekme başına app'te +1 iş parçacığı (47 vs 46; paketleyici), kapatınca geri dönüyor.
- Sekmesiz boşta CPU aynı. 1 sekme açıkken (imleç yanıp sönerken) web +0,08–0,12 puan (0,68 → 0,76/0,80 %); 60 sn'de
  ~5–7 tik fark, iki örnekle gürültü sınırında. Kaynağı (ör. ack yolu) doğrulanmadı; boşta veri akmadığı için ack beklenmez.
- **Sonuç:** gerileme görülmedi; büyük çıktıdaki kazanç 02-1 ile aynı düzeyde ve korunuyor.
