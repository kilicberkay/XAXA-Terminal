// Gerçek uygulama uçtan uca testleri: derlenmiş ikili tauri-driver ile başlatılır, gerçek arayüz sürülür.
// Adımlar sıralıdır ve aynı yalıtılmış kasayı paylaşır.
// Çalıştırma: npm run tauri build -- --debug --no-bundle && node --test e2e-ui/
// (tauri-driver ~/.cargo/bin'de, WebKitWebDriver PATH'te ya da XAXA_E2E_NATIVE_DRIVER ile)
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import * as h from "./helpers.mjs";

const { By, Key, button, click, field, label, text, type, visible, waitFor } = h;

const PASSWORD = "E2e-Dogru-Parola-2026!";
const tabs = By.css("header [data-tab]");
let d = null;

/** Hata olursa ekran görüntüsü alan test adımı */
const step = (name, fn, opts = {}) => test(name, opts, (context) => h.shotOnFail(() => d, name, () => fn(context)));

async function restart() {
  await h.quit(d);
  d = null;
  d = await h.launch();
  await visible(d, text("Kasa kilitli"), { timeout: 30_000 });
  await h.unlock(d, PASSWORD);
}

async function closeAllTabs() {
  while ((await d.findElements(tabs)).length) {
    const n = (await d.findElements(tabs)).length;
    await click(d, By.css('[aria-label^="Sekmeyi kapat"]'));
    await waitFor(async () => (await d.findElements(tabs)).length < n, { message: "sekme kapandı" });
  }
}

/**
 * Kenar çubuğundaki oturumun "Diğer işlemler" menüsünden bir işlem seçer. Satıra tıklamak onu odaklar ve
 * işlem düğmelerini gösterir. Sağ tık (Actions contextClick) kullanılmaz: WebKitWebDriver'da ardından gelen
 * klavye girdisinde Shift ve Enter kayboluyor.
 */
async function profileMenu(name, item) {
  await click(d, By.xpath(`//nav[@aria-label="Oturum listesi"]//button[.//span[normalize-space()="${name}"]]`));
  await click(d, label(`Diğer işlemler: ${name}`));
  await click(d, By.xpath(`//*[@role="menuitem"][normalize-space()="${item}"]`));
}

const profileRow = (name) => By.xpath(`//nav[@aria-label="Oturum listesi"]//span[normalize-space()="${name}"]`);

async function openSettings() {
  await click(d, label("Ayarlar"));
  await visible(d, By.css('dialog[aria-label="Ayarlar"]'));
}

async function closeDialog(title) {
  await click(d, By.css(`dialog[aria-label="${title}"] [aria-label="Kapat"]`));
  await waitFor(async () => !(await d.findElement(By.css(`dialog[aria-label="${title}"]`)).isDisplayed()), {
    message: `${title} kapandı`,
  });
}

before(async () => {
  await h.startDriver();
});

after(async () => {
  if (d) await h.quit(d);
  h.stopDriver();
  // shortcut: WebKit ağ süreci çıkışta depolamayı birkaç saniye içinde yazar; süreç izlenmiyor, sabit bekleme
  await h.sleep(3000);
  rmSync(h.home, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
});

describe("XAXA Terminal (gerçek uygulama)", () => {
  step("ilk açılış: kasa oluşturulur, ana pencere açılır", async () => {
    d = await h.launch();
    // Testler Türkçe metin arar; sistem dili (CI'da C.UTF-8) yerine arayüz dili sabitlenir, yeniden başlatmalarda korunur
    await d.executeScript(
      "localStorage.setItem('xaxa.settings', JSON.stringify({ ...JSON.parse(localStorage.getItem('xaxa.settings') || '{}'), language: 'tr' })); location.reload();",
    );
    await visible(d, text("Ana parola oluşturun"), { timeout: 30_000 });
    await type(d, field("Ana parola"), PASSWORD);
    await type(d, field("Parolayı tekrarla"), PASSWORD);
    // Güncelleme denetimi kapalı: test ağa çıkmaz
    const updates = await visible(d, By.css('dialog[aria-labelledby="lock-title"] input[type="checkbox"]'));
    if (await updates.isSelected()) await updates.click();
    assert.equal(await updates.isSelected(), false);
    await click(d, button("Kasayı oluştur"));
    await h.waitMain(d);
    await visible(d, text("SSH, SFTP ve yerel terminal"));
  });

  step("kilit: Ctrl+Shift+L, yanlış parola hata verir, doğru parola açar", async () => {
    await h.ctrlShift(d, "l");
    await visible(d, text("Kasa kilitli"));
    await type(d, By.id("lock-pw"), "yanlis-parola");
    await click(d, button("Kilidi aç"));
    const err = await visible(d, By.id("lock-pw-err"));
    assert.match(await err.getText(), /yanlış/i);
    await h.unlock(d, PASSWORD);
  });

  step("yerel terminal: komut çıktısı ve Ctrl+Shift+F araması", async () => {
    await click(d, label("Yeni yerel terminal"));
    await h.typeInTerminal(d, "echo xaxa-$((6*7))\n");
    // Yazılan komut "xaxa-42" içermez: eşleşme yalnızca kabuğun gerçek çıktısından gelebilir
    const found = await h.searchTerminal(d, "xaxa-42");
    assert.ok(found);
    // DOM çizicisinde (WebGL yoksa) metin satırlarda da görünür
    const rows = await h.terminalRowsText(d);
    if (rows) assert.match(rows, /xaxa-42/);
  });

  step("oturum profili: oluştur, düzenle, sil", async () => {
    await click(d, label("Yeni oturum"));
    await visible(d, By.css('dialog[aria-label="Yeni SSH oturumu"]'));
    await type(d, field("Ad"), "e2e-profil");
    await type(d, field("Sunucu"), "ornek.invalid");
    await type(d, field("Kullanıcı adı"), "deneme");
    await click(d, button("Kaydet"));
    await visible(d, profileRow("e2e-profil"));

    await profileMenu("e2e-profil", "Düzenle");
    await visible(d, By.css('dialog[aria-label="Oturumu düzenle"]'));
    await type(d, field("Ad"), "e2e-profil-2");
    await type(d, field("Port"), "2200");
    await click(d, button("Kaydet"));
    await visible(d, profileRow("e2e-profil-2"));
    await visible(d, text("deneme@ornek.invalid:2200"));

    await profileMenu("e2e-profil-2", "Sil");
    await click(d, By.xpath('//dialog[@aria-label="Oturumu sil"]//button[normalize-space()="Sil"]'));
    await visible(d, text("Henüz kayıtlı oturum yok"));
  });

  step("ayarlar: tema, sistem tepsisi ve Oturumlar anahtarları yeniden başlatmada korunur", async () => {
    const dark = await h.isDark(d);
    await click(d, label(dark ? "Açık temaya geç" : "Koyu temaya geç"));
    // Dalga geçişi (View Transition) bitene kadar üstteki katman tıklamaları yutar
    await waitFor(
      () => d.executeScript("return !document.documentElement.classList.contains('theme-reveal')"),
      { message: "tema geçişi bitti" },
    );
    assert.equal(await h.isDark(d), !dark);

    await openSettings();
    const tray = await visible(d, field("Kapatınca sistem tepsisine gönder"));
    assert.equal(await tray.isSelected(), true);
    await tray.click();
    const reconnect = await visible(d, field("Kopunca yeniden bağlan"));
    assert.equal(await reconnect.isSelected(), true);
    await reconnect.click();
    assert.equal(await reconnect.isSelected(), false);
    assert.equal(await (await visible(d, field("Sekmeleri geri yükle"))).isSelected(), true);
    await closeDialog("Ayarlar");

    await restart();
    assert.equal(await h.isDark(d), !dark);
    await openSettings();
    assert.equal(await (await visible(d, field("Kapatınca sistem tepsisine gönder"))).isSelected(), false);
    assert.equal(await (await visible(d, field("Kopunca yeniden bağlan"))).isSelected(), false);
    assert.equal(await (await visible(d, field("Sekmeleri geri yükle"))).isSelected(), true);
    await closeDialog("Ayarlar");
  });

  step("dil: İngilizce ve Arapça (sağdan sola) anında uygulanır, Türkçeye dönülür", async () => {
    const pick = (code) => click(d, By.css(`#st-language option[value="${code}"]`));
    const html = (attr) => d.executeScript(`return document.documentElement.${attr}`);
    await openSettings();
    await pick("en");
    await waitFor(async () => (await html("lang")) === "en", { message: "html lang=en" });
    await visible(d, By.css('dialog[aria-label="Settings"]'));
    await visible(d, label("New local terminal"));
    await pick("ar");
    await waitFor(async () => (await html("dir")) === "rtl", { message: "html dir=rtl" });
    await pick("tr");
    await waitFor(async () => (await html("dir")) === "ltr" && (await html("lang")) === "tr", { message: "Türkçe, ltr" });
    await closeDialog("Ayarlar");
  });

  step("sekmeleri geri yükle: 2 yerel sekme yeniden başlatmada geri gelir", async () => {
    await closeAllTabs();
    await click(d, label("Yeni yerel terminal"));
    await click(d, label("Yeni yerel terminal"));
    await waitFor(async () => (await d.findElements(tabs)).length === 2, { message: "2 sekme" });
    await restart();
    await waitFor(async () => (await d.findElements(tabs)).length === 2, { message: "2 sekme geri yüklendi" });
    await visible(d, By.css(".xterm-screen"));
  });
});

// Gerçek OpenSSH sunucusu (CI): XAXA_E2E_SSH=host:port, XAXA_E2E_USER ve XAXA_E2E_PASSWORD (ya da XAXA_E2E_KEY)
const sshEnv = process.env.XAXA_E2E_SSH;
const sshUser = process.env.XAXA_E2E_USER;
const sshPassword = process.env.XAXA_E2E_PASSWORD;
const sshKey = process.env.XAXA_E2E_KEY;
const skipSsh = !(sshEnv && sshUser && (sshPassword || sshKey)) && "XAXA_E2E_SSH, XAXA_E2E_USER ve XAXA_E2E_PASSWORD (ya da XAXA_E2E_KEY) tanımlı değil";

describe("SSH (gerçek OpenSSH sunucusu)", { skip: skipSsh }, () => {
  const [sshHost, sshPort = "22"] = (sshEnv ?? "").split(/:(?=\d+$)/);
  const dir = `xaxa-e2e-${process.pid}`;

  step("bağlan: sunucu anahtarına güven, kabukta komut çalışır", async () => {
    await click(d, label("Yeni oturum"));
    await type(d, field("Ad"), "e2e-ssh");
    await type(d, field("Sunucu"), sshHost);
    await type(d, field("Port"), sshPort);
    await type(d, field("Kullanıcı adı"), sshUser);
    if (!sshPassword) {
      await click(d, button("Özel anahtar"));
      await type(d, field("Özel anahtar dosyası"), sshKey);
    }
    await click(d, button("Kaydet"));
    await profileMenu("e2e-ssh", "SSH terminali");

    // Parola ağ bağlantısından önce sorulur (ssh.rs Hop::creds), host anahtarı onayı sonra gelir
    if (sshPassword) {
      await type(d, field("Parola"), sshPassword);
      await click(d, button("Bağlan"));
    }
    await visible(d, By.css('dialog[aria-label="Bilinmeyen sunucu anahtarı"]'), { timeout: 30_000 });
    await click(d, button("Güven ve bağlan"));
    // printf: uzak kullanıcının kabuğu ne olursa olsun (sh, bash, fish) aynı çıktı; girdi "ssh-42" içermez.
    // Kabuk açılmadan yazılan girdi kaybolur (uzak sunucuda bağlantı yerel docker'dan yavaş): çıktı gelene kadar yeniden yazılır
    await waitFor(
      async () => {
        await h.typeInTerminal(d, "printf 'ssh-%s\\n' 42\n");
        return h.searchTerminal(d, "ssh-42", 3000).catch(() => null);
      },
      { timeout: 45_000, interval: 0, message: 'terminalde "ssh-42"' },
    );
  });

  step("SFTP paneli ev klasörünü listeler, klasör oluşturur", async () => {
    const pane = await visible(d, By.css('section[aria-label="Uzak dosyalar"]'), { timeout: 30_000 });
    const pathInput = await pane.findElement(By.css('[aria-label="Uzak yol"]'));
    await waitFor(async () => /^\/.+/.test(await pathInput.getAttribute("value")), { message: "uzak ev klasörü" });
    await pane.findElement(By.css('[aria-label="Yeni klasör"]')).click();
    const dialog = await visible(d, By.css('dialog[aria-label="Yeni klasör"]'));
    await dialog.findElement(By.css("input")).sendKeys(dir);
    await dialog.findElement(By.xpath('.//button[normalize-space()="Oluştur"]')).click();
    await visible(d, By.xpath(`//table[@aria-label="Uzak dosya listesi"]//span[normalize-space()="${dir}"]`));
    // Temizlik: klasör kabuktan silinir; diyalog kapanışı sonrası odak oturana kadar yeniden dene
    await waitFor(
      async () => {
        await h.typeInTerminal(d, `rmdir ${dir} 2>/dev/null; printf 'silindi-%s\\n' 42\n`);
        return h.searchTerminal(d, "silindi-42", 3000).catch(() => null);
      },
      { timeout: 30_000, interval: 0, message: 'terminalde "silindi-42"' },
    );
  });

  step("SFTP çift panelinde fareyle yükleme ve indirme", async (context) => {
    const local = mkdtempSync(join(tmpdir(), "xaxa-sftp-"));
    const downloadDir = join(local, "indirilen");
    const name = `${dir}-aktarim.txt`;
    const payload = "Çift panel aktarımı\n";
    const uploadDialog = 'dialog[aria-label="Yüklemeyi onayla"]';
    const downloadDialog = 'dialog[aria-label="İndirmeyi onayla"]';
    context.after(async () => {
      rmSync(local, { recursive: true, force: true });
      const openConfirm = `${uploadDialog}[open], ${downloadDialog}[open]`;
      if ((await d.findElements(By.css(openConfirm))).length) {
        await d.actions().sendKeys(Key.ESCAPE).perform();
        await waitFor(async () => !(await d.findElements(By.css(openConfirm))).length);
      }
      await h.typeInTerminal(d, `rm -f -- ${name}\n`);
    });
    mkdirSync(downloadDir);
    writeFileSync(join(local, name), payload);
    const fileCell = (side) => By.css(`table[aria-label="${side} dosya listesi"] td[title="${name}"]`);
    const drag = async (from, to) => {
      const source = await visible(d, fileCell(from));
      const target = await visible(d, label(`${to} dosyalar`));
      const center = (element) => d.executeScript(`
        const { left, top, width, height } = arguments[0].getBoundingClientRect();
        return { x: Math.round(left + width / 2), y: Math.round(top + height / 2) };
      `, element);
      await d.actions().move(await center(source)).press().move(await center(target)).release().perform();
    };
    const localPath = async (path) => {
      const pane = await visible(d, label("Yerel dosyalar"));
      await pane.findElement(label("Yolu düzenle")).click();
      const input = await type(d, label("Yerel yol"), path);
      await input.sendKeys(Key.ENTER);
    };

    await click(d, label("Yerel paneli göster"));
    await localPath(local);
    await drag("Yerel", "Uzak");
    const upload = await visible(d, By.css(uploadDialog));
    await upload.findElement(By.xpath('.//button[normalize-space()="1 öğeyi yükle"]')).click();
    await visible(d, fileCell("Uzak"));
    await localPath(downloadDir);
    await drag("Uzak", "Yerel");
    const download = await visible(d, By.css(downloadDialog));
    await download.findElement(By.xpath('.//button[normalize-space()="1 öğeyi indir"]')).click();
    await visible(d, fileCell("Yerel"));
    assert.equal(readFileSync(join(downloadDir, name), "utf8"), payload);
    await click(d, label("Yerel paneli göster"));
  });

  step("uzak düzenleme: farkı incele, onayla ve çakışmada taslağı koru", async (context) => {
    const dirLocal = mkdtempSync(join(tmpdir(), "xaxa-editor-e2e-"));
    const editor = join(dirLocal, "editor");
    const name = `${dir}-incele.conf`;
    const title = "Uzak dosya değişiklikleri";
    const modal = By.css(`dialog[aria-label="${title}"]`);
    context.after(async () => {
      rmSync(dirLocal, { recursive: true, force: true });
      if ((await d.findElements(By.css(`dialog[aria-label="${title}"][open]`))).length) await closeDialog(title);
      await h.typeInTerminal(d, `rm -f -- ${name}\n`);
    });
    writeFileSync(editor, '#!/bin/sh\nprintf "%s" "$1" > "$0.path"\nprintf "port=81\\n" > "$1"\n', { mode: 0o700 });
    await openSettings();
    await click(d, button("Dosyalar ve Aktarımlar"));
    await type(d, field("Harici editör"), editor);
    await closeDialog("Ayarlar");

    await h.typeInTerminal(d, `printf 'port=80\\n' > ${name} && printf 'taslak-%s\\n' hazir\n`);
    await h.searchTerminal(d, "taslak-hazir");
    const remote = await visible(d, label("Uzak dosyalar"));
    await remote.findElement(label("Yenile")).click();
    const cell = await visible(d, By.css(`table[aria-label="Uzak dosya listesi"] td[title="${name}"]`));
    await cell.click();
    await d.actions().keyDown(Key.SHIFT).sendKeys(Key.F10).keyUp(Key.SHIFT).perform();
    await click(d, By.xpath('//*[@role="menuitem"][normalize-space()="İnceleyerek düzenle"]'));
    await visible(d, text("Taslak bekliyor"));
    await click(d, button("Değişiklikleri incele"));
    const review = await visible(d, modal);
    assert.match(await review.findElement(label("Sunucudaki sürüm")).getText(), /port=80/);
    assert.match(await review.findElement(label("Yerel taslak")).getText(), /port=81/);
    await click(d, button("Sunucuya kaydet"));
    await waitFor(async () => !(await review.isDisplayed()));
    await h.typeInTerminal(d, `grep -qx 'port=81' ${name} && printf 'sunucuya-%s\\n' yazildi\n`);
    await h.searchTerminal(d, "sunucuya-yazildi");

    writeFileSync(readFileSync(`${editor}.path`, "utf8"), "port=82\n");
    await h.typeInTerminal(d, `printf 'port=83\\n' > ${name} && printf 'disaridan-%s\\n' degisti\n`);
    await h.searchTerminal(d, "disaridan-degisti");
    await click(d, button("Değişiklikleri incele"));
    await visible(d, text("Sunucudaki dosya değişti. Yerel taslak korundu."));
    assert.match(await review.findElement(label("Yerel taslak")).getText(), /port=82/);
    assert.equal(await review.findElement(By.xpath('.//button[normalize-space()="Sunucuya kaydet"]')).isEnabled(), false);
    await closeDialog(title);
    await click(d, label(`Taslağı sil ${name}`));
    await click(d, By.xpath('//dialog[@aria-label="Taslağı sil"]//button[normalize-space()="Taslağı sil"]'));
  });

  step("known_hosts: kayıt listelenir ve kaldırılır", async () => {
    await openSettings();
    await click(d, button("Güvenlik ve Kasa"));
    await click(d, button("Yönet…"));
    const dlg = await visible(d, By.css('dialog[aria-label="Güvenilen sunucu anahtarları"]'));
    const remove = await waitFor(async () => (await dlg.findElements(By.css('[aria-label$="anahtarını kaldır"]')))[0], {
      message: "known_hosts kaydı",
    });
    assert.match(await remove.getAttribute("aria-label"), new RegExp(sshHost.replace(/\./g, "\\.")));
    await remove.click();
    await click(d, By.xpath('//dialog[@aria-label="Anahtarı kaldır"]//button[normalize-space()="Kaldır"]'));
    await visible(d, text("Henüz güvenilen sunucu anahtarı yok"));
    await d.actions().sendKeys(Key.ESCAPE).perform();
  });
});
