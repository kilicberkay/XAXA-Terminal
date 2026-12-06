# FileZilla elle ölçüm prosedürü (SFTP)

FileZilla 3.72.1 bir GUI uygulamasıdır; Wayland altında güvenilir otomasyon yok ve `fzsftp` ayrı paket olarak
yok (komut satırından sürülemez). Bu yüzden FileZilla sayıları **otomatik ölçülmedi**. Aşağıdaki adımlar XAXA ve
OpenSSH `sftp` ölçümleriyle (benchmarks/transfer/) **aynı sunucu, aynı veri, aynı doğrulama** ile elle ölçüm içindir.
FTP için yerel sunucu yok (vsftpd/pyftpdlib kurulu değil); FTP karşılaştırması yapılmadı.

## 0. Ortam (XAXA/OpenSSH ölçümüyle aynı)

```bash
X=<scratch>/xfer      # veya başka bir boş klasör (tmpfs önerilir)
B=<repo>/benchmarks/transfer
$B/make-dataset.sh $X/data "1 10 100 1024"   # rand-/zero- 1M..1024M, small100, small1000, tree (+SHA256SUMS)
$B/sshd.sh start $X/sshd 22622               # 127.0.0.1:22622, yalnız $X/sshd/client_key
mkdir -p $X/fz-dl $X/fz-up $X/fz-config
```

Gecikmeli senaryo (isteğe bağlı, RTT ~= 2 x 10 ms): `python3 $B/delay_proxy.py 22623 127.0.0.1:22622 10 &`
ve FileZilla'da port 22623 kullanılır.

## 1. FileZilla'yı ayrı yapılandırmayla başlat

Kullanıcının kendi FileZilla ayarlarına dokunmamak için ayrı yapılandırma klasörü ve ayrı ssh-agent:

```bash
eval "$(ssh-agent -a $X/fz-agent.sock)"; ssh-add $X/sshd/client_key
XDG_CONFIG_HOME=$X/fz-config SSH_AUTH_SOCK=$X/fz-agent.sock /usr/bin/filezilla &
```

Ayarlar (Düzen > Ayarlar), her ölçümde aynı kalmalı ve rapora yazılmalı:
- Aktarımlar: "Eşzamanlı aktarım sayısı" = varsayılan 2 (ayrıca 1 ve 6 ile tekrar edilebilir; XAXA klasörde 6 küçük
  dosyayı paralel aktarır). Hız sınırı kapalı.
- Günlük kaydı: "Günlüğe zaman damgası göster" açık, "Dosyaya günlük yaz" açık → `$X/fz-config/fz.log`.
- Dosya var ise eylemi: "Üzerine yaz" (her tekrarda hedef klasör önceden boşaltılır; aşağıya bakın).

Bağlantı: Sunucu `sftp://127.0.0.1`, port 22622, kullanıcı `$(id -un)`, giriş türü "Normal" parola boş
(anahtar ssh-agent'tan gelir). İlk bağlantıda host anahtarını kabul et. Uzak tarafta `$X/data` klasörüne gidin.

Kullanılan şifreleme sunucu günlüğünden okunur (XAXA ve OpenSSH `chacha20-poly1305@openssh.com` kullandı):
`grep 'kex: server->client cipher' $X/sshd/sshd.log | tail -1`

## 2. Ölçüm (her durum için 3 tekrar, medyan raporlanır)

Durumlar: `rand-1M.bin, rand-10M.bin, rand-100M.bin, rand-1024M.bin, zero-1024M.bin, small100, small1000, tree`.

İndirme (her tekrar):
1. `rm -rf $X/fz-dl/*`
2. Kaynak/CPU anlık görüntüsü (FileZilla + fzsftp süreçleri):
   `for p in $(pgrep -f 'filezilla|fzsftp'); do awk -v p=$p '{print p, $14+$15}' /proc/$p/stat; done > $X/cpu0.txt`
3. Uzak panelde öğeyi seçip `$X/fz-dl` yerel klasörüne indir. Kuyruk boşalınca adım 2'yi `cpu1.txt` ile tekrarla.
   CPU (s) = (cpu1 - cpu0 toplamı) / 100. Not: her bağlantıda yeni `fzsftp` süreci doğabilir; ilk görüntü
   bağlantı kurulduktan sonra alınmalı.
4. Süre: `fz.log` içinde kuyruktaki ilk "Starting download"/"Başlatılıyor" satırı ile son
   "File transfer successful" satırı arasındaki zaman damgası farkı. Tek dosyada FileZilla'nın
   "transferred N bytes in S seconds" satırı saniye çözünürlüklüdür; 1 MB/10 MB için zaman damgası farkını kullanın.
5. Bütünlük (zorunlu). `SHA256SUMS` satırları `./<göreli yol>` biçimindedir, indirilen öğe aynı göreli yolla
   `$X/fz-dl` altına düşer (`C` = durum adı, ör. `small1000` veya `rand-100M.bin`):
   ```bash
   C=small1000; cd $X/fz-dl
   sel() { awk -v c="./$C" '{p=substr($0,67)} p==c || index(p,c"/")==1' $X/data/SHA256SUMS; }
   sel | sha256sum -c --quiet && echo OK
   [ "$(find "$C" -type f | wc -l)" = "$(sel | wc -l)" ] && echo "adet OK"
   ```

Yükleme (her tekrar): yerel panelde `$X/data`, uzak panelde `$X/fz-up` (önceden `rm -rf $X/fz-up/*`).
Aynı CPU/süre adımları; bütünlük için adım 5 `cd $X/fz-up` ile aynen uygulanır.

Peak RSS: aktarım sırasında `grep VmHWM /proc/$(pgrep -x fzsftp | head -1)/status` ve FileZilla için aynısı.

## 3. Kayıt biçimi

Her ölçümü `benchmarks/results/04/filezilla.jsonl` dosyasına XAXA/OpenSSH ile aynı alanlarla yazın:

```json
{"tool":"filezilla-3.72.1","case":"rand-100M.bin","dir":"down","rep":0,"bytes":104857600,"files":1,
 "secs":0.0,"cpu_secs":0.0,"mib_s":0.0,"sha256_ok":true,"concurrent":2,"cipher":"..."}
```

Karşılaştırma notları:
- XAXA ölçümü bağlantı kurulumunu içermez; OpenSSH ölçümünde `secs_net` alanı bağlantı süresi çıkarılmış
  değerdir. FileZilla'da süre kuyruk başlangıcından alınır (bağlantı açık oturumda yeniden kullanılır).
- Makinede başka yük varsa ölçümleri `flock <scratch>/bench.lock -c 'read'`
  gibi bir kilit altında, araçlar arasında dönüşümlü (XAXA, OpenSSH, FileZilla, ...) yapın.
- İşin sonunda: `$B/sshd.sh stop $X/sshd; ssh-agent -k; rm -rf $X/fz-dl $X/fz-up $X/data/*1024M.bin`
