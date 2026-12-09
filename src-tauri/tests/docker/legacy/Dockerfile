# FTP (ProFTPD: plain + explicit TLS on 2121, implicit TLS on 2990, self-signed certificate) and Telnet (busybox telnetd).
# vsftpd was dropped: it segfaulted (PID 1) whenever a TLS session ended.
FROM alpine:3.20
ARG PASSWORD=test-password
RUN apk add --no-cache proftpd proftpd-mod_tls busybox-extras openssl \
 && adduser -D -s /bin/sh xaxa \
 && echo "xaxa:${PASSWORD}" | chpasswd \
 && openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj /CN=localhost \
      -keyout /etc/proftpd/key.pem -out /etc/proftpd/cert.pem \
 && mkdir -p /run/proftpd \
 && mkdir -m 755 /home/xaxa/denied
COPY proftpd.conf /etc/proftpd/proftpd.conf
