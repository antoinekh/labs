#!/usr/bin/env python3
"""Serves one Prometheus series per flagged route, read from the RAVEN API.

RAVEN's own metrics count routes per posture. This exporter adds which routes:
a series per origin-invalid or path-suspect route, with its prefix, AS_PATH and
reasons as labels. It is meant for the flagged postures only: a series per
route of a full table would be far too many for Prometheus.
"""

import http.server
import json
import os
import urllib.request
from dataclasses import dataclass

RAVEN_API = os.environ.get("RAVEN_API", "http://172.31.94.10:11020/api/v1")
PORT = 9101
POSTURES = os.environ.get("RAVEN_EXPORT_POSTURES", "origin-invalid,path-suspect").split(",")
MAX_SERIES = int(os.environ.get("RAVEN_EXPORT_MAX_SERIES", "20000"))


@dataclass
class Scrape:
    lines: list[str]
    up: bool
    truncated: bool


def escape(value: object) -> str:
    return str(value).replace("\\", "\\\\").replace('"', '\\"').replace("\n", " ")


def route_labels(route: dict) -> dict[str, object]:
    as_path = route.get("as_path") or []
    hop = route.get("aspa_failing_hop") or {}
    return {
        "prefix": route.get("prefix", ""),
        "rib": route.get("rib", ""),
        "peer": route.get("peer", ""),
        "peer_asn": route.get("peer_asn", ""),
        # The neighbor AS: for a Loc-RIB route it is the eBGP neighbor that sent the best path.
        "neighbor_as": as_path[0] if as_path else "",
        "origin_asn": route.get("origin_asn", ""),
        "as_path": " ".join(str(asn) for asn in as_path),
        "rov": route.get("rov", ""),
        "rov_reason_code": route.get("rov_reason_code", ""),
        "aspa": route.get("aspa", ""),
        "aspa_failing_hop": f"{hop['customer_asn']}->{hop['provider_asn']}" if hop else "",
        "posture": route.get("posture", ""),
    }


def scrape() -> Scrape:
    lines = [
        "# HELP raven_prefix_info One series per flagged route, value 1.",
        "# TYPE raven_prefix_info gauge",
    ]
    count = 0
    for posture in POSTURES:
        # The default view holds the pre-policy Adj-RIB-In and the Loc-RIB.
        url = f"{RAVEN_API}/routes?posture={posture}"
        try:
            with urllib.request.urlopen(url, timeout=10) as resp:
                routes = json.load(resp)
        except (OSError, ValueError):
            return Scrape(lines=lines, up=False, truncated=False)
        for route in routes:
            if count >= MAX_SERIES:
                return Scrape(lines=lines, up=True, truncated=True)
            labels = ",".join(f'{key}="{escape(value)}"' for key, value in route_labels(route).items())
            lines.append(f"raven_prefix_info{{{labels}}} 1")
            count += 1
    return Scrape(lines=lines, up=True, truncated=False)


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        if self.path != "/metrics":
            self.send_response(404)
            self.end_headers()
            return
        result = scrape()
        body = "\n".join(
            result.lines
            + [
                "# TYPE raven_export_up gauge",
                f"raven_export_up {int(result.up)}",
                "# TYPE raven_prefix_truncated gauge",
                f"raven_prefix_truncated {int(result.truncated)}",
            ]
        ) + "\n"
        self.send_response(200)
        self.send_header("Content-Type", "text/plain; version=0.0.4")
        self.end_headers()
        self.wfile.write(body.encode())

    def log_message(self, format: str, *args: object) -> None:
        pass


if __name__ == "__main__":
    print(f"serving /metrics on :{PORT} from {RAVEN_API}", flush=True)
    http.server.ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
