#!/usr/bin/env python3
"""Minimal real FTPS (explicit TLS) server for the protocol lab, backed by a local directory.

Good mode: control and data connections use the same certificate.
Bad-data mode: control uses --cert/--key while every data connection uses --data-cert/--data-key.
"""
import argparse

from OpenSSL import SSL
from pyftpdlib.authorizers import DummyAuthorizer
from pyftpdlib.handlers import TLS_DTPHandler, TLS_FTPHandler
from pyftpdlib.servers import FTPServer


def make_context(cert, key):
    ctx = SSL.Context(SSL.SSLv23_METHOD)
    ctx.use_certificate_chain_file(cert)
    ctx.use_privatekey_file(key)
    return ctx


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--port", type=int, required=True)
    p.add_argument("--root", required=True)
    p.add_argument("--cert", required=True)
    p.add_argument("--key", required=True)
    p.add_argument("--data-cert")
    p.add_argument("--data-key")
    p.add_argument("--user", default="xaxa")
    p.add_argument("--password", default="test-password")
    args = p.parse_args()

    authorizer = DummyAuthorizer()
    authorizer.add_user(args.user, args.password, args.root, perm="elradfmwMT")

    class Handler(TLS_FTPHandler):
        certfile = args.cert
        keyfile = args.key
        tls_control_required = False
        tls_data_required = True
        passive_ports = range(30060, 30080)

    if args.data_cert:
        data_ctx = make_context(args.data_cert, args.data_key or args.data_cert)

        class SplitDataHandler(TLS_DTPHandler):
            def secure_connection(self, _ssl_context):
                super().secure_connection(data_ctx)

        Handler.dtp_handler = SplitDataHandler

    Handler.authorizer = authorizer
    Handler.banner = "220 XAXA FTPS lab ready."
    server = FTPServer(("127.0.0.1", args.port), Handler)
    server.max_cons = 128
    server.max_cons_per_ip = 64
    server.serve_forever()


if __name__ == "__main__":
    main()
