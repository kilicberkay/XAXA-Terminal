# XAXA Terminal güvenlik denetimi

İnceleme yerel çalışma kopyasında yapıldı. Protokol ve kasa testleri, geçici dizinlerde üretilen anahtarları ve sentetik kayıtları kullandı.

| Alan | İncelenen uygulama | Kanıt ve sınır |
| --- | --- | --- |
| Kasa kriptografisi | [vault.rs](../../src-tauri/src/vault.rs) · Argon2id, XChaCha20-Poly1305, rastgele salt ve nonce, doğrulanmış başlık | Rust testleri KDF sınırları, format, bit değişmesi, kesilme ve yanlış parola davranışını kapsıyor. Harici kriptografik sertifikasyon yapılmadı. |
| Veri bütünlüğü | Kasa yedeği, parola değişikliği, senkronize kasa, şifreli dışa/içe aktarma | Rust testlerinde bozuk birincil kasa, yedek koruma ve paralel güncellemeler var. Süreç sonlandırma ve fiziksel disk doluluğu simülasyonu açık. |
| Kasa kilidi | IPC kilit listesi, manuel kilit, hatırlanan anahtar | SEC-01 kapsamında son politika denetimi ve kasa açma aynı mutex altında. Sentetik anahtar testi kilit sonrası parola politikasını doğruluyor. Rust ve güvenlik uzmanları kaynak kontrolü yaptı. Gerçek anahtarlık ile eşzamanlılık testi açık. |
| Kimlik doğrulama | [ssh.rs](../../src-tauri/src/ssh.rs) · anahtar güveni, değişiklik, iptal ve agent | Süreç içi testler bilinmeyen/değişmiş anahtar, parola, anahtar, 2FA, ProxyJump ve agent kapsıyor. Sertifika ve agent forwarding uçtan uca doğrulaması açık. |
| Yetki sınırı | [Tauri yetkileri](../../src-tauri/capabilities/default.json), CSP, kilitli IPC listesi | Yetkiler ana pencereyle sınırlı. IPC ve dış URL davranışında Rust testleri var. |
| Yerel mahremiyet | [secrets.rs](../../src-tauri/src/secrets.rs), [vault.rs](../../src-tauri/src/vault.rs), [app.svelte.ts](../../src/lib/app.svelte.ts) | Derleme, test ve kaynak incelemesi kapsamı. İşletim sistemindeki anahtarlıkların tümü ve uzun oturum bellek kalıntıları ölçülmedi. |
| Paket ve güncelleme | [Tauri yapılandırması](../../src-tauri/tauri.conf.json) ve [sürüm iş akışı](../../.github/workflows/release.yml) | İmzalı güncelleme yapılandırması incelendi. İmzalı güncelleme veya yükleyici kurulumu çalıştırılmadı. İşletim sistemi paket imzasının kapsamı [proje güvenlik politikasında](../../SECURITY.md). |
| Bağımlılıklar | npm üretim ve geliştirme bağımlılıkları | İki npm audit çalışması 0 bildirim döndürdü. Yerel Rust danışma taraması için `cargo-audit` ve `cargo-deny` kurulu değildi. CI yapılandırmasında cargo-deny görevi mevcut. |

SEC-02 için ana kasa ve yedek okumalarındaki bellek sınırı açık. SFTP sürdürmede metadata yalnız adayları seçiyor. Tam hedef içerik ve EOF karşılaştırmasından geçiyor, saklanan parça doğrulanan önekten sürüyor. Aktarım sırasında başka bir süreç aynı açık dosyanın içeriğini değiştirirse anlık görüntü garantisi yok. Doğrudan yazan SFTP metin editörüne ilişkin kalan bulgu [hata raporunda](BUG_HUNT_REPORT.md).

Harici editörün otomatik akışında geçici dosya oluşturma izni yoksa aktarım hata verir. Dosya yazılabilirken klasör yazılamayan sunucular da bu duruma girer. Bağımsız inceleme, boyut aşımının hedefi değiştirmeden döndüğünü doğruladı. Eski SFTP yeniden adlandırma yolunda hem taşıma hem geri alma başarısız olursa orijinal içerik yedek adında kalabilir.

Oturum kaydı için ikinci yazma oturumu, dosya kesilmeden önce engelleniyor. Unix dosya kilidi, aynı dosyanın sabit bağlantı üzerinden ikinci kez açılmasını da engelledi. Dosya kilitlemeyi desteklemeyen dosya sistemleri kayıt açılışını reddedebilir. Windows paylaşım kipi kaynak ve metaveri derlemesiyle incelendi. Uzaktan tünel durdurmada uygulama yerel relay'i kesiyor. Sunucudan onay gelmezse yeniden deneme için port rezervasyonunu koruyor.
