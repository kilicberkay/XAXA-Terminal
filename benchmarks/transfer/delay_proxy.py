#!/usr/bin/env python3
"""Gecikme vekili (root/tc gerektirmez): her yönde her baytı sabit süre geciktirir, sırayı korur.

Kullanım: delay_proxy.py <dinlenecek port> <hedef host:port> <tek yön gecikme ms>
RTT ~= 2 x gecikme. Bant genişliği sınırlanmaz; TCP pencere davranışı gerçek WAN'ın yerini tutmaz,
yalnız istek-yanıt tur sayısının (pipelining, dosya başına tur) etkisini görünür kılar.
"""
import asyncio, sys, time


async def pipe(reader, writer, delay):
    q = asyncio.Queue()

    async def pump_in():
        while data := await reader.read(1 << 16):
            q.put_nowait((time.monotonic() + delay, data))
        q.put_nowait((time.monotonic() + delay, b""))

    async def pump_out():
        while True:
            due, data = await q.get()
            wait = due - time.monotonic()
            if wait > 0:
                await asyncio.sleep(wait)
            if not data:
                break
            writer.write(data)
            await writer.drain()
        writer.close()

    await asyncio.gather(pump_in(), pump_out(), return_exceptions=True)


async def main():
    lport, target, ms = int(sys.argv[1]), sys.argv[2], float(sys.argv[3])
    th, tp = target.rsplit(":", 1)
    delay = ms / 1000

    async def handle(cr, cw):
        sr, sw = await asyncio.open_connection(th, int(tp))
        await asyncio.gather(pipe(cr, sw, delay), pipe(sr, cw, delay))

    srv = await asyncio.start_server(handle, "127.0.0.1", lport)
    print(f"vekil 127.0.0.1:{lport} -> {target}, tek yön {ms} ms", flush=True)
    await srv.serve_forever()


asyncio.run(main())
