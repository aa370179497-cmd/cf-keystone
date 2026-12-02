#!/usr/bin/env python3
# Box-side standing tunnel agent.
# Keeps a pool of WebSocket connections up to the rendezvous point.
# When a pooled connection receives its first byte, it is claimed:
# the agent opens a local TCP connection to the box's SOCKS door and
# pipes bytes both ways until either side ends. Connections are
# single-use; a spent slot is replaced with a fresh connection.
import asyncio
import os
import sys
import time

try:
    import websockets
except ImportError:
    print("websockets module missing", flush=True)
    sys.exit(1)

URL = os.environ.get("RELAY_URL", "")
KEY = os.environ.get("RELAY_KEY", "")
SOCKS_HOST = os.environ.get("SOCKS_HOST", "127.0.0.1")
SOCKS_PORT = int(os.environ.get("SOCKS_PORT", "29341"))
POOL = int(os.environ.get("POOL", "6"))


def log(msg):
    print(time.strftime("%H:%M:%S"), msg, flush=True)


async def serve_once():
    """One pooled connection's lifetime."""
    try:
        kw = {"additional_headers": {"x-k": KEY}, "ping_interval": 20, "ping_timeout": 20,
              "max_size": None}
        try:
            ws = await websockets.connect(URL, **kw)
        except TypeError:
            kw["extra_headers"] = kw.pop("additional_headers")
            ws = await websockets.connect(URL, **kw)
    except Exception as e:
        log(f"connect failed: {e!r}")
        await asyncio.sleep(3)
        return

    queue = asyncio.Queue()

    async def receiver():
        try:
            async for msg in ws:
                if isinstance(msg, str):
                    msg = msg.encode()
                await queue.put(msg)
        except Exception:
            pass
        finally:
            await queue.put(None)

    recv_task = asyncio.ensure_future(receiver())
    try:
        first = await queue.get()
        if first is None:
            return
        # Claimed: open the local door.
        try:
            reader, writer = await asyncio.open_connection(SOCKS_HOST, SOCKS_PORT)
        except Exception as e:
            log(f"local door failed: {e!r}")
            try:
                await ws.close()
            except Exception:
                pass
            return
        log("session up")

        async def ws_to_tcp():
            writer.write(first)
            await writer.drain()
            while True:
                item = await queue.get()
                if item is None:
                    break
                writer.write(item)
                await writer.drain()

        async def tcp_to_ws():
            while True:
                data = await reader.read(65536)
                if not data:
                    break
                await ws.send(data)

        t1 = asyncio.ensure_future(ws_to_tcp())
        t2 = asyncio.ensure_future(tcp_to_ws())
        done, pending = await asyncio.wait({t1, t2}, return_when=asyncio.FIRST_COMPLETED)
        for t in pending:
            t.cancel()
        try:
            writer.close()
        except Exception:
            pass
        try:
            await ws.close()
        except Exception:
            pass
        log("session down")
    finally:
        recv_task.cancel()
        try:
            await ws.close()
        except Exception:
            pass


async def slot():
    while True:
        try:
            await serve_once()
        except Exception as e:
            log(f"slot error: {e!r}")
            await asyncio.sleep(2)


async def main():
    if not URL or not KEY:
        print("RELAY_URL / RELAY_KEY not set", flush=True)
        sys.exit(1)
    log(f"agent starting, pool={POOL}")
    await asyncio.gather(*[slot() for _ in range(POOL)])


if __name__ == "__main__":
    asyncio.run(main())
