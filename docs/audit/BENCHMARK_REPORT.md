# Benchmark raporu (v0.9.0 → 0.9.1)

Ortam ve taban değerler: [PERFORMANCE_BASELINE.md](PERFORMANCE_BASELINE.md). Ham veriler `benchmarks/results/<ajan>/`, betikler `benchmarks/<alan>/`, ajan bulguları `benchmarks/findings/`.

## Yöntem

- **Derleme:** Tüm süre ölçümleri release derlemesiyle alındı (`tauri build --no-bundle`). Taban ikili `d0270e3`'ten, yeni ikili `release/0.9.1` dalından.
- **Ekran ve süreçler:** Arayüz ölçümleri Xvfb altında, WebDriver (`tauri-driver` + `WebKitWebDriver`) ile yapıldı. Bellek `/proc/<pid>/smaps_rollup`'tan (PSS/USS) ve uygulama süreç ağacının tamamından okundu.
- **SSH sunucusu:** Yerel, geçici bir `sshd` (OpenSSH 10.6p2) kullanıldı: rastgele port, geçici host anahtarı ve kullanıcı anahtarı, gerçek kullanıcı yapılandırması okunmadı. Gecikme ölçümleri için `delay_proxy.py` (TCP gecikme vekili) kullanıldı.
- **Seri koşu:** Süre ölçen her koşu tek bir `flock` kilidiyle seri yapıldı. A/B'ler aynı kilit oturumunda dönüşümlü koşuldu (ABAB).
- **Tekrar ve özet:** En az 3, çoğunlukla 5 tekrar alındı; medyan raporlandı. Tek koşulu satırlar belirtildi.
- **Gizlilik:** Gerçek kullanıcı kasası, `~/.ssh` ve üretim sunucusu kullanılmadı. Sentetik veri ve sahte kimlik bilgileri kullanıldı.

## Sonuçlar

| Metrik | Önce | Sonra | İyileşme | Rakip | Doğrulama |
| --- | --- | --- | --- | --- | --- |
| Yerel terminal `seq 1 2000000`, ön plan | 4 214 ms | 947 ms | 4,4× | alacritty 0,45–0,53 sn, konsole ~0,69 sn | 3 koşu medyan; `terminal/ab.sh` |
| Aynı, arka plan sekmesi | 7 277 ms | 994 ms | 7,3× | — | 1 koşu |
| `yes \| head -c 200M` | 900 sn'de bitmedi | 32–34 sn | bitiyor | alacritty 20,9 sn, konsole 29,4 sn | `terminal/flood.mjs` |
| Aynı senaryo, düşen xterm parçası | 5 029 639 | 0 | veri kaybı yok | — | xterm yazma tamponu sayacı |
| Aynı senaryo, tepe webview / uygulama belleği | 8,9 GB / 4,6 GB | 605 MiB / 198 MiB | ~15× / ~23× | — | smaps_rollup |
| `seq 1 5000000` toparlanma | 12,1–13,1 sn | 3,9 sn | 3,2× | — | `resources/ab-big.sh`, ABAB |
| Aynı senaryo, tepe toplam bellek | 1,86–1,92 GB | ~680 MB | 2,8× | — | aynı |
| Aynı senaryo, CPU-saniye | 27 | 4,4–4,9 | 5,8× | — | aynı |
| 67,8 MB yerel çıktı, IPC mesajı | 186 000–294 000 | 1 031 | ~200× | — | `async/pty_chunks.py`, Rust testi |
| SSH tuş yankısı | 9,1–9,3 ms | 0,01–0,25 ms | ~40× | OpenSSH aynı mertebede (ölçülmedi) | `ssh/flush_ab.py`, e2e `bench_echo` |
| SSH PTY toplu aktarım | 117 MB/s | 120 MB/s | değişmedi | — | aynı |
| SSH 200 MB, ProxyJump | 393 MB/s | 608 MB/s | +%55 | OpenSSH 572 MB/s | `ssh/cfg_ab.py`, 5 koşu ABAB |
| SSH bağlan + `true` | 39 ms | 39 ms | değişmedi | OpenSSH 85–126 ms | `ssh/bench.py` |
| SSH 200 MB, aes256-gcm | 2 090 MB/s | değişmedi | — | OpenSSH 1 333 MB/s | aynı |
| Açılış JS | 1 704 kB | 1 057 kB | −%38 | — | `startup/bundle-attrib.mjs` |
| DOMContentLoaded | 69 ms | 41 ms | −28 ms | — | `startup/startup.py`, 10+10 |
| Arayüz hazır, soğuk / sıcak | 320 / 284 ms | 297 / 259 ms | −23 / −25 ms | — | aynı |
| Release ikilisi | 13 894 968 B | 14 071 744 B | +%1,3 | — | hata düzeltmeleri dahil |
| Taze başlangıç toplam PSS | 377 MB | ölçülmedi | — | — | değişikliğin etkisi beklenmiyor |
| 20 sekme aç/kapat sızıntısı | yok | yok (fd, iş parçacığı geri dönüyor) | — | — | `resources/ab-life.sh` |
| SFTP 1000 küçük dosya yükleme, 20 ms RTT | 28,01 sn | 24,54 sn | −%12,4 | OpenSSH sftp 62,86 sn | SHA-256, 3 tur; `transfer/compare.sh` |
| SFTP 100 MiB indirme / yükleme, 20 ms RTT | 243 / 64 MiB/s | aynı | — | OpenSSH 79 / 81 MiB/s | aynı; ayrıntı [FileZilla karşılaştırması](FILEZILLA_COMPARISON.md) |

## Ölçülmeyenler

- Windows ve macOS: Bu makinede çalıştırılamadı. CI derleme ve testleri koşturuyor, performans ölçmüyor.
- Gerçek GPU ve kompozitörlü masaüstünde terminal çizimi: Ölçümler Xvfb'de, yazılımsal GL ile alındı. Mutlak süreler gerçek masaüstünde farklı olur, oranların korunması beklenir.
- Gerçek uzak sunucular ve gerçek ağ: Yalnız yerel sunucu ve yapay gecikme (20 ms RTT) kullanıldı.
- FileZilla'nın otomatik ölçümü: Arayüzü betikle sürülemiyor; elle ölçüm yordamı [`benchmarks/filezilla/PROCEDURE.md`](../../benchmarks/filezilla/PROCEDURE.md).
- Rakip terminallerle karşılaştırma tam eşdeğer değil: Rakipler kabuğun kendi `time` ölçümüyle, XAXA çıktının ekrana ulaşma süresiyle ölçüldü.

## Yeniden üretme

Her betiğin argümanları dosyanın ilk satırlarında yazıyor. Örnekler:

```sh
benchmarks/ssh/sshd-up.sh <geçici-dizin> [port]
python3 benchmarks/ssh/bench.py <sshd-dizini> <port> <yük> <russh-bench ikilisi> <çıktı.json> [tekrar]
benchmarks/terminal/ab.sh <ikili> <tekrar> 'seq 1 2000000'      # Xvfb + tauri-driver gerekir
benchmarks/resources/ab-big.sh <eski-ikili> <yeni-ikili> <çıktı-dizini> [N] [tekrar]
python3 benchmarks/startup/startup.py ...                        # argümanlar dosya başında
benchmarks/transfer/compare.sh <tur> <senaryolar> <çıktı.jsonl> <x|o>:<etiket>[:<ikili>] ...
```
