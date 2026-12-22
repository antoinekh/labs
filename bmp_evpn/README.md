# bmp_evpn

An EVPN-VXLAN fabric that you can query. Two FRR route reflectors stream every EVPN route over BMP, and a database keeps the history: where a MAC address is, where it was, and which server lost a link. Lab of the post [Watching an EVPN fabric with BMP](https://blog.antoinekh.dev/posts/bmp-evpn-monitoring/).

```text
   spine1, spine2, relay ──BMP──► GoBMP ──► Kafka ──► ClickHouse ──► Grafana

        spine1 ──relay── spine2     spines: route reflectors, iBGP l2vpn evpn over OSPF
          │  ╲          ╱   │       relay: receives every route, announces none
        leaf1   leaf2   leaf3       VTEPs 10.0.0.11 to 10.0.0.13, VRF RED (L3VNI 1000)
           ╲    ╱  │     │  ╲
            h1     h4    h2   h3    h1: one link to leaf1 and one to leaf2
```

Every leaf connects to both spines, and it is the gateway of its hosts (`.1` in each subnet). The spines send three BMP views: pre-policy, post-policy and Loc-RIB. The relay shows how to monitor a fabric whose routers cannot export EVPN over BMP.

| VNI | VLAN | Subnet | Hosts |
| --- | --- | --- | --- |
| 110 | 10 | 10.10.10.0/24 | h1 `.11`, h2 `.12`, h4 `.14` |
| 120 | 20 | 10.20.20.0/24 | h3 `.13` |

The MAC address of a host ends like its IP address: h1 is `02:00:00:00:00:11`.

## Start the lab

You need a Linux host (amd64) with Docker and [containerlab](https://containerlab.dev/install/), about 2 GB of free memory, 5 GB of disk, and Internet access for the first start. No image needs a license.

```bash
git clone https://github.com/antoinekh/labs.git
cd labs/bmp_evpn

# Once: build GoBMP, which has no recent release, and download the ClickHouse plugin of Grafana.
docker build -t bmp-evpn/gobmp:193201e gobmp
curl -sLo plugin.zip 'https://grafana.com/api/plugins/grafana-clickhouse-datasource/versions/4.25.0/download?os=linux&arch=amd64'
unzip -q plugin.zip -d grafana/plugins/ && rm plugin.zip

containerlab deploy -t bmp_evpn.clab.yml
./scenario.sh traffic     # the hosts send traffic, so the leaves learn and announce them
./scenario.sh status      # the BGP and BMP sessions, and the routes in the database
```

The lab is ready when `status` shows routes of types 1 to 5 for `spine1`, `spine2` and `relay`.

Open the dashboard at <http://localhost:3300/d/bmp-evpn/>. If the lab runs on another machine, open a tunnel first: `ssh -L 3300:localhost:3300 <host>`.

## Redo the post

Run `./scenario.sh traffic` first: a leaf forgets a host that stays silent for a few minutes. `on` starts an event and `off` reverts it. Each command also prints what the database received. After `mac-flap`, wait a minute and run `traffic` again: the leaves need that time to learn h4 with its own MAC address.

| Section of the post | Command | Look at this dashboard row |
| --- | --- | --- |
| The fabric now | `./scenario.sh status` | Fabric now, Top |
| Where is this IP address connected? | Type an IP address in the dashboard | Find a host |
| How big is the fabric, and how fast does it grow? | `./scenario.sh scale-demo on`, then select the router `simulation` | Scale |
| Where did this MAC address go? | `./scenario.sh mac-move on`, then `off`: h4 takes the MAC address of h2 | Changes, MAC moves |
| The same MAC address on two hosts | `./scenario.sh mac-flap` | Top, flapping MAC addresses |
| Which server lost a link? | `./scenario.sh es-link on`: leaf1 loses its link to h1 | Layer 2, Ethernet Segments |
| Which leaf went down, and what left with it? | `./scenario.sh leaf3 on` | BGP and BMP health |
| What did the policy drop? | `./scenario.sh filter on`: spine1 refuses 198.51.100.0/24 from leaf3 | Layer 3 and policy |
| Routers without EVPN BMP: an FRR relay | `./scenario.sh relay`, then select the router `relay` | All |

After `leaf3 on`, select the router `relay` to see the routes that left with leaf3. The spines keep them in their Loc-RIB, because FRR 10.7.1 sends no withdraw for them; the fix is merged for FRR 10.8 ([PR #23532](https://github.com/FRRouting/frr/pull/23532)).

The output of each event is in [`results/`](results/README.md), to compare with yours.

## Ask your own questions

`./scenario.sh sql "<query>"` runs a query. Two views are enough to start: `evpn_rib` has the routes now, and `evpn_log` has every announcement and withdraw.

**Where is this host?**

```sql
SELECT ip, mac, vlan, groupArray(vtep) AS vteps
FROM evpn_rib
WHERE router = 'spine1' AND rib = 'loc-rib' AND route_type = 2 AND ip = '10.10.10.12'
GROUP BY ip, mac, vlan
```

For h1, search by MAC address to see both leaves. A leaf announces the IP address of a host only while it knows it from ARP, so the IP address of h1 can show one leaf only.

**Where was this MAC address at a given time?** Keep the last event of each route before that time, and only the routes that were not withdrawn.

```sql
SELECT mac, ip, vtep
FROM evpn_log
WHERE router = 'spine1' AND rib = 'loc-rib' AND mac = '02:00:00:00:00:12' AND received <= '2026-12-23 03:00:00'
GROUP BY mac, ip, vtep, route_key
HAVING argMax(action, seq) = 'add'
```

**Which servers run on one link?** Try it after `es-link on`.

```sql
SELECT esi, groupArray(vtep) AS leaves
FROM evpn_rib
WHERE router = 'spine1' AND rib = 'loc-rib' AND route_type = 4
GROUP BY esi
HAVING count() = 1
```

**Which hosts depend on leaf3 alone?** The list to read before you drain it.

```sql
SELECT mac, ip, any(vtep) AS only_leaf
FROM evpn_rib
WHERE router = 'spine1' AND rib = 'loc-rib' AND route_type = 2 AND ip IS NOT NULL
GROUP BY mac, ip
HAVING uniqExact(vtep) = 1 AND only_leaf = 'leaf3'
```

**What changed in the last ten minutes?**

```sql
SELECT vtep, route_type, action, count() AS events
FROM evpn_log
WHERE router = 'spine1' AND rib = 'loc-rib' AND received > now() - INTERVAL 10 MINUTE
GROUP BY ALL
ORDER BY ALL
```

## Go further

| To see | Command |
| --- | --- |
| A next hop that spine1 cannot reach | `./scenario.sh nexthop on` |
| The relay without routes to the VTEPs | `./scenario.sh relay-nexthop on` |
| The pre-policy view of FRR 10.7.1 without `soft-reconfiguration inbound` | `./scenario.sh softreconf on` |
| Your change of `clickhouse/schema.sql` on the events already in Kafka | `./scenario.sh replay` |

| To understand | Read |
| --- | --- |
| The tables, a real BMP message of each type in JSON, and the BMP counters | [`docs/data.md`](docs/data.md) |
| Why each setting is there, and what happens without it | [`docs/design.md`](docs/design.md) |
| What the runs show, with the recorded output | [`results/`](results/README.md) |

| To change | File |
| --- | --- |
| The topology and the versions | `bmp_evpn.clab.yml` |
| The routers and the data plane of the leaves | `configs/` |
| The database | `clickhouse/schema.sql` |
| The dashboard | `grafana/dashboard.py`, then `python3 grafana/dashboard.py grafana/dashboards/bmp-evpn.json` |

## Stop the lab

```bash
containerlab destroy -t bmp_evpn.clab.yml --cleanup   # the data of Kafka and ClickHouse goes with it
```

Tested in December 2026 with containerlab 0.83.0, FRR 10.7.1, GoBMP at commit `193201e`, Kafka 4.4.0, ClickHouse 26.8, Grafana 12.4.13 and its ClickHouse plugin 4.25.0.
