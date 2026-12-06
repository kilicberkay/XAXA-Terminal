# Ajan 10: Bağımlılıklar, araç zinciri, derleme verimliliği

Taban: v0.9.0 (d0270e3). Üretim koduna dokunulmadı. Ham ölçümler: `benchmarks/results/10/` (`summary.txt`, `check-timing.txt`, `npm-timing.txt`, `tree-linux.txt`).

## Ölçümler (flock altında, tek koşu; gürültü yüksek)
| Ölçüm | Sonuç |
|---|---|
| `cargo check --all-targets` temiz (Linux, boş hedef dizini) | 1 dk 06 sn (cargo'nun kendi raporu); çıktı kuyruğunda uyarı yok |
| `cargo check` artımlı (lib.rs / ssh.rs touch) | 0,72 sn / 0,66 sn |
| `npm run check` | 11,5 sn soğuk, sonra 3,4 / 3,2 sn |
| `npm test` (51 dosya, 1289 test) | 25,1 sn soğuk, sonra 15,9 / 14,0 sn (vitest: 51 worker × ~322 ms başlangıç) |
| `vite build` | 1,2-1,4 sn |
| Bağımlılık ağacı (Linux) | 447 benzersiz crate, 27 doğrudan; ~35 crate birden çok sürümde |
Not: `/usr/bin/time` ve `bc` yok; süreler cargo/`date +%s%N` çıktısından. Temiz derleme tek örnek, p99/medyan yok. Release derleme süresi ölçülmedi (baseline derlemesi başkasında).

## Bulgular (önem sırasıyla)

### 1. CI: zamanlanmış (haftalık) koşu tüm matrisi gereksiz çalıştırıyor — orta
`.github/workflows/ci.yml:8-9` cron her pazartesi tüm işleri (frontend, Windows/macOS/Linux rust, Docker e2e) çalıştırır; yalnızca `audit` işi (advisory/cargo-deny) zamana bağlı sonuç verir, kod değişmedi. Öneri: `frontend` ve `check` işlerine `if: github.event_name != 'schedule'`. Kazanç: haftada ~3 OS'lik Rust derlemesi + e2e dakikaları (ölçülmedi, GitHub runner süresi). Risk: yok. Yama: `patches/10-1.diff`.

### 2. CI: Rust işleri gereksiz yere `frontend` işini bekliyor — orta
`ci.yml:44-47,72-76`: `check` işi `needs: frontend` ve yalnız `dist/` için artifact indiriyor. `tauri::generate_context!` yalnızca `dist/` içinde bir dosya ister; clippy ve `cargo test --lib` gerçek arayüze bağlı değil. Yerelde doğrulandı: boş `dist/index.html` ile `cargo check --all-targets` temiz geçti (18,9 sn artımlı; gerçek `src/lib/api.ts` yanında olmalı, bir birim testi `include_str!("../../src/lib/api.ts")` kullanıyor, CI'da tam checkout var). Kazanç: kritik yol `npm ci + check + test + build (+shellcheck)` süresi kadar kısalır (Windows/macOS koşuları da hemen başlar); upload/download-artifact adımları kalkar. Risk: ileride bir testin gömülü arayüze bakması; o zaman geri alınır. Aynı yamada `frontend` işine `timeout-minutes: 15` eklendi (şu an zaman aşımı yok). Yama: `patches/10-1.diff` (`git apply --check` geçti; CI'da çalıştırılmadı).

### 3. Arayüz paketi: 10 dilin tamamı eager yükleniyor (~698 KB JSON) — orta (ölçüm eksik)
`src/lib/i18n.svelte.ts:10` `import.meta.glob("../locales/*/*.json", { eager: true })`. Sonuç: `dist/assets/file-manager-*.js` 944 KB; bunun ~698 KB'ı yerel JSON'lar (ar 85, de 69, en 61, es 68, fr 71, id 62, pt-BR 67, ru 95, tr 62, zh-CN 59 KB; `json.dumps` küçültmesiyle). Chunk `index.html`'de `modulepreload`, yani açılışta indirilip ayrıştırılıyor; kullanıcı bir dil kullanır. Öneri: `eager:false` + etkin dil (ve `en` yedek) için dinamik import. Beklenen: ~600 KB daha az JS ayrıştırma/bellek; WebKit'te açılış süresi kazancı ölçülmedi (Node'da V8 ilk derleme ~20 ms, tembel; temsilî değil). Risk: i18n eşzamanlı API'si async olur (`t()` ilk boyamadan önce yüklenmeli); testler etkilenir. Bu dosya başka bir ajanın alanına girebilir, çakışmayı koordinatör kontrol etsin. Yama yazılmadı (kod değişikliği geniş).

### 4. Rust bağımlılıkları: kaldırılabilir doğrudan bağımlılık yok — bilgi
Her doğrudan bağımlılık `src/` içinde grep ile doğrulandı: aes (`importers.rs`), sha2 (`importers.rs`, `ssh.rs`), serial2 (`serial.rs`), rustls/rustls-pki-types/rustls-native-certs (`ftp.rs`), argon2/chacha20poly1305/keyring (`vault.rs`, `keygen.rs`), portable-pty (`local.rs`), gtk (`lib.rs`, `sftp.rs`), 7 tauri eklentisi (`lib.rs`), uuid, zeroize, serde_json hepsi kullanımda. Feature'lar:
- suppaftp `deprecated`: GEREKLİ. `connect_secure_implicit` buna bağlı (`ftp.rs:850`; kaynak `tokio_ftp.rs:224`). Kaldırma derlemeyi bozar; denenmedi.
- russh `flate2`: GEREKLİ. `ssh.rs:1288-1292` sıkıştırma seçeneği `russh::compression::ZLIB*` kullanıyor; flate2'siz zlib anlaşması çalışmaz.
- tokio feature'ları (`fs`, `net`, `io-util`, `time`, `macros`, `sync`, `rt-multi-thread`): her biri `tokio::fs` (ftp.rs), `tokio::net` (forward/telnet), `tokio::io` (forward/external_edit), `select!/test` vb. ile kullanılıyor.
- rustls `tls12`: `ftp.rs:135` `verify_tls12_signature` gerektirir. keyring özellikleri: Linux'ta `sync-secret-service`+`crypto-rust`, diğerleri yalnız ilgili OS'ta derlenir.
Dolayısıyla "cargo check ile kaldırma kanıtı" gösterilecek bir kaldırma önerisi yok (sahte kazanç uydurulmadı).

### 5. Çoklu sürüm / geçişli ağırlık — bilgi, düşük öncelik
`cargo tree -d`: aes 0.8/0.9, sha2 0.10/0.11, hmac, digest, cipher, block-buffer, crypto-common, cbc, hkdf, getrandom (0.2/0.3/0.4), zbus 5/6, syn 2/3, thiserror 1/2, dirs 6/7, nix 0.28/0.31, indexmap 1/2, hashbrown ×3, rand 0.8/0.10, bitflags... Kaynakları:
- aes 0.8 + sha2 0.10 doğrudan bağımlılıklar (`importers.rs`) ve ayrıca keyring→dbus-secret-service tarafından zaten çekiliyor (Linux'ta); russh ise aes 0.9/sha2 0.11 kullanıyor. Doğrudan bağımlılığı 0.9/0.11'e almak Linux'ta eski sürümü ağaçtan çıkarmaz (keyring tutar); Windows/macOS'ta çıkarır. Not: sürüm yükseltme önerilmez, yalnız kayıt.
- zbus iki sürüm: `tauri-plugin-notification`→notify-rust→zbus 6, aynı eklenti + `single-instance`→zbus 5. Biz kontrol edemiyoruz (eklenti sürümleri).
- `dbus` + `libdbus-sys` (keyring `sync-secret-service` ve tao) Linux'ta sistem libdbus'u gerektirir. `async-secret-service` (zbus) başka bir tasarım; kripto/gizli depo yolunu değiştirmeyi önermiyorum.
- `reqwest`/`hyper`/ikinci TLS yığını yalnız `tauri-plugin-updater`'dan geliyor (ring paylaşılıyor, openssl yok, aws-lc yok: iyi).

### 6. Cargo profili / araç zinciri — bilgi
`[profile.release]`: `lto = true` (fat) + `codegen-units = 1` + `opt-level = "s"` + 20 kripto crate'i `opt-level = 3`. Derleme süresi pahalı, ama boyut/hız tercihi bilinçli; `lto = "thin"` ile süre/boyut denemesi ölçülmedi (release derlemesi yasak). `.cargo/config.toml` yok; `lld` (`/usr/bin/lld`) ve `clang` makinede var, `mold` yok. Yerel geliştirme için `-C link-arg=-fuse-ld=lld` artımlı bağlamayı hızlandırabilir, ama `cargo check` bağlama yapmadığı için burada ölçülebilir kazanç yok; ölçülmedi. Önerilmez/kozmetik.

### 7. CI: diğer gözlemler — düşük öncelik
- `release.yml` `preflight` işi `ci.yml` ile aynı kapıları (audit, check, test, build, deny, fmt, clippy, test --lib) aynı sürümde yeniden çalıştırıyor ve 4 platform derlemesini bekletiyor (`build.needs: preflight`). Etiket zaten main'deki CI'dan geçmiş kod olduğundan yinelenir; ancak etiketten önce CI yeşil olmayabilir, bu yüzden bilinçli güvenlik ağı olabilir. Taslak (`releaseDraft: true`) kullanıldığı için preflight ile derlemeyi paralel yürütmek mümkün ama `releaseBody` notlara bağlı; karar koordinatörün.
- `ci.yml` Linux işi Docker Buildx + build-push (GHA önbellekli) kuruyor; `ui-e2e.yml` aynı imajı düz `docker build` ile (önbelleksiz) kuruyor. Küçük yineleme.
- `ui-e2e.yml` ayrı bir rust-cache anahtarıyla (`ui-e2e`) debug uygulamayı tam derler; `ci.yml` Linux işiyle derleme yinelenir (farklı profil/komut: `tauri build --debug`). Önbellek var.
- `node-version: lts/*` sabit değil (yeniden üretilebilirlik); `audit` ve `frontend` işlerinde zaman aşımı yok (patch'te `frontend` için eklendi).
- `cargo-deny` hem `ci.yml:audit` hem `release.yml:preflight`'ta; `deny.toml` `multiple-versions = "warn"` (başarısız etmez).

### 8. npm: kullanılmayan paket yok; font ağırlıkları — düşük öncelik
- `selenium-webdriver` yalnız `e2e-ui/helpers.mjs` içinde kullanılıyor (devDependency, dist'e girmez). Diğer tüm dependency/devDependency import/kullanım var (`@xterm/*` 5 eklenti + çekirdek, plugin-*, jsdom, @testing-library/svelte, tailwind+vite eklentisi, @tauri-apps/cli `tauri` betiği).
- Fontlar: değişken (wght) Geist ve Geist Mono, italik yok; `dist/assets` altında 11 woff2 ≈ 155 KB (Geist latin 29,4; Mono latin 23,1; latin-ext 16,5; cyrillic 15,1; ...). `vietnamese` (8,0+7,7 KB) ve `cyrillic-ext` (7,4+6,2 KB) alt kümeleri yerellerde (ar/de/en/es/fr/id/pt-BR/ru/tr/zh-CN) gerekmez ama terminal içeriği için yedek yazı tipine düşer; ~29 KB kazanç, kozmetik. Kaldırmadan önce `app.css:3-4` içe aktarmalarının alt küme CSS dosyalarına çevrilmesi gerekir. Önerilmez.
- JS: `file-manager` 945 KB (bkz. bulgu 3), `xterm` 505 KB, `index` 197 KB, `settings` 57 KB; CSS 88 KB.

### 9. Bilinen uyarılar (Cargo.lock el taraması) — doğrulanmadı
cargo-audit yok; veritabanına erişmedim. Yalnız dikkat notları, hiçbiri doğrulanmadı:
- `rsa 0.10.0` (russh `rsa` özelliği): geçmişte `rsa` için Marvin zamanlama saldırısı (RUSTSEC-2023-0071, <=0.9.x) vardı; 0.10'da durumu doğrulanmadı.
- `ssh-key 0.7.0-rc.12`, `aes-gcm 0.11`, `ed25519-dalek 3.0.0`, `curve25519-dalek 5.1.0`: ön sürüm (rc) kripto zinciri; russh 0.65.4'e kilitli, bilgi.
- `rand 0.8.8` + `rand_core 0.6.4`: eski dallar (keyring/dbus tarafı); advisory durumu doğrulanmadı.
- `glib 0.22.11`/gtk 0.19: güncel gtk-rs; eski gtk3 advisory'leri bu sürümde geçerli görünmüyor ama doğrulanmadı. `cargo-deny` zaten CI'da (`yanked = "deny"`).
- Sürüm yükseltme önerilmedi.

## Yama dosyaları
- `benchmarks/findings/patches/10-1.diff`: `ci.yml` (zamanlanmış koşuda yalnız audit, Rust işleri frontend'e bağlı değil + boş dist kalıbı, frontend zaman aşımı).
