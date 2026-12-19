# Real FTPS lab server (pyftpdlib over OpenSSL): explicit TLS (FTPES) with password auth.
# The bad data-cert variant presents a different certificate on data connections only, to test
# that the pinned control certificate is not trusted for the data connection (D5).
FROM alpine:3.20

RUN apk add --no-cache python3 py3-pyftpdlib py3-openssl openssl
COPY server.py entrypoint.sh /usr/local/bin/
RUN chmod +x /usr/local/bin/server.py /usr/local/bin/entrypoint.sh

EXPOSE 2991 2992
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
