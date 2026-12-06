# Bağımlılık denetimi (0.9.1)

Ayrıntılar: [`benchmarks/findings/10-deps.md`](../../benchmarks/findings/10-deps.md). `cargo-audit` ve `cargo-deny` makinede kurulu değildi; Cargo.lock elle tarandı. CI'daki `cargo-deny` görevi sürüyor.

## Sayılar

| Ölçü | v0.9.0 | 0.9.1 |
| --- | --- | --- |
| Rust doğrudan bağımlılık | 27 | 27 |
| Benzersiz crate (Linux, normal kenarlar) | 447 | 447 |
| Çoklu sürümlü crate (`cargo tree -d`) | ~35 | ~35 |
| npm üretim / geliştirme bağımlılığı | 12 / 13 | 12 / 13 |
| `cargo check --all-targets`, temiz | 1 dk 06 sn | ölçülmedi (bağımlılık değişmedi) |
| `cargo check`, artımlı | 0,7 sn | — |
| `npm run check` / `npm test` | 3,2 sn / 11–16 sn | ~3,5 sn / 14 sn (1 312 test) |
| npm audit | 0 bildirim (Codex) | bağımlılık değişmedi |

Bağımlılık eklenmedi, kaldırılmadı, sürüm yükseltilmedi. Lock dosyaları değişmedi.

## Bulgular

1. **Kaldırılabilecek doğrudan Rust bağımlılığı yok.** Hepsi `src/` içinde kullanımla doğrulandı.
   - `suppaftp` `deprecated` özelliği gerekli: implicit FTPS (`ftp.rs`) bu özelliğe bağlı.
   - `russh` `flate2` özelliği gerekli: zlib sıkıştırması (`ssh.rs`).
   - tokio özellikleri ve rustls `tls12` kullanımda.
2. **npm'de kullanılmayan paket yok.** `selenium-webdriver` yalnız `e2e-ui/` için; paket içine girmiyor. Fontlar değişken ve italiksiz, toplam ~155 KB. Kiril alt kümesi `ru` için gerekli; Vietnamca ve cyrillic-ext atılırsa ~29 KB kazanılır, kozmetik olduğu için yapılmadı.
3. **Çoklu sürümler** (aes 0.8/0.9, sha2 0.10/0.11, zbus 5/6 …) keyring, tauri eklentileri ve russh'tan geliyor. Yükseltme ayrı bir iş olarak bırakıldı.
4. **Cargo.lock'ta not edilenler (doğrulanmadı):** `rsa 0.10.0` (eski Marvin danışmanlığı; russh `rsa` özelliği), `ssh-key 0.7.0-rc.12` ve diğer rc kripto crate'leri, `rand 0.8.8`. Danışma durumları cargo-audit olmadan doğrulanamadı; CI'daki `cargo-deny` sonucu esas alınmalı.
5. **CI (uygulandı):**
   - Haftalık zamanlanmış koşu yalnız `audit` işini çalıştırıyor.
   - Rust işleri `frontend` işini beklemiyor.
   - `frontend` işine 15 dk zaman aşımı eklendi.
   - Bu değişiklikler CI'da henüz koşmadı; sürüm PR'ında doğrulanacak.
6. **CI (uygulanmadı):**
   - `release.yml` `preflight` işi `ci.yml` kapılarını yineliyor ve 4 platform derlemesini bekletiyor. Bilinçli güvenlik ağı olarak bırakıldı.
   - `ui-e2e.yml`'deki Docker imajı önbelleksiz kuruluyor.

Kripto, SSH, terminal ayrıştırma ve ağ bağımlılıklarının özel kodla değiştirilmesi önerilmedi.
