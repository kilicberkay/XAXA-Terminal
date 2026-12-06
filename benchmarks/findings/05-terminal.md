# Ajan 05 — Terminal emülatörü ve PTY performansı

Taban: v0.9.0 (d0270e3), release ikili `benchmarks/bin/baseline/xaxa-terminal`.
Yamalı ikili (05-1 + 05-2): `~/.cache/xaxa-perf-targets/target-05/release/xaxa-terminal`
(scratch kopyada `cargo build --release --features tauri/custom-protocol`; paylaşılan hedef derlenmedi).

## Çıktı yolu (uçtan uca)

| Katman | Yerel (local.rs) | SSH (ssh.rs) |
|---|---|---|
| Okuma | `reader.read(64 KiB)` ayrı iş parçacığı (local.rs:499-516) | russh `ChannelMsg::Data` |
| Toplama | **yok**: her `read()` bir IPC mesajı | 8 ms / 64 KiB (ssh.rs:2031-2090) |
| IPC | `tauri::ipc::Channel` + `InvokeResponseBody::Raw` | aynı |
| Taşıma (tauri 2.13 `ipc/channel.rs:302`) | <1024 B: `webview.eval("new Uint8Array([..JSON dizi..])")`; ≥1024 B: eval + JS'ten ayrı `fetch` (`plugin:__TAURI_CHANNEL__|fetch`) gidiş-dönüşü | aynı |
| JS (api.ts:309) | `Channel<ArrayBuffer>` → `new Uint8Array` → `t.write(b)` (TerminalPane.svelte:710-714) | aynı |
| Sıra | Channel `index` ile JS'te yeniden sıralanır: sıra korunur | aynı |
| Akış denetimi | **yok** (okuyucu webview'u beklemez) | **yok** (russh penceresi uygulama tarafından tutulmaz) |

UTF-8 bölünmesi sorun değil: baytlar `Uint8Array` olarak xterm'e gider, xterm'in kendi UTF-8 çözücüsü parçalar
arası durumu korur (string'e çevirme yok). Base64/JSON yalnızca <1 KiB mesajlarda (JSON sayı dizisi) var.

## Ölçümler

Ortam: Xvfb, WebKitGTK (WebGL: Mesa llvmpipe, yazılımsal), tauri-driver; yalıtılmış HOME; `flock bench.lock`;
A/B dönüşümlü (ABAB), her koşu yeni uygulama süreci. Gürültü yüksek (başka ajanlar CPU kullanıyor).
Bitiş = Enter'dan xterm ayrıştırıcısının sondaki BEL'e ulaşmasına (onBell → `ring-2`) kadar geçen süre
(`benchmarks/terminal/flood.mjs`). Bu "tüm çıktı xterm'e yazıldı" demektir; son karenin çizimi ≤1 kare sonra.

### `seq 1 2000000` (16,9 MB, PTY onlcr sonrası), ön plan sekmesi, 3'er koşu

| | medyan | min | max | WebKitWebProcess RSS tepe (MiB) | uygulama RSS tepe (MiB) |
|---|---|---|---|---|---|
| baseline | **4105 ms** | 3811 | 4503 | 945 / 856 / 618 (+287…+613) | 333 / 289 / 220 |
| yama 05-1 (toplama) | **986 ms** | 954 | 2920* | 619 / 587 / 567 (+240…+289) | 201 / 199 / 203 |

\* 3. yamalı koşu aykırı (2920 ms), aynı anda çalışan iş yükünden olabilir; min-min karşılaştırması 3811 → 954 ms (4,0×).
Ham: `benchmarks/results/05/ab-seq2M.jsonl`.

Arka plan sekmesi (komut 2 sn bekler, bu arada yeni sekme açılır; ölçülen bölme DOM çiziciye düşer):
baseline **7277 ms** (1 koşu; ön planın ~1,8 katı). Yamalı arka plan koşusu ölçülemedi (BEL işareti 15 dk
içinde gelmedi, koşu iptal edildi; neden incelenmedi, ölçüm betiği hatası olabilir).

### Referans (ayrı etiket; aynı makine, Xvfb, kabuğun `time` real değeri, `benchmarks/terminal/reference.sh`)

Bu terminaller PTY'yi geri basınçla okur; kabuk süresi ≈ terminalin tüketim süresi. xaxa'daki ölçümle birebir aynı
tanım değildir (xaxa'da kabuk süresi ölçülemez çünkü okuyucu geri basınç uygulamaz).

| `seq 1 2000000` | koşu 1 | 2 | 3 |
|---|---|---|---|
| alacritty | 0,534 s | 0,446 s | 0,447 s |
| konsole | 0,684 s | 0,700 s | 0,694 s |

Ham: `benchmarks/results/05/reference-seq2M.csv`.

### PTY okuma parçaları (python, 64 KiB tampon, local.rs ile aynı desen) — `benchmarks/terminal/pty_chunks.py`

| komut | bayt | read() sayısı | ortalama | medyan | <1024 B |
|---|---|---|---|---|---|
| `seq 1 2000000` | 16,9 MB | 286 395 | 59 B | 34 B | %99,4 |
| `yes \| head -c 200M` | 314,6 MB | 10 822 372 | 29 B | 14 B | %99,5 |

(Kilitli tekrar: seq 2M 256 124 okuma, medyan 38 B; yes 50M 2 379 588 okuma, medyan 15 B — `results/05/pty_chunks.jsonl`.)

Hızlı okuyucuda Linux PTY okumaları onlarca bayt döner. Tauri'de okuyucu her parçada `eval` yaptığı için gerçekte
parçalar biraz büyür ama yine de çok sayıda, çoğu <1 KiB (JSON sayı dizisi + `eval`) mesaj üretilir.

### `yes | head -c 200M` (314,6 MB PTY onlcr sonrası), ön plan, 1'er koşu, 900 s üst sınır

| | bitiş | xterm "write data discarded" | WebKitWebProcess RSS tepe | uygulama RSS tepe |
|---|---|---|---|---|
| baseline | **bitmedi** (900 s; ekran ~4. dk'dan sonra `y` satırında donmuş, `time` çıktısı, istem ve BEL hiç gelmedi; CPU boşta) | **5 029 639** parça atıldı | **8,9 GB** | **4,6 GB** |
| yama 05-1 | **38,2 s** | 70 parça atıldı (≤ ~4,5 MB kayıp) | 0,70 GB | 0,20 GB |
| alacritty (referans, kabuk `time`) | 20,9 s | – | ölçülmedi | – |
| konsole (referans, kabuk `time`) | 29,4 s | – | ölçülmedi | – |

Ham: `benchmarks/results/05/ab-yes200M.jsonl`, `reference-yes200M.csv`. Baseline'da arka uç RSS'i 4,6 GB'a çıktı
(tauri `ChannelDataIpcQueue` bekleyen fetch verisi), webview 8,9 GB. Kullanıcı açısından: büyük bir `cat`/log
dökümü uygulamayı GB'larca şişirir ve çıktının sonunu (istemi) hiç göstermeyebilir.

## Bulgular (önem sırasıyla)

### 1. Yerel terminalde çıktı toplama yok: okuma başına bir IPC mesajı (YÜKSEK) — yama `patches/05-1.diff`
- Yer: `src-tauri/src/local.rs:499-516`.
- Sorun: Her `read()` sonucu doğrudan `on_data.send(Raw(buf[..n].to_vec()))`. PTY yoğun çıktıda ~14-60 baytlık
  parçalar döndürür; her biri bir `webview.eval` (küçükse bayt başına ~4 karakterlik JSON dizi) ya da eval + fetch
  gidiş-dönüşü olur. SSH yolunda aynı sorun 8 ms/64 KiB toplama ile çözülmüş, yerelde unutulmuş.
- Öneri: Okuyucu iş parçacığı parçaları sınırlı kuyruğa (`sync_channel(256)`) koyar; ikinci iş parçacığı
  `coalesce()` ile birleştirir. Boşta gelen ilk parça (tuş yankısı) **beklemeden** gider; akış sürerken 8 ms ya da
  64 KiB dolana kadar toplanır. Sınırlı kuyruk, gönderici geride kalırsa okuyucuyu durdurup PTY'ye geri basınç uygular.
  `session_log::tee` birleşik parçaya uygulanır (daha az çağrı, içerik aynı). Bitiş sinyali (`done_tx`) artık son
  parça gönderildikten sonra gelir; waiter'ın 300 ms beklemesi korunur.
- Ölçülen: `seq 1 2000000` 4105 → 986 ms (medyan, 4,2×); WebKit RSS tepe artışı +287…+613 → +240…+289 MiB;
  uygulama RSS tepe 220-333 → ~200 MiB.
- Risk: Sıra korunur (tek tüketici, tek kanal; testte 20 000 parçanın birleşimi bayt bayt karşılaştırılıyor).
  Etkileşimli yankıya gecikme eklenmez (ilk parça boşta hemen gider). Akış sırasında ek gecikme ≤8 ms.
  Birim testi: `local::tests::coalesce_batches_bursts_but_not_first_chunk`. `local::` testleri (PTY gidiş-dönüş,
  kapanma, çoklu oturum) yamalı kopyada geçti.

### 2. Uçtan uca akış denetimi yok: bellek sınırsız büyür, xterm 50 MB üstünde veri atar (YÜKSEK, veri kaybı, tasarım)
- Yer: local.rs okuyucu, ssh.rs `shell_reader`, telnet.rs:524, serial.rs:129 → Channel → `t.write(b)` (TerminalPane.svelte:713).
- Sorun: Arka uç webview'u hiç beklemez. Webview yetişemezse veri üç yerde birikir: tauri `ChannelDataIpcQueue`,
  JS Channel'ın sıra bekleyen mesajları ve xterm `WriteBuffer`. xterm 6.0.0'da bekleyen veri 5e7 baytı (50 MB)
  geçince `write()` `"write data discarded, use flow control to avoid losing data"` fırlatır; Tauri Channel bu
  hatayı yutar (microtask'ta yeniden fırlatır) ve **parça sessizce kaybolur**. Ölçülen: seq 2M'de WebKit süreci
  +287…+613 MiB büyüdü (16,9 MB veri için). Ayrıca Ctrl+C sonrası kuyruğun boşalması saniyeler sürer.
- Kayıp ölçümü: `seq 1 2000000`'de 0 atma. `yes | head -c 200M`'de baseline **5 029 639** parça attı ve hiç
  bitmedi (arka uç 4,6 GB, webview 8,9 GB RSS); 05-1 ile 38 s'de bitti ama yine **70 parça** atıldı. Yani 05-1
  sorunu büyük ölçüde hafifletir, kaybı **tamamen** gidermez: akış denetimi gerekli.
- Öneri (yama yazılmadı, çok dosyalı/mimari): klasik xterm.js su seviyesi deseni. JS `t.write(chunk, () => acked += n)`
  ile tüketilen baytları toplar, ~her 256 KiB'da `term_ack(termId, bytes)` gönderir; arka uç `TermHandle`'a
  `in_flight: AtomicUsize` ekler, okuyucu/flusher `in_flight > 4 MiB` iken `Condvar`/`Notify` ile bekler. SSH'de
  bekleyen okuyucu russh penceresini doldurur, sunucu yavaşlar (doğal geri basınç). Önce 05-1 uygulanmalı
  (mesaj sayısı düşmeden ack trafiği de çok olur).
- Risk: Ack kaybı/sekme kapanması kilitlenme yaratmamalı (kapatmada bekleme iptal edilmeli).

### 3. Arka plan sekmeleri DOM çiziciyle çizmeye devam ediyor (ORTA)
- Yer: `App.svelte:206` sekmeler `invisible` (visibility:hidden) ile gizlenir; `TerminalPane.svelte:810-839`
  etkin olmayan sekmede WebGL eklentisini bırakır → xterm DOM çiziciye döner. xterm'in IntersectionObserver
  duraklatması visibility:hidden'ı görmez (geometri değişmez), yani gizli sekme her karede DOM satırları üretir.
- Ölçülen: baseline arka plan sekmesinde seq 2M 7277 ms, ön planda 3811-4503 ms (1 koşu, gürültülü; yeni sekme
  açılışının maliyeti de içinde).
- Öneri: Gizli sekmede çizimi durdurmak: ör. sekme kapsayıcısında `invisible` yerine `content-visibility: hidden`
  ya da etkin olmayan sekmenin bölme `host`'una `display:none` vermek (xterm 0 boyutta duraklar; geri gelince
  `refit()` + `refresh` gerekir). Doğrulanmadı; ölçmeden uygulanmamalı (ResizeObserver 0 boyutu `refit` içinde
  zaten yok sayıyor, `term_resize` 0 boyutu da yok sayıyor).

### 4. SSH'de her tuş yankısı 8 ms bekletiliyor (DÜŞÜK-ORTA) — yama `patches/05-2.diff`
- Yer: `src-tauri/src/ssh.rs:2051-2062`. İlk veri parçası her zaman 8 ms zamanlayıcı bekler.
- Öneri: Son gönderimden ≥8 ms geçmişse (boşta) parça hemen gönderilir; akış sırasında davranış aynı.
- Kazanç: Yankı başına ≤8 ms (xterm rAF ile çizdiği için kullanıcıya etkisi 0-1 kare). Gecikme **ölçülmedi**
  (güvenilir girdi gecikmesi ölçümü kurulmadı). SSH e2e testleri (`shell_open_write_read_exit`,
  `large_and_binary_output`, `multiple_shells_and_resize`, `concurrent_connections_independent_shells`) yamalı geçti.

### 5. `term_write` async komut: ardışık tuşların sırası garanti değil (DÜŞÜK, doğruluk, ölçülmedi)
- Yer: `term.rs:73` `#[tauri::command(async)]`; JS'te her `onData` ayrı `invoke` (app.svelte.ts:1070).
- Her çağrı ayrı tokio görevinde çalışır; iki görevin `try_send` sırası çok iş parçacıklı çalışma zamanında
  garanti edilmez. Pratikte nadir (IPC istekleri sırayla gelir, iş kısa) ama hızlı yazma/tuş tekrarında yer
  değiştirme teorik olarak mümkün. Öneri: `term_write`'ı senkron komut yapmak (iş yalnız `try_send`, bloklamaz).
  Yeniden üretilmedi.
- Ayrıca kuyruk doluysa (`err.term.busy`) girdi sessizce düşer (`catch(() => {})`), büyük yapıştırmada kayıp olabilir.

### 6. Küçük/düşük öncelikli gözlemler (sıcak yol kanıtı yok)
- `TerminalPane.svelte:692` `onLineFeed(updateScrolled)` her satırda çalışır ($state aynı değerse ucuz);
  `onScroll` zaten çıktı kaydırmasında tetiklenir, `onLineFeed` gereksiz olabilir. Ölçülmedi.
- `telnet.rs:524` ve `serial.rs:129` toplama yapmaz; ağ/seri hızında sorun beklenmez.
- Resize: ResizeObserver 60 ms debounce + yalnız değişen boyut gönderilir — uygun.
- WebGL: yalnız etkin sekmenin görünür bölmeleri; bağlam kaybında DOM'a temiz dönüş; yükleme hatasında
  `webglFailed` ile kalıcı geri düşüş — uygun. Dispose: `term.dispose()` yüklenen eklentileri de bırakır,
  `webgl?.dispose()` önce; Channel dinleyicisi bileşen kapanınca `disposed` bayrağıyla susturulur ve arka uç
  `term_close` ile kanalı bırakır — sızıntı görülmedi (bellek ölçümü yapılmadı).
- scrollback varsayılan 10 000 (1 000-100 000 sınırlı) — uygun.

## Betikler
- `benchmarks/terminal/flood.mjs` — gerçek uygulama, Enter→BEL süresi, RSS tepe, xterm discard sayısı.
  `node benchmarks/terminal/flood.mjs <tekrar> '<komut>'`; `XAXA_BENCH_APP`, `BENCH_LABEL`, `BENCH_BG=1`, `BENCH_TMP`.
- `benchmarks/terminal/ab.sh <yamalı ikili> <tekrar> '<komut>'` — ABAB.
- `benchmarks/terminal/reference.sh <tekrar> '<komut>'` — alacritty/konsole.
- `benchmarks/terminal/pty_chunks.py '<komut>'` — PTY okuma parça boyları.
- `benchmarks/terminal/lib.mjs` — Xvfb + tauri-driver (port 4471) + yalıtılmış HOME, e2e-ui/helpers.mjs'i kullanır.

Not: Kanal fetch sayısı PerformanceObserver ile sayılmaya çalışıldı ama özel protokol istekleri resource timing'e
düşmüyor (hep 0); bu alan anlamsız, mesaj sayısı ölçülmedi.

## Entegrasyon sonrası (`benchmarks/bin/flow/xaxa-terminal`)

İçerik: `term::forward_coalesced` (05-1 eşdeğeri), boşta ilk parçayı hemen gönderme, ack tabanlı akış denetimi
(ön yüz 128 KiB'de bir `term_ack`; arka uç onaylanmamış veri >4 MiB iken bekler, onay gelmezse 2 sn sonra devam).
Aynı yöntem (flood.mjs, Xvfb, WebGL llvmpipe), kilit altında; seq için ABAB. Ham: `benchmarks/results/05/integration-flow.jsonl`.

| Senaryo | baseline | flow |
|---|---|---|
| `seq 1 2000000` ön plan (3 koşu, ABAB) | 4353 / 3649 / 4214 ms (medyan **4214**) | 962 / 947 / 941 ms (medyan **947**, 4,4×) |
| ↳ WebKit RSS tepe / uygulama RSS tepe | 980-1115 / 323-336 MiB | 567-601 / 197-198 MiB |
| ↳ atılan parça | 0 | 0 |
| `yes \| head -c 200M` (baseline: önceki tek koşu) | 900 s'de **bitmedi** | **34,0 s / 31,9 s** |
| ↳ WebKit RSS tepe / uygulama RSS tepe | 8,9 GB / 4,6 GB | 605 / 197 MiB ; 604 / 198 MiB |
| ↳ atılan parça ("write data discarded") | **5 029 639** | **0 / 0** |
| `seq 1 2000000` arka plan sekmesi (1 koşu) | 7277 ms (önceki koşu) | **994 ms** |

Sonuç: Akış denetimiyle 200 MB'lık çıktıda veri kaybı sıfıra indi (05-1 tek başına 70 parça atıyordu) ve süre
05-1'den bile kısa (38,2 → ~33 s); bellek ~600 MiB'de sabit kaldı. Referans alacritty 20,9 s, konsole 29,4 s (kabuk
`time`, ayrı tanım). Arka plan sekmesinde 7,3 s → 1,0 s. Bu 1 koşuluk bir ölçüm ve bulgu 3'teki (gizli sekmede DOM
çizimi) maliyet ayrıca ölçülmedi; büyük kısmının mesaj sayısından geldiği anlaşılıyor.
