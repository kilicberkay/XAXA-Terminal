# Performans başlangıç ölçümü (v0.9.0)

Taban commit `d0270e3` (v0.9.0). Ölçümler 6 Aralık 2026'da yerel makinede alındı. Ham veriler ve betikler [`benchmarks/`](../../benchmarks) altında.

## Ortam

| Alan | Değer |
| --- | --- |
| İşletim sistemi | CachyOS Linux, çekirdek 7.3.7-2-cachyos, x86_64 |
| İşlemci / bellek | 8 çekirdek, 30 GB RAM |
| Ekran / WebView | Ölçümlerde Xvfb, yazılımsal GL; WebKitGTK 2.54.4 (Codex platform raporuna göre) |
| Dosya sistemi | btrfs (`/home`), tmpfs (`/tmp`) |
| Araç zinciri | rustc 1.100.1, Node 26.14.0 |
| Rakipler | FileZilla 3.72.1, OpenSSH 10.6p2 (`ssh`, `sftp`, `sshd`), alacritty, konsole |
| Bulunmayan araçlar | hyperfine, perf, cargo-bloat/audit/deny/flamegraph, pidstat, smem, vsftpd, pyftpdlib (kurulmadı) |

Ölçümler sırasında aynı makinede başka ajanlar (Codex'in 12 ajanı dahil) çalışıyordu. Süre ölçen her koşu `flock` ile seri yapıldı; A/B karşılaştırmaları aynı kilit oturumunda dönüşümlü (ABAB) koşuldu. Tek koşulu ölçümler tabloda belirtildi.

## Derleme ve paket

| Ölçü | v0.9.0 |
| --- | --- |
| Release ikilisi (`tauri build --no-bundle`) | 13 894 968 bayt |
| Release derleme süresi (sıcak bağımlılık önbelleği) | 2 dk 6 sn duvar, 5 dk 16 sn kullanıcı |
| Açılışta yüklenen JS | 1 704 kB (`file-manager` 945 kB, `xterm` 505 kB, `index` 197 kB, `settings` 57 kB) |
| `dist/` | 2,0 MB |
| `cargo check --all-targets` temiz | 1 dk 06 sn |
| `npm run check` | ~3,2 sn (soğuk 11,5 sn) |
| `npm test` | 11–16 sn (51 dosya, 1289 test) |
| Bağımlılıklar | 27 doğrudan, 447 benzersiz crate (Linux), ~35 crate'te çoklu sürüm |

## Çalışma zamanı

| Senaryo | v0.9.0 | Kaynak |
| --- | --- | --- |
| Taze başlangıç, toplam PSS / USS | 377 MB / 290 MB (uygulama 123, WebKitWebProcess 218, NetworkProcess 37) | 07 |
| Boşta CPU, sekme yok / 1 yerel sekme | %0,02–0,05 / %0,80–0,86 (imleç yanıp sönmesi kapalıyken %0,30) | 07 |
| Arayüz hazır, soğuk / sıcak (10+10) | 320 ms / 284 ms; DOMContentLoaded 69 ms | 08 |
| Yerel terminal `seq 1 2000000`, ön plan | medyan 4 214 ms (3 koşu) | 05 |
| Yerel terminal `seq 1 2000000`, arka plan sekmesi | 7 277 ms (1 koşu) | 05 |
| Yerel terminal `yes \| head -c 200M` | 900 sn'de bitmedi; 5 029 639 parça düştü; webview 8,9 GB, uygulama 4,6 GB | 05 |
| Yerel terminal `seq 1 5000000` | toparlanma 12,1–13,1 sn; tepe toplam 1,86–1,92 GB; 27 CPU-sn | 07 |
| Yerel PTY IPC mesajı (67,8 MB `cat`) | 186 000–294 000 mesaj, ortalama ~240 B | 01, 02 |
| SSH tuş yankısı (süreç içi sunucu) | medyan 9,1–9,3 ms | 01, 03 |
| SSH bağlan + `true` | 39 ms (OpenSSH 85–126 ms) | 03 |
| SSH 200 MB, PTY yok, chacha20 / aes256-gcm | 682 / 2 090 MB/s (OpenSSH 593 / 1 333) | 03 |
| SSH 200 MB, ProxyJump | 386–417 MB/s (OpenSSH 572) | 03 |
| 20 sekme aç/kapat | fd 57→57, iş parçacığı geri dönüyor, artık süreç yok | 07 |

## Mevcut test başarısızlıkları

Başlangıçta `npm test`, `npm run check`, `cargo fmt`, `cargo clippy -D warnings` ve `cargo test` geçiyordu. Codex raporuna göre tam Rust koşusunda bir kez `Text file busy` hatasıyla geçici bir editör testi düştü (CI-03, Codex düzeltti). Yük altındaki tam vitest koşusunda `app.connect.test.ts` ve `app.test.ts`'ten birer test zaman aşımıyla düştü; tek başlarına geçtiler (ajan 09).
