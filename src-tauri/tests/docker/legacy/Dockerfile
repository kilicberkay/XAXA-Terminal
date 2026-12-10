# FTP (ProFTPD: plain + explicit TLS on 2121, implicit TLS on 2990, self-signed certificate) and Telnet (busybox telnetd).
# vsftpd (plain FTP only, LIST without MLSD) on 2122: it segfaulted (PID 1) whenever a TLS session ended.
FROM alpine:3.20
ARG PASSWORD=test-password
RUN apk add --no-cache proftpd proftpd-mod_tls vsftpd busybox-extras openssl \
 && adduser -D -s /bin/sh xaxa \
 && echo "xaxa:${PASSWORD}" | chpasswd \
 && openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj /CN=localhost \
      -keyout /etc/proftpd/key.pem -out /etc/proftpd/cert.pem \
 && mkdir -p /run/proftpd \
 && mkdir -m 755 /home/xaxa/denied
# Edge cases (lab.rs): ~/edge/many has 5000 entries; ~/edge/tree has a symlink loop and a folder the user cannot read.
RUN mkdir -p /home/xaxa/edge/many /home/xaxa/edge/tree/ok /home/xaxa/edge/tree/locked \
 && cd /home/xaxa/edge/many && seq 5000 | sed 's/^/f/' | xargs touch \
 && echo ok > /home/xaxa/edge/tree/ok/a.txt && echo secret > /home/xaxa/edge/tree/locked/s.txt \
 && chown -R xaxa:xaxa /home/xaxa/edge && chmod 700 /home/xaxa/edge/tree/locked \
 && chown -R root:root /home/xaxa/edge/tree/locked \
 && ln -s .. /home/xaxa/edge/tree/ok/up && ln -s . /home/xaxa/edge/tree/self
COPY proftpd.conf /etc/proftpd/proftpd.conf
COPY vsftpd.conf /etc/vsftpd/vsftpd.conf
