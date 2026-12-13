"""BMP listener that writes each session it accepts to /captures/<UTC time>-<n>.bmp, as raw bytes."""
import itertools
import socket
import threading
import time

counter = itertools.count(1)


def serve(conn: socket.socket, path: str) -> None:
    with conn, open(path, "wb") as f:
        while data := conn.recv(65536):
            f.write(data)
            f.flush()


srv = socket.create_server(("0.0.0.0", 11019))
print("listening on 11019", flush=True)
while True:
    conn, peer = srv.accept()
    path = f"/captures/{time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())}-{next(counter)}.bmp"
    print(f"session from {peer[0]}: {path}", flush=True)
    threading.Thread(target=serve, args=(conn, path), daemon=True).start()
