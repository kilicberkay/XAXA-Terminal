#!/usr/bin/env python3
"""Kullanıcı modunda gecikme ekleyen TCP vekili (tc/root yerine). Her yönde sabit tek yön gecikmesi.
Kullanım: delay_proxy.py <dinleme-portu> <hedef-port> <tek-yön-ms>
"""
import asyncio, sys
lport, tport, delay = int(sys.argv[1]), int(sys.argv[2]), float(sys.argv[3]) / 1000

async def pipe(r, w):
    loop = asyncio.get_running_loop()
    q = asyncio.Queue()
    async def sender():
        while True:
            due, data = await q.get()
            if data is None:
                break
            dt = due - loop.time()
            if dt > 0:
                await asyncio.sleep(dt)
            w.write(data)
            await w.drain()
        w.close()
    t = asyncio.create_task(sender())
    while data := await r.read(1 << 16):
        q.put_nowait((loop.time() + delay, data))
    q.put_nowait((0, None))
    await t

async def handle(cr, cw):
    sr, sw = await asyncio.open_connection("127.0.0.1", tport)
    await asyncio.sleep(delay * 2)  # TCP el sıkışmasının bir RTT'si
    await asyncio.gather(pipe(cr, sw), pipe(sr, cw), return_exceptions=True)

async def main():
    srv = await asyncio.start_server(handle, "127.0.0.1", lport)
    print("hazır", flush=True)
    async with srv:
        await srv.serve_forever()
asyncio.run(main())
