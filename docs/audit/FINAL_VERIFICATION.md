# Son doğrulama (0.9.1)

- Dal: `release/0.9.1`, taban `d0270e3` (v0.9.0).
- İçerik: Codex'in hata düzeltmeleri ([BUG_HUNT_REPORT](BUG_HUNT_REPORT.md)), Codex'in açık bıraktığı bulguların kapatılması ve performans/sadeleştirme değişiklikleri ([OPTIMIZATION_REPORT](OPTIMIZATION_REPORT.md)).

## Yerel kapılar (Linux, CachyOS)

| Kontrol | Sonuç |
| --- | --- |
| `npm run check` (svelte-check) | 274 dosya, 0 hata, 0 uyarı |
| `npm test` (vitest) | 1 312 / 1 312 geçti |
| `npm run build` | geçti |
| `cargo fmt --check` | temiz |
| `cargo clippy --all-targets --locked -D warnings` | temiz |
| `cargo test --lib -- --include-ignored --test-threads=1` (Xvfb; süreç içi SSH/SFTP/FTP e2e dahil) | 285 / 285 geçti |
| `tauri build --no-bundle` (release) | geçti; ikili 14 071 744 bayt |
| UI Selenium (`e2e-ui/`, yerel, Docker sshd olmadan) | İlk açılış, kilit, yerel terminal ve sürücü testi geçti. Profil CRUD adımı "Diğer işlemler" tıklamasında WebDriver yanıt vermeden takıldı; sonraki adımlar iptal oldu. **Aynı takılma v0.9.0 (`d0270e3`) debug ikilisinde de birebir oluştu**, yani regresyon değil (CI-04). Bağlam menüsü değişikliği geri alınınca da takıldı. CI'daki `ui-e2e` koşusu esas alınacak. |

## Kapatılan Codex açıkları

| Kimlik | Düzeltme | Test |
| --- | --- | --- |
| SSH-04 | Kimlik doğrulama adımlarına süre sınırı (`auth_reply`) | `connect_errors`: yanıt vermeyen sunucu → `err.ssh.timeout`. Düzeltme olmadan test asılı kaldı. |
| RUST-05 | Yerel dosya komutları `spawn_blocking` ile | `commands_run_on_blocking_pool` |
| SEC-02 | Kasa okuma ve yazmasında boyut sınırı | `oversized_vault_file_is_rejected_without_reading` |
| UI-02 | Bağlam menüsü kapanınca odak geri verilir | `ContextMenu.test.ts` |
| SVE-02 | Profil kaydetme diyaloğu sekmesiyle kapanır | `app.test.ts`. Düzeltme olmadan kırmızı. |
| XPL-01 / XPL-02 | Tepsi kurulamazsa pencere gösterilir; tepsi hizmeti kapanışta yeniden denetlenir | Yalnız kod incelemesi; gerçek masaüstünde doğrulanmadı |
| PERF-02 | Çıktı birleştirme ve akış denetimi | [OPTIMIZATION_REPORT](OPTIMIZATION_REPORT.md) §1–2 |

## CI'da bulunan

- `ui-e2e` ilk koşuda uzak düzenleme adımında düştü. Ekran görüntüsünde terminale yazılan `xaxa-e2e-4427-incele.conf` adı `xaxa-ee2-4427-inecle.conf` olarak ulaşmıştı.
- Kök neden: `term_write` ve `term_write_raw` `async` komutlardı, ardışık tuşlar farklı işçilerde yarışıyordu.
- Düzeltme: Komutlar senkron yapıldı; ana iş parçacığında geliş sırasıyla çalışıyorlar. Tüm yazma uygulamaları bloklamayan `try_send` kullanıyor.
- Aynı yarış v0.9.0'da da vardı (komutlar orada da `async`).

## Bağımsız inceleme (ajan 12) ve sonucu

| Bulgu | Önem | Sonuç |
| --- | --- | --- |
| SSH okuyucusunda akış denetimi beklemesi tüm russh bağlantısını durduruyor | Yüksek | SSH'ten kaldırıldı; yalnız yerel PTY'de kaldı |
| Oturum kaydı ileticiye taşınınca veri kaybı ve sıra sorunu | Orta | Kayıt okuma anına geri alındı; EOF'ta kuyruk boşalmadan çıkış yok |
| Okuma sınırını aşan kasa yazılabiliyordu | Düşük | Yazmada da sınır var |

## Güvenlik

- **Değişmeyenler:** Host anahtarı doğrulaması, şifreleme algoritmaları, KDF ve kasa biçimi değişmedi.
- **`term_ack` kilitli kasa izin listesinde.** Yalnız bayt sayısı alıyor; veri döndürmüyor.
- **SETSTAT birleştirme:** Yalnız öznitelik isteklerini etkiliyor. Bütünlük (`.part` + rename) aynı.
- **Test verisi:** Gerçek kasa, `~/.ssh` ya da üretim sunucusu kullanılmadı. Testler geçici dizin ve sahte kimlik bilgileriyle koştu.

## Doğrulanamayanlar

- **Windows ve macOS çalışma zamanı:** Derleme ve testler CI'da koşacak. Performans ölçümü ve elle deneme yapılmadı.
- **Gerçek masaüstünde tepsi davranışı** (XPL-01/02).
- **FileZilla ve FTP hız ölçümü:** Bkz. [FILEZILLA_COMPARISON](FILEZILLA_COMPARISON.md).
- **Akış denetimi sıra testi:** `pty_exit_after_large_output_keeps_order` bu makinede düzeltme olmadan da geçti; düzeltmenin kırmızı/yeşil kanıtı yok.
- **CI değişiklikleri** (`ci.yml`): Sürüm PR'ında ilk kez koşacak.

## Bilinen riskler

- **SSH'te webview geri basıncı yok.** v0.9.0 ile aynı: Çok hızlı SSH çıktısında xterm 50 MB sınırında parça düşürebilir.
- **PTY-01 xterm'in özel bir alanına dayanıyor:** `_core.coreService.onUserInput`.
- **`stored_secret` protokole bakmıyor.** Önceden var olan durum, ayrıntı [MAINTAINABILITY_REPORT](MAINTAINABILITY_REPORT.md) öneri 5.
- **PERF-01:** PTY'yi açık tutan arka plan süreci okuyucu iş parçacığını yaşatır.
- **Selenium profil CRUD adımı (CI-04):** Bu makinede v0.9.0 dahil her koşuda takılıyor; kök neden bulunmadı (WebKitWebDriver tıklama çağrısı dönmüyor).
