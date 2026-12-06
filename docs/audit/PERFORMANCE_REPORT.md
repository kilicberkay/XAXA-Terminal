# Performans ve kaynak kullanımı

Ölçümler CachyOS Linux x86_64 üzerinde, süreç başına geçici test verisiyle alındı. Süreler Python monoton saatiyle, bellek tepe değeri `getrusage(RUSAGE_CHILDREN)` ile ölçüldü. Süre ölçümüne test süreci ve ilgili Xvfb açılışı dahil.

| Senaryo | Başlangıç | Yamalı çalışma kopyası |
| --- | --- | --- |
| Sekiz eşzamanlı PTY, 13 ayrı süreçte toplam 104 aç/kapa | 13/13, medyan 0,051 sn, aralık 0,050–0,055 sn, tepe 51.860 KiB | 13/13, medyan 0,053 sn, aralık 0,052–0,064 sn, tepe 52.052 KiB |
| Süreç içi SSH ile yaklaşık 2,9 MB terminal çıktısı | 3/3, medyan 3,480 sn | 3/3, medyan 3,434 sn |
| Eşzamanlı SFTP aktarımları | 3/3, medyan 4,102 sn | 3/3, medyan 4,084 sn |

PTY ölçümü ardışık uzun ömürlü tek bir Tauri sürecinde bellek veya FD sızıntısını ölçmüyor. SSH ve SFTP çalıştırmalarında ortak tepe bellek başlangıçta 131.592 KiB, yama sonrasında 132.080 KiB. Tekrarlarda işletim sistemi yükü ve derleme süreçleri süreyi etkileyebilir. Bu ölçümlerden hız artışı çıkarılmadı.

Yamalı ikilinin gerçek WebView oturumunda dokuz yerel kabuk aynı anda açıldı. Multi-Exec üzerinden gönderilen komutun çıktısı dokuz ayrı xterm erişilebilirlik ağacında görüldü. Bu koşu aç/kapa stresi veya bellek ölçümü içermiyor.

Son DEB derlemesinin ikilisiyle ayrı bir WebView oturumunda 100 ardışık yerel sekme açma ve kapatma döngüsü 17,49 saniyede tamamlandı. Her döngüde sekme ve xterm öğesinin oluştuğu ve kaldırıldığı denetlendi. Başlangıç WebView karşılaştırması ve uzun süreç bellek ölçümü yok.

SFTP sürdürme artık geçici parçanın kaynakla eşleşen önekini okuyarak doğruluyor. Sağlam parça yeniden yazılmadan sürüyor, ancak doğrulama bağlantı üzerinden ek okuma gerektirebilir. Tam hedef ancak içerik de eşleştiğinde atlanıyor. Önceki hız ölçümleri bu ek okumanın maliyetini ölçmüyor.

PERF-01 için ana kabuk bittikten sonra slave tarafını tutan arka plan sürecinin PTY okuyucu ömrü ölçülmeli. PERF-02 için IPC ve xterm kuyrukları birlikte izlenmeli. Uzun oturum CPU/bellek, 100 ardışık SSH yeniden bağlanma döngüsü ve kullanıcıya görünen kasa açılış süresi açık.
