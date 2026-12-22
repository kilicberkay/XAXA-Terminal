# X11 desktop for the RDP (FreeRDP shadow) and VNC (x11vnc) protocol lab services.
# lrzsz is here for the ZMODEM test (not packaged in Alpine).
# Both show an ffplay testsrc2 pattern so clients receive changing frames. The RDP shadow server
# authenticates credentials over TLS against PAM (user xaxa / test-password).
FROM ubuntu:24.04

ARG PASSWORD=test-password
ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates freerdp3-shadow-x11 xvfb x11vnc ffmpeg netcat-openbsd \
      libpam-modules libpam-runtime lrzsz \
 && rm -rf /var/lib/apt/lists/* \
 && useradd -m -s /bin/sh xaxa \
 && echo "xaxa:${PASSWORD}" | chpasswd \
 && printf 'auth required pam_unix.so\naccount required pam_unix.so\n' > /etc/pam.d/lightdm \
 && x11vnc -storepasswd "${PASSWORD}" /etc/x11vnc.pass

COPY start-rdp.sh start-vnc.sh /usr/local/bin/
RUN chmod +x /usr/local/bin/start-rdp.sh /usr/local/bin/start-vnc.sh

EXPOSE 3390 5900
