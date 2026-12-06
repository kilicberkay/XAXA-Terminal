# 02 — Tokio / async / eşzamanlılık denetimi

Taban: v0.9.0 (d0270e3). Kapsam: `src-tauri/src` içindeki görevler, kanallar, kilitler, zamanlayıcılar, olay yayma sıklığı.
Yöntem: statik okuma + küçük ölçümler (python3 stdlib) + yamaların `cargo check --lib --tests` ve ilgili birim testleri.

Önemli bağlam (Tauri 2.13 kaynak kodundan doğrulandı):
- `#[tauri::command]` + senkron `fn` → **ana (UI) iş parçacığında** çalışır.
- `#[tauri::command(async)]` + senkron `fn` → `async_runtime::spawn` ile **tokio işçisinde** çalışır (spawn_blocking değil).
- `Channel::send(Raw)` her mesaj için `webview.eval` yapar; 1024 bayttan küçük yük JSON sayı dizisi olarak eval'e gömülür,
  büyükler ek bir `fetch` IPC turu ister (`tauri-2.13.0/src/ipc/channel.rs:293-330`).

## Özet tablo

| # | Önem | Yer | Sorun | Yama |
|---|------|-----|-------|------|
| 1 | Yüksek | local.rs:498-517 | Yerel PTY çıktısı paketlenmeden, her `read()` ayrı IPC mesajı | 02-1.diff |
| 2 | Orta | ftp.rs:684-704, 753-760, 905+ | FTP veri bağlantısında zaman aşımı/iptal yok; takılan aktarım oturum kilidini süresiz tutar | 02-3.diff |
| 3 | Orta | ssh.rs:2024-2088 (shell_reader) | Webview'e geri basınç yok; hızlı akışta bellek sınırsız büyüyebilir | yok (öneri) |
| 4 | Orta-düşük | vault.rs:928-931 (+ profiles.rs:367-425) | Senkron kasa komutu ana iş parçacığında / tokio işçisinde Argon2 ve fsync süresince kasa Mutex'ini bekler | 02-4.diff |
| 5 | Düşük-orta | sftp.rs:1610, 1975 | Sıralı aktarım döngüsünde her dosyada `persist_parts()` (senkron std::fs, tokio işçisinde) | 02-2.diff |
| 6 | Düşük-orta | sftp.rs:1505-1566, 1827-1900 | Klasör aktarımında tüm küçük dosyalar için görevler baştan oluşturuluyor (semafor görevin içinde) | yok (öneri) |
| 7 | Düşük | forward.rs:558, 655; ssh.rs:617, 661 | `copy_bidirectional` 8 KiB tamponla; yönlendirme verimi sınırlı olabilir | yok (ölçülmedi) |
| 8 | Düşük | sftp.rs:1622, 1988, 2149 | Sürdürmede atlanan her dosya için kısıtsız `transfer-progress` emit | yok |
| 9 | Bilgi | çeşitli | Boşta periyodik iş: yoğun döngü yok (liste aşağıda) | — |

---

## 1. Yerel PTY çıktısı paketlenmiyor — local.rs:498-517 (Yüksek)

**Sorun.** Okuyucu iş parçacığı her `reader.read()` sonucunu doğrudan `on_data.send(Raw(...))` ile gönderiyor. SSH okuyucusu
(ssh.rs:2024-2088) aynı iş için 8 ms / 64 KiB paketleme yapıyor; yerel terminalde yok. Telnet (telnet.rs:387-405) ve seri port
(serial.rs:121-140) de aynı kalıpta, ancak oralarda veri hızı/TCP okumaları daha büyük olduğu için etkisi küçük.

**Kök neden.** Linux PTY okumaları tampon büyüklüğünden bağımsız olarak küçük parçalar döndürür (N_TTY satır disiplini).
1 KiB altı her parça Tauri'de `webview.eval("...new Uint8Array([1,2,3,...])...")` olur: ana iş parçacığında JS ayrıştırma,
sayı dizisi oluşturma. Bu, xterm.js'in kendisinden önce gelen ve tamamen gereksiz bir maliyet.

**Ölçüm** (`benchmarks/async/pty_chunks.py`, `head -c 50000000 /dev/zero | base64 -w 120` = 67,8 MB, 64 KiB okuma tamponu,
bench.lock altında, ham veri `benchmarks/results/02/pty_chunks.jsonl`):

| Mod | IPC mesajı (3 koşu) | Ortalama parça |
|-----|---------------------|----------------|
| Şimdiki (paketsiz) | 293 703 / 289 823 / 267 479 (medyan 289 823) | 231–253 B (medyan parça 244 B) |
| 02-1.diff davranışı (8 ms / 64 KiB) | 1 031 / 1 031 / 1 031 | 65 740 B |

İlk (kilitsiz, gürültülü) ön ölçümde de paketsiz modda 83 565 – 259 914 okuma, ortalama 260–811 bayt (medyan 244–486) görüldü;
yani mesajların çoğu 1 KiB'lık "eval ile göm" yoluna düşüyor. (Ajan 01 aynı konuyu `benchmarks/rust-ipc/` altında ölçüyor.)

**Öneri / yama 02-1.diff.** Okuyucu iş parçacığı parçaları sınırlı bir `sync_channel(64)` kuyruğuna koyar; ikinci iş parçacığı
`coalesce()` ile ilk parçadan sonra 8 ms ya da 64 KiB'a kadar toplar ve tek mesaj gönderir (SSH ile aynı sabitler). Ölçülen: mesaj sayısı ~281 kat azalır (289 823 → 1 031); toplam süre değişmedi (paketsiz 0,67–0,76 sn, paketli 0,67–0,70 sn; ABAB, bench.lock altında).
Yan kazanç: kuyruk sınırlı olduğundan webview gönderimi gerilerse okuyucu bloklanır → PTY dolar → kabuk yavaşlar (gerçek geri
basınç; şimdiki kodda yok). `done_tx` toplayıcı iş parçacığına taşındı: waiter yine kalan çıktı gönderildikten sonra `finished` çağırır.

**Risk.** Etkileşimli yankıya en çok 8 ms gecikme eklenir (SSH'ta zaten var). Pencere ilk parçadan sonra dolmadan dönmez;
gerekirse 2–4 ms'ye düşürülebilir. Doğrulama: `local::tests::coalesce_batches_until_window_or_max` (yeni) ve mevcut gerçek
PTY testleri (`local::tests::pty::*`, 6 test) yamalı kodla geçti.

## 2. FTP aktarımında zaman aşımı ve iptal yok — ftp.rs (Orta)

**Sorun.** `download_from` (ftp.rs:684-704) ve `upload_to` (ftp.rs:740-760) veri bağlantısını zaman aşımsız okur/yazar.
Aktarım komutu (ftp.rs:1049-1053, 1075-1079) oturumun `AsyncMutex`'ini aktarım boyunca tutar. Diğer tüm FTP komutları
(`ftp_home` ftp.rs:905, list vb.) kilidi `OP_TIMEOUT` **dışında** bekler. Veri bağlantısı takılırsa (NAT zaman aşımı, sunucu
yanıtsız) aktarım görevi ve soketi sonsuza dek yaşar, aynı bağlantıdaki listeleme ve işlemler de asılı kalır. `ftp_disconnect`
5 sn sonra vazgeçer ama görev ve soket sızmaya devam eder. FTP aktarımları `SftpState.transfers` kaydına girmediği için
`transfer_cancel` da etkisizdir (arayüzde FileManager.svelte:359-360 kuyruğa girmeden çağırıyor).

**Yama 02-3.diff.** Her veri okuma/yazma `stalled()` ile `OP_TIMEOUT` (30 sn) zaman aşımına bağlanır: ilerleme yoksa hata,
mevcut hata yolu (abort + .part silme) çalışır, kilit bırakılır. Kalan risk: hata yolundaki `stream.abort()` kontrol
bağlantısı da ölüyse yine bekleyebilir. Tam iptal desteği (transfers kaydı + durum bayrağı) ayrı, daha büyük bir iş.

## 3. SSH terminal çıktısında webview geri basıncı yok — ssh.rs:2024-2088 (Orta, yama yok)

`shell_reader` russh kanalını her zaman boşaltır ve `Channel::send` her zaman başarılıdır (eval kuyruğu sınırsız).
`cat büyük_dosya` / `yes` gibi akışta veri hızı xterm.js ayrıştırma hızını aşarsa veri Tauri'nin kanal deposunda ve
eval kuyruğunda birikir; 16 MiB SSH penceresi de (ssh.rs:1296) sunucuyu yavaşlatmaz. Bellek büyümesi **ölçülmedi**
(release ikili + ekran gerekir). Öneri: xterm.js akış denetimi kalıbı — frontend `write(data, cb)` geri çağrısıyla işlenen
bayt sayısını onaylar, Rust tarafı onaylanmamış bayt eşiği (ör. 1–4 MiB) aşınca `r.wait()` okumayı duraklatır; russh
penceresi dolunca sunucu yavaşlar. Katmanlar arası değişiklik olduğu için yama yazılmadı.

## 4. Kasa Mutex'i ana iş parçacığını / tokio işçilerini bloklayabilir — vault.rs (Orta-düşük)

- `vault_location_get` (vault.rs:928-931) senkron komut → ana iş parçacığında `vault()` Mutex'ini alır. `vault_unlock`,
  `vault_create`, parola değiştirme Argon2 (m=64 MiB, t=3; vault.rs:63-67) süresince aynı Mutex'i tutar
  (with_fail_delay, vault.rs:1068-1080). Bu sırada ayarlar sayfası açılırsa arayüz KDF süresince donar. Argon2 süresi
  bu makinede **ölçülmedi**.
- `profiles.rs:367-425` (`totp_*`, `profile_*`, `secret_*`, `profiles_list`) ve `vault.rs:2573-2580` `#[tauri::command(async)]`
  senkron fonksiyonlar → tokio işçisinde Mutex bekler ve `update` içinde iki `write_atomic` yapar (yaz+fsync+rename+klasör
  fsync, vault.rs:340-370). Ölçüm (`benchmarks/async/fsync_cost.py`, btrfs /home, 64 KiB, 30 tekrar):
  **medyan 4,22 ms, min 2,61, maks 8,72, stdev 1,79** (`benchmarks/results/02/fsync_cost.json`). Bu süre + olası KDF bekleme
  süresince işçi bloklanır; tokio'nun LIFO yuvasındaki görev çalınamadığı için o işçideki terminal okuyucusu gecikebilir.
- **Yama 02-4.diff**: `vault_location_get` → `async fn` + `spawn_blocking` (vault_status ile aynı kalıp); e2e testindeki
  çağrıya `.await` eklendi. profiles.rs komutları için öneri: aynı kalıp (`spawn_blocking`); yama yazılmadı çünkü komut
  imzaları ve e2e testleri (mod.rs 1300-1320 civarı doğrudan çağırıyor) birlikte değişmeli.

## 5. `persist_parts()` her dosyada — sftp.rs:1610, 1975 (Düşük-orta)

Sıralı indirme/yükleme döngüsü her dosyada, parça kaydı değişmese bile `st.persist_parts()` çağırır: tokio işçisinde
senkron `std::fs::write` + `rename` (kayıt boşsa `remove_file`). Hız sınırı açıkken klasör aktarımı tamamen sıralı yola
düştüğü için (sftp.rs:1490-1497) binlerce dosyada binlerce senkron dosya işlemi olur. Uzaktan-uzağa yol (sftp.rs:2134)
zaten `if saved.is_some()` ile koruyor. **Yama 02-2.diff**: aynı koşul iki yere eklendi (kayıt değişmediyse yazma yok).
Kazanç **ölçülmedi**; dosya başına birkaç syscall (on µs mertebesi) tasarrufu.

## 6. Klasör aktarımında görevler baştan oluşturuluyor — sftp.rs:1505-1566, 1827-1900 (Düşük-orta, yama yok)

`for ... { set.spawn(async move { let _permit = sem.acquire().await ...` — semafor görevin içinde alındığı için N küçük
dosyada N görev (her biri tam future boyutunda yığın ayırımı + yol kopyaları) hemen oluşturulur. 100k dosyalık klasörde
bellek tepe değeri future boyutuyla orantılı; **ölçülmedi**. Öneri: `sem.clone().acquire_owned().await` döngüde, `spawn`'dan
önce; ancak ilk hatada döngünün de durması için görevlerin `batch_abort`'u kendilerinin set etmesi gerekir (şu an yalnız
join döngüsü set ediyor). İlgili not (G/Ç ajanına): küçük dosya başına `dst.sync_all()` (sftp.rs:1554) çok dosyalı
indirmede baskın maliyet olabilir.

## 7. `copy_bidirectional` 8 KiB tampon — forward.rs:558, 655; ssh.rs:617, 661 (Düşük)

Tokio `copy_bidirectional` varsayılan 8 KiB tampon kullanır; her yazma ayrı SSH veri mesajı olur. Yüksek bant genişlikli
-L/-R yönlendirmede `copy_bidirectional_with_sizes(.., 64 KiB, 64 KiB)` (tokio ≥1.39 mevcut, kilitli sürüm 1.53/1.54)
denenebilir. Kazanç **ölçülmedi**; e2e `ports.rs` sunucusuyla A/B yapılmadan önerilmez.

## 8. Sürdürmede kısıtsız ilerleme olayı — sftp.rs:1622, 1988, 2149 (Düşük)

Sürdürmede "zaten tamam" atlanan her dosya `prog.emit()` çağırır (100 ms kısıtı `add()` içinde, `emit()` doğrudan).
10k dosyalık sürdürmede 10k `transfer-progress` olayı. Öneri: bu üç yerde `prog.add(0, ..)` benzeri kısıtlı yol. Düşük öncelik.

## 9. Boşta periyodik iş ve görev ömrü (bilgi)

Yoğun döngü (busy loop) **bulunmadı**. Periyodik uyanmalar:
- russh keepalive 30 sn/bağlantı (ssh.rs:35, 1255-1259) — ihmal edilebilir.
- Sunucu durumu: frontend 5 sn'de bir `ssh_stats` (ServerStats.svelte:10, 69), yalnız sekme etkin **ve** belge görünürken;
  her çağrıda yeni exec kanalı + uzakta ~10 süreç (stats.rs:24-30). Önceki istek bitmeden yenisi başlamaz; her adım 5 sn
  zaman aşımlı. Yerel CPU etkisi küçük; uzak sunucuda 5 sn'de bir fork maliyeti.
- Harici düzenleme: düzenlenen dosya başına 1 Hz `metadata` (external_edit.rs:21, 572); hash yalnız değişimde.
- Seri port: 200 ms okuma zaman aşımı (serial.rs:15) → açık port başına 5 Hz uyanma (kapatma bayrağı için gerekli).
- Hız sınırlayıcı: yalnız sınır açıkken ve beklerken ≤200 ms dilimler (sftp.rs:151-159).
- Frontend: App.svelte:68 10 sn kilit zamanlayıcısı; TerminalPane.svelte:358 500 ms yalnız yeniden bağlanma sayacında.
Release ikiliyle boşta CPU ölçümü **yapılmadı** (ekran + ikili gerekiyor).

Görev/soket ömrü: SSH kapanışında `close_conn` (ssh.rs:732-745) SFTP, yönlendirme, istatistik ve düzenlemeleri temizler;
yerel yönlendirme dinleyicisi `abort` ile JoinSet'i (bağlantı görevleriyle) düşürür (forward.rs:197-210, 494). Uzak
yönlendirme görevleri `cancel` watch'u dinler (ssh.rs:615-619). Agent yönlendirme görevi (ssh.rs:649-662) iptal dinlemez ama
kanal oturumla kapanır. Etkileşimli giriş beklemesi `AUTH_TIMEOUT`'lu. Sızıntı yalnız FTP'de (bulgu 2) görüldü.
Küçük not: `close_conn` → `external_edit::drop_conn` → `remove_dir_all` (external_edit.rs:117) russh `disconnected`
işleyicisinde (async) senkron çalışır; geçici klasör küçük, düşük öncelik.

Sınırsız kanal: üretim kodunda `unbounded_channel` yok (yalnız telnet.rs:760 testte). Terminal yazma kanalları sınırlı
(ssh 1024, telnet `WRITE_QUEUE_CAP`, yerel/seri `sync_channel(1024)`), dolunca `err.term.busy`. Oturum kaydı kuyruğu 512,
dolunca bayt atılıp dosyada işaretlenir (session_log.rs:66-74) — okuyucuyu bloklamaz, doğru tasarım.

## Yamalar

`benchmarks/findings/patches/` (worktree köküne göre `git apply`; dördü birlikte `git apply --check` geçti):
- `02-1.diff` local.rs — PTY çıktısı paketleme + sınırlı kuyruk + birim testi.
- `02-2.diff` sftp.rs — `persist_parts` yalnız kayıt değişince.
- `02-3.diff` ftp.rs — veri bağlantısı okuma/yazma `OP_TIMEOUT`.
- `02-4.diff` vault.rs + tests/e2e/mod.rs — `vault_location_get` ana iş parçacığından alındı.

Doğrulama (yamalı kopya; /tmp dolduğu için ilk derleme "No space" ile düştü, yeniden ~/.cache altında ayrı hedefle koşuldu ve hedef sonra silindi): `cargo check --lib --tests` temiz (uyarı yok);
`cargo test --lib -- local:: ftp:: vault:: sftp:: session_log::` → 97 geçti, 0 hata (gerçek PTY testleri dahil).
e2e (`--ignored`, ekran gerekir) çalıştırılmadı.

## Betikler ve ham veri
- `benchmarks/async/pty_chunks.py [--coalesce] <bayt> [komut..]` → `benchmarks/results/02/pty_chunks.jsonl`
- `benchmarks/async/fsync_cost.py <klasör> [boyut] [tekrar]` → `benchmarks/results/02/fsync_cost.json`
