## results/07/run1-default.json

ayarlar: {}  hata: yok

### fresh (kasa oluşturuldu, sekme yok)

| süreç | PSS MB | USS MB | Pss_Anon MB | RSS MB | iş parçacığı | fd |
|---|---|---|---|---|---|---|
| xaxa-terminal (app) | 124.9 | 0.0 | 50.2 | 196.2 | 45 | 56 |
| WebKitNetworkPr (network) | 35.0 | 0.0 | 22.1 | 62.4 | 12 | 27 |
| WebKitWebProces (web) | 216.9 | 0.0 | 113.9 | 291.2 | 56 | 38 |
| **toplam (3 süreç)** | **376.8** | 0.0 | | 549.7 | 113 | 121 |

### bir yerel sekme açık

| süreç | PSS MB | USS MB | Pss_Anon MB | RSS MB | iş parçacığı | fd |
|---|---|---|---|---|---|---|
| xaxa-terminal (app) | 122.9 | 0.0 | 49.3 | 195.5 | 46 | 60 |
| WebKitNetworkPr (network) | 34.3 | 0.0 | 22.0 | 62.3 | 11 | 27 |
| WebKitWebProces (web) | 252.1 | 0.0 | 141.2 | 327.9 | 60 | 38 |
| sh (shell) | 1.5 | 0.0 | 0.6 | 5.1 | 1 | 4 |
| **toplam (4 süreç)** | **410.8** | 0.0 | | 590.9 | 118 | 129 |

- idleNoTab: 60 sn, toplam CPU 0.03% (app 0.02%, network 0.00%, web 0.02%); PSS 364.8→362.1 MB
- idleOneTab: 60 sn, toplam CPU 0.80% (app 0.17%, network 0.00%, web 0.63%, shell 0.00%); PSS 408.7→402.9 MB

### 60 sekme aç/kapat döngüsü

| ölçü | döngü 0 | döngü 20 | son | eğim/döngü (ilk yarı) | eğim/döngü (ikinci yarı) |
|---|---|---|---|---|---|
| pssKb | 418541 | 437311 | 458850 | 343.4 | 361.1 |
| ussKb | 0 | 0 | 0 | 0.0 | 0.0 |
| appPss | 125991 | 125712 | 125741 | -14.1 | -6.8 |
| appUss | 0 | 0 | 0 | 0.0 | 0.0 |
| webPss | 257431 | 276430 | 297991 | 354.4 | 371.1 |
| webUss | 0 | 0 | 0 | 0.0 | 0.0 |
| netPss | 35119 | 35169 | 35118 | 3.1 | -3.1 |
| threads | 114 | 113 | 115 | -0.1 | 0.1 |
| appThreads | 43 | 45 | 45 | 0.0 | 0.0 |
| fds | 122 | 122 | 122 | 0.0 | 0.0 |
| appFds | 57 | 57 | 57 | 0.0 | 0.0 |
| webFds | 38 | 38 | 38 | 0.0 | 0.0 |
| shells | 0 | 0 | 0 | 0.0 | 0.0 |

sakinleşince: PSS 440.6 MB, iş parçacığı 110, fd 122, süreç 3
döngü boyunca CPU: 15.3% (52 sn)

### büyük çıktı: seq 1 1000000 (6.9 MB)

- kabuk bitti: 541 ms; ön yüz sakinleşti: 3435 ms
- CPU (önce→sakin): app 73%, network 0%, web 91%, shell 0% (3.6 sn)
- tepe PSS: app:362582 199.9 MB, network:362599 34.3 MB, web:362630 773.6 MB, shell:366868 1.5 MB, shell:366934 0.2 MB
- big:before: toplam PSS 445.7 / USS 0.0 MB; app 122.7/0.0, network 34.3/0.0, web 287.2/0.0, shell 1.5/0.0
- big:after (sakin): toplam PSS 815.4 / USS 0.0 MB; app 189.0/0.0, network 34.3/0.0, web 590.5/0.0, shell 1.5/0.0
- big:+10s: toplam PSS 811.6 / USS 0.0 MB; app 188.4/0.0, network 34.3/0.0, web 587.3/0.0, shell 1.5/0.0
- big: sekme kapandı +10s: toplam PSS 789.2 / USS 0.0 MB; app 188.4/0.0, network 34.3/0.0, web 566.4/0.0

### büyük çıktı tekrarı (aç → seq → kapat)

| adım | toplam PSS MB | toplam USS MB | app USS | web USS | web Pss_Anon | app iş parç. | app fd |
|---|---|---|---|---|---|---|---|
| bigRepeat 0 | 789.2 | 0.0 | 0.0 | 0.0 | 454.5 | 42 | 56 |
| bigRepeat 1 açık | 875.0 | 0.0 | 0.0 | 0.0 | 501.2 | 46 | 60 |
| bigRepeat 1 kapalı | 855.1 | 0.0 | 0.0 | 0.0 | 482.7 | 43 | 57 |
| bigRepeat 2 açık | 919.8 | 0.0 | 0.0 | 0.0 | 501.5 | 46 | 60 |
| bigRepeat 2 kapalı | 903.5 | 0.0 | 0.0 | 0.0 | 486.8 | 43 | 57 |
| bigRepeat 3 açık | 943.2 | 0.0 | 0.0 | 0.0 | 508.9 | 46 | 60 |
| bigRepeat 3 kapalı | 921.6 | 0.0 | 0.0 | 0.0 | 488.6 | 43 | 57 |
| bigRepeat 4 açık | 951.4 | 0.0 | 0.0 | 0.0 | 501.9 | 46 | 60 |
| bigRepeat 4 kapalı | 938.2 | 0.0 | 0.0 | 0.0 | 490.1 | 43 | 57 |
| bigRepeat 5 açık | 998.8 | 0.0 | 0.0 | 0.0 | 563.2 | 46 | 60 |
| bigRepeat 5 kapalı | 934.6 | 0.0 | 0.0 | 0.0 | 500.4 | 43 | 57 |
| bigRepeat 6 açık | 968.1 | 0.0 | 0.0 | 0.0 | 518.0 | 46 | 60 |
| bigRepeat 6 kapalı | 692.9 | 0.0 | 0.0 | 0.0 | 244.2 | 43 | 57 |

## results/07/run2-noblink.json

ayarlar: {'cursorBlink': False}  hata: yok

### fresh (kasa oluşturuldu, sekme yok)

| süreç | PSS MB | USS MB | Pss_Anon MB | RSS MB | iş parçacığı | fd |
|---|---|---|---|---|---|---|
| xaxa-terminal (app) | 122.9 | 85.3 | 48.9 | 195.7 | 46 | 56 |
| WebKitNetworkPr (network) | 36.9 | 27.0 | 24.5 | 64.8 | 12 | 27 |
| WebKitWebProces (web) | 217.7 | 177.6 | 116.0 | 294.0 | 56 | 38 |
| **toplam (3 süreç)** | **377.5** | 289.9 | | 554.5 | 114 | 121 |

### bir yerel sekme açık

| süreç | PSS MB | USS MB | Pss_Anon MB | RSS MB | iş parçacığı | fd |
|---|---|---|---|---|---|---|
| xaxa-terminal (app) | 122.4 | 84.7 | 48.3 | 195.3 | 46 | 60 |
| WebKitNetworkPr (network) | 36.4 | 26.5 | 24.0 | 64.5 | 11 | 27 |
| WebKitWebProces (web) | 258.7 | 218.3 | 147.6 | 335.1 | 60 | 38 |
| sh (shell) | 1.5 | 1.1 | 0.6 | 5.1 | 1 | 4 |
| **toplam (4 süreç)** | **419.0** | 330.6 | | 600.0 | 118 | 129 |

- idleNoTab: 60 sn, toplam CPU 0.02% (app 0.02%, network 0.00%, web 0.00%); PSS 366.1→365.6 MB
- idleOneTab: 60 sn, toplam CPU 0.30% (app 0.13%, network 0.00%, web 0.17%, shell 0.00%); PSS 411.5→400.6 MB

### 20 sekme aç/kapat döngüsü

| ölçü | döngü 0 | döngü 20 | son | eğim/döngü (ilk yarı) | eğim/döngü (ikinci yarı) |
|---|---|---|---|---|---|
| pssKb | 416001 | 453281 | 453281 | 3739.1 | -193.0 |
| ussKb | 325932 | 362104 | 362104 | 3736.4 | -284.3 |
| appPss | 125287 | 125055 | 125055 | 1.3 | -25.5 |
| appUss | 86692 | 85964 | 85964 | 1.6 | -68.1 |
| webPss | 253463 | 290923 | 290923 | 3737.7 | -173.2 |
| webUss | 212172 | 249072 | 249072 | 3734.7 | -216.3 |
| netPss | 37251 | 37303 | 37303 | 0.0 | 5.7 |
| threads | 114 | 113 | 113 | 0.2 | -0.3 |
| appThreads | 43 | 45 | 45 | 0.2 | 0.0 |
| fds | 122 | 122 | 122 | 0.0 | 0.0 |
| appFds | 57 | 57 | 57 | 0.0 | 0.0 |
| webFds | 38 | 38 | 38 | 0.0 | 0.0 |
| shells | 0 | 0 | 0 | 0.0 | 0.0 |

sakinleşince: PSS 442.6 MB, iş parçacığı 111, fd 122, süreç 3
döngü boyunca CPU: 13.7% (20 sn)

### büyük çıktı: seq 1 1000000 (6.9 MB)

- kabuk bitti: 537 ms; ön yüz sakinleşti: 3427 ms
- CPU (önce→sakin): app 73%, network 0%, web 93%, shell 0% (3.6 sn)
- tepe PSS: app:386826 197.9 MB, network:386848 36.6 MB, web:386874 789.1 MB, shell:388122 1.5 MB, shell:388153 0.2 MB
- big:before: toplam PSS 445.7 / USS 356.3 MB; app 122.1/83.9, network 36.4/26.4, web 285.7/244.8, shell 1.5/1.1
- big:after (sakin): toplam PSS 817.1 / USS 726.9 MB; app 186.0/147.5, network 36.6/26.4, web 593.0/551.8, shell 1.5/1.1
- big:+10s: toplam PSS 573.0 / USS 482.9 MB; app 185.2/146.8, network 36.6/26.4, web 349.6/308.5, shell 1.5/1.1
- big: sekme kapandı +10s: toplam PSS 563.1 / USS 474.2 MB; app 184.9/146.8, network 36.4/26.4, web 341.8/300.9

### büyük çıktı tekrarı (aç → seq → kapat)

| adım | toplam PSS MB | toplam USS MB | app USS | web USS | web Pss_Anon | app iş parç. | app fd |
|---|---|---|---|---|---|---|---|
| bigRepeat 0 | 563.1 | 474.2 | 146.8 | 300.9 | 229.5 | 42 | 56 |
| bigRepeat 1 açık | 801.8 | 712.5 | 170.3 | 514.6 | 443.2 | 46 | 60 |
| bigRepeat 1 kapalı | 687.8 | 599.0 | 108.8 | 463.8 | 392.3 | 43 | 57 |
| bigRepeat 2 açık | 819.8 | 730.5 | 178.3 | 524.6 | 453.2 | 46 | 60 |
| bigRepeat 2 kapalı | 767.4 | 678.5 | 175.2 | 476.9 | 405.5 | 43 | 57 |
| bigRepeat 3 açık | 928.0 | 838.7 | 252.7 | 558.5 | 487.0 | 46 | 60 |
| bigRepeat 3 kapalı | 824.6 | 735.6 | 197.9 | 511.2 | 439.8 | 43 | 57 |

## results/07/run3-big5m.json

ayarlar: {}  hata: yok

### fresh (kasa oluşturuldu, sekme yok)

| süreç | PSS MB | USS MB | Pss_Anon MB | RSS MB | iş parçacığı | fd |
|---|---|---|---|---|---|---|
| xaxa-terminal (app) | 121.1 | 86.0 | 50.3 | 196.9 | 45 | 56 |
| WebKitNetworkPr (network) | 34.3 | 25.0 | 22.5 | 62.9 | 12 | 27 |
| WebKitWebProces (web) | 202.2 | 152.3 | 117.8 | 295.9 | 52 | 38 |
| **toplam (3 süreç)** | **357.6** | 263.3 | | 555.7 | 109 | 121 |

### bir yerel sekme açık

| süreç | PSS MB | USS MB | Pss_Anon MB | RSS MB | iş parçacığı | fd |
|---|---|---|---|---|---|---|
| xaxa-terminal (app) | 120.4 | 85.3 | 49.6 | 196.4 | 46 | 60 |
| WebKitNetworkPr (network) | 33.8 | 24.4 | 22.0 | 62.6 | 11 | 27 |
| WebKitWebProces (web) | 231.5 | 179.6 | 139.7 | 327.3 | 58 | 38 |
| sh (shell) | 1.4 | 1.1 | 0.6 | 5.1 | 1 | 4 |
| **toplam (4 süreç)** | **387.2** | 290.4 | | 591.4 | 116 | 129 |

- idleNoTab: 5 sn, toplam CPU 0.20% (app 0.00%, network 0.00%, web 0.20%); PSS 346.2→346.2 MB
- idleOneTab: 5 sn, toplam CPU 0.99% (app 0.00%, network 0.00%, web 0.99%, shell 0.00%); PSS 386.0→386.0 MB

### 0 sekme aç/kapat döngüsü

| ölçü | döngü 0 | döngü 20 | son | eğim/döngü (ilk yarı) | eğim/döngü (ikinci yarı) |
|---|---|---|---|---|---|
| pssKb | 393740 | 393740 | 393740 | 0.0 | 0.0 |
| ussKb | 294860 | 294860 | 294860 | 0.0 | 0.0 |
| appPss | 123275 | 123275 | 123275 | 0.0 | 0.0 |
| appUss | 87292 | 87292 | 87292 | 0.0 | 0.0 |
| webPss | 235872 | 235872 | 235872 | 0.0 | 0.0 |
| webUss | 182600 | 182600 | 182600 | 0.0 | 0.0 |
| netPss | 34593 | 34593 | 34593 | 0.0 | 0.0 |
| threads | 112 | 112 | 112 | 0.0 | 0.0 |
| appThreads | 43 | 43 | 43 | 0.0 | 0.0 |
| fds | 122 | 122 | 122 | 0.0 | 0.0 |
| appFds | 57 | 57 | 57 | 0.0 | 0.0 |
| webFds | 38 | 38 | 38 | 0.0 | 0.0 |
| shells | 0 | 0 | 0 | 0.0 | 0.0 |

sakinleşince: PSS 382.4 MB, iş parçacığı 112, fd 122, süreç 3
döngü boyunca CPU: 0.0% (4 sn)

### büyük çıktı: seq 1 5000000 (38.9 MB)

- kabuk bitti: 1661 ms; ön yüz sakinleşti: 12106 ms
- CPU (önce→sakin): app 100%, network 0%, web 121%, shell 0% (12.3 sn)
- tepe PSS: app:477332 499.4 MB, network:477353 33.9 MB, web:477382 1370.5 MB, shell:477669 1.4 MB, shell:477692 0.2 MB
- big:before: toplam PSS 392.5 / USS 295.1 MB; app 120.6/85.3, network 33.9/24.4, web 236.6/184.3, shell 1.4/1.1
- big:after (sakin): toplam PSS 1255.9 / USS 1158.4 MB; app 458.7/423.3, network 33.9/24.4, web 761.9/709.6, shell 1.4/1.1
- big:+10s: toplam PSS 1254.5 / USS 1157.6 MB; app 457.7/422.6, network 33.8/24.4, web 761.6/709.5, shell 1.4/1.1
- big: sekme kapandı +10s: toplam PSS 1244.3 / USS 1146.8 MB; app 457.2/421.7, network 33.8/24.4, web 753.3/700.7

### büyük çıktı tekrarı (aç → seq → kapat)

| adım | toplam PSS MB | toplam USS MB | app USS | web USS | web Pss_Anon | app iş parç. | app fd |
|---|---|---|---|---|---|---|---|
| bigRepeat 0 | 1244.3 | 1146.8 | 421.7 | 700.7 | 660.5 | 42 | 56 |

## results/07/run4-arena2.json

ayarlar: {}  hata: yok

### fresh (kasa oluşturuldu, sekme yok)

| süreç | PSS MB | USS MB | Pss_Anon MB | RSS MB | iş parçacığı | fd |
|---|---|---|---|---|---|---|
| xaxa-terminal (app) | 120.9 | 83.8 | 48.2 | 194.9 | 45 | 56 |
| WebKitNetworkPr (network) | 34.8 | 25.1 | 22.4 | 62.7 | 12 | 27 |
| WebKitWebProces (web) | 210.8 | 169.8 | 113.1 | 290.6 | 50 | 38 |
| **toplam (3 süreç)** | **366.5** | 278.6 | | 548.2 | 107 | 121 |

### bir yerel sekme açık

| süreç | PSS MB | USS MB | Pss_Anon MB | RSS MB | iş parçacığı | fd |
|---|---|---|---|---|---|---|
| xaxa-terminal (app) | 120.3 | 83.1 | 47.5 | 194.4 | 46 | 60 |
| WebKitNetworkPr (network) | 34.3 | 24.5 | 22.0 | 62.4 | 11 | 27 |
| WebKitWebProces (web) | 243.4 | 200.9 | 137.7 | 324.7 | 58 | 38 |
| sh (shell) | 1.5 | 1.1 | 0.6 | 5.1 | 1 | 4 |
| **toplam (4 süreç)** | **399.6** | 309.6 | | 586.6 | 116 | 129 |

- idleNoTab: 5 sn, toplam CPU 0.40% (app 0.20%, network 0.00%, web 0.20%); PSS 354.3→354.3 MB
- idleOneTab: 5 sn, toplam CPU 0.80% (app 0.20%, network 0.00%, web 0.60%, shell 0.00%); PSS 397.9→397.9 MB

### 0 sekme aç/kapat döngüsü

| ölçü | döngü 0 | döngü 20 | son | eğim/döngü (ilk yarı) | eğim/döngü (ikinci yarı) |
|---|---|---|---|---|---|
| pssKb | 404387 | 404387 | 404387 | 0.0 | 0.0 |
| ussKb | 312828 | 312828 | 312828 | 0.0 | 0.0 |
| appPss | 123037 | 123037 | 123037 | 0.0 | 0.0 |
| appUss | 85012 | 85012 | 85012 | 0.0 | 0.0 |
| webPss | 246272 | 246272 | 246272 | 0.0 | 0.0 |
| webUss | 202740 | 202740 | 202740 | 0.0 | 0.0 |
| netPss | 35078 | 35078 | 35078 | 0.0 | 0.0 |
| threads | 112 | 112 | 112 | 0.0 | 0.0 |
| appThreads | 43 | 43 | 43 | 0.0 | 0.0 |
| fds | 122 | 122 | 122 | 0.0 | 0.0 |
| appFds | 57 | 57 | 57 | 0.0 | 0.0 |
| webFds | 38 | 38 | 38 | 0.0 | 0.0 |
| shells | 0 | 0 | 0 | 0.0 | 0.0 |

sakinleşince: PSS 392.3 MB, iş parçacığı 112, fd 122, süreç 3
döngü boyunca CPU: 0.0% (4 sn)

### büyük çıktı: seq 1 1000000 (6.9 MB)

- kabuk bitti: 528 ms; ön yüz sakinleşti: 3417 ms
- CPU (önce→sakin): app 68%, network 0%, web 92%, shell 0% (3.6 sn)
- tepe PSS: app:499235 188.1 MB, network:499257 34.3 MB, web:499285 683.5 MB, shell:499705 1.5 MB, shell:499738 0.2 MB
- big:before: toplam PSS 405.7 / USS 315.8 MB; app 120.1/82.9, network 34.3/24.5, web 249.8/207.3, shell 1.5/1.1
- big:after (sakin): toplam PSS 727.2 / USS 637.4 MB; app 178.9/141.8, network 34.3/24.5, web 512.5/470.0, shell 1.5/1.1
- big:+10s: toplam PSS 723.6 / USS 633.7 MB; app 178.2/141.1, network 34.2/24.5, web 509.6/467.0, shell 1.5/1.1
- big: sekme kapandı +10s: toplam PSS 717.3 / USS 626.1 MB; app 178.1/140.2, network 34.4/24.5, web 504.8/461.4

### büyük çıktı tekrarı (aç → seq → kapat)

| adım | toplam PSS MB | toplam USS MB | app USS | web USS | web Pss_Anon | app iş parç. | app fd |
|---|---|---|---|---|---|---|---|
| bigRepeat 0 | 717.3 | 626.1 | 140.2 | 461.4 | 397.7 | 42 | 56 |
| bigRepeat 1 açık | 815.8 | 724.0 | 193.8 | 504.6 | 440.8 | 46 | 60 |
| bigRepeat 1 kapalı | 796.9 | 705.7 | 193.9 | 487.3 | 423.5 | 43 | 57 |
| bigRepeat 2 açık | 835.1 | 743.5 | 196.8 | 521.1 | 457.3 | 46 | 60 |
| bigRepeat 2 kapalı | 802.1 | 711.7 | 196.9 | 490.3 | 427.3 | 43 | 57 |
| bigRepeat 3 açık | 836.9 | 746.4 | 196.8 | 524.0 | 460.3 | 46 | 60 |
| bigRepeat 3 kapalı | 806.7 | 716.3 | 196.9 | 494.9 | 431.1 | 43 | 57 |

## results/07/run5-patch02-1.json

ayarlar: {}  hata: yok

### fresh (kasa oluşturuldu, sekme yok)

| süreç | PSS MB | USS MB | Pss_Anon MB | RSS MB | iş parçacığı | fd |
|---|---|---|---|---|---|---|
| xaxa-02-1 (app) | 120.2 | 82.0 | 50.4 | 193.1 | 45 | 56 |
| WebKitNetworkPr (network) | 35.0 | 25.0 | 22.5 | 62.8 | 12 | 27 |
| WebKitWebProces (web) | 213.4 | 171.2 | 113.9 | 291.8 | 49 | 38 |
| **toplam (3 süreç)** | **368.5** | 278.2 | | 547.7 | 106 | 121 |

### bir yerel sekme açık

| süreç | PSS MB | USS MB | Pss_Anon MB | RSS MB | iş parçacığı | fd |
|---|---|---|---|---|---|---|
| xaxa-02-1 (app) | 119.5 | 81.3 | 49.6 | 192.5 | 47 | 60 |
| WebKitNetworkPr (network) | 34.5 | 24.4 | 22.0 | 62.4 | 11 | 27 |
| WebKitWebProces (web) | 243.5 | 199.7 | 136.1 | 323.6 | 57 | 38 |
| sh (shell) | 1.5 | 1.1 | 0.6 | 5.1 | 1 | 4 |
| **toplam (4 süreç)** | **399.0** | 306.6 | | 583.7 | 116 | 129 |

- idleNoTab: 60 sn, toplam CPU 0.05% (app 0.03%, network 0.00%, web 0.02%); PSS 356.5→356.0 MB
- idleOneTab: 60 sn, toplam CPU 0.86% (app 0.18%, network 0.00%, web 0.68%, shell 0.00%); PSS 398.8→393.2 MB

### 20 sekme aç/kapat döngüsü

| ölçü | döngü 0 | döngü 20 | son | eğim/döngü (ilk yarı) | eğim/döngü (ikinci yarı) |
|---|---|---|---|---|---|
| pssKb | 407359 | 438703 | 438703 | 3473.8 | -261.4 |
| ussKb | 313828 | 344296 | 344296 | 3468.3 | -361.7 |
| appPss | 122110 | 121671 | 121671 | 12.2 | -72.2 |
| appUss | 83224 | 82360 | 82360 | 12.2 | -125.8 |
| webPss | 250121 | 281954 | 281954 | 3461.6 | -182.4 |
| webUss | 205620 | 236952 | 236952 | 3456.1 | -236.0 |
| netPss | 35128 | 35078 | 35078 | 0.0 | -6.8 |
| threads | 111 | 110 | 110 | 0.4 | -0.5 |
| appThreads | 43 | 45 | 45 | 0.2 | -0.1 |
| fds | 122 | 122 | 122 | 0.0 | 0.0 |
| appFds | 57 | 57 | 57 | 0.0 | 0.0 |
| webFds | 38 | 38 | 38 | 0.0 | 0.0 |
| shells | 0 | 0 | 0 | 0.0 | 0.0 |

sakinleşince: PSS 428.4 MB, iş parçacığı 108, fd 122, süreç 3
döngü boyunca CPU: 13.7% (19 sn)

### büyük çıktı: seq 1 1000000 (6.9 MB)

- kabuk bitti: 529 ms; ön yüz sakinleşti: 2359 ms
- CPU (önce→sakin): app 18%, network 0%, web 34%, shell 0% (2.5 sn)
- tepe PSS: app:530364 123.3 MB, network:530381 34.3 MB, web:530410 538.5 MB, shell:531498 1.5 MB, shell:531527 0.2 MB
- big:before: toplam PSS 417.1 / USS 324.5 MB; app 118.7/80.3, network 34.3/24.4, web 262.5/218.6, shell 1.5/1.1
- big:after (sakin): toplam PSS 463.0 / USS 370.4 MB; app 121.8/83.4, network 34.3/24.4, web 305.5/261.5, shell 1.5/1.1
- big:+10s: toplam PSS 448.6 / USS 356.0 MB; app 119.3/80.9, network 34.3/24.4, web 293.5/249.5, shell 1.5/1.1
- big: sekme kapandı +10s: toplam PSS 418.0 / USS 325.6 MB; app 119.4/80.9, network 34.3/24.4, web 264.3/220.3

### büyük çıktı tekrarı (aç → seq → kapat)

| adım | toplam PSS MB | toplam USS MB | app USS | web USS | web Pss_Anon | app iş parç. | app fd |
|---|---|---|---|---|---|---|---|
| bigRepeat 0 | 418.0 | 325.6 | 80.9 | 220.3 | 156.0 | 42 | 56 |
| bigRepeat 1 açık | 588.2 | 494.7 | 81.8 | 387.4 | 323.1 | 47 | 60 |
| bigRepeat 1 kapalı | 425.3 | 332.3 | 81.9 | 226.0 | 161.7 | 43 | 57 |
| bigRepeat 2 açık | 591.4 | 497.9 | 82.6 | 389.8 | 325.6 | 47 | 60 |
| bigRepeat 2 kapalı | 583.4 | 490.4 | 82.7 | 383.3 | 319.0 | 43 | 57 |
| bigRepeat 3 açık | 671.1 | 577.7 | 84.0 | 468.1 | 403.8 | 47 | 60 |
| bigRepeat 3 kapalı | 664.3 | 571.3 | 84.2 | 462.7 | 398.4 | 43 | 57 |

