# Changelog

All notable changes to XAXA Terminal are documented in this file.

## [0.4.0]

- **Power-user features**: Profile color tags, favorites, startup commands, saved auto-start tunnels, serial port terminal, SSH key generator, FileZilla XML & MobaXterm importers, and optional OS keychain "Remember on this device" vault unlock.
- **UX & UI**: Categorized settings with search, Command Palette (`Ctrl+K` / `Ctrl+Shift+P`), fixed breadcrumb overflow in File Manager, responsive Port Forwarding & Home layouts, native top-layer `<dialog>` Command Palette, improved keyboard navigation & contrast.
- **Security & Reliability**: Eliminated Windows URL shell injection (`rundll32`), hardened vault import (`known_hosts` & auto-run stripping, KDF cap), bound saved secrets to profile host/port/user, UNC `key_path` rejection, hashed `known_hosts` (`|1|`) support, SFTP owner/permission preservation & atomic fallback, cooperative folder transfer cancellation, non-blocking session logging, and multi-exec isolation for newly opened tabs.
- **i18n**: Completed 116+ missing translations across all 8 non-TR/EN locales (`ar`, `de`, `es`, `fr`, `id`, `pt-BR`, `ru`, `zh-CN`) and proper pluralization across all 10 locales.

## [0.3.0]

- SFTP dosya yöneticisinde yerel ve uzak dosyaları yan yana görüntüleyin, sürükleyip bırakın ve aktarım öncesinde kaynak ile hedefi kontrol edin.
- Klasörleri karşılaştırın, iki panelde eşzamanlı gezinin ve sık kullandığınız konumları yer imlerine ekleyin.
- Aktarımları duraklatın, sürdürün, yeniden deneyin ve kuyruk sırasını değiştirin. Eşzamanlı aktarım sayısını ve hız sınırlarını ayarlayın.
- Hedefte aynı adlı bir dosya varsa üzerine yazma, yeni adla kaydetme veya yarım kalan aktarımı sürdürme seçeneklerini kullanın.
- Dosya silme ve izin değiştirme işlemleri arka planda çalışır.
- Terminal uygulamanın açık ve koyu temasını izler. Terminal ve sekmeler için sağ tık menüleri eklendi.
- Windows kurulumunda MSI paketinin yerini NSIS tabanlı `setup.exe` aldı.
