# 06 — Svelte 5 / frontend performans incelemesi

Taban: v0.9.0 (d0270e3). Kapsam: `src/` altındaki bileşenler, `lib/*.svelte.ts` store'ları, yardımcılar, stiller, `vite.config.ts`.
Ölçümler `flock bench.lock` altında alındı; makine başka ajanlarla paylaşımlıydı.

## Baseline (worktree, v0.9.0)

| Komut | Sonuç | Duvar süresi (3 koşu) |
|---|---|---|
| `npm run build` | başarılı, 541 modül | 3,94 / 3,52 / 3,55 sn (vite'ın kendi değeri 0,89–3,27 sn) |
| `npm run check` (svelte-check) | 265 dosya, **0 hata, 0 uyarı** | 3,17 / 3,08 / 3,11 sn |
| `npm test` (vitest) | 51 dosya, **1289/1289 geçti** | 10,92 / 11,03 / 11,04 sn (ilk soğuk koşu: vitest Duration 14,47 sn) |

Ham veri: `benchmarks/results/06/timings.jsonl`, `build.log`, `check.log`, `test.log`. Betik: `benchmarks/frontend/baseline.sh`.

### Bundle boyutları (vite build, v0.9.0)

| Parça | Ham | gzip |
|---|---|---|
| `file-manager-*.js` | **944,76 kB** | 273,19 kB |
| `xterm-*.js` | 504,82 kB | 131,29 kB |
| `index-*.js` | 197,34 kB | 58,63 kB |
| `settings-*.js` | 57,16 kB | 16,12 kB |
| `index-*.css` | 88,11 kB | 16,20 kB |
| Geist + Geist Mono woff2 (11 alt küme) | 147 kB toplam | — (`unicode-range` ile yalnız gereken alt küme yüklenir) |

`index.html` dört JS parçasının hepsini açılışta yükler (`modulepreload`). Projede **hiç dinamik `import()` yok**; yani açılışta
yüklenen JS = **1 704 kB** ham. Tauri yerel varlıkları sıkıştırmasız sunar: gzip sütunu burada önemsizdir, ayrıştırma maliyeti önemlidir.

## Bulgular (önem sırasıyla)

### 1. Orta — 10 dilin sözlüğü açılışta yükleniyor (açılış JS'inin ~%41'i)
- **Yer:** `src/lib/i18n.svelte.ts:10` — `import.meta.glob("../locales/*/*.json", { eager: true })`.
- **Sorun:** Her dilin 35 bölüm dosyası (toplam küçültülmüş 698 kB JSON) pakete gömülüyor ve açılışta ayrıştırılıp nesneye
  dönüştürülüyor; yalnız etkin dil + İngilizce (yedek) gerekli. Rolldown bunları `file-manager` parçasına koymuş: parçanın 944 kB
  olmasının nedeni dosya yöneticisi değil, sözlükler.
- **Kanıt (JavaScriptCore = Linux'taki Tauri motoru, `/usr/lib/webkit2gtk-4.1/jsc`):**
  - Sözlük verisi ayrıştırma+çalıştırma, 15 koşu ABAB (`benchmarks/results/06/locale-jsc.json`):
    10 dil süreç süresi medyan **23,6 ms** (min 21,3, maks 26,8, sd 1,5) — en+tr **13,2 ms** (min 11,5, maks 17,8, sd 1,9);
    dosya içi değerlendirme 6,79 ms → 1,57 ms.
  - Parça ön-ayrıştırma (`checkModuleSyntax`, 9 tekrar medyan): `file-manager` 870 kB **6,76 ms** → yamadan sonra 302 kB **4,63 ms**
    (+ `tr` parçası 0,28 ms). `benchmarks/results/06/chunk-parse-jsc.json`, `patched/chunk-parse-jsc.json`.
- **Öneri / yama `patches/06-1.diff`:** İngilizce gömülü kalır; diğer diller `src/locales/<dil>/index.ts` (dilin bölümlerini
  birleştiren tek satır) üzerinden tembel yüklenir, dil başına **tek istek**. `loadLocale()` + `ready` sözü; `main.ts` ilk çizimden
  önce `await ready` yapar (İngilizceden dile sıçrama/flash yok). Dil değişince `$effect` ilgili sözlüğü yükler; yüklenene kadar
  önceki dil/İngilizce görünür. Yükleme hatası İngilizcede kalır ve sonraki seçimde yeniden dener.
  - Testler: `test-setup.ts` ve `resetModules` kullanan yardımcılar (`test-utils.loadApp`, transfers/externalEdits/updates/i18n)
    `ready`'yi bekler. Yeni testler: tembel yükleme + İngilizce yedek; her dil klasörünün `index.ts` yükleyicisi olduğu
    (`AVAILABLE` = sözlük klasörleri).
  - Doğrulandı (yamalı kopyada): `svelte-check` 0 hata/0 uyarı, `vitest` **1291/1291**, `vite build` başarılı.
- **Ölçülen kazanç:** açılış JS'i 1 704 kB → **1 061 kB** (İngilizce kullanıcı), Türkçe için +62 kB parça; JSC'de açılışta
  ~**7–10 ms** daha az ayrıştırma+çalıştırma ve 9 dilin sözlük nesneleri bellekte tutulmaz (bellek farkı ölçülmedi).
  Gerçek uygulama açılış süresine etkisi **ölçülmedi** (release ikili/WebDriver ölçümü Ajan 07'nin alanı).
- **Risk:** düşük–orta. `main.ts` üst düzey `await` kullanır (hedef es2022, WebKitGTK destekler). Yeni dil ekleyen kişi
  `index.ts`'i kopyalamalı; unutursa yeni test yakalar. CONTRIBUTING.md'deki dil notu bu adımı içerecek şekilde güncellenmeli
  (yamada yok).

### 2. Düşük — `manualChunks` beklenen işi yapmıyor
- **Yer:** `vite.config.ts:20-29`.
- **Sorun:** `text-editor`, `file-manager`, `settings` parçaları statik içe aktarıldıkları için hepsi açılışta `modulepreload`
  ediliyor; bölme hiçbir şeyi ertelemiyor. `text-editor` parçası hiç oluşmuyor (birleşmiş), Svelte çalışma zamanı da
  `file-manager` parçasına düşmüş. Zararsız ama yanıltıcı.
- **Öneri:** Ya kaldır ya da gerçekten tembel yükle. Tembel yükleme adayları (`SettingsDialog` 57 kB, `TextEditor`+`highlight`
  ~23 kB kaynak, `SshConfigImport`, `ProfileDialog`): JSC ön-ayrıştırması `settings` için 0,90 ms; toplam kazanç ~1–2 ms tahmini,
  `{#if open}` + `{#await import()}` ile odak/animasyon davranışı değişir. **Değmez; yama yok.**

### 3. Bilgi — FilePane `$state` → `$state.raw` kazanç getirmiyor (öneri geri çekildi)
- `FilePane.svelte:76 entries`, `FileManager.svelte:116-117` yalnız bütün olarak atanıyor; derin vekil gereksiz görünüyordu.
- Mikro ölçüm (`benchmarks/frontend/view.*`, vitest+svelte derleyicisi, 7 tekrar ABAB, `results/06/filepane-view.json`):
  50 000 girdi yükle+süz+sırala `$state` 119,0 ms vs `$state.raw` 117,3 ms; yeniden sıralama 115,3 vs 118,2 ms; 1k/10k'da da fark
  gürültü içinde. Maliyetin tamamı `Intl.Collator` sıralaması. **Değişiklik önerilmiyor.**
- Büyük klasör yolu zaten iyi: >200 satırda sanal liste (`VIRTUAL_THRESHOLD`, `OVERSCAN`), süzme 100 ms gecikmeli. Ek
  virtualization gerekmiyor; aktarım listesi ve komut paleti veri boyutu küçük (paleti kapalıyken `allItems` hiç hesaplanmıyor).

### 4. Bilgi — zamanlayıcı/dinleyici/effect denetimi: sızıntı bulunmadı
Tüm `setInterval`/`setTimeout`/`addEventListener`/`ResizeObserver`/Tauri `listen` kullanımları tarandı:
- `App.svelte:68` boşta kilit 10 sn aralığı — temizleniyor, ucuz.
- `TerminalPane.svelte:358` 500 ms geri sayım yalnız `tab.reconnect` sürerken; temizleniyor.
- `ServerStats.svelte:38` 5 sn yoklama yalnız etkin sekme + görünür pencere + bağlı iken; uçuştaki istek beklenir.
- `updates.svelte.ts:109-110` günlük denetim (modül ömrü boyunca, bilerek).
- Gizli sekmeler: WebGL bağlamı yalnız etkin sekmenin görünür bölmelerinde (`webglEligible`); gizli dosya yöneticisi yoklamıyor.
- Terminal sıcak yolu: çıktı ikili `Channel<ArrayBuffer>` ile doğrudan `term.write`; satır başına reaktif yazım yok
  (`scrolledUp` aynı değerde no-op).
- Oturum kaydı effect'i (`app.svelte.ts:1591`) yalnız düzen/sıra/profil alanlarını okur; başlık/cwd değişimleri tetiklemez; 500 ms
  debounce.
- `svelte-check` 0 uyarı; dışa aktarılan ama kullanılmayan sembol bulunmadı (betikle tarandı).

### 5. Bilgi — test süresi
`vitest` her dosya için ayrı işçi (51 × ~327 ms); vitest kendisi `isolate: false` ile ≥2 sn kazanç öneriyor. Testler `resetModules`
ve modül durumu kullandığı için riskli; önerilmiyor.

## Yamalar
- `benchmarks/findings/patches/06-1.diff` — tembel dil yükleme (worktree köküne `git apply --check` geçti).

## Tekrar kullanılabilir betikler
- `benchmarks/frontend/baseline.sh` — build/check/test süreleri (`LC_ALL=C`).
- `benchmarks/frontend/locale-jsc.py` — sözlük ayrıştırma maliyeti JSC'de, ABAB.
- `benchmarks/frontend/chunk-parse-jsc.js` — `jsc chunk-parse-jsc.js -- dist/assets/*.js`.
- `benchmarks/frontend/view.svelte.ts`, `view.bench.test.ts`, `vitest.config.ts` — FilePane türetim mikro ölçümü.

## Not
Yamalı kopyanın build/test süreleri (`results/06/patched/timings.jsonl`: build ~1,0 sn, test ~6,6 sn) tmpfs üzerindeki ayrı bir
kopyada ölçüldü; disk ve önbellek farkı yüzünden baseline ile **karşılaştırılamaz**, kazanç olarak sunulmamalı.
"No space" kaynaklı bozulmuş ölçüm yok (loglarda tarandı).
