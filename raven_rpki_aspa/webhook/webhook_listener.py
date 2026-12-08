#!/usr/bin/env python3
"""Prints each RAVEN alert it receives, one block per alert.

Stands in for a chat or paging integration: point a real one at the same
payload once the alerts are trusted.
"""

import http.server
import json
import sys
import threading
from datetime import datetime, timezone

PORT = 9999

# The server is threaded: without one lock, two alerts interleave their lines.
OUT_LOCK = threading.Lock()

# Payload keys shown in the alert header, in display order.
FIELDS: list[tuple[str, str]] = [
    ("Rule", "rule_name"),
    ("Prefix", "prefix"),
    ("Posture", "new_posture"),
    ("Was", "old_posture"),
    ("Origin AS", "origin_asn"),
    ("RIB", "rib"),
    ("Peer", "peer_addr"),
    ("Peer AS", "peer_asn"),
    ("ROV", "rov_state"),
    ("ASPA", "aspa_state"),
]


class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self) -> None:
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        self.send_response(200)
        self.end_headers()
        try:
            alert = json.loads(body)
        except json.JSONDecodeError:
            print(f"not JSON: {body[:200]!r}", flush=True)
            return
        now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        lines = [f"--- alert {now}"]
        lines += [f"  {label:<10} {alert[key]}" for label, key in FIELDS if alert.get(key) not in (None, "")]
        lines.append(f"  raw        {json.dumps(alert, sort_keys=True)}")
        with OUT_LOCK:
            sys.stdout.write("\n".join(lines) + "\n")
            sys.stdout.flush()

    def log_message(self, format: str, *args: object) -> None:
        pass


if __name__ == "__main__":
    print(f"listening on :{PORT}", flush=True)
    http.server.ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
