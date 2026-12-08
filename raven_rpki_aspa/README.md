# raven_rpki_aspa

A containerlab lab that shows RPKI route origin validation (ROV) and ASPA path verification on the routes of your own router, with [RAVEN](https://github.com/nokia-steward/bgp-routing-security-monitor). Our border router sends its pre-policy and post-policy Adj-RIB-In and its Loc-RIB to RAVEN over BMP; RAVEN validates every route against a small local RPKI data set, exports Prometheus metrics and sends alerts to a webhook. A script turns on a route leak, a hijack of our prefix, ROV enforcement and BGP Roles (RFC 9234).

Blog post: [BGP security: RPKI ROV and ASPA visibility](https://blog.antoinekh.dev/posts/bgp-security-rpki-rov-aspa-visibility/).

Tested in December 2026 with RAVEN 0.5.0 (released on 28 November 2026), FRR 10.7.1 for our routers, Nokia SR Linux 26.3.2 for the external networks, NLnet Labs RTRTR 0.3.3 as the RTR cache, Prometheus 3.11.3 and Grafana 12.4.13. RAVEN 0.5.0 implements draft-ietf-sidrops-aspa-verification-24; the latest revision on 3 December 2026 is -32.

## Topology

```text
                    ┌── transit  AS64501 (SR Linux) ──┐
  RAVEN ◄── BMP ── border ── peer AS64502 (SR Linux)  internet AS64504 (FRR)
    ▲       AS64500 (FRR)                              │  origins of the test prefixes
    │         │     └── customer AS64503 (SR Linux) ───┘
    │        RTR
    └─ RTR ─ RTRTR (rpki/rpki.json)

  RAVEN ──► Prometheus ──► Grafana        RAVEN ──► webhook listener (alerts)
```

## RPKI data

`rpki/rpki.json`, served by RTRTR. Routinator 0.15.1 does not apply the ASPA assertions of a SLURM file (its source has `// XXX ASPA assertions.` there), and StayRTR 0.6.4 refuses RTR version 2, so the lab uses RTRTR with a JSON file.

| Prefix | Announced by | ROA | ASPA on the path | Posture at start |
| --- | --- | --- | --- | --- |
| `192.0.2.0/26` | AS64510 | AS64510 | AS64510 → AS64504 → AS64501 | `secured` |
| `192.0.2.64/26` | AS64511 | AS64511 | none for AS64511 | `origin-only` |
| `192.0.2.128/26` | AS64510 | none | AS64510 → AS64504 → AS64501 | `path-only` |
| `192.0.2.192/26` | AS65536 | none | none | `unverified` |
| `198.51.100.0/26` | AS65538 | AS65537 | none | `origin-invalid` (`invalid_origin`) |
| `198.51.100.64/26` | AS65539 | AS65539, max 26 | none | `origin-only` |
| `198.51.100.64/27` | AS65539 | AS65539, max 26 | none | `origin-invalid` (`invalid_length`) |
| `198.51.100.128/26` | AS65540 | AS0 | none | `origin-invalid` (`invalid_as0`) |
| `198.51.100.192/27` | AS64503 (customer) | AS64503 | one hop | `secured` |
| `198.51.100.224/27` | AS64502 (peer) | AS64502 | one hop | `secured` |
| `203.0.113.0/24` | AS64500 (us) | AS64500 | empty AS_PATH | `origin-only` |

ASPA records: AS64500 → AS64501; AS64502 → AS64501; AS64503 → AS64500, AS64504; AS64504 → AS64501; AS64510 → AS64504.

RAVEN gets the role of each neighbor AS in `raven/raven.yaml` (`validation.aspa-peers`): AS64501 provider (downstream procedure), AS64502 peer, AS64503 customer (upstream procedure).

## Run

Containerlab needs root or the `clab_admins` group.

```bash
containerlab deploy -t raven_rpki_aspa.clab.yml
./scenario.sh status            # 4 BMP peers up, 8 VRPs, RTR version 2
./scenario.sh routes            # every route, pre-policy and Loc-RIB
containerlab destroy -t raven_rpki_aspa.clab.yml --cleanup
```

The SR Linux nodes take about a minute to establish BGP. RAVEN is ready when `raven status` lists the Loc-RIB with 11 routes.

`./scenario.sh --help` lists the events:

| Command | Effect |
| --- | --- |
| `./scenario.sh leak on` | The customer exports the routes of AS64504 to us (policy `LEAK`). The border prefers customer routes, so the leaked paths become the best paths: `path-suspect`, failing hop `64504->64503` |
| `./scenario.sh hijack on` | The peer originates `203.0.113.128/25`, a more specific of our prefix: `origin-invalid` in both views, alert `my-prefix-hijacked` |
| `./scenario.sh rov on` | The border drops RPKI invalid routes from every eBGP neighbor (`route-map FROM-* deny 5`, `match rpki invalid`). The Loc-RIB has no invalid route left; the pre-policy view keeps them; the leak stays |
| `./scenario.sh role on` | `local-role provider` on the two FRR sessions to the customer (AS64504 and our border), then a reset of both sessions. AS64504 adds the OTC attribute to the routes it sends to the customer; SR Linux passes it on as an unknown transitive attribute; our border drops OTC routes from the customer. The leak leaves the post-policy view and the Loc-RIB, and stays `path-suspect` in the pre-policy view |

Each event takes `off` to revert it.

## Results

The run of 3 December 2026, in `results/`: baseline, then the leak, the hijack and ROV enforcement, about three minutes apart. The post-policy view and BGP Roles come after, on top of the three events.

| File | Content |
| --- | --- |
| `01-baseline.txt` | `raven status`, every route, `what-if --reject-invalid --rib loc-rib`, `audit --rib loc-rib` |
| `02-leak.txt` | `path-suspect` routes, one leaked Loc-RIB route in JSON, the ASPA record of AS64504 |
| `03-hijack.txt` | The routes in `203.0.113.0/24`, `raven validate` and the Loc-RIB route in JSON |
| `04-rov-on.txt` | `raven status`, the `origin-invalid` routes (pre-policy only), the Loc-RIB `path-suspect` routes |
| `05-alerts.txt` | Every alert the webhook listener received |
| `06-metrics.txt` | RAVEN's metrics at the end of the run |
| `07-post-policy.txt` | The post-policy view with the leak, the hijack and ROV on, and `raven_routes_total` for the three views |
| `08-bgp-role.txt` | BGP Roles on: the OTC attribute at the customer, the border's paths for `192.0.2.0/26`, the `path-suspect` routes per view |

What the run shows:

- **Before enforcement**, `what-if` on the Loc-RIB gives 3 of 11 best paths rejected, one per reason. `198.51.100.64/27` has the valid `/26` as covering route; the two others have none.
- **The leak** moves five best paths to the customer. ROV stays Valid or NotFound; ASPA is Invalid at hop `64504->64503`. The transit paths stay in the pre-policy view.
- **The hijack** wins by longest match. ROV is Invalid, ASPA is Valid (one hop). `my-prefix-hijacked` fires once per RIB.
- **ROV enforcement** removes the invalid routes from the Loc-RIB, 12 to 8 routes. The 7 invalid routes stay visible in the pre-policy view, the hijack included. The 5 leaked best paths stay.
- **The post-policy view** has no invalid route: pre-policy minus post-policy is what ROV removed, per neighbor. It also keeps the transit path behind each leaked best path.
- **BGP Roles** stop the leak at our border, although the customer in the middle does not support roles. RAVEN still shows the 5 leaked routes in the pre-policy view.

## Commands

```bash
r() { docker exec clab-raven-rpki-aspa-raven raven --address 127.0.0.1:11020 "$@"; }
r status
r routes --rib loc-rib --format wide
r routes --posture path-suspect --format json | jq '.[] | {prefix, rib, as_path, aspa_failing_hop}'
r routes --prefix 198.51.100.64/27 --match covering
r validate --prefix 203.0.113.128/25
r aspa --asn 64504
r what-if --reject-invalid --rib loc-rib
r audit --router 172.31.94.21 --rib loc-rib
r routes --rib post-policy --format wide
docker logs clab-raven-rpki-aspa-webhook            # alerts
curl -s 172.31.94.10:9595/metrics | grep ^raven_    # RAVEN metrics
curl -s 172.31.94.15:9101/metrics                    # one series per flagged route
docker exec clab-raven-rpki-aspa-border vtysh -c 'show bmp' -c 'show rpki prefix-table'
docker exec clab-raven-rpki-aspa-customer sr_cli -d 'show network-instance default protocols bgp neighbor'
```

`audit` and `what-if` read the pre-policy Adj-RIB-In by default: add `--rib loc-rib` for the best paths.

## Monitoring

Prometheus scrapes RAVEN (`raven_*`) and the exporter (`raven_prefix_info`, `raven_export_up`, `raven_prefix_truncated`). Grafana is provisioned from `monitoring/grafana/`: open `http://172.31.94.14:3000/d/raven-rpki-aspa/`. The dashboard has the feed health, the routes per posture in the Loc-RIB and in the pre-policy view, the flagged routes over time, the posture changes by cause, the ASPA results, and the table of flagged routes.

The exporter is for the flagged postures only: one series per route of a full table is too many for Prometheus, and a new AS_PATH makes a new series.

## Notes

- **FRR BMP.** `-M bmp -M rpki` in `configs/daemons`. Each eBGP session has `soft-reconfiguration inbound`: without it, FRR keeps no Adj-RIB-In, so it sends only End-of-RIB markers to a new BMP station in pre-policy mode. A `bmp monitor` line added to a live BMP session sends no existing routes: remove and add the `bmp connect` line to reconnect.

  ```text
  router bgp 64500
   bmp targets raven
    bmp monitor ipv4 unicast pre-policy
    bmp monitor ipv4 unicast post-policy
    bmp monitor ipv4 unicast loc-rib
    bmp connect 172.31.94.10 port 11019 min-retry 1000 max-retry 5000
   exit
  ```

- **FRR BGP Roles.** A new `local-role` applies only after a session reset (`clear bgp <neighbor>`); a soft reset is not enough. Without a role from the other side (SR Linux here), the session stays up and the local role still applies the OTC rules.
- **RAVEN views.** The default view of `raven routes` and `raven status` is pre-policy plus Loc-RIB: name the post-policy view with `--rib post-policy`.
- **SR Linux.** `sr_cli -ec` reads `set` and `delete` commands from its input and commits when the input ends: do not add `commit now`. eBGP needs an import and an export policy (`ebgp-default-policy` rejects everything by default). The transit exports BGP routes only (`EXPORT-BGP`), so that its link subnets do not show up.
- **Management network.** `172.31.94.0/24`. Change it in `raven_rpki_aspa.clab.yml`, `raven/raven.yaml`, `monitoring/`, `exporter/exporter.py` and `configs/border/frr.conf` if it overlaps a local Docker network.
