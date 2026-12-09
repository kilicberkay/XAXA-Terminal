# OpenSSH server for end-to-end tests (CI e2e job): password + public key, SFTP, TCP forwarding.
# Listens on 127.0.0.1:2222 on the host network. Dropbear (interop, OpenSSH's sftp-server) shares the image. No 2FA (keyboard-interactive OTP) here; the in-process server covers it.
FROM alpine:3.20
ARG PASSWORD=test-password
RUN apk add --no-cache openssh openssh-sftp-server dropbear xauth xeyes xdpyinfo \
 && ssh-keygen -A \
 && adduser -D -s /bin/sh xaxa \
 && echo "xaxa:${PASSWORD}" | chpasswd \
 && mkdir -m 700 /home/xaxa/.ssh \
 && chown -R xaxa:xaxa /home/xaxa/.ssh
# Permission error scenario: ~/denied is owned by root (user cannot write). Symlink scenario: ~/e2e-links;
# links are created after chown so chown -R does not change the link targets.
RUN mkdir -m 755 /home/xaxa/denied \
 && mkdir -p /home/xaxa/e2e-links/sub \
 && echo hello > /home/xaxa/e2e-links/normal.txt \
 && chown -R xaxa:xaxa /home/xaxa/e2e-links \
 && ln -s /etc /home/xaxa/e2e-links/dir-link \
 && ln -s /etc/hostname /home/xaxa/e2e-links/file-link \
 && ln -s /missing /home/xaxa/e2e-links/dangling
# Edge cases (lab.rs): ~/edge/many has 5000 entries; ~/edge/tree has a symlink loop and a folder the user cannot read.
RUN mkdir -p /home/xaxa/edge/many /home/xaxa/edge/tree/ok /home/xaxa/edge/tree/locked \
 && cd /home/xaxa/edge/many && seq 5000 | sed 's/^/f/' | xargs touch \
 && echo ok > /home/xaxa/edge/tree/ok/a.txt && echo secret > /home/xaxa/edge/tree/locked/s.txt \
 && chown -R xaxa:xaxa /home/xaxa/edge && chmod 700 /home/xaxa/edge/tree/locked \
 && chown -R root:root /home/xaxa/edge/tree/locked \
 && ln -s .. /home/xaxa/edge/tree/ok/up && ln -s . /home/xaxa/edge/tree/self
COPY sshd_config /etc/ssh/sshd_config
CMD ["/usr/sbin/sshd", "-D", "-e"]
