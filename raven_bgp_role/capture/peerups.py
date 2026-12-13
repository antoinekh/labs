"""Lists the Peer Up messages in the newest capture and writes each one to /captures/peerup-<n>-<peer>.bmp."""
import glob
import ipaddress
import struct
import sys

MSG_PEER_UP = 3
ROLES = {0: "provider", 1: "rs", 2: "rs-client", 3: "customer", 4: "peer"}


def open_role(msg: bytes) -> str:
    """The BGP Role capability of one OPEN message, or '-' when it has none."""
    opt_len = msg[28]
    params = msg[29:29 + opt_len]
    roles = []
    off = 0
    while off + 2 <= len(params):
        ptype, plen = params[off], params[off + 1]
        value = params[off + 2:off + 2 + plen]
        off += 2 + plen
        if ptype != 2:
            continue
        coff = 0
        while coff + 2 <= len(value):
            code, clen = value[coff], value[coff + 1]
            if code == 9:
                cap = value[coff + 2:coff + 2 + clen]
                roles.append(ROLES.get(cap[0], f"value {cap[0]}") if clen == 1 else f"length {clen}")
            coff += 2 + clen
    return ",".join(roles) or "-"


captures = sorted(glob.glob("/captures/[0-9]*.bmp"))
if not captures:
    sys.exit("no capture in /captures")
data = open(captures[-1], "rb").read()
print(f"{captures[-1]}")
print(f"{'N':>4}  {'PEER':<15} {'TYPE':<8} {'ASN':<6} {'SENT ROLE':<10} {'RECEIVED ROLE':<13} FILE")
off = n = 0
while off + 6 <= len(data):
    length = struct.unpack("!I", data[off + 1:off + 5])[0]
    msg = data[off:off + length]
    n += 1
    off += length
    if len(msg) < length or msg[5] != MSG_PEER_UP:
        continue
    peer_type = {0: "global", 1: "rd", 2: "local", 3: "loc-rib"}.get(msg[6], str(msg[6]))
    peer = ipaddress.ip_address(msg[6 + 26 - 4:6 + 26]) if not msg[7] & 0x80 else ipaddress.ip_address(msg[6 + 10:6 + 26])
    asn = struct.unpack("!I", msg[6 + 26:6 + 30])[0]
    sent = msg[6 + 42 + 20:]
    sent_len = struct.unpack("!H", sent[16:18])[0]
    received = sent[sent_len:]
    name = f"/captures/peerup-{n}-{peer}.bmp"
    open(name, "wb").write(msg)
    print(f"{n:>4}  {str(peer):<15} {peer_type:<8} {asn:<6} {open_role(sent):<10} {open_role(received):<13} {name}")
