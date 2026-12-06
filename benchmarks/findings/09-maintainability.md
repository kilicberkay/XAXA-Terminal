# 09 — Sürdürülebilirlik ve mimari sadeleştirme

Taban: v0.9.0 (d0270e3). Bakış açısı: projeyi yıllarca tek başına sürdürecek geliştirici.
Bu rapor bir kod değişikliği yapmaz; öneriler `patches/09-*.diff` dosyalarındadır.

## Metrikler (önce → yamalar sonrası)

Sayım: boş olmayan, `//` yorum olmayan satırlar. Rust'ta `#[cfg(test)] mod` blokları üretimden ayrıldı.
Betik: `benchmarks/maintainability/metrics.py` → `results/09/metrics-{before,after}.json`.

| Grup | Dosya | Önce | Sonra (09-1..4) |
|---|---:|---:|---:|
| Rust üretim (`src-tauri/src`) | 22 | 12 994 | 12 890 |
| Rust satır içi test | – | 6 115 | 6 121 |
| TS üretim (`src/**/*.ts`) | 18 | 3 494 | 3 489 |
| Svelte (`src/**/*.svelte`) | 33 | 11 103 | 11 065 |
| TS testleri | 55 | 14 738 | 14 748 |
| **Üretim toplamı** | 73 | **27 591** | **27 444** (−147) |

Satır kazancı küçük, çünkü asıl kazanç satır değil doğruluk kaynağı sayısı: 186 gömülü İngilizce
kopya ve 12 yerel çeviri yardımcısı silindi, iki elle yazılmış SHA-1/HMAC'tan biri kaldı, güvenlik açısından
önemli bir eşleme kontrolünün kopyası kaldırıldı.

En uzun 15 fonksiyon (yaklaşık, imza satırından kapanış parantezine):

| Satır | Konum |
|---:|---|
| 323 | `src-tauri/src/sftp.rs:1413` `sftp_download` |
| 282 | `src-tauri/src/sftp.rs:1740` `sftp_upload` |
| 235 | `src-tauri/src/forward.rs:248` `forward_start` |
| 210 | `src-tauri/src/importers.rs:620` `parse_mobaxterm` |
| 209 | `src-tauri/src/lib.rs:259` `run` (builder; uzunluğu doğal) |
| 179 | `src-tauri/src/ssh.rs:885` `connect_tcp` |
| 152 | `src-tauri/src/ssh.rs:1468` `connect` |
| 147 | `src-tauri/src/sftp.rs:2261` `upload_file` |
| 145 | `src-tauri/src/external_edit.rs:188` `external_edit_open` |
| 139 | `src-tauri/src/telnet.rs:105` `feed` |
| 138 | `src-tauri/src/ssh.rs:1231` `connect` |
| 137 | `src-tauri/src/vault.rs:424` `merge` |
| 135 | `src-tauri/src/ssh.rs:1630` `authenticate` |
| 130 | `src-tauri/src/importers.rs:465` `parse_filezilla_xml` |
| 130 | `src-tauri/src/local.rs:409` `local_open_sync` |

TS/Svelte tarafında en uzunlar: `app.svelte.ts:1640 restoreSession` 91, `app.svelte.ts:1180 connectFtpTab` 86,
`fm/FilePane.svelte:474 onKeydown` 81, `app.svelte.ts:1789 connectSsh` 78.

Temiz çıkan kontroller (kanıtlı):
- Kayıtlı 105 Tauri komutunun hepsinin frontend'de bir `invoke("…")` karşılığı var; kayıtsız çağrı yok
  (`results/09/tauri-commands-*.txt`).
- TODO/FIXME/XXX/HACK yok. `#[allow(dead_code)]` yok.
- Locale paritesi: 10 dil × 1197 anahtar, eksik/fazla 0. **Otomatik test zaten var**:
  `src/lib/i18n.test.ts` "sözlük bütünlüğü" (bölüm dosyaları, anahtar kümesi, `{yer tutucu}`, `<b>/<code>`,
  çoğul `other`) ve "koddaki tüm sabit anahtarlar en'de tanımlı". Yeni vitest gerekmiyor.
- Ölü i18n anahtarı: sabit eşleşme + dinamik önek (`settings.${key}`, `profile.color_${c}` vb.) ile 0.
  `en/err.json` içindeki her anahtar Rust/TS'de üretiliyor.
- Rust ↔ TS model yinelemesi `types.rs` testinde `include_str!("../../src/lib/api.ts")` ile alan alan
  denetleniyor; bu iyi bir kalıp.
- npm ve Cargo doğrudan bağımlılıklarının hepsi kullanılıyor.

## Bulgular (önem sırasıyla)

### 1. Gömülü İngilizce yedek metinler: ikinci doğruluk kaynağı, 9 kopya zaten sapmış — YAMA 09-1
- **Konum:** 18 dosya, 186 çağrı. 11 bileşende kopyalanmış yerel yardımcı
  (`const tr = (key, fallback) => has(key) ? t(key) : fallback`, `const label = …`), `i18n.svelte.ts:57 tFallback`,
  `has("k") ? t("k") : "…"` üçlüleri (Sidebar 6, ServerStats 5, SnippetsPanel 3, SecuritySettings 1,
  app.svelte.ts 3), `ProfileDialog` `PROTOCOLS[].fallback`, `SettingsDialog` `SCHEME_LABELS`.
- **Kök neden:** Yedek dal hiç çalışmaz. `lookup()` zaten `en`'e düşüyor; `i18n.test.ts` her `tr(...)`
  anahtarının `en`'de olmasını, parite testi her dilde olmasını zorunlu kılıyor. 186 anahtarın hepsi `en`'de var
  (betikle doğrulandı).
- **Kanıt (sapma):** `results/09/i18n-fallback-drift.txt` — 9 yedek `en` değerinden farklı, ör.
  `profile.proxyPort` kodda "Port", sözlükte "Proxy port"; aynı `sidebar.jumpBadge` anahtarı bir yerde
  "ProxyJump", diğerinde "Jump" yedeğiyle yazılmış.
- **Öneri:** Hepsi doğrudan `t(key[, params])`. Yalnız `TerminalPane` terminal kurulum kapsamında yerel `t`
  xterm örneği olduğu için `t as tr` takma adı (yorumlu) kullanıldı; `app.svelte.ts` zaten bu kalıbı kullanıyor.
  `ForwardsView`'deki önceden de kullanılmayan `has` içe aktarması da silindi. Test regex'i `(?:t|tr)`'ye indirildi.
- **Gelecek kolaylığı:** Metin değişikliği tek yerde (JSON) yapılır; yeni bileşen yazan kişi kopyalanacak
  bir yardımcı görmez; çevirmen kodda unutulmuş İngilizce metin aramaz.
- **Risk:** Düşük. Ekrandaki metin değişmez (yedek dal ölüydü). Doğrulama: `svelte-check` 0 hata,
  `vitest` 51 dosya / 1289 test geçti.

### 2. `stored_secret` güvenlik eşlemesi iki kopya — YAMA 09-3 + 09-4
- **Konum:** `src-tauri/src/ssh.rs:798` ve `src-tauri/src/ftp.rs:269`; birebir aynı
  "kayıtlı parola yalnız profilin host/port/kullanıcı üçlüsüyle eşleşirse" kontrolü.
- **Kök neden:** FTP eklenirken kopyalanmış.
- **Öneri:** `ssh::stored_secret` `pub(crate)`; FTP onu çağırır; `ftp.rs`'teki kopya ve artık kullanılmayan
  `profiles::self` içe aktarması silinir. Davranış aynı (`spawn_blocking` + hata → `None`).
- **Gelecek kolaylığı:** Eşleme kuralı sıkılaştırılırsa (ör. kullanıcı adında büyük/küçük harf, IDN host)
  bir yerde değişir; iki protokol arasında sessiz güvenlik farkı oluşamaz.
- **Risk:** Düşük. `09-4`, `09-3`'teki `pub(crate)` değişikliğine bağlıdır.

### 3. Elle yazılmış SHA-1 + HMAC-SHA1 iki kopya — YAMA 09-3
- **Konum:** `ssh.rs:286 sha1`, `ssh.rs:348 hmac_sha1` (known_hosts `|1|` eşleme) ve `totp.rs:110/173`.
- **Kök neden:** Aynı algoritma iki modülde ayrı yazılmış; `totp` sürümü ara tamponları sıfırlıyor (üst küme).
- **Kanıt:** `results/09/dupes-before.txt` (16 ortak pencere). `matches_hashed_host` için pozitif test yoktu.
- **Öneri:** `ssh.rs` `crate::totp::hmac_sha1`'i kullanır, kendi kopyası (~85 satır) silinir. Python `hmac`
  ile üretilmiş gerçek bir OpenSSH `|1|salt|hash` girdisiyle yeni test eklendi
  (`hashed_known_hosts_entry_matches_openssh_hmac_sha1`).
- **Gelecek kolaylığı:** Kripto kodu tek yerde, test vektörüyle korunuyor.
- **Not:** `sha1`/`hmac` crate'leri `Cargo.lock`'ta dolaylı olarak var; doğrudan bağımlılık yapmak ~140 satırı
  daha siler ama yeni bağımlılık onayı gerektirir (yamaya dahil edilmedi).
- **Doğrulama:** `cargo clippy --all-targets -D warnings` temiz; `cargo test --lib ssh:: totp:: ftp:: vault::tests::merge`
  41 geçti (`results/09/cargo-test-patched.log`).

### 4. Hiç üretilmeyen hata anahtarlarına ölü dallar — YAMA 09-2
- **Konum:** `src/components/fm/TextEditor.svelte:149 isRecoverableReadError` `err.ftp.notText` /
  `err.ftp.tooBig` için 4 koşul içeriyor.
- **Kanıt:** Bu anahtarlar ne Rust'ta ne sözlükte var; FTP okuması da `err.sftp.*` döndürüyor
  (`ftp.rs:573,596,622,627,629`).
- **Öneri:** `raw.split("|", 1)[0]` ile anahtar alınır, iki karşılaştırma kalır. Parametreli anahtar ve
  benzer adlı anahtar için küçük test eklendi.
- **Gelecek kolaylığı:** Okuyan kişi var olmayan bir FTP hata sözleşmesi aramaz.

### 5. UI'dan ulaşılamayan komutlar ve "yetim" TOTP özelliği — karar gerekli, yama yok
`api.ts`'te tanımlı ama yalnız `api.test.ts`'te çağrılan sarmalayıcılar (grep ile doğrulandı):
- `fsReadText` → `fs_read_text` (`fs_local.rs:143`)
- `sshDefaultKeys` → `ssh_default_keys` (`ssh.rs:1857`)
- `sftpChown` → `sftp_chown` (`sftp.rs:587`; Rust e2e testi var)
- `sftpSymlink` → `sftp_symlink` (`sftp.rs:622`; Rust e2e testi var)
- `totpSet/totpClear/totpCode` → `profiles.rs:368-389`. **TOTP'un hiç arayüzü yok**: `totp.rs` (275 satır),
  kasa alanı `Payload.totp`, `Profile.hasTotp`, 4 `err.totp.*` anahtarı × 10 dil, CHANGELOG'da özellik olarak geçiyor.

Bu komutlar IPC yüzeyini büyütüyor (kilitli kasa izin listesi, yetki denetimi, bakım) ama kullanıcıya bir şey
sunmuyor. Seçenekler: (a) arayüzünü ekle, (b) komut kaydını ve `api.ts` sarmalayıcısını kaldır, Rust işlevini
gerekiyorsa testte tut. TOTP için kasa alanı **silinmemeli** (mevcut kasalardaki veriyi düşürür). 09-3 sonrası
`ssh.rs` `totp::hmac_sha1`'e bağlı; TOTP kaldırılırsa bu işlev taşınmalı. Ürün kararı olduğu için yama yazılmadı.

### 6. Yinelenen aktarım mantığı (sftp.rs) — yüksek değer, yüksek risk; yama yok
- `sftp_download` ↔ `sftp_upload` 31 ortak 6 satırlık pencere (küçük dosyaları paralel işçilerle aktarma bloğu),
  `sftp_upload` ↔ `upload_file` 16, `sftp_remove` ↔ `apply_metadata_recursive` 2 (genişlik öncelikli gezinme,
  `MAX_RECURSIVE_ENTRIES`, `\u{fffd}` atlama).
- İki fonksiyon dosyadaki en uzun iki fonksiyon (323 / 282 satır). Duraklatma, sürdürme, iptal ve hız sınırı
  kuralı değiştiğinde iki yerde aynı düzeltme gerekir.
- Öneri: paralel küçük-dosya bloğunu tek yardımcı işleve çıkarmak (yeni katman değil, mevcut dosyada).
  Aktarım performansı üzerinde çalışan ajanlarla çakışma riski nedeniyle yama yazılmadı; e2e aktarım testleri
  altında ayrı iş olarak yapılmalı.

### 7. Rust ve TS'de aynı sabitler, eşleme testi yok — düşük öncelik
- Kasa parolası en az 10: `src/lib/password.ts:3 MIN_PASSWORD` ↔ `vault.rs:50 MIN_PASSWORD_CHARS`.
- Snippet adı en çok 60: `src/lib/snippets.ts:7 NAME_MAX` ↔ `vault.rs:398` sabit `60`.
- Sapma olursa TS formu kabul eder, Rust reddeder (ya da tersi). Öneri: `types.rs`'teki `include_str!` testine
  iki satırlık sabit karşılaştırması eklemek; yeni katman gerekmez.

### 8. Sözlük içeriği eskimiş — çeviri işi
`sshImport.emptyFilezilla` "No SFTP servers found in FileZilla" diyor; FileZilla içe aktarıcısı FTP/FTPS/FTPES de
alıyor (`importers.rs` testleri `parses_filezilla_ftp_ftps_ftpes_…`). Silinen kod yedeği ("SFTP/FTP") doğruydu.
10 dilde metin güncellenmeli (09-1 metni değiştirmez).

### 9. Diğer gözlemler — düşük öncelik
- Base64 çözücü iki kopya: `ssh.rs:259 b64_decode` ↔ `importers.rs:345 decode_base64_bytes` (ikincisi boşluk
  atlayan üst küme). Modüller arası bağımlılık eklememek için bırakıldı.
- 31 adet `.catch(() => {})`: çoğu kapatma/bağlantı kesme gibi "en iyi çaba" temizliği, makul.
  `SettingsDialog.svelte:46` (autostart durumu) ve `SecuritySettings.svelte:47` (kasa konumu) okuma hatasını
  gizler; kullanıcı boş alan görür. Rust'ta 156 `let _ =` / `.ok();` tek tek incelenmedi.
- `App.test.ts` `./lib/app.svelte` işlevlerini taklit ediyor: kısayol → işlev eşlemesini test ediyor,
  davranışı değil. Kabul edilebilir, ama bu testler gerçek akış bozulunca da geçer.
- Büyük dosyalar: `sftp.rs` 2902, `vault.rs` 2668, `ssh.rs` 2592, `app.svelte.ts` 1866, `FilePane.svelte` 1432
  satır (testler dahil). Bölme önerilmiyor; önce 6. bulgudaki yineleme giderilmeli.
- Yük altında kararsız testler: tam vitest koşusunda `app.connect.test.ts` ve `app.test.ts`'ten birer test
  zaman aşımıyla düştü, tek başına koşunca 162/162 geçti (makine başka ajanlarla yüklüydü).

## Yamalar

| Dosya | İçerik | Doğrulama |
|---|---|---|
| `patches/09-1.diff` | Gömülü i18n yedekleri, 12 yardımcı, `tFallback` silindi (21 dosya, +208/−255) | svelte-check 0 hata; vitest 1289/1289 |
| `patches/09-2.diff` | `TextEditor` ölü `err.ftp.*` dalları + test | ilgili testler geçti |
| `patches/09-3.diff` | `ssh.rs` SHA-1/HMAC kopyası silindi, `totp::hmac_sha1` paylaşıldı, hashed-host testi; `stored_secret` `pub(crate)` | clippy -D warnings temiz; 41 Rust testi geçti |
| `patches/09-4.diff` | FTP `stored_secret` kopyası silindi (09-3 gerekir) | aynı derleme |

Dört yama birlikte `git apply --check` ile worktree tabanına temiz uygulanıyor.

## Tekrar kullanılabilir betikler
- `benchmarks/maintainability/metrics.py <kök> <çıktı.json>`: satır sayıları, fonksiyon uzunlukları,
  locale paritesi, kullanılmayan anahtarlar.
- `benchmarks/maintainability/dupes.py <kök> [N]`: yinelenen N satırlık bloklar.
- `benchmarks/maintainability/i18n_fallbacks.py <kök> [--rewrite]`: gömülü yedek metin envanteri ve sapma.

## Ölçülmeyenler
- Tam `cargo test` ve Rust e2e koşulmadı (yalnız etkilenen modüller); tam `cargo clippy --all-targets` koşuldu.
- `npm run build` ve UI e2e (tauri-driver) koşulmadı.
