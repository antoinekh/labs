# Design decisions and quirks

Why the lab is built this way, and what happens without each setting. Back to the [lab README](../README.md).

The comments of [`clickhouse/schema.sql`](../clickhouse/schema.sql) explain the parsing of the messages, the route key and the router names.

## Scope

| Decision | Why | Cost |
| --- | --- | --- |
| License-free images only: FRR, Kafka, ClickHouse, Grafana, network-multitool, and GoBMP built here | Anyone can run the lab | No vendor router. SR OS has BMP for EVPN and originates route types 6 to 8, but needs a license; SR Linux has no BMP |
| FRR 10.7.1, the latest release, not the master branch | The results describe a release | 10.7.1 has no Loc-RIB withdraw on a Peer Down. [`06-leaf3-down-frr-fix.txt`](../results/06-leaf3-down-frr-fix.txt) uses a build of the fix |
| Route types 1 to 5 only | The data center types. FRR drops types 6 to 11 on receipt (`bgp_nlri_parse_evpn`, the `default` case): an FRR route reflector neither reflects nor reports them | No multicast route types |
| BMP on the two route reflectors, not on the leaves | One session per reflector sees every leaf as a peer | The lab sees what reaches the reflectors: not what a leaf learns locally and does not advertise, nor what a leaf rejects |
| iBGP in one AS, route reflectors, OSPF underlay | The simplest fabric where one BMP tap sees everything | |
| An FRR relay next to the reflectors, while the reflectors keep their own BMP | The relay plays the BMP station of routers that cannot export EVPN; both feeds on the same events show what the relay loses | The relay appears as one more BGP peer in the BMP data of the spines |
| Policy on spine1 only (`route-map FROM-LEAF3 in`) | spine2 is the control: compare both spines in the filter and next-hop scenarios | |
| All three views (pre-policy, post-policy, Loc-RIB) on both spines | The post compares them | Three times the data. A production setup can keep Loc-RIB, or post-policy |

## FRR

| Setting | Where | Why | Without it |
| --- | --- | --- | --- |
| `-M bmp` in `bgpd_options` | `configs/daemons` | Loads the BMP module | `bmp targets` is an unknown command |
| `neighbor LEAVES soft-reconfiguration inbound` | spines | FRR builds the pre-policy view from the stored Adj-RIB-In, which exists only with this setting | The initial sync sends no pre-policy route, and each live pre-policy update arrives as a withdraw without attributes (`scenario.sh softreconf on`). The FRR documentation does not say it. Cost on FRR 10.7.1: the spines lose the PMSI Tunnel of received type 3 routes and reflect them as "No info", so a leaf can program its remote VTEPs with flooding disabled (`show evpn vni 110` shows `flood: -`, and `bridge fdb` has no `00:00:00:00:00:00` entry). Fixed by FRR PR #22896, not in a release yet |
| `no ip nht resolve-via-default` | spines | The containers have a management default route | Any next hop resolves through the management network: a route with a broken next hop looks valid, and the `nexthop` scenario shows nothing |
| `sysctl kernel.domainname=lab.example` before FRR starts | `cmd` of the `frr` group | A container keeps the domain name of the host, and `bgpd` sends it in the BGP FQDN capability, which BMP carries to the collector | The domain of your workstation ends up in Kafka and in ClickHouse. The `domainname` command in `frr.conf` does not change what `bgpd` sends |
| `bmp connect ... min-retry 1000 max-retry 10000` | spines | The spines reconnect a few seconds after a GoBMP restart | A longer wait for data after a collector restart |
| `bmp stats interval 10000` | spines | Statistics every ten seconds, including FRR's experimental 65531 (routes with an invalid next hop) | No statistics |
| `route-map FROM-LEAF3 permit 100`, empty, applied to leaf3 | spine1 | The scenarios add `deny 10` or `permit 20` entries in front of it, and the neighbor configuration does not change | |
| `evpn mh startup-delay 0` | leaves | After a start, FRR holds the Ethernet Segments down with protodown for a delay (three minutes by default). Protodown does not work on a bond in this setup | The ES routes come about three minutes after a deploy |
| `evpn mh uplink` | leaves, fabric links | FRR tracks the fabric links for EVPN multihoming | |
| `evpn mh es-id 1` and `evpn mh es-sys-mac 44:38:39:ff:00:01` | leaf1 and leaf2, `bond1` | The same values on both leaves give the same type 3 ESI, `03:44:38:39:ff:00:01:00:00:01` | Two different ESIs: no multihoming |
| `neighbor RELAY route-reflector-client` | spines | A reflector sends its client every route it selects. On a vendor router, this is the only change the relay needs | A plain iBGP peer receives no route that the reflector learned over iBGP |
| `neighbor SPINES route-map ADVERTISE-NOTHING out` | relay | The relay must never inject a route into the fabric | Nothing today (an iBGP peer does not re-advertise iBGP routes), but any later `network` or redistribution would reach the fabric |
| `neighbor SPINES soft-reconfiguration inbound` | relay | The same pre-policy rule as on the spines | No pre-policy view on the relay |
| OSPF on the relay, with `max-metric router-lsa administrative`, and `no ip nht resolve-via-default` | relay | The relay must resolve the VTEP next hops, and the fabric must never send traffic through it | Without the routes to the VTEPs, the relay sends pre-policy only (`scenario.sh relay-nexthop on`) |
| `advertise-all-vni` | leaves | FRR advertises every VNI it finds in the kernel | No type 2 and type 3 routes |
| `vrf RED` with `vni 1000`, and `advertise ipv4 unicast` and `advertise ipv6 unicast` in `router bgp 65000 vrf RED` with `redistribute connected` | leaves | Symmetric IRB and the type 5 routes. leaf3 also has a static route to `198.51.100.0/24`, the target of the `filter` and `nexthop` scenarios | No type 5 routes |

## Linux data plane (`configs/leaf-setup.sh`)

| Setting | Why | Without it |
| --- | --- | --- |
| One VXLAN device per VNI with `nolearning`, and `learning off` and `neigh_suppress on` on its bridge port | FRR learns the remote MACs from BGP, and the leaf answers ARP and ND for them | The kernel learns from the data plane, and floods ARP |
| A VLAN-aware bridge with a fixed MAC per leaf (`02:00:00:00:01:<id>`) | The Router MAC in the type 2 and type 5 routes is the MAC of `vlan4001`, which takes the bridge MAC: a fixed value makes the results easy to read and to compare between runs | The Router MAC changes at each deploy |
| The same SVI MAC (`00:00:5e:00:01:01`) and the same addresses on every leaf; IPv6 with `nodad` and `accept_dad=0` | The distributed anycast gateway | IPv6 duplicate address detection marks the shared address as duplicate |
| `vlan4001` in VRF RED (table 1000) | The SVI of the L3VNI | No symmetric IRB |
| LACP bond with `ad_actor_system 44:38:39:ff:00:01` on leaf1 and leaf2 | The value of `es-sys-mac`: h1 sees one LACP partner across two leaves | h1 sees two partners and uses one link only |
| The script runs in `exec` after FRR starts | zebra picks up the interfaces when they appear, and `bond1` in `frr.conf` applies then | |
| No EVPN split horizon or DF filtering in the Linux bridge | The kernel does not do it | BUM traffic to h1 arrives twice: ping shows duplicates. The control plane is not affected |

## Hosts

| Setting | Why |
| --- | --- |
| `ip route replace default` (IPv4 and IPv6) | Containerlab already sets a default route through the management network |
| Fixed MAC addresses (`02:00:00:00:00:1x`) | The results are the same at each run |
| `./scenario.sh traffic` before each test | MAC routes age out after a few minutes without traffic |

## Collector and storage

| Decision | Why | Cost |
| --- | --- | --- |
| GoBMP built from commit `193201e` with Go 1.26 | No release since v1.0.2 (2022); the `go.mod` of the main branch needs Go 1.26 | Pin and test each update |
| GoBMP publishes to Kafka (`--kafka-server`), ClickHouse consumes with its Kafka table engine | The usual pipeline of a BMP collector: a second consumer (an alert job, a RIB service) reads the same topics, and a new schema can replay them | Two more services to run |
| Kafka 4.4.0 in KRaft mode, one node, one partition per topic | No ZooKeeper. One partition keeps the messages of a topic in order | No redundancy. More partitions need a partition key per router, and an order per partition only |
| GoBMP waits for a healthy Kafka (containerlab `stages`, health check `kafka-broker-api-versions.sh`) | GoBMP connects to Kafka once at start, and creates its topics | GoBMP waits two minutes for Kafka at start, then stops |
| `--kafka-topic-retention-time-ms=604800000` (seven days) | GoBMP creates its topics with a retention of 15 minutes by default | A new consumer, or ClickHouse after a schema change, cannot replay more than 15 minutes |
| `kafka_format = 'JSONAsString'`, the parsing in materialized views | The GoBMP JSON has nested objects and optional fields per route type: SQL functions (`JSONExtract`) read them | A parsing change needs a new view, and a replay for the old rows |
| `kafka_flush_interval_ms = 1000` | The default waits several seconds before an insert | A few more inserts in ClickHouse |
| `received` is the Kafka timestamp, not the BMP timestamp | FRR 10.7.1 sends timestamps with a one-second precision, and 0 on Loc-RIB withdraws | It is the time GoBMP published the message, a few milliseconds after the router sent it |
| A history table and a `_current` twin per message type | The history answers "what happened", the twin "what is the state now", without a window query over the whole history | Two inserts per message |
| The `_current` tables are ReplacingMergeTree, read with `FINAL` | ClickHouse replaces rows in background merges, not at insert | Without `FINAL`, a query sees old versions and deleted routes |
| The VNI and VTEP of a withdraw come from the RD of earlier announcements | A withdraw has no next hop and the label 0; FRR builds the RD from the router ID, which is the VTEP address of a leaf here | On a fabric where the router ID is not the VTEP address, use the BGP peer of the route |
| VTEP names from the FQDN capability (code 73) of the Peer Up | BMP gives addresses; the hostname of each leaf is in its BGP OPEN | A NOS that does not send the capability needs a name table |
| VLAN names from the `vni_vlan` table | BMP carries the VNI, not the VLAN | Keep the table in step with the leaf configuration |
| A read-only ClickHouse user `grafana` (`clickhouse/grafana-user.xml`) | Grafana runs the SQL of the dashboard: it must not change the data | |
| A MAC move is grouped by VNI and MAC, not by route key | Each VTEP has its own RD: a move is a withdraw from one RD and a new route from another | |
| The "MAC behind more than one VTEP" panel leaves out the anycast gateway MAC (variable `anycast_gw_mac`) and the MACs with a non-zero ESI | Both are on several VTEPs by design | |

## Grafana

| Setting | Why | Without it |
| --- | --- | --- |
| The ClickHouse plugin is downloaded once and mounted read-only | The lab starts without Internet access | |
| `GF_PLUGINS_PREINSTALL_DISABLED=true` | Grafana does not download its default plugins at start | A slower start, and a start that needs Internet access |
| Anonymous `Admin` | A lab, no login | Do not copy it to a shared server |
| `grafana/dashboard.py` generates `grafana/dashboards/bmp-evpn.json` | Change the generator, not the JSON | |
| Each query has `editorType: sql`, a `queryType` and a numeric `format` (`1` table, `0` time series) | The plugin needs them for raw SQL | Only matters when you write the JSON or call `/api/ds/query` |

## Containerlab and host

| Setting | Why |
| --- | --- |
| Fixed management subnet `172.31.96.0/24` | Fixed addresses for the BMP target in `frr.conf`, and for Kafka and ClickHouse |
| Grafana on `127.0.0.1:3300` | A browser on Windows or macOS cannot reach the management network. The port is open on the local host only, because the anonymous user is an administrator |
