# XAXA Terminal

Gizlilik odaklı, tamamen yerelde çalışan bir SSH, SFTP ve yerel terminal istemcisi. MobaXterm'e açık kaynaklı, hafif ve çapraz platform bir alternatif olarak tasarlandı. Tauri 2 (Rust) ve Svelte 5 ile geliştirildi; Windows, Linux ve macOS üzerinde çalışır.

[English](#english)

## Özellikler

- **Terminal:** sekmeler, bölünmüş paneller, birden çok oturuma aynı anda komut gönderme (multi-exec), yerel kabuk oturumları.
- **SSH:** parola, özel anahtar ve SSH agent ile kimlik doğrulama; ProxyJump (atlama sunucusu) desteği; sunucu anahtarı (host key) doğrulaması.
- **SFTP:** terminalin yanında açılan dosya paneli ve iki bölmeli dosya yöneticisi; klasör takibi (OSC 7 ile terminaldeki dizini izler); dosyayı harici düzenleyicide açıp kaydedince sunucuya geri yükleme.
- **Sunucu durumu:** bağlı sunucunun CPU, bellek ve disk kullanımı.
- **Port yönlendirme:** yerel (`-L`) ve dinamik SOCKS (`-D`) tüneller.
- **Snippet'ler:** sık kullanılan komutları kaydedip tek tıkla çalıştırma.
- **İçe aktarma:** `~/.ssh/config` dosyasındaki sunucuları profil olarak alma.
- **Ana parola kasası:** profiller, parolalar, bilinen sunucu anahtarları ve snippet'ler Argon2id ile türetilen anahtar ve XChaCha20-Poly1305 ile şifrelenir.
- **Otomatik kilit:** belirli bir süre işlem yapılmazsa kasa kilitlenir.
- **Şifreli dışa/içe aktarma:** kasa içeriğini parola korumalı bir dosya olarak taşıma.
- **Ekran görüntüsü koruması:** Windows ve macOS'ta pencere içeriği ekran görüntüsü ve ekran kaydı araçlarından gizlenir.

## Güvenlik modeli

- Uygulama tamamen yerelde çalışır. Hesap, bulut eşitlemesi veya sunucu bileşeni yoktur.
- Telemetri veya analiz yoktur. Sizin başlattığınız SSH bağlantıları dışındaki tek ağ trafiği, isteğe bağlı güncelleme denetimidir.
- Güncelleme denetimi ilk kurulumda sorulur ve Ayarlar > Güncellemeler bölümünden kapatılabilir. Açıksa kasa açıldıktan kısa süre sonra ve günde bir kez GitHub'a (`github.com`, indirmeler için `objects.githubusercontent.com`) olağan bir HTTPS isteği gönderilerek `latest.json` okunur. İstekte hesap, cihaz kimliği veya kullanım verisi yoktur; GitHub yalnızca her web isteğinde gördüğü IP adresi gibi bilgileri görür.
- Güncellemeler yalnızca onayınızla indirilir. Paketler proje anahtarıyla (minisign tabanlı Tauri updater imzası) imzalanır ve kurulumdan önce uygulamaya gömülü ortak anahtarla doğrulanır; imzası tutmayan paket kurulmaz.
- Bağlantı profilleri, parolalar ve anahtar parolaları (passphrase), bilinen sunucu anahtarları (known_hosts) ve snippet'ler tek bir şifreli kasa dosyasında (`vault.xaxa`) tutulur. Özel anahtar dosyaları kopyalanmaz; kasada yalnızca dosya yolu saklanır, dosyanın kendisi bulunduğu yerde (ör. `~/.ssh/`) kalır. Ana parola diske yazılmaz; kasa kilitliyken anahtar ve çözülmüş veri bellekte tutulmaz.
- Kasa dosyası işletim sisteminin uygulama yapılandırma klasöründedir:
  - Linux: `~/.config/com.xaxa.terminal/`
  - Windows: `%APPDATA%\com.xaxa.terminal\`
  - macOS: `~/Library/Application Support/com.xaxa.terminal/`
- Tema, yazı tipi boyutu, otomatik kilit süresi, son bağlantılar gibi hassas olmayan arayüz ayarları şifrelenmez; uygulamanın web görünümü depolamasında (localStorage) tutulur.
- Ana parolayı unutursanız kasa kurtarılamaz. Düzenli olarak şifreli dışa aktarma ile yedek almanız önerilir.

## Kurulum

Hazır paketler [Releases](https://github.com/kilicberkay/xaxa-terminal/releases) sayfasındadır. Paketler işletim sistemi kod imzalama sertifikası ile imzalanmamıştır; bu nedenle ilk açılışta işletim sistemi uyarı gösterebilir. Uygulama içi güncellemeler ise ayrıca proje anahtarıyla imzalıdır (bkz. Güvenlik modeli).

### Windows

`XAXA.Terminal_<sürüm>_x64-setup.exe` (önerilen, yönetici izni gerektirmez) veya `.msi` paketini indirip çalıştırın.

Windows SmartScreen "Windows bilgisayarınızı korudu" uyarısı gösterirse **Ek bilgi** ve ardından **Yine de çalıştır** seçeneğine tıklayın.

### Debian / Ubuntu

```sh
sudo apt install ./XAXA.Terminal_<sürüm>_amd64.deb
```

### Fedora / openSUSE

```sh
sudo dnf install ./XAXA.Terminal-<sürüm>-1.x86_64.rpm      # Fedora
sudo zypper install ./XAXA.Terminal-<sürüm>-1.x86_64.rpm   # openSUSE
```

### AppImage

```sh
chmod +x XAXA.Terminal_<sürüm>_amd64.AppImage
./XAXA.Terminal_<sürüm>_amd64.AppImage
```

### Arch Linux

Her sürümde `xaxa-terminal-bin` için bir `PKGBUILD` ve `SRCINFO` dosyası yayınlanır. `PKGBUILD` dosyasını boş bir klasöre indirip derleyin:

```sh
makepkg -si
```

Paket AUR'a eklendiğinde `yay -S xaxa-terminal-bin` ile de kurulabilir.

### macOS

Apple Silicon için `aarch64.dmg`, Intel için `x64.dmg` dosyasını indirip uygulamayı **Applications** klasörüne sürükleyin.

Uygulama Apple tarafından imzalanmadığı ve notarize edilmediği için Gatekeeper "hasarlı" veya "doğrulanamadı" uyarısı verebilir. Bu durumda karantina özniteliğini kaldırın:

```sh
xattr -dr com.apple.quarantine "/Applications/XAXA Terminal.app"
```

## Kaynaktan derleme

Gereksinimler: [Node.js](https://nodejs.org/) LTS, [Rust](https://rustup.rs/) (stable) ve platforma özel Tauri bağımlılıkları.

- **Debian / Ubuntu:**

  ```sh
  sudo apt install build-essential pkg-config libwebkit2gtk-4.1-dev libssl-dev libxdo-dev libayatana-appindicator3-dev librsvg2-dev
  ```

- **Fedora:**

  ```sh
  sudo dnf install webkit2gtk4.1-devel openssl-devel libxdo-devel libappindicator-gtk3-devel librsvg2-devel
  sudo dnf group install "c-development"
  ```

- **Arch Linux:**

  ```sh
  sudo pacman -S --needed base-devel webkit2gtk-4.1 openssl xdotool libappindicator-gtk3 librsvg
  ```

- **Windows:** Microsoft C++ Build Tools ("Desktop development with C++") ve WebView2 (Windows 10/11'de genellikle yüklüdür).
- **macOS:** Xcode Command Line Tools (`xcode-select --install`).

Ardından:

```sh
npm ci
npm run tauri build
```

Paketler `src-tauri/target/release/bundle/` altında oluşur. Geliştirme modu için `npm run tauri dev` kullanın.

## Klavye kısayolları

| Kısayol | İşlev |
| --- | --- |
| `Ctrl+Shift+T` | Yeni yerel terminal |
| `Ctrl+Shift+W` | Sekmeyi kapat |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | Sonraki / önceki sekme |
| `Ctrl+Shift+D` | Paneli böl |
| `Ctrl+Shift+C` / `Ctrl+Shift+V` | Kopyala / yapıştır |
| `Ctrl+B` / `Ctrl+Shift+B` | Kenar çubuğunu aç/kapat (terminal odaktayken `Ctrl+Shift+B`) |
| `Ctrl+Shift+F` | Terminalde ara |
| `Ctrl+Shift+L` | Kasayı kilitle |

## Lisans

[MIT](LICENSE) © 2026 Berkay KILIÇ

---

## English

XAXA Terminal is a privacy-first, local-only SSH, SFTP and local terminal client: a lightweight, open-source, cross-platform alternative to MobaXterm, built with Tauri 2 (Rust) and Svelte 5.

### Features

- Terminal tabs, split panes, multi-exec (type into several sessions at once), local shells.
- SSH with password, private key or SSH agent authentication, ProxyJump, and host key verification.
- SFTP side panel and dual-pane file manager, folder follow (OSC 7), external editor round-trip (edit a remote file locally, saved changes are uploaded back).
- Server stats (CPU, memory, disk).
- Port forwarding: local (`-L`) and dynamic SOCKS (`-D`).
- Snippets and `~/.ssh/config` import.
- Master-password vault for profiles, passwords, known hosts and snippets (Argon2id + XChaCha20-Poly1305), auto-lock, encrypted export/import.
- Screenshot and screen-recording protection on Windows and macOS.

### Security model

- Everything runs locally. No accounts, no cloud sync, no telemetry. Besides the SSH connections you open, the only network traffic is the optional update check.
- The update check is offered at first setup and can be turned off in Settings > Güncellemeler. When enabled, shortly after unlocking and then once a day the app makes a plain HTTPS request to GitHub (`github.com`, and `objects.githubusercontent.com` for downloads) to read `latest.json`. No account, device identifier or usage data is sent; GitHub only sees what any web request reveals, such as your IP address.
- Updates are downloaded only when you confirm. They are signed with the project's key (Tauri updater signature, minisign-based) and verified against the public key built into the app before installing; a package with a bad signature is rejected.
- Connection profiles, passwords and key passphrases, known host keys and snippets live in a single vault file (`vault.xaxa`) encrypted with your master password, which is never written to disk. While locked, neither the key nor the decrypted data is kept in memory. Private key files are not copied; only their path is stored.
- The vault file is stored in the OS app config directory: `~/.config/com.xaxa.terminal/` (Linux), `%APPDATA%\com.xaxa.terminal\` (Windows), `~/Library/Application Support/com.xaxa.terminal/` (macOS).
- Non-sensitive UI settings (theme, font size, recent connections) are not encrypted and stay in the webview's local storage.
- A forgotten master password cannot be recovered; keep an encrypted export as a backup.

### Install

Download a package from [Releases](https://github.com/kilicberkay/xaxa-terminal/releases). Builds are not OS code-signed; in-app updates are signed separately with the project's updater key.

- **Windows:** run the `-setup.exe` (per-user, no admin needed) or the `.msi`. If SmartScreen warns, click **More info** then **Run anyway**.
- **Debian / Ubuntu:** `sudo apt install ./XAXA.Terminal_<version>_amd64.deb`
- **Fedora / openSUSE:** `sudo dnf install ./XAXA.Terminal-<version>-1.x86_64.rpm` or `sudo zypper install ...`
- **AppImage:** `chmod +x` the file and run it.
- **Arch Linux:** each release ships a `PKGBUILD` for `xaxa-terminal-bin`; download it to an empty folder and run `makepkg -si`.
- **macOS:** open the `.dmg` (`aarch64` for Apple Silicon, `x64` for Intel) and drag the app to Applications. The app is not notarized; if Gatekeeper blocks it, run `xattr -dr com.apple.quarantine "/Applications/XAXA Terminal.app"`.

### Build from source

Install Node.js LTS, Rust stable and the Tauri prerequisites for your OS (on Debian/Ubuntu: `sudo apt install build-essential pkg-config libwebkit2gtk-4.1-dev libssl-dev libxdo-dev libayatana-appindicator3-dev librsvg2-dev`), then:

```sh
npm ci
npm run tauri build
```

Bundles are written to `src-tauri/target/release/bundle/`.

### Keyboard shortcuts

`Ctrl+Shift+T` new local terminal, `Ctrl+Shift+W` close tab, `Ctrl+Tab` / `Ctrl+Shift+Tab` next / previous tab, `Ctrl+Shift+D` split pane, `Ctrl+Shift+C` / `Ctrl+Shift+V` copy / paste, `Ctrl+B` / `Ctrl+Shift+B` toggle the sidebar (`Ctrl+Shift+B` while the terminal has focus), `Ctrl+Shift+F` search in terminal, `Ctrl+Shift+L` lock vault.

### License

[MIT](LICENSE)
