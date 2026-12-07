#!/usr/bin/env python3
"""Delay proxy (no root/tc needed): delays every byte by a fixed time in each direction and preserves order.

Usage: delay_proxy.py <listen port> <target host:port> <one-way delay ms>
RTT ~= 2 x delay. Bandwidth is not limited; TCP window behavior does not replace a real WAN,
it only exposes the effect of the number of request-response round trips (pipelining, round trips per file).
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
    print(f"proxy 127.0.0.1:{lport} -> {target}, one-way {ms} ms", flush=True)
    await srv.serve_forever()


asyncio.run(main())
