# FileZilla ve OpenSSH ile dosya aktarımı karşılaştırması

Ayrıntılar ve ham veriler: [`benchmarks/findings/04-transfer.md`](../../benchmarks/findings/04-transfer.md), `benchmarks/results/04/`.

## FileZilla neden otomatik ölçülmedi

Makinede FileZilla 3.72.1 kurulu. Ancak:

- Arayüzü Wayland altında güvenilir biçimde betikle sürülemiyor.
- SFTP bileşeni `fzsftp` komut satırından ayrı çalıştırılamıyor.

Bu yüzden **hiçbir FileZilla sayısı ölçülmedi ya da tahmin edilmedi.** Elle ölçüm için yordam: [`benchmarks/filezilla/PROCEDURE.md`](../../benchmarks/filezilla/PROCEDURE.md). Yordam şunları kullanır:

- XAXA ölçümüyle aynı yerel sunucu ve aynı veri seti;
- SHA-256 doğrulaması;
- ayrı bir `XDG_CONFIG_HOME` ve ayrı ssh-agent, böylece kullanıcının FileZilla ayarlarına dokunulmaz.

Ölçülen rakip **OpenSSH `sftp -b`** oldu. Tablolardaki "Rakip" sütunu OpenSSH'tır, FileZilla değil. Web kaynaklarına göre FileZilla'nın SFTP motoru PuTTY psftp tabanlı ve 32 KiB bloklar kullanıyor ([rakip analizi](COMPETITOR_ANALYSIS.md), sınıf [2]/[5]).

## Yöntem

- **Sunucu:** Kullanıcı modunda yerel OpenSSH 10.6p2 `sshd`. Şifre chacha20-poly1305, sıkıştırma yok.
- **XAXA tarafı:** Gerçek `sftp_upload`/`sftp_download` komutları, release profiliyle (`patches/04-0-bench-harness.diff`).
- **OpenSSH tarafı:** Tek ControlMaster bağlantısı kullanıldı. Kanal açılış süresi ayrıca ölçülüp sonuçtan çıkarıldı.
- **Gecikme:** 20 ms RTT, root gerektirmeyen Python TCP vekiliyle eklendi.
- **Koşu:** Araçlar dönüşümlü koşuldu, kilit altında. Yerel ölçümler 5 tur, gecikmeli ölçümler 3 tur; tablolarda medyan var.
- **Doğrulama:** 563 aktarımın hepsi SHA-256 ile doğrulandı.

## Sonuçlar

| Metrik | XAXA v0.9.0 | XAXA 0.9.1 | Rakip (OpenSSH sftp) | Doğrulama |
| --- | --- | --- | --- | --- |
| 1000 küçük dosya yükleme, 20 ms RTT | 28,01 sn | 24,54 sn (−%12,4) | 62,86 sn | SHA-256, 3 tur |
| 100 küçük dosya yükleme, 20 ms RTT | 2,870 sn | 2,521 sn (−%12,2) | 6,361 sn | aynı |
| Klasör ağacı yükleme (82 dosya), 20 ms RTT | 3,078 sn | 2,784 sn (−%9,6) | 6,634 sn | aynı |
| 1000 küçük dosya indirme, 20 ms RTT | 14,51 sn | 14,50 sn | 83,97 sn | aynı |
| 100 MiB indirme, 20 ms RTT | 243 MiB/s | aynı | 79 MiB/s | aynı |
| 100 MiB yükleme, 20 ms RTT | 64 MiB/s | aynı | 81 MiB/s | aynı |
| 100 MiB indirme, yerel | 605 MiB/s | aynı | 746 MiB/s | 5 tur |
| 100 MiB yükleme, yerel | 570 MiB/s | aynı | 612 MiB/s | 5 tur |
| 1000 küçük dosya indirme, yerel (btrfs hedef) | 0,374 sn | aynı | 0,308 sn | 5 tur |
| 1000 küçük dosya yükleme, yerel | 192 ms | 185 ms (gürültü içinde) | 214 ms | 5 tur |
| FTP / FTPS | ölçülmedi | ölçülmedi | — | yerel FTP sunucusu yok |
| FileZilla | — | — | ölçülmedi | elle yordam hazır |

## 0.9.1'de yapılan

**Birleşik SETSTAT.** Küçük dosya yüklemesinde her dosya sunucuya 8 tur gidiyordu. Bunların ikisi ayrı öznitelik istekleriydi (izin, zaman). Artık izin, sahip ve zaman tek istekte gönderiliyor. Sunucu birleşik isteği reddederse eski ayrı istekler deneniyor.

- Kod: `sftp.rs` `set_part_attrs`.
- Test: `sftp_upload_sets_attrs_even_when_combined_setstat_is_rejected`. Geri dönüş yolu olmadan kırmızı, düzeltmeyle yeşil.

## Değiştirilmeyenler ve nedenleri

- **Gecikmeli bağlantıda büyük dosya yükleme OpenSSH'tan %21 yavaş.**
  - Uçuştaki veri 8 × 256 KiB ile sınırlı ve sunucunun kanal penceresine takılıyor.
  - 16 eşzamanlı yazma bu senaryoda 76,6 MiB/s veriyor; ancak yerelde 10 MiB yüklemeyi 39 ms'den 81 ms'ye çıkarıyor. Bu ~40 ms beklemenin kaynağı bulunamadı.
  - Bu yüzden uygulanmadı (`patches/04-2-upload-window.diff`, deneysel).
- **Küçük dosya indirmede dosya başına `fsync`.** btrfs'te 1000 dosyada ~0,18 sn ek maliyet getiriyor. Çökmede yarım dosya kalmasını önlediği için korundu.
- **Yerelde tek akış OpenSSH'tan %7–19 yavaş.**
  - XAXA bu sırada tek çekirdeğin ~%91'ini kullanıyor; şifreleme ve kopyalama aynı süreçte yapılıyor.
  - Fark ancak 600 MiB/s üstü bağlantıda görünür.
- **Güçlü yönler korundu.** Gecikmeli bağlantıda indirme OpenSSH'ın 3,1 katı, küçük dosyalarda 2,2–5,8 katı hızlı. Bunu sağlayan iki yapıya dokunulmadı:
  - 32 isteklik okuma boru hattı;
  - klasörlerde 6 paralel işçi.

## FTP notları (ölçülmedi, koddan)

- Oturum kilidi aktarım boyunca tutuluyor; aynı bağlantıda listeleme bekliyor.
- Klasör aktarımı ve sürdürme yok.
- İndirmede `fsync` yok.
- Geçici dosya `File::create` ile açılıyor.

Codex'in FILE-02 düzeltmesi FTP aktarımına zaman aşımı ve kapanışta iptal ekledi.

## Ölçülmeyenler

- 1 GiB dosyalar (ölçüm sırasında `/tmp` doldu)
- FTP/FTPS
- FileZilla
- gerçek WAN
- paralel kuyruk (`transferParallel` > 1)
- sunucu tarafı CPU
