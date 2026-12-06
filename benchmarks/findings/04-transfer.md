# 04 — Dosya aktarımı (SFTP/FTP) ve OpenSSH / FileZilla karşılaştırması

Taban: v0.9.0 (d0270e3). Ölçülen kod: gerçek `sftp_upload` / `sftp_download` Tauri komutları (sftp.rs), `cargo test
--release` ikilisi içinde (release profili, LTO), harici OpenSSH 10.6p2 sunucusuna karşı. FileZilla **otomatik ölçülmedi**
(bkz. §5). FTP **ölçülmedi** (yerel FTP sunucusu yok).

## Özet

| # | Bulgu | Etki | Öneri |
|---|-------|------|-------|
| 1 | Yüklemede dosya başına 8 tur (stat, lstat, open, write, close, **2 ayrı SETSTAT**, rename) | 20 ms RTT'de 1000 küçük dosya 28,0 s | **04-1.diff**: SETSTAT'leri birleştir → 24,5 s (**−12,4 %**), yerelde fark yok |
| 2 | 20 ms RTT'de tek dosya yükleme indirmeden 4x yavaş (64 vs 243 MiB/s), OpenSSH'tan %21 yavaş | büyük dosya yükleme, WAN | 04-2.diff (deneysel, koşullu): 16 eşzamanlı yazma → 76,6 MiB/s; yerelde 10 MiB'ta ~40 ms durma ekliyor |
| 3 | Küçük dosya indirmede dosya başına `fsync` | btrfs'te 1000 dosya 0,19 → 0,37 s; OpenSSH'tan %21 yavaş | Değiştirme (bütünlük). Bilinçli maliyet olarak belgelendi |
| 4 | Yerelde 100 MB indirme OpenSSH'tan %19 yavaş (605 vs 746 MiB/s); XAXA tek çekirdekte ~%91 CPU | yalnız >600 MiB/s bağlantılarda | Düşük öncelik; russh tarafı Ajan 03'ün alanı |
| 5 | Klasör/küçük dosya ve gecikmeli indirmede XAXA OpenSSH'tan belirgin hızlı | — | Korunmalı (6 işçi + 32 okuma pipelining) |
| 6 | FTP: tek oturum kilidi tüm aktarım boyunca tutuluyor, iptal/sürdürme/klasör yok | ölçülmedi | Düşük öncelik, bilgi |

## 1. Ortam ve yöntem

- Sunucu: kullanıcı modunda `/usr/bin/sshd -D` (127.0.0.1, geçici ed25519 anahtarları, `Subsystem sftp
  /usr/lib/ssh/sftp-server`) — `benchmarks/transfer/sshd.sh`. Tüm bağlantılarda şifre `chacha20-poly1305@openssh.com`,
  sıkıştırma yok (sunucu günlüğü, `results/04/ciphers.txt`: 311/311 bağlantı).
- Veri (`make-dataset.sh`): `rand-*` (urandom, sıkıştırılamaz), `zero-*` (sıkıştırılabilir) 1/10/100 MiB;
  `small100` (100 dosya, 1–64 KiB, 3,3 MiB), `small1000` (1000 dosya, 30 MiB), `tree` (82 dosya, 3 seviye, Unicode/boşluk/
  tırnak/emoji adlar, 9,2 MiB). Veri ve hedefler tmpfs'te (disk etkisi yok) — btrfs ayrıca ölçüldü (§4).
- **1 GiB dosyalar ölçülmedi**: /tmp (tmpfs 16 GB) diğer ajanların derleme hedefleriyle doldu ("No space"); veri silindi.
  100 MiB, kalıcı hızı göstermeye yeter (stdev < %3).
- XAXA ölçeği: `tests/e2e/bench.rs` (patches/04-0-bench-harness.diff). Bağlantı ve SFTP oturumu ölçüm dışında
  (uygulamada da açık oturum yeniden kullanılır). Her aktarımdan sonra hedef ağaç SHA-256 ile kaynakla karşılaştırılır;
  **`results/04` altındaki 563 aktarımın hepsinde `sha256_ok: true`** (tablolardaki 423 dahil) (summarize.py aksi halde durur).
- Referans: **OpenSSH `sftp -b` (FileZilla değil)** — `run_openssh.py`. Tek ControlMaster bağlantısı; her aktarımdan
  önce aynı yoldan `pwd` turu (kanal + sftp-server başlatma, ~19 ms) ölçülüp çıkarılır (`secs_net`). CPU = sftp+ssh
  çocukları + ControlMaster süreci (şifreleme orada).
- Gecikme: `delay_proxy.py` (python stdlib, her yönde 10 ms → RTT ≈ 20 ms, bant sınırı yok; `tc` root ister).
- Tüm koşular `flock bench.lock` altında, araçlar dönüşümlü (A, B, OpenSSH, A, B, ...). Makine çok yüklüydü (load 8–34,
  diğer ajanlar derliyordu); tablolarda medyan, min–max ayrıntısı CSV'lerde.
- İlk koşu (`run1-cold-session.*`) SFTP oturum açılışını ilk aktarıma katıyordu ve OpenSSH bağlantı süresi gürültülüydü;
  **yalnız kayıt için tutuldu, tabloda kullanılmadı**.

## 2. XAXA vs OpenSSH sftp — yerel (loopback, tmpfs), 5 tur, medyan MiB/s

`results/04/local.{jsonl,csv}`. Süreler ms. "XAXA" = v0.9.0, "p1" = 04-1.diff.

| Durum | Yön | XAXA ms | p1 ms | OpenSSH ms (net) | XAXA MiB/s | OpenSSH MiB/s |
|---|---|---|---|---|---|---|
| rand-1M | ↑ | 7 | 7 | 2 | 137 | 435 |
| rand-1M | ↓ | 4 | 3 | 4 | 279 | 263 |
| rand-10M | ↑ | 38 | 39 | 71 | 265 | 141 |
| rand-10M | ↓ | 18 | 17 | 16 | 563 | 633 |
| rand-100M | ↑ | 175 | 175 | 163 | 570 | 612 |
| rand-100M | ↓ | 165 | 165 | 134 | 605 | 746 |
| zero-100M | ↑ | 170 | 170 | 148 | 590 | 675 |
| zero-100M | ↓ | 161 | 158 | 135 | 619 | 739 |
| small100 | ↑ | 21 | 20 | 22 | 159 | 146 |
| small100 | ↓ | 20 | 20 | 28 | 161 | 115 |
| small1000 | ↑ | 192 | 185 | 214 | 157 | 140 |
| small1000 | ↓ | 191 | 192 | 276 | 157 | 109 |
| tree | ↑ | 32 | 33 | 37 | 286 | 249 |
| tree | ↓ | 37 | 38 | 53 | 249 | 174 |

CPU (100 MiB): XAXA 0,13–0,15 s, OpenSSH 0,15–0,16 s (iki süreç). rand/zero farkı yok (sıkıştırma kapalı, beklendiği gibi).

## 3. 20 ms RTT (gecikme vekili), 3 tur

`results/04/rtt20ms.{jsonl,csv}`.

| Durum | Yön | XAXA s | p1 s | OpenSSH s (net) | XAXA / OpenSSH |
|---|---|---|---|---|---|
| rand-10M | ↑ | 0,308 | 0,287 | 0,217 | 1,42x yavaş |
| rand-10M | ↓ | 0,153 | 0,153 | 0,283 | 1,85x hızlı |
| rand-100M | ↑ | 1,553 (64 MiB/s) | 1,543 | 1,232 (81 MiB/s) | 1,26x yavaş |
| rand-100M | ↓ | 0,412 (243 MiB/s) | 0,407 | 1,270 (79 MiB/s) | 3,1x hızlı |
| small100 | ↑ | 2,870 | **2,521** | 6,361 | 2,2x hızlı |
| small100 | ↓ | 1,570 | 1,570 | 8,529 | 5,4x hızlı |
| small1000 | ↑ | 28,01 | **24,54** | 62,86 | 2,2x hızlı |
| small1000 | ↓ | 14,51 | 14,50 | 83,97 | 5,8x hızlı |
| tree | ↑ | 3,078 | **2,784** | 6,634 | 2,2x hızlı |
| tree | ↓ | 4,761 | 4,762 | 9,793 | 2,1x hızlı |

stdev tüm satırlarda < 0,03 s.

## 4. Bulgular (önem sırasıyla)

### B1 — Küçük dosya yüklemede dosya başına 8 tur; iki SETSTAT birleştirilebilir (04-1.diff)

- Yer: `src-tauri/src/sftp.rs` küçük dosya işçisi ~1889–1916 ve `upload_file` ~2367–2393; `write_target` 1047.
- Tur sayısı (yeni dosya, koddan): `metadata` (stat, NoSuchFile) → `symlink_metadata` (kırık bağ kontrolü) → `open
  CREATE|EXCL` → write(ler) → close → SETSTAT izin → SETSTAT mtime → `posix_rename` = **8 tur**. Var olan dosyanın
  üzerine yazarken `canonicalize` + uid/gid SETSTAT ile 10.
- Kanıt: model ölçümle örtüşüyor: 1000 dosya × 8 tur × 20 ms / 6 işçi = 26,7 s → ölçülen 28,0 s; 7 turla 23,3 s → ölçülen
  24,5 s. İndirme 4 tur (open, fstat, okuma, EOF okuması; close beklenmez): 13,3 s model / 14,5 s ölçüm.
- Öneri (04-1.diff, `set_part_attrs`): izin + uid/gid + atime/mtime tek SETSTAT'te; sunucu reddederse eski üç ayrı çağrıya
  düşer (Windows/FAT sunucularda davranış aynı; OpenSSH sftp-server öznitelikleri tek tek uygular). Her iki yükleme yolu
  ve `sftp_remote_copy` (aynı `upload_file`) kapsanır.
- Ölçülen kazanç (20 ms RTT): small1000 ↑ 28,01 → 24,54 s (**−12,4 %**), small100 ↑ −12,2 %, tree ↑ −9,6 %, rand-10M ↑
  −7 %. Yerelde fark gürültü içinde (small1000 ↑ 192 → 185 ms). İndirme değişmedi (beklenen).
- Risk: düşük. SETSTAT sırası sunucuya kalır (OpenSSH: chmod, utimes, chown). Bütünlük etkilenmez (yalnız öznitelik).
  Koordinatör: `cargo test --lib e2e -- --ignored` (sftp_chmod_and_modes, tree round trip) ile doğrulanmalı;
  bu çalışmada e2e test paketi koşulmadı, yalnız ölçüm testi koştu (563 aktarım, SHA-256 doğru).
- Sonraki adım (ölçülmedi): `stat` ve `lstat` eşzamanlı gönderilebilir; öznitelikler `fsetstat` ile close'tan önce
  boru hattına konabilir → dosya başına 5–6 tura iner.

### B2 — WAN'da büyük dosya yükleme yavaş: sunucunun kanal penceresi + 8 eşzamanlı yazma (04-2.diff, deneysel)

- Yer: `sftp.rs:257-262` (`max_write_packet_len 262_144`, `max_concurrent_writes: 8`, `max_concurrent_reads: 32`);
  `ssh.rs:1295` istemci penceresi 16 MiB.
- Kök neden: indirmede uçuştaki veri XAXA'nın elinde (32 × ~255 KiB ≈ 8 MiB, istemci penceresi 16 MiB) → 20 ms'de
  243 MiB/s. Yüklemede uçuştaki veri 8 × 256 KiB = 2 MiB ve ayrıca **sunucunun** oturum kanalı penceresiyle sınırlı
  (OpenSSH'ta `CHAN_SES_WINDOW_DEFAULT` = 2 MiB; kaynaktan bilgi, bu ortamda günlükle doğrulanamadı). 2 MiB / 20 ms ≈ 95
  MiB/s üst sınır; 8 iri istek pencereyi sürekli dolu tutamıyor → 64 MiB/s. OpenSSH sftp (daha çok istek) 81 MiB/s.
- Kanıt (`upload-window-rtt20ms.*`, 100 MiB ↑): 8 yazma 63,5 MiB/s; **16 → 76,6**; 64 → 76,4; 64 × 32 KiB → 77,1.
  16'dan sonra platoya çıkması tavanın sunucu penceresi olduğunu destekliyor.
- Yan etki (`upload-window-local.*`, yerel): 100 MiB ↑ biraz iyileşir (564 → 598 MiB/s) ama **10 MiB ↑ 39 → 81 ms**
  (16 ve 64'te aynı, 5 tur, tutarlı); 1 MiB değişmez. Pencere taşınca bir kez ~40 ms bekleme oluşuyor (Linux gecikmeli
  ACK/Nagle süresine denk; hipotez, kanıtlanmadı).
- Öneri: 04-2.diff'i **olduğu gibi birleştirmeyin**; gerçek LAN/WAN'da ölçülene kadar 8 kalsın ya da 40 ms durmanın
  kaynağı (russh pencere bekleme yolu) bulunsun. Kazanç yalnız büyük dosya + yüksek gecikmede (+%20).

### B3 — Küçük dosya indirmede dosya başına fsync (bilinçli maliyet)

- Yer: `sftp.rs` küçük dosya işçisi `dst.sync_all()` (~1554) ve sıralı yol (~1693), ardından `rename`.
- Ölçüm (`btrfs-download.*`, hedef btrfs, 5 tur): small1000 ↓ XAXA 0,374 s vs OpenSSH 0,308 s (fsync yok); tmpfs'te
  XAXA 0,191 s. Yani btrfs'te 1000 dosyada ~0,18 s ek (dosya başına ~0,18 ms; fsync + gerçek dosya sistemi, ayrıştırılmadı).
- Öneri: değiştirmeyin. `.part` + fsync + rename, çökmede hedefte yarım dosya bırakmamanın tek güvenli yolu. Bütünlük
  kuralı gereği yama önerilmedi.

### B4 — Yerelde tek akış indirme OpenSSH'tan %19 yavaş

- 100 MiB ↓ 605 vs 746 MiB/s, ↑ 570 vs 612. XAXA CPU 0,15 s / 0,165 s duvar ≈ bir çekirdeğin %91'i: tek tokio
  işlem hattında (russh şifre + russh-sftp kopyalar) CPU sınırlı; OpenSSH şifrelemeyi ayrı süreçte yapar.
- Pratik etki yok (600 MiB/s üstü ağ gerekir). russh/opt-level konuları Ajan 03/08'in alanında; burada yama yok.

### B5 — Güçlü yönler (değiştirilmemeli)

- Okuma pipelining (32 istek, ilk istekte gerçek okuma boyutu yoklanır), 16 MiB istemci penceresi: 20 ms'de indirme
  OpenSSH'ın 3,1 katı.
- Klasörlerde ≤1 MiB dosyalar 6 işçiyle paralel (`FOLDER_WORKERS`): 20 ms'de küçük dosyalarda 2,2–5,8 kat hızlı.
- İlerleme olayı en fazla 100 ms'de bir (`Progress::add`, `add_shared_progress`): sıcak yolda maliyet görünmedi.
- Kuyruk düzeyi eşzamanlılık: `settings.transferParallel` varsayılan 2 (1–10), hepsi tek SFTP kanalını paylaşır.

### B6 — Sürdürme doğrulaması (bilgi, düşük öncelik)

- `.part` kaydı varsa sürdürme yalnız uzunluk + mtime ile (ağdan veri tekrar okunmaz).
- `.part` yok ama hedefte yarım dosya varsa `copy_prefix` (2216) önekin tamamını **karşı taraftan tekrar okuyup** bayt
  bayt karşılaştırır: güvenli ama ağ tasarrufu yok (önek iki kez okunur). Bütünlüğü düşürmeden kısaltmanın yolu
  sunucu tarafı özet (`check-file` OpenSSH'ta yok) olduğundan öneri yok.

### B7 — FTP (statik inceleme, ölçülmedi)

- `ftp.rs:33` 64 KiB parça, `tokio::fs` ile; TCP için yeterli. İlerleme 100 ms.
- `ftp_download`/`ftp_upload` (1035–1080) oturum `AsyncMutex`'ini aktarım bitene kadar tutar: aynı bağlantıda
  listeleme/ikinci aktarım bekler (FileZilla aktarım için ek bağlantı açar). İptal, duraklatma, sürdürme, klasör ve
  `OP_TIMEOUT` aktarımda yok; indirmede `fsync` yok (SFTP ile tutarsız), `.xaxa-part-<id>` adı tahmin edilebilir ve
  `File::create` ile açılır (SFTP'deki `create_new` + 0600 yok).
- Yerel FTP sunucusu (vsftpd/pyftpdlib) kurulu değil; kural gereği stdlib ile sunucu yazılmadı → hız ölçülmedi.

## 5. FileZilla

- FileZilla 3.72.1 GUI; Wayland altında güvenilir otomasyon yok, `fzsftp` ayrı paket olarak bulunmadığından komut
  satırından sürülemiyor. **Hiçbir FileZilla sayısı ölçülmedi veya tahmin edilmedi.**
- Elle, aynı sunucu/veri/SHA-256 doğrulaması ve aynı JSON alanlarıyla tekrarlanabilir prosedür:
  `benchmarks/filezilla/PROCEDURE.md` (ayrı `XDG_CONFIG_HOME` ve ayrı ssh-agent ile; kullanıcının ayarlarına dokunmaz;
  bütünlük komutları bu çalışmada sahte bir indirme klasöründe denendi, bozuk dosyayı yakaladı).

## 6. Dosyalar

- Betikler `benchmarks/transfer/`: `sshd.sh`, `make-dataset.sh`, `run-xaxa.sh`, `run_openssh.py`, `compare.sh`,
  `delay_proxy.py`, `summarize.py`.
- Sonuçlar `benchmarks/results/04/`: `local.*`, `rtt20ms.*`, `btrfs-download.*`, `upload-window-{local,rtt20ms}.*`,
  `ciphers.txt`, `run1-cold-session.*` (tabloda kullanılmadı).
- Yamalar `benchmarks/findings/patches/`: `04-0-bench-harness.diff` (ölçüm testi; `tests/e2e/mod.rs` + `bench.rs`),
  `04-1.diff` (birleşik SETSTAT, önerilir), `04-2-upload-window.diff` (deneysel, koşullu).
- Yeniden koşmak için: 04-0'ı uygula → `CARGO_TARGET_DIR=... cargo test --release --lib --no-run` → `sshd.sh start` →
  `compare.sh 5 <durumlar> out.jsonl x:xaxa:<ikili> o:openssh-sftp` (gecikme için `PORT=<vekil portu>`).

## Ölçülmeyenler

1 GiB dosyalar (tmpfs dolu), FTP, FileZilla, gerçek WAN (yalnız yapay 20 ms), `internal-sftp`, paralel kuyruk
(`transferParallel` > 1), hız sınırlayıcı, sürdürme yolu süresi, sunucu tarafı CPU.
