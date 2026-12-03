"""R1 only: a local TCP relay between the Supabase CLI and the local Docker DB.

Gives the CLI a port it does not recognise as the local stack (so it takes the
same remote path as production), and lets R1 cut the connection: SIGKILL the
relay to close both sides, or SIGSTOP it for a silent network drop.
Usage: python3 -I tcp-proxy.py LISTEN_PORT TARGET_PORT  (both on 127.0.0.1)
"""
import asyncio
import sys


async def pipe(reader, writer):
    try:
        while data := await reader.read(65536):
            writer.write(data)
            await writer.drain()
    finally:
        writer.close()


async def handle(client_reader, client_writer, target_port):
    server_reader, server_writer = await asyncio.open_connection('127.0.0.1', target_port)
    await asyncio.gather(pipe(client_reader, server_writer), pipe(server_reader, client_writer),
                         return_exceptions=True)


async def main(listen_port, target_port):
    server = await asyncio.start_server(lambda r, w: handle(r, w, target_port), '127.0.0.1', listen_port)
    async with server:
        await server.serve_forever()


if __name__ == '__main__':
    asyncio.run(main(int(sys.argv[1]), int(sys.argv[2])))
