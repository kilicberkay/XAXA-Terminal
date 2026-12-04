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
COPY sshd_config /etc/ssh/sshd_config
CMD ["/usr/sbin/sshd", "-D", "-e"]
