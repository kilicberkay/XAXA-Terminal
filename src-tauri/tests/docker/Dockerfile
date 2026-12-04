# Uçtan uca testler için OpenSSH sunucusu (CI e2e işi): parola + açık anahtar, SFTP, TCP yönlendirme.
# Host ağında 127.0.0.1:2222 dinler. 2FA (keyboard-interactive OTP) burada yok; süreç içi sunucu kapsar.
FROM alpine:3.20
ARG PUBKEYS
ARG PASSWORD=e2e-parola
RUN apk add --no-cache openssh \
 && ssh-keygen -A \
 && adduser -D -s /bin/sh xaxa \
 && echo "xaxa:${PASSWORD}" | chpasswd \
 && mkdir -m 700 /home/xaxa/.ssh \
 && printf '%s\n' "$PUBKEYS" > /home/xaxa/.ssh/authorized_keys \
 && chmod 600 /home/xaxa/.ssh/authorized_keys \
 && chown -R xaxa:xaxa /home/xaxa/.ssh
# İzin hatası senaryosu: ~/yasak root'a ait (kullanıcı yazamaz). Sembolik bağ senaryosu: ~/e2e-links;
# bağlar chown'dan sonra oluşturulur ki chown -R bağ hedeflerini değiştirmesin.
RUN mkdir -m 755 /home/xaxa/yasak \
 && mkdir -p /home/xaxa/e2e-links/alt \
 && echo merhaba > /home/xaxa/e2e-links/normal.txt \
 && chown -R xaxa:xaxa /home/xaxa/e2e-links \
 && ln -s /etc /home/xaxa/e2e-links/dir-link \
 && ln -s /etc/hostname /home/xaxa/e2e-links/file-link \
 && ln -s /yok /home/xaxa/e2e-links/dangling
COPY sshd_config /etc/ssh/sshd_config
CMD ["/usr/sbin/sshd", "-D", "-e"]
