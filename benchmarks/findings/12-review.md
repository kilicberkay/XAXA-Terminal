# Ajan 12 — Bağımsız gözden geçirme ve regresyon doğrulama

Kapsam: `git diff d0270e3..HEAD` (release/0.9.1, HEAD 9e63e08). Çalışma ağacı: `xaxa-terminal-rel`. Üretim kodu düzenlenmedi.
Yama önerileri: `benchmarks/findings/patches/12-1.diff`, `12-2.diff`, `12-3.diff` (`git apply --check` rel ağacında geçti).

## Kapılar

Hepsi `flock` kilidi altında, rel ağacında (HEAD 9e63e08), `CARGO_TARGET_DIR=~/.cache/xaxa-perf-targets/rel12`:

| Kapı | Sonuç |
| --- | --- |
| `npm run check` | geçti (0) |
| `npx vitest run` | geçti: 51 dosya, 1312 test |
| `npm run build` | geçti; dil parçaları ayrı (`tr-*.js` vb.), `index-*.js` içinde üst düzey await korunuyor |
| `cargo fmt --all -- --check` | geçti |
| `cargo clippy --all-targets --locked -- -D warnings` | geçti |
| `xvfb-run -a cargo test --all-targets --locked -- --include-ignored --test-threads=1` | geçti: 284 test (e2e dahil), 0 hata |

Yama derleme denetimi: HEAD'in kopyasına (`git archive`) 12-1/2/3 uygulandı → `cargo fmt --check` geçti, `cargo clippy --all-targets
--locked -D warnings` uyarısız, `cargo test --lib term:: local:: vault::` 70/70 geçti. Tam e2e yamalı haliyle koşulmadı.

## Bulgular (önem sırasıyla)

### 1. YÜKSEK — SSH okuyucusundaki akış beklemesi tüm SSH bağlantısını durdurur (bağlantı düzeyinde sıra tıkanması)

- Yer: `src-tauri/src/ssh.rs:1987` (`flow.wait().await`, `shell_reader` döngüsünün başında); `term.rs:80` (`Flow::wait`).
- Koddaki varsayım ("russh penceresi dolar, sunucu göndermeyi keser") russh 0.65.4'te doğru değil:
  - `russh-0.65.4/src/client/encrypted.rs:608-629`: CHANNEL_DATA gelince pencere **paket alınırken** ayarlanır
    (`adjust_window_size` + `client.adjust_window`). Uygulamanın okuyup okumaması pencereyi etkilemez.
  - Aynı yerde `chan.send(ChannelMsg::Data{..}).await`: kanal başına sınırlı mpsc (`channel_buffer_size`, varsayılan 100,
    `client/mod.rs:2802`; projede değiştirilmiyor). Kuyruk dolunca bu `await` bağlantının **tek** paket işleme döngüsünü
    bekletir (`process_packet` `run_inner` içinde sırayla beklenir, `client/mod.rs:2057`, `2108`).
- Başarısızlık senaryosu: Aynı SSH bağlantısında bir bölmede `cat büyük.log` / `yes` çalışırken (xterm sunucudan yavaş işler)
  aynı bağlantıdaki SFTP aktarımı, port yönlendirmeleri, ikinci kabuk bölmesi ve sunucu istatistikleri (`stats.rs` kanal
  açma zaman aşımı) yoğun bölmenin xterm hızına iner. Onay hiç gelmezse (ön yüz takılı) bağlantı ileti başına 2 sn
  (`FLOW_STALL`) hızında ilerler: tüneller ve SFTP fiilen durur; SFTP/stat zaman aşımlarına düşme olasılığı **şüpheli, ölçülmedi**.
  v0.9.0'da okuyucu hiç beklemediği için bu tıkanma yoktu: regresyon.
- Kanıt: kod okuması (yukarıdaki satırlar). Etki büyüklüğü ölçülmedi.
- Öneri (`12-1.diff`): SSH okuyucusundaki beklemeyi kaldır; kullanılmaz hale gelen `Flow::wait`, `notify` alanı ve async testi sil.
  Yerel PTY'deki `wait_blocking` kalır (geri basınç yalnız o sürece gider). SSH için gerçek geri basınç ancak kanal başına
  pencere denetimiyle (russh `Handler::adjust_window` / pencereyi tüketime göre ayarlama) yapılabilir; ayrı iş.
  Yamadan sonra `cargo clippy` gerekli (bkz. Kapılar: yama derleme denetimi).

### 2. ORTA — Yerel PTY: süreç bitince oturum kaydının sonu kaybolur, `term-exit` kalan çıktıdan önce gelir

- Yer: `src-tauri/src/local.rs:517` (`session_log::tee` birleştirici iş parçacığında, `flow.wait_blocking()` ile aynı yerde),
  `local.rs:544-545` (bekleyici 300 ms sonra `term::finished`), `term.rs:198-202` (`finished` → `session_log::stop_detached`),
  ön yüz `src/lib/app.svelte.ts:1336` (`term-exit`'te `stopSessionLog`).
- Kök neden: Okuyucu ile gönderici arasına 256 parçalık (en çok ~16 MiB) kuyruk girdi ve gönderici xterm 4 MiB geride
  kalınca bekliyor. `tee` artık okumada değil gönderimde yapılıyor. Süreç çıkınca bekleyici en çok 300 ms bekleyip
  `finished` çağırıyor; `stop_detached` kaydı kapatıyor, sonraki `tee` çağrıları sessizce düşüyor (`session_log.rs:57-65`).
- Senaryo: Kayıt açıkken `cat 50MB.log; exit` (veya `bash -c 'cat büyük'` profili). `cat` PTY'ye yazmayı bitirir, kabuk çıkar;
  kuyrukta henüz kaydedilmemiş megabaytlarca çıktı varken kayıt kapanır → kayıt dosyası eksik biter (veri kaybı, uyarısız).
  Ayrıca bölme "çıktı" durumuna geçer ve kalan çıktı bunun ardından ekrana akmaya devam eder (görsel; kayıp yok).
  v0.9.0'da `tee` okuma anında yapılıyordu.
- Kanıt: kod okuması; çalıştırılarak üretilmedi.
- Öneri (`12-2.diff`): `tee`'yi okuyucu iş parçacığına (okuma anına) geri taşı. Ekran sırası için ek olarak bekleyicinin
  `done_rx`'i daha uzun beklemesi düşünülebilir; ancak arka planda PTY'yi açık tutan süreçlerde sekme asılı kalmasın diye
  300 ms sınırı bilinçli, o yüzden önerilmedi.

### 3. DÜŞÜK — Kasa yazımı okuma sınırını denetlemiyor: 64 MiB'ı aşan kasa yazılır ama sonra açılamaz

- Yer: `src-tauri/src/vault.rs:658` (`write`), sınır `vault.rs:49` (`MAX_IMPORT_BYTES = 64 MiB`), okuma `read_vault_file`.
- Senaryo: Kasa yükü (profiller, anahtarlar, known_hosts ≤4 MiB, parçacıklar ≤500) 64 MiB'ı aşarsa yazım başarılı olur;
  sonraki `unlock`'ta ana dosya `FileTooLarge` → `err.vault.read`. `.bak`'a düşme yalnız biçim hatasında (`Err((e, true))`)
  denendiği için kullanıcı kilitli kalır. Gerçekte bu boyuta ulaşmak zor: olasılık düşük, etkisi yüksek.
- Öneri (`12-3.diff`): `seal` sonrası `bytes.len() > MAX_IMPORT_BYTES` ise `err.fs.tooBig` ile reddet (yazmadan önce).
  Alternatif: `unlock`'ta `FileTooLarge` için de `.bak` denemesi.

### 4. DÜŞÜK / bilgi — Akış denetimi tasarım notları (hata bulunmadı)

- `Flow::wait_blocking`: koşul aynı kilit altında denetleniyor, `close` da kilidi alıp `closed`'u yazıyor → uyanma kaybı yok.
- `Flow::wait`: `notified()` denetimden önce oluşturuluyor; tokio `notify_waiters` oluşturulmuş (henüz poll edilmemiş)
  `Notified`'ı da uyandırır → onay kaybı yok.
- Kilit sırası: `flows` ve `inner` iç içe alınmıyor; `term_ack` `flows`→`unacked`; ters sıra yok → kilitlenme yok.
- Terminal kapanışı: `remove`/`close_all` akışı kapatıyor, bekleyen okuyucu hemen bırakılıyor. Yerel: `flow()` `insert`'ten
  sonra ve bekleyici iş parçacığından önce çağrılıyor → kapanmış terminal için sahipsiz `Flow` kaydı oluşmuyor. SSH: aynı.
- Onay kayması: ön yüz yalnız `ACK_STEP` (128 KiB) katlarında onaylıyor; kalan <128 KiB sınırın (4 MiB) çok altında.
  Bileşen yeniden bağlanmıyor (dispose = `term_close`), bu yüzden kalıcı kayma kaynağı bulunmadı. Bir kayma olsaydı
  terminal donmaz, ileti başına 2 sn yavaşlardı (sayaç hiç sıfırlanmıyor) — bilinçli bir sınır olarak not edilmeli.
- Bayt birimi uyumlu: arka uç `chunk.len()`, ön yüz `Uint8Array.length`.
- Seri/telnet `flow()` çağırmıyor; onları için `term_ack` yok sayılıyor. Doğru.

### 5. Güvenlik incelemesi — sorun bulunmadı

- `term_ack` kilitli kasa izin listesinde (`lib.rs:218`): yalnız sayaç azaltır, veri döndürmez/yazmaz. Kilitliyken açık
  terminallerin çıktısı sürdüğü için gerekli (yoksa 2 sn'lik yavaşlama). Güvenli.
- `stored_secret` taşınması: FTP'nin eski kopyası ile SSH sürümü aynı denetimi yapıyor (host küçük harf, port, kullanıcı);
  hata eşlemesi eşdeğer (`spawn_blocking().ok().and_then(Result::ok).flatten()` ≡ `blocking().ok().flatten()`).
  Not (v0.9.0'dan beri, regresyon değil): denetim protokolü kapsamıyor; aynı host/port/kullanıcılı SSH profilinin parolası
  FTP bağlantısında düz metin gönderilebilir. Düşük öncelik.
- `hmac_sha1` değişimi: totp sürümü standart HMAC-SHA1 (64 baytlık blok, uzun anahtarda hash), yalnız ara tamponları sıfırlıyor.
  known_hosts eşlemesi için yeni test OpenSSH/python vektörüyle doğruluyor (`ssh.rs` testi `hashed_known_hosts_entry_matches_openssh_hmac_sha1`). Sorun yok.
- Kasa okuma sınırı: geçerli kasada veri kaybı riski yok (sınır 64 MiB, içe aktarmayla aynı). Yazma tarafı asimetrisi bulgu 3.
  `write` içinde `FileTooLarge` → yedeklemeden üzerine yazma: dosya zaten bu anahtarla açılamayacağı için kabul edilebilir;
  `update` yolu dış değişiklik denetiminde (`vault.rs:697`) büyük dosyayı ezmeyi reddediyor (test var).

### 6. Davranış değişiklikleri — sorun bulunmadı (notlarla)

- i18n tembel yükleme: `ready` hiç reddedilmez (hata yakalanır → İngilizce açılır, sonraki dil seçiminde yeniden dener).
  Dinamik içe aktarma hiç sonuçlanmazsa pencere boş kalır; yerel varlık için olasılık çok düşük (şüpheli değil, not).
  Üst düzey await: üretilen `dist/assets/index-*.js` içinde korunuyor (`await r;`), `npm run build` geçti. Hedefler:
  WebView2 (Chromium ≥89), WKWebView (Safari ≥15), WebKitGTK ≥2.34 destekler. Kod zaten Safari 15.4 gerektiren `Array.prototype.at`
  kullanıyordu; ek kısıt getirmiyor. macOS 10.15'te Safari <15 olan sistemler zaten desteklenmiyordu.
  Değişen 33 bileşen/modülde `t()` ile kullanılan tüm anahtarlar `en` sözlüğünde var (tFallback kaldırma güvenli).
- Tepsi: açılışta tepsi kurulamazsa ya da ana bilgisayar yoksa pencere gösteriliyor (XPL-01 doğru). Kapatmada her seferinde
  en çok 250 ms'lik eşzamanlı DBus çağrısı (ana iş parçacığı) — kabul edilebilir. v0.9.0'dan kalan not: kapatma-tepsiye
  ayarı açılışta tepsi ana bilgisayarı yokken `set_close_to_tray` Ok döner ama `CloseToTray` true olmaz; panel sonradan
  gelirse kapatma uygulamadan çıkar (veri kaybı yok, regresyon değil).
- ContextMenu odak geri yükleme: yalnız odak body'de ya da menü içindeyse açan öğeye dönüyor; açılan diyaloğun odağını çalmıyor.
- `app.editor.tabId`: sekme kapanınca diyalog kapanıyor; diğer açılış yolları `tabId` vermediği için etkilenmiyor.
- fs_local `cmd` modülü: `spawn_blocking` + `JoinError` → hata metni; doğrulama ve hata eşlemesi korunmuş.
- SFTP tampon/persist değişiklikleri: `persist_parts` yalnız kayıt silindiğinde değişiyor → koşullu çağrı doğru.
  Tampon boyu dosya büyürse yalnız daha küçük okumalar yapar, doğruluk etkilenmez.
- ProxyJump 256 KiB paket: russh alıcı sınırı 256 KiB + başlık payı (`cipher/mod.rs:370-380`), sorun yok.
- CI yml: YAML ayrıştırılıyor (python yaml). `check` artık `frontend`'e bağlı değil; `tauri::generate_context!` için kök
  `dist/index.html` kalıbı yazılıyor (`frontendDist: ../dist`, adım kökte çalışıyor → doğru yol). `frontend-dist` yapıtına
  başka iş akışı bağlı değil (release.yml kendi derliyor). Zamanlanmış koşuda yalnız `audit` çalışıyor. Not: `cargo clippy`
  CI'da `--locked` olmadan (önceden de böyleydi).

### 7. Codex commit'i (b40ecc7) — örneklem

İncelenen düzeltmeler: SSH-03 (`wait_channel_reply`, erken çıktı kuyruğu, hata yolunda `into_stream` düşürme), SEC-01
(`locked_in_session` kasa mutex'i altında; `Vault::new` yalnız `init`'te çağrılıyor → bayrak sıfırlanamıyor), PTY-01
(`_core.coreService.onUserInput`: kilitli @xterm/xterm 6.0.0 paketinde `coreService` alanı ve `onUserInput` olayı var,
`triggerDataEvent` içinde `onData`'dan hemen önce tetikleniyor → doğru; özel API, xterm yükseltmesinde kırılabilir, kod
bulamazsa kaynağa yazıyor), PTY-03 (seri yazıcı kapanış bayrağı), RUST-02 (oturum kaydı `try_lock`, kesme kilitten
sonra), FILE-02 (FTP `ftp_step` kapanış/zaman aşımı; `.xaxa-part-<id>` + `create_new` aktarım kimliğiyle eşsiz → eski parça
çakışması yok), NET-03 (ServerStats geri çekilme), FILE-03 (persist). Şüpheli bir düzeltme bulunmadı.

## Atlananlar

- Bulgu 1 ve 2 çalıştırılarak yeniden üretilmedi (kod ve russh kaynağıyla doğrulandı); etkileri ölçülmedi.
- Codex commit'inin forward.rs, sftp.rs (FILE-03 ayrıntısı) ve ön yüz bağlantı durum makinesi (SSH-01/05) satır satır incelenmedi.
- Gerçek masaüstünde tepsi ve WebView hedefleri denenmedi.
