# Ajan 08 — Başlangıç, bundle ve ikili optimizasyonu

Taban: v0.9.0 (d0270e3), dal perf/audit-0.9.1. Makine yükü yüksekti (load avg 8–45, başka ajanların derlemeleri);
tüm süre ölçümleri `flock bench.lock` altında, ikililer ABAB dönüşümlü koşuldu.

Betikler (`benchmarks/startup/`):
- `startup.py`: Xvfb altında, geçici HOME/XDG ve **özel D-Bus oturumuyla** başlangıç ölçümü (window ve driver modu,
  soğuk/sıcak, ABAB). Özel D-Bus şart: single-instance eklentisi oturum veriyolunda ad alıyor; gerçek oturumda açık bir
  XAXA varsa ölçülen süreç ona devredip çıkıyor. Betik sonunda etkinleşen portal/a11y/ksecretd süreçlerini kapatıyor.
- `build-profile.sh`: Cargo.toml'a dokunmadan `--config` ile release profili alternatifi derler (custom-protocol açık,
  `tauri build` ile aynı gömülü dist), süre/boyut kaydeder.
- `bundle-attrib.mjs`: sourcemap üzerinden her JS parçasındaki baytları kaynak paketlere atfeder.

Ham sonuçlar: `benchmarks/results/08/` (`bundle-attrib.json`, `build-*.time`, `startup-*.json`, `flood-*.jsonl`).
Yama: `benchmarks/findings/patches/08-1.diff` (dillerin tembel yüklenmesi + testler).

## Ölçüm özeti

### Başlangıç (driver modu, 4 ikili ABAB, 10 tekrar soğuk + 10 sıcak; medyan, ms)
`t=0`: WebDriver `POST /session` (uygulama süreci başlatılır). `pencere`: X penceresi eşlendi (xdotool, 2 ms yoklama).
`DCL`/`hazır`: sayfanın timeOrigin'inden itibaren (WebKit ms'ye yuvarlıyor). `hazır` = `#lock-new-pw` çizildi, yani
`vault_status` IPC yanıtı + ilk çizim. `boş pencere` = FCP − pencere eşlenmesi.

| ikili | durum | pencere | DCL | FCP (t0'dan) | hazır (t0'dan) | boş pencere |
|---|---|---|---|---|---|---|
| base (mevcut profil) | soğuk | 130.8 | 69 | 303.9 | 320.1 (sd 8.2) | 172.2 |
| base | sıcak | 96.3 | 68 | 267.4 | 283.7 (sd 7.4) | 171.3 |
| o3 | soğuk / sıcak | 131.8 / 96.2 | 68.5 / 68 | 304.0 / 267.3 | 321.0 / 283.7 | 171 |
| thin LTO | soğuk / sıcak | 132.1 / 97.4 | 69 / 68 | 303.6 / 268.1 | 321.1 / 284.7 | 172 |
| **lazyloc (yama 08-1)** | soğuk | 130.1 | **41** | **279.8** | **297.0** (sd 1.4) | **148.9** |
| **lazyloc** | sıcak | 95.9 | **41** | **245.7** | **259.1** (sd 2.1) | **149.0** |

Ham: `results/08/startup-driver.json`. "Soğuk" = yeni HOME/XDG (WebKit önbelleği yok) + ikilinin sayfa önbelleğinden
`posix_fadvise(DONTNEED)` ile atılması; paylaşılan WebKit/GTK kütüphaneleri root olmadan atılamadığı için tam soğuk
disk açılışı **ölçülmedi**. Driver ek yükü (WebKitWebDriver) t0'a dahil; aynı yük tüm ikililerde ortak.

### Release profili alternatifleri (Cargo.toml'a dokunmadan `--config`)
| profil | ikili boyutu | derleme (gerçek / kullanıcı CPU) | başlangıç | terminal taşkını `seq 1 2000000` (render_ms, n=3) |
|---|---|---|---|---|
| mevcut (`s`, fat LTO, cgu=1, kripto 3) | 13 894 968 B | 502 s / 348 s (yoğun yük, tüm bağımlılıklar) | taban | 3932, 4233, 3989 (medyan 3989) |
| `opt-level=3` | 18 674 224 B (**+34 %**) | 154 s / 341 s | fark yok (±1 ms) | 4688, 4555, 4955 (medyan 4688) |
| `lto="thin"` | 16 767 576 B (**+21 %**) | temiz ölçülmedi (ilk deneme /tmp dolunca yarıda kaldı, kalanı 55 s; toplam kullanıcı CPU ≈ 350 s) | fark yok | 4286, 4374, 4005 (medyan 4286) |

Taşkın ölçümü Ajan 07'nin `benchmarks/terminal/flood.mjs` betiğiyle (sıra her turda base→o3→thin, sabit; n=3 olduğu
için sıra etkisi dışlanamaz). Ham: `results/08/flood-profiles.jsonl`. Derleme duvar süreleri makine yükü nedeniyle
karşılaştırılamaz; kullanıcı CPU süreleri birbirine yakın (~340–350 s). SFTP aktarımında etki **ölçülmedi**
(Ajan 04'ün harness'i ayrı test ikilisi istiyor; kripto crate'leri zaten opt-level 3'te olduğundan beklenen fark küçük).

### Bundle (vite build, `results/08/bundle-attrib.json`)
| parça | bayt | içerik |
|---|---|---|
| `file-manager-*.js` | 944 811 | **~725 KB eşlemesiz = 10 dilin JSON sözlükleri**, Svelte çalışma zamanı (53 KB), `app.svelte.ts`, i18n, @tauri-apps/api, gerçek dosya yöneticisi (~60 KB). Ad yanıltıcı: rolldown ortak bağımlılıkları bu manuel parçaya topluyor. |
| `xterm-*.js` | 504 870 | xterm 331 KB, webgl 112 KB, search 32 KB, unicode11 25 KB |
| `index-*.js` | 197 385 | uygulama bileşenleri |
| `settings-*.js` | 57 208 | ayarlar/güvenlik |
| CSS | 88 110 | Tailwind + xterm.css |
| woff2 (11 dosya) | 146 868 | Geist + Geist Mono: latin, latin-ext, cyrillic, cyrillic-ext, vietnamese, (mono) symbols2 |

Dört JS parçasının dördü de `index.html`'de `modulepreload` / statik içe aktarma: `manualChunks` yalnız dosyaları
bölüyor, hiçbiri tembel değil → açılışta 1 704 274 B JS ayrıştırılıyor. Yama 08-1 sonrası: 1 090 495 B + etkin dilin
parçaları (~65–100 KB), yani **−%32…−%36**.

Yazı tipleri: `@fontsource-variable` `unicode-range` ile alt küme başına ayrı `@font-face` tanımlıyor; WebKit yalnız
kullanılan aralığın dosyasını yükler, yani kullanılmayan alt kümelerin açılışa maliyeti yok, yalnız ikiliye ~147 KB
(brotli ile gömülü) ekliyor. Kiril alt kümeleri `ru` için gerekli. Geist'te Arapça ve CJK glifi yok: `ar` ve `zh-CN`
sistem yedek yazı tipiyle çiziliyor (bu bir işlev konusu, performans değil). Vietnamca alt kümeler (15.7 KB) UI dili
olmasa da uzak dosya adları/terminal içeriği için yararlı; kaldırılması önerilmez.

## Bulgular (önem sırasıyla)

### 1. Tüm diller ilk yüklemede geliyor: başlangıçta ~25 ms ve 614 KB JS boşa — ÖNERİLİR (yama 08-1)
- **Yer**: `src/lib/i18n.svelte.ts:10` `import.meta.glob("../locales/*/*.json", { eager: true })`.
- **Kök neden**: eager glob 10 dilin 35'er bölüm dosyasını (≈751 KB ham JSON, ≈700 KB JS nesne değişmezi) ana
  grafiğe koyuyor; yalnız bir dil (+ İngilizce yedek) kullanılıyor.
- **Öneri**: yalnız `en` eager; diğer diller `import.meta.glob(..., { import: "default" })` ile tembel; `loadLocale()`
  `main.ts`'te mount'tan önce etkin dili bekler (İngilizce yanıp sönmez), dil değişince `$effect` yükler. `dicts`
  `$state.raw` ile yeniden atanır, yüklenince `t()` çağıranları yeniden çizilir. Hata olursa İngilizce yedekte kalınır,
  sonraki çağrı yeniden dener.
- **Ölçülen kazanç** (gerçek uygulama, gömülü dist, 10+10 tekrar): DCL 69 → 41 ms (−28 ms, −%40); arayüz hazır
  320 → 297 ms soğuk, 284 → 259 ms sıcak (**−23…−25 ms, ≈ −%8**); boş pencere süresi 172 → 149 ms. Ajan 06'nın
  jsc ölçümü (yalnız değerlendirme ≈5 ms) gerçek WebKit'teki kazancı küçümsüyor.
- **Maliyet**: ikili +177 KB (14 072 632 B; 315 küçük dosya brotli'de daha az sıkışıyor). Dil başına tek parça için
  `manualChunks` denendi: rolldown her dinamik içe aktarma için 50 baytlık cephe dosyası üretti, kazanç yok, yamaya
  alınmadı.
- **Risk**: orta-düşük. `t()` zaman uyumlu kalır; ilk çizim etkin dili bekler. Dil değiştirirken parça gelene kadar
  (yerel `tauri://`, birkaç ms) metinler İngilizce görünebilir. Testler: `vi.resetModules()` sonrası taze i18n örneği
  Türkçe sözlüğü bilmez → `test-utils.ts`'e `freshModules()` eklendi (5 test dosyası), `test-setup.ts` tr'yi önceden yükler,
  tembel yükleme için 1 yeni test. Kanıt: yamalı kopyada `vitest run` 51/51 dosya, 1290/1290 test geçti (taban 1289);
  `svelte-check` 0 hata.

### 2. Pencere içerikten ~170 ms önce görünüyor (boş pencere) — UX, düşük-orta öncelik, yama yok
- **Yer**: `src-tauri/src/lib.rs:335` `setup()` içinde `show_main_window` (conf'ta `visible: false`).
- **Kanıt**: pencere eşlenmesi ile FCP arası medyan 171 ms (soğuk/sıcak aynı, tüm profillerde). Koyu temada varsayılan
  arka plan beyaz olduğundan bu bir "beyaz flaş" olarak görünür (görsel olarak doğrulanmadı, Xvfb'de ekran alınmadı).
- **Öneri**: (a) en az kod: `tauri.conf.json` pencere `backgroundColor`'ını uygulamanın sayfa rengine ayarlamak; ya da
  (b) pencereyi frontend ilk çizimden sonra göstermesi (`getCurrentWindow().show()`, `core:window:allow-show` yetkisi)
  ve Rust tarafında bir yedek zamanlayıcı (frontend hata verirse pencere görünmez kalmasın diye). Süreyi kısaltmaz, algıyı
  düzeltir. Risk: (b)'de yedek zamanlayıcı unutulursa görünmeyen pencere.

### 3. Release profili: mevcut ayar doğru — DEĞİŞTİRİLMESİN
- `opt-level=3`: ikili +%34, başlangıçta fark yok, terminal taşkınında hızlanma yok (n=3'te tersine 17 % yavaş, sıra
  etkisi dışlanamaz). `lto="thin"`: +%21 boyut, ölçülebilir fayda yok. Sıcak yollardaki kripto zaten opt-level 3.
- Yan not: `.eh_frame` 1.0 MB (`panic=abort`'a rağmen); kaldırmak geri izlemeyi bozar, önerilmez.

### 4. Arka uç başlangıç yolu zaten ucuz — değişiklik gerekmiyor
- `setup()` (`lib.rs:321–338`): `vault::init` yalnız dizin işaretçisini okuyor (kasa çözümü yok), `sftp::init` küçük
  JSON, `external_edit::cleanup` senkron dizin silme (normalde boş), `clean_drag_cache` async. Anahtarlık
  (`keyring`, Secret Service) açılışta yalnız "hatırla" açıksa `vault_unlock_remembered` içinde, `spawn_blocking`'de.
  `tray_host_available` (D-Bus `call_sync`, 250 ms zaman aşımı) yalnız `closeToTray` açıksa ve ana iş parçacığında
  (`set_close_to_tray` senkron komut) çalışır: SNI izleyicisi asılı kalırsa en kötü 250 ms donma; düşük öncelik.
- Pencere eşlenmesi t0'dan ~96 ms (sıcak); bunun büyük kısmı GTK/WebKit başlatması, uygulama kodu değil.
- Not: özel D-Bus oturumunda açılış portal, a11y ve ksecretd servislerini etkinleştiriyor; ksecretd'yi uygulamanın
  değil portalın istediği düşünülüyor (doğrulanmadı). Gerçek oturumda bunlar zaten çalışır.

### 5. xterm ve ayarlar parçalarının tembelleştirilmesi — düşük öncelik
- xterm parçası (505 KB) kilit/ana ekranda gerekmiyor ama Ajan 06'nın jsc ölçümüne göre ayrıştırması ≈5 ms;
  `TerminalPane.svelte:35–40` statik içe aktarmayı async'e çevirmek terminal oluşturma akışını değiştirir. Kazanç/risk
  oranı düşük; ancak dil yaması uygulandıktan sonra yeniden ölçülmeye değer (DCL 41 ms'nin bir kısmı).

## Kapsam dışı / ölçülmeyenler
- Tam soğuk disk açılışı (sayfa önbelleği boşaltma root ister).
- Profil alternatiflerinin SFTP aktarım hızına etkisi.
- `npm run build` worktree `dist/`'ine yazılmadı (baseline derlemesi onu gömüyordu); yapılar scratch dizinine üretildi.
- İkililer: `~/.cache/xaxa-perf-targets/bin-08/` (depo dışında).

