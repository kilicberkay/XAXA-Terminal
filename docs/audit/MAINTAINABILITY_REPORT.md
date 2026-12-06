# Sürdürülebilirlik raporu (0.9.1)

Bakış açısı: projeyi yıllarca tek başına sürdürecek bir geliştirici. Metrikler `benchmarks/maintainability/metrics.py` ile ölçüldü (yalnız stdlib).

## Metrikler

| Ölçü | v0.9.0 | 0.9.1 | Not |
| --- | --- | --- | --- |
| Üretim kaynak dosyası (src, src-tauri/src) | 73 | 82 | +9: dil başına `src/locales/<dil>/index.ts` (2 satır) |
| Üretim kaynak satırı | 27 591 | 28 120 | Codex düzeltmeleri +~1 300, sadeleştirmeler −~380 |
| Test dosyası / satırı | 55 / 14 738 | 55 / 15 060 | |
| Vitest testi | 1 289 | 1 312 | |
| Rust testi (e2e dahil) | 264 (215 + 49) | 284 | |
| Kayıtlı Tauri komutu | 105 | 106 | `term_ack` eklendi; frontend'in çağırmadığı komut yok |
| Dil paritesi | 10 dil × 1 197 anahtar, eksik/fazla yok | aynı | `i18n.test.ts` denetler |
| TODO/FIXME, `allow(dead_code)` | 0 | 0 | |
| En uzun fonksiyonlar | `sftp_download` 323, `sftp_upload` 282, `forward_start` 235 satır | aynı | Bkz. açık öneriler |

Satır sayısı bir hedef değil. Asıl kazanç, aynı bilginin tek yerde tutulması.

## Yapılan sadeleştirmeler

| Değişiklik | Önce | Sonra | Gelecekte neyi kolaylaştırır |
| --- | --- | --- | --- |
| Kodda gömülü İngilizce yedek metinler (`tFallback`, bileşen başına `tr`/`label` yardımcıları) | 186 çağrı, 18 dosya; 9'u sözlük metninden zaten farklılaşmıştı; yedek dal hiç çalışmıyordu | Doğrudan `t(...)` | Metin artık tek yerde, sözlükte değişir. Yeni metin eklerken kodda ikinci bir İngilizce kopya tutulmaz. |
| Kayıtlı parola güvenlik kontrolü (`stored_secret`) | `ssh.rs` ve `ftp.rs` içinde iki kopya | Tek fonksiyon (`ssh::stored_secret`) | Güvenlik kuralı değişirse tek yerde değişir, kopyalar arasında ayrışma olmaz. |
| Elle yazılmış SHA-1/HMAC | `ssh.rs` ve `totp.rs` içinde iki kopya | Tek kopya (`totp::hmac_sha1`, ara tamponları sıfırlayan sürüm). Hashlenmiş known_hosts için gerçek OpenSSH vektörüyle ilk olumlu test eklendi. | Kriptografik kod tek yerde, testli. |
| `TextEditor` hata eşlemesi | Hiç üretilmeyen `err.ftp.*` anahtarlarına bakan ölü dallar | `err.sftp.*` anahtarına göre tek kontrol | Ölü dalın "çalışıyor" sanılması önlenir. |
| Terminal çıktı birleştirme | SSH'te satır içi, yerelde hiç yok | `term::forward_coalesced` + ortak sabitler (`FLUSH_INTERVAL`, `FLUSH_MAX_BYTES`) | Yeni bir terminal türü (seri/telnet) aynı yardımcıyı kullanabilir. |
| Yerel dosya komutları | 6 komutta `#[tauri::command(async)]` senkron fonksiyon (tokio işçisini bloklar) | Senkron çekirdek + `fs_local::cmd` sarmalayıcıları | Testler senkron fonksiyonları değiştirmeden çağırmaya devam eder; bloklama kuralı tek modülde görünür. |
| CI | Haftalık cron tüm matrisi koşturuyordu; Rust işleri `frontend` işinin artefaktını bekliyordu | Zamanlanmış koşuda yalnız `audit`; Rust işleri boş `dist/` kalıbıyla hemen başlar | Daha kısa geri bildirim döngüsü; gereksiz haftalık 3 işletim sistemi koşusu yok. |

## Mimari özet

Önce ve sonra aynı katmanlar korunuyor. Yeni katman, soyutlama ya da çatı eklenmedi.

```
Svelte 5 (App, bileşenler, lib/app.svelte.ts durum deposu)
   │ invoke + Channel (ham bayt)                      ▲ term_ack (0.9.1)
   ▼                                                  │
Tauri komutları (lib.rs: kilitli kasa koruması, izin listesi)
   ├─ term.rs: terminal kayıt defteri + birleştirme + akış denetimi (0.9.1)
   ├─ local.rs (PTY) · ssh.rs (russh) · telnet.rs · serial.rs
   ├─ sftp.rs (russh-sftp) · ftp.rs (suppaftp) · fs_local.rs (spawn_blocking, 0.9.1)
   ├─ forward.rs · stats.rs · session_log.rs · external_edit.rs
   └─ vault.rs (Argon2id + XChaCha20-Poly1305) · profiles.rs · secrets.rs · totp.rs
```

0.9.1'de eklenen tek yeni kavram `Flow` (akış denetimi). Kayıt defterinin (`Terminals`) içinde, ayrı bir servis değil.

## Açık öneriler (uygulanmadı, karar gerekiyor)

1. **`sftp_download` ve `sftp_upload` içindeki 31 ortak blok.** Paralel küçük dosya aktarımı iki fonksiyonda kopya. Değeri yüksek ama riskli; ayrı bir sürümde, aktarım e2e testleri yanında yapılmalı.
2. **Arayüzden ulaşılamayan komutlar:** `fs_read_text`, `ssh_default_keys`, `sftp_chown`, `sftp_symlink` ve TOTP'un tamamı (`totp.rs`, 275 satır). TOTP kaldırılacaksa kasadaki `totp` alanı silinmemeli; silinirse mevcut kullanıcı verisi kaybolur.
3. **Rust ve TS'de aynı sabitler eşleme testi olmadan duruyor:** en kısa parola 10, snippet adı en çok 60. `types.rs`'teki mevcut `include_str!` testine iki satır eklemek yeter.
4. **`sshImport.emptyFilezilla` metni** "No SFTP servers" diyor, oysa FileZilla içe aktarıcısı FTP de alıyor. 10 dilde güncellenmeli.
5. **Güvenlik notu (regresyon değil):** `stored_secret` protokole bakmıyor; aynı host/port/kullanıcılı bir SSH profilinin parolası FTP bağlantısında düz metin gönderilebilir.
6. **xterm iç API'si.** PTY-01 düzeltmesi xterm'in özel `_core.coreService.onUserInput` alanına dayanıyor; xterm yükseltmesinde kırılabilir. Yükseltmede `TerminalPane.test.ts` bunu yakalar.

## Tek geliştirici için en değerli kararlar

- **Ortak terminal yardımcıları `term.rs`'te.** Birleştirme ve akış denetimi tek dosyada ve birim testli. Yeni terminal türü ekleyen kişi iki fonksiyonu çağırır, yeniden yazmaz.
- **Metinler yalnız sözlükte.** Kodda yedek metin yok; eksik anahtar test tarafından yakalanıyor. Dil eklemek bir klasör ve 2 satırlık `index.ts` demek; unutulursa test kırmızıya döner.
- **Güvenlik kuralları tek kopya** (`stored_secret`, HMAC). Denetimde tek yere bakılır.
- **Profil seçenekleri ölçülerek reddedildi.** Release profili ve mikro-optimizasyonlar kazanç göstermediği için dokunulmadı; bakım yükü artmadı.
