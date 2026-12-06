# Ajan 01 — Rust sıcak yollar (src-tauri/src)

Taban: v0.9.0 (d0270e3). Kaynak değiştirilmedi; öneriler `patches/01-*.diff` (worktree kökünde `git apply --check` geçiyor).
Ölçümler: `benchmarks/results/01/`, betikler `benchmarks/rust-ipc/`. Tüm süre ölçümleri `flock bench.lock` altında, A/B dönüşümlü (ABABAB).
Ölçüm ikilileri **debug** test ikilileri (cargo test, ayrı CARGO_TARGET_DIR); release ölçülmedi.

## IPC'de ikili veri nasıl taşınıyor (özet)

| Yol | Taşıma | Not |
|---|---|---|
| Terminal çıktısı (local/ssh/telnet/serial) | `tauri::ipc::Channel` + `InvokeResponseBody::Raw(Vec<u8>)` | JSON dizi DEĞİL. Ama Tauri 2.13 `channel.rs:302-318`: <1024 B → bayt dizisi JSON metnine (`[27,91,...]`) çevrilip `webview.eval`; ≥1024 B → kuyruğa konur + `eval` + JS'ten ayrı bir `fetch` (ipc protokolü). **Her mesaj en az bir ana iş parçacığı eval'i.** Maliyet mesaj sayısıyla orantılı. |
| Terminal girdisi `term_write` | JSON `String` | Tuş başına küçük; sorun değil. |
| `sftp_read_bytes` (önizleme) | 5 MiB'a kadar base64 `String` → JSON | %33 büyüme + JSON kaçışı; ön uç doğrudan `data:` URL yapıyor. Düşük öncelik. |
| Aktarım ilerlemesi | `emit("transfer-progress")` en çok 100 ms'de bir | Sorun yok. |
| Dizin listeleri | `Vec<FileEntry>` JSON | Girdi başına tek lstat (yerel) / readdir attr (SFTP); sorun yok. |

## Bulgular (önem sırasıyla)

### 1. Yerel PTY çıktısı birleştirilmiyor: her `read()` ayrı IPC mesajı — YÜKSEK
- **Yer:** `src-tauri/src/local.rs:498-516` (okuyucu iş parçacığı), aynı desen `serial.rs:120-135`, `telnet.rs:390-420`.
- **Sorun:** Linux PTY okumaları satır/yazma boyunda döner (medyan 122–244 B). Her okuma `on_data.send(Raw(...))` → bir `eval` (çoğu <1 KiB olduğu için JSON dizi metni). SSH okuyucusu (`ssh.rs` `shell_reader`) zaten 8 ms / 64 KiB birleştiriyor; yerel yolda yok.
- **Kanıt (gerçek kod, MockRuntime kanalı, `cat` 67,8 MB base64 metin, 3 tur):**
  `results/01/pty_messages_ab.txt` — taban **186 225 / 200 088 / 187 079 mesaj**, yama **1 031 mesaj** (her turda); bayt sayısı aynı (67 777 859). ≈ **185× daha az IPC mesajı**.
  Python PTY ölçümü (`rust-ipc/pty_chunks.py`, `results/01/pty_chunks_*.jsonl`): `cat` 94k–212k okuma, `find` 27k okuma / 5,6 MB, `fold` 110k–298k okuma; okumaların %93–99'u <1 KiB (JSON dizi + eval yolu).
- **Ölçülemeyen:** WebKitGTK tarafında mesaj başına eval/fetch maliyeti bu ortamda ölçülmedi (gerçek pencere gerekir; ön uç ajanlarının flood ölçümüyle birleştirilmeli). Rust süreç CPU'su (MockRuntime, debug): taban 27–30 tik, yama 54–59 tik (10 ms tik) → yama Rust tarafında ~0,3 s/67 MB ek CPU getiriyor (ek iş parçacığı, kanal, kopya); duvar süresi aynı (362–412 ms vs 382–422 ms). Gerçek webview'de mesaj başına maliyet bunun çok üstünde olduğundan net kazanç bekleniyor ama **uçtan uca ölçülmedi**.
- **Öneri:** `patches/01-1.diff` — `term::forward_coalesced` (std iş parçacığı + `recv_timeout`): boştayken ilk parça **hemen** gider, akış sürerken en çok 8 ms'de veya 64 KiB'ta bir mesaj. Okuyucu → sınırlı `sync_channel(256)` → birleştirici; `session_log::tee` birleşik parçaya taşındı (bkz. bulgu 3). `done_rx` artık birleştirici boşaldıktan sonra gelir (kalan çıktı `term-exit`'ten önce gider).
- **Risk:** düşük-orta. Yeni iş parçacığı/oturum. Webview kanalı kapanınca birleştirici `close()` çağırır, okuyucu EOF/hata ile çıkar. Seri/telnet'e aynı yardımcı tek satırla bağlanabilir (yamada yok; seri hızlar düşük olduğu için öncelik düşük).
- **Test:** `term::tests::coalesces_bursts_without_delaying_idle_output` (boşta gecikmesiz, sıra/içerik korunur, büyük tampon beklemez, send=false durdurur). `term::`, `local::`, `session_log::` testleri: 46 geçti. `cargo clippy --lib --tests` temiz, rustfmt temiz.

### 2. SSH tuş yankısı her zaman ~8 ms geciktiriliyor — YÜKSEK (gecikme)
- **Yer:** `ssh.rs:2027-2096` `shell_reader`.
- **Kök neden:** İlk veri baytı 8 ms zamanlayıcı başlatır; boş tampon + boşta oturumda da veri 8 ms bekletilir. Etkileşimli yazımda her yankı +8 ms (60 Hz'de yarım kare).
- **Kanıt (e2e süreç içi SSH sunucusu, 200 tuş × 3 tur, `results/01/ssh_echo_ab.txt`):** yankı medyanı taban **9 332 µs** (3 turda aynı; min 8 241), yama **250–256 µs** (p90 ≤275 µs, max 6,2–7,4 ms). ≈ **9 ms kazanç / tuş**.
- **Öneri:** `patches/01-1.diff` — ön kenar (leading-edge) boşaltma: son gönderimden ≥8 ms geçmişse hemen gönder; akış sürerken eski 8 ms / 64 KiB davranışı (`sleep_until(last+8ms)`), saniyede en çok ~125 mesaj sınırı korunur. Sabitler `term`'de ortak.
- **Risk:** düşük. Toplu çıktıda boşta→akış geçişi başına en çok 1 ek mesaj.

### 3. Oturum kaydı kuyruğu parça sayısıyla sınırlı; yerel PTY'de veri düşebilir — ORTA
- **Yer:** `session_log.rs:57-75` (`tee`: global `LOGS` kilidi + `to_vec` + `sync_channel(512)` her parçada).
- **Sorun:** Sınır bayt değil parça sayısı (512). Yerel PTY saniyede 100k+ küçük parça üretince (bulgu 1) yazıcı bir an geride kalırsa kuyruk dolar ve kayıtta `[xaxa: N bytes dropped]` oluşur; ayrıca her küçük parça bir kilit + tahsis.
- **Kanıt:** Statik; düşme sayısı **ölçülmedi**. Parça sayısı ölçümü bulgu 1'de.
- **Öneri:** 01-1 yamasında `tee` birleştirilmiş parçalarla çağrılıyor (≈185× daha az çağrı). Ek değişiklik gerekmez. `write_chunk` ANSI ayıklamada parça başına `Vec` tahsis eder (`session_log.rs:46`) — yeniden kullanılabilir, düşük öncelik.

### 4. SFTP klasör aktarımında küçük dosya başına 1 MiB sıfırlanmış tampon — DÜŞÜK-ORTA
- **Yer:** `sftp.rs:1540` (indirme), `sftp.rs:1875` (yükleme); `size <= FOLDER_SMALL_MAX (1 MiB)` dosyalarda `vec![0u8; CHUNK]`.
- **Kanıt:** `rust-ipc/alloc_chunk.rs`, 6 iş parçacığı, release (`rustc -O`): dosya başına 1 MiB **1,42–1,46 µs**, 64 KiB 0,10 µs, 8 KiB 0,02 µs (`results/01/alloc_chunk.jsonl`, 5 tur). 10 000 dosyada ≈15 ms; ağ RTT'leri yanında küçük. Bellek: 6 işçi × 1 MiB tepe.
- **Öneri:** `patches/01-2.diff` — `vec![0u8; (size as usize).clamp(8 * 1024, CHUNK)]`. Risk yok (okuma döngüsü EOF'a kadar sürüyor).

### 5. Küçük dosya başına gereksiz SFTP gidiş-dönüşleri — ORTA (yüksek gecikmeli bağlantıda)
- **Yer:** İndirme `sftp.rs:1534-1537`: `open` sonrası `src.metadata()` (fstat) — readdir zaten mtime/perm verdi (plan yalnız boyutu tutuyor). Yükleme `sftp.rs:1886-1912`: perms, uid/gid, mtime için **üç ayrı** `set_metadata`; ayrıca `write_target` (stat + var ise realpath).
- **Etki (hesap, ölçülmedi):** indirme ≈4 RTT/dosya (open, fstat, read, close) → fstat'ı atmak %25; yükleme ≈8 RTT/dosya → perms+mtime'ı tek SETSTAT'ta birleştirmek 1 RTT. 6 işçiyle 50 ms RTT, 10k dosyada indirme ≈ 10k×50ms/6 ≈ 83 s tasarruf mertebesi (teorik).
- **Risk:** fstat atlanırsa planlama ile açma arasında değişen dosyanın mtime'ı eski kalır; perms+mtime birleşince bazı sunucularda chmod hatası mtime'ı da düşürebilir (OpenSSH her alanı ayrı uygular). Yama yazılmadı: davranış değişikliği, koordinatör kararı.

### 6. Küçük dosya başına `fsync` (`sync_all`) — BİLGİ
- `sftp.rs:1558`, sıralı yol `:1683`. Klasör indirmede her dosya fsync; btrfs'de binlerce dosyada belirgin olabilir. Veri bütünlüğü için bilinçli (rename öncesi). **Önerilmiyor**, ölçülmedi.

### 7. Port yönlendirmede 8 KiB kopya tamponları — DÜŞÜK
- `forward.rs:558`, `:655` `copy_bidirectional` (tokio varsayılanı 8 KiB). `copy_bidirectional_with_sizes(.., 64*1024, 64*1024)` SSH paketlerini (32 KiB max) doldurur. Ölçülmedi.

### 8. Diğer (düşük / sorun yok)
- `sftp_read_bytes` (`sftp.rs:733`): 5 MiB'a kadar base64 JSON; `tauri::ipc::Response` + Blob URL ile %33 ve JSON kaçışı kalkar; ön uç değişikliği gerektirir.
- FTP aktarımı 64 KiB tampon (`ftp.rs:33`), tokio fs her yazmada blocking havuz atlaması; 1 Gbps altında önemsiz, ölçülmedi.
- `external_edit::hash_file` bayt bayt FNV, 16 KiB okuma; yalnız değişiklikte (mtime/len) çalışıyor — sorun yok.
- SFTP okuma/yazma boru hattı: russh-sftp 4.0 32 eşzamanlı okuma / 8 yazma, 256 KiB paket; SSH penceresi 16 MiB — iyi ayarlı.
- SSH okuyucu her boşaltmada `Vec::with_capacity(64 KiB)` ayırıyor; malloc eşiğinin altında, önemsiz.
- `vault`: anahtar `Sealer` içinde önbellekli, kayıt başına Argon2 yok — sorun yok.

## Yamalar
- `patches/01-1.diff`: `term.rs` (`forward_coalesced`, ortak sabitler, test), `local.rs` (okuyucu + birleştirici), `ssh.rs` (ön kenar boşaltma). +115/−11.
- `patches/01-2.diff`: `sftp.rs` küçük dosya tampon boyutu. 2 satır.

## Yeniden üretim
- `python3 benchmarks/rust-ipc/pty_chunks.py 50` / `... 0 cat <dosya>`
- `rustc -O benchmarks/rust-ipc/alloc_chunk.rs -o <out> && <out>`
- A/B testleri: `bench_pty_messages` (local.rs tests::pty) ve `bench_echo_latency` (tests/e2e/conn.rs) yalnız ölçüm kopyalarında vardı (yamaya dahil değil); metinleri `benchmarks/rust-ipc/bench01_local.rs.txt`, `bench01_conn.rs.txt`. E2E `xvfb-run` ile koşturuldu.
