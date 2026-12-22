# The data: tables, messages and counters

From the BMP session to the query. Back to the [lab README](../README.md).

## Data model

[`clickhouse/schema.sql`](../clickhouse/schema.sql) creates the database `bmp` when ClickHouse starts. For each GoBMP topic, a table with the Kafka engine reads the messages as raw JSON (`JSONAsString`); a first materialized view parses them into a history table, and a second one keeps the last state of each key in a `_current` twin. ClickHouse commits its Kafka offsets after each insert, so a restart continues where it stopped.

| Table | Engine and key | Content |
| --- | --- | --- |
| `evpn` | MergeTree, by router and time | Every EVPN route event from `gobmp.parsed.evpn`, parsed, with the raw JSON |
| `evpn_current` | ReplacingMergeTree (`seq`, `is_deleted`), by router, peer, view and route key | The last state of each route; a withdraw marks it deleted |
| `peer` | MergeTree, by router and time | Every Peer Up and Peer Down from `gobmp.parsed.peer`, with the hostname of the peer (FQDN capability) |
| `peer_current` | ReplacingMergeTree (`seq`), by router, peer and peer type | The state of each BGP session |
| `stats` | MergeTree, by router and time | Every Statistics Report from `gobmp.parsed.statistics`, one column per counter |
| `stats_current` | ReplacingMergeTree (`seq`), by router, peer and peer type | The last counters of each session |
| `vni_vlan` | MergeTree, by VNI | The VLAN of each VNI, from the leaf configuration |
| `scale` | MergeTree, by router, scope and time, kept one year | A snapshot of the Loc-RIB counts per VTEP and for the fabric (MAC addresses, MAC+IP hosts, VNIs, IP prefixes, Ethernet Segments), written every minute by the refreshable materialized view `scale_mv` |

| View | Content |
| --- | --- |
| `routers` | The BMP sysName of each address GoBMP uses for a router |
| `peer_names` | The hostname of each BGP peer; the leaves peer from their VTEP address, so it names the VTEPs |
| `evpn_log` | `evpn` with the router, VTEP and VLAN names; the VTEP and VNI of a withdraw come from its RD |
| `evpn_rib` | The routes now: `evpn_current FINAL`, without the Adj-RIB-In routes of a peer that is down or that came before its last Peer Up (RFC 7854) |
| `peer_log`, `peer_state` | `peer` and `peer_current FINAL` with names |
| `stats_log`, `stats_now` | `stats` and `stats_current FINAL` with names |

The route key follows RFC 7432 and RFC 9136: the RD and the NLRI fields that identify the route (for example RD, Ethernet Tag, MAC and IP for type 2). `seq` is the Kafka offset of the message: it orders the events of one table, and it is the version of the `_current` tables. `received` is the Kafka timestamp, the time GoBMP published the message: it orders events across tables, for example a route event against a Peer Up.

After a change of `schema.sql`, `./scenario.sh replay` drops the database, resets the ClickHouse consumer groups and reads the topics again from the start: Kafka keeps them for seven days. The `scale` snapshots start again from the replay: they are not in Kafka.

## GoBMP messages

Real messages from the lab, one per message type. The first one is complete; the others keep the fields that differ.

### Type 2 (MAC/IP)

A MAC/IP route in the Loc-RIB of spine2. `rawlabels` holds the two VNIs: 110 for the layer 2 segment and 1000 for the VRF. `labels` is the same field read as an MPLS label (110 becomes 6): with VXLAN, use `rawlabels`. `rmac` is the Router MAC of leaf3, for routing in the VRF. The Ethernet Tag is base64 (`AAAAAA==` is 0).

```json
{
  "action": "add",
  "router_hash": "4dc305f79b7c1e18ed447516477bad9c",
  "router_ip": "172.31.96.22",
  "base_attrs": {
    "base_attr_hash": "be81c6ccec2dd761e99b0b7108938bec",
    "origin": "igp",
    "local_pref": 100,
    "is_atomic_agg": false,
    "originator_id": "10.0.0.13",
    "cluster_list": "10.0.0.2",
    "ext_community_list": ["rt=65000:110", "rt=65000:1000", "encap=8", "rmac=02:00:00:00:01:13"]
  },
  "peer_hash": "54c4607498707df06e9e2d049a40bf1c",
  "remote_bgp_id": "10.0.0.2",
  "peer_ip": "0.0.0.0",
  "peer_type": 3,
  "peer_asn": 65000,
  "timestamp": "2026-12-16T09:01:25.857698Z",
  "is_ipv4": true,
  "nexthop": "10.0.0.13",
  "is_nexthop_ipv4": true,
  "labels": [6, 62],
  "rawlabels": [110, 1000],
  "vpn_rd": "10.0.0.13:3",
  "vpn_rd_type": 0,
  "eth_segment_id": "00:00:00:00:00:00:00:00:00:00",
  "eth_tag": "AAAAAA==",
  "ip_address": "10.10.10.12",
  "ip_len": 32,
  "mac": "02:00:00:00:00:12",
  "mac_len": 48,
  "route_type": 2,
  "is_adj_rib_in_post_policy": false,
  "is_adj_rib_out_post_policy": false,
  "is_adj_rib_out": false,
  "is_loc_rib": true,
  "is_loc_rib_filtered": false,
  "table_name": "global"
}
```

### Type 1

The per-ES Ethernet A-D route of leaf1 for the Ethernet Segment of h1. The Ethernet Tag is the maximum value (`/////w==`, 0xFFFFFFFF), the label is 0, and `esi-l` is the ESI Label community.

```json
{
  "action": "add",
  "base_attrs": {"originator_id": "10.0.0.11", "cluster_list": "10.0.0.9, 10.0.0.1",
                 "ext_community_list": ["rt=65000:110", "encap=8", "esi-l=0:0"]},
  "nexthop": "10.0.0.11",
  "rawlabels": [0],
  "vpn_rd": "10.0.0.11:4",
  "eth_segment_id": "03:44:38:39:ff:00:01:00:00:01",
  "eth_tag": "/////w==",
  "route_type": 1,
  "is_loc_rib": true
}
```

### Type 3

The Inclusive Multicast route of leaf1 for VNI 110: leaf1 joins the flood list of the segment. The VNI is in the PMSI Tunnel attribute (`raw_label`), not in a label. leaf1 sends the tunnel type 6 (ingress replication); the type 0 here is an FRR 10.7.1 bug on the reflector, triggered by `soft-reconfiguration inbound` (fixed by FRR PR #22896).

```json
{
  "action": "add",
  "base_attrs": {"originator_id": "10.0.0.11", "ext_community_list": ["rt=65000:110", "encap=8"],
                 "pmsi_tunnel": {"flags": 0, "tunnel_type": 0, "mpls_label": 6, "raw_label": 110}},
  "nexthop": "10.0.0.11",
  "vpn_rd": "10.0.0.11:3",
  "eth_tag": "AAAAAA==",
  "ip_address": "10.0.0.11",
  "ip_len": 32,
  "route_type": 3,
  "is_loc_rib": true
}
```

### Type 4

The Ethernet Segment route of leaf1: `es-irt` is the ES-Import route target, built from the ESI, and `df-elect` gives the Designated Forwarder election algorithm.

```json
{
  "action": "add",
  "base_attrs": {"originator_id": "10.0.0.11",
                 "ext_community_list": ["encap=8", "es-irt=44:38:39:FF:00:01", "df-elect=2:0x0000"]},
  "nexthop": "10.0.0.11",
  "vpn_rd": "10.0.0.11:4",
  "eth_segment_id": "03:44:38:39:ff:00:01:00:00:01",
  "ip_address": "10.0.0.11",
  "ip_len": 32,
  "route_type": 4,
  "is_loc_rib": true
}
```

### Type 5

The IP Prefix route of the subnet of VNI 110, from leaf1, in VRF RED: the L3VNI (1000) and the Router MAC of leaf1.

```json
{
  "action": "add",
  "base_attrs": {"origin": "incomplete", "originator_id": "10.0.0.11",
                 "ext_community_list": ["rt=65000:1000", "encap=8", "rmac=02:00:00:00:01:11"]},
  "nexthop": "10.0.0.11",
  "rawlabels": [1000],
  "vpn_rd": "10.0.0.11:2",
  "eth_tag": "AAAAAA==",
  "ip_address": "10.10.10.0",
  "ip_len": 24,
  "gw_address": "0.0.0.0",
  "route_type": 5,
  "is_loc_rib": true
}
```

### Withdraw

A withdraw carries the key of the route and nothing else: no next hop, a label of 0, and with FRR 10.7.1 a BMP timestamp of 0 in the Loc-RIB view. The VTEP and the VNI of a withdraw come from the earlier announcement with the same RD.

```json
{
  "action": "del",
  "peer_ip": "0.0.0.0",
  "peer_type": 3,
  "timestamp": "1970-01-01T00:00:00Z",
  "rawlabels": [0],
  "vpn_rd": "10.0.0.13:4",
  "eth_segment_id": "00:00:00:00:00:00:00:00:00:00",
  "eth_tag": "AAAAAA==",
  "ip_address": "fe80::a8c1:abff:feab:f735",
  "ip_len": 128,
  "mac": "02:00:00:00:00:13",
  "mac_len": 48,
  "route_type": 2,
  "is_loc_rib": true
}
```

### Peer Up

spine1 reports its BGP session with leaf3. The capabilities are left out except two: EVPN (code 1) and the FQDN capability (code 73), whose value is the hostname of leaf3 (`\x05leaf3\x0blab.example` in base64). The dashboard names the VTEPs with it.

```json
{
  "action": "add",
  "router_name": "spine1",
  "router_descr": "FRRouting 10.7.1_git",
  "router_ip": "10.0.0.1",
  "speaker_ip": "172.31.96.21",
  "remote_ip": "10.0.0.13",
  "remote_bgp_id": "10.0.0.13",
  "remote_asn": 65000,
  "peer_type": 0,
  "local_ip": "10.0.0.1",
  "local_port": 41561,
  "remote_port": 179,
  "recv_cap": {
    "1": [{"capability_value": "ABkARg==", "capability_descr": "Multiprotocol Extensions for BGP-4 : afi=25 safi=70 BGP EVPN "}],
    "73": [{"capability_value": "BWxlYWYzC2xhYi5leGFtcGxl", "capability_descr": "FQDN Capability"}]
  },
  "remote_holddown": 9,
  "adv_holddown": 9,
  "timestamp": "2026-12-16T09:00:17.857698Z"
}
```

### Peer Down

leaf3 shuts its sessions. Reason 3 is "the remote system closed the session with a notification" (RFC 7854), and `info_data` is that BGP NOTIFICATION: code 6 (Cease), subcode 2 (Administrative Shutdown).

```json
{
  "action": "down",
  "router_name": "spine1",
  "router_ip": "10.0.0.1",
  "remote_ip": "10.0.0.13",
  "peer_type": 0,
  "bmp_reason": 3,
  "info_data": "/////////////////////wAVAwYC",
  "timestamp": "2026-12-16T09:04:40.857698Z"
}
```

### Statistics

The Statistics Report of spine1 for its session with leaf3, after a filter dropped one route. GoBMP leaves out every counter at 0.

```json
{
  "router_hash": "190dafab69706a67221c1226360de7dc",
  "router_ip": "10.0.0.1",
  "peer_type": 0,
  "remote_bgp_id": "10.0.0.13",
  "remote_asn": 65000,
  "remote_ip": "10.0.0.13",
  "peer_rd": "0:0",
  "timestamp": "2026-12-16T09:05:54.727064Z",
  "ads_rib_in": 13,
  "local_rib": 12,
  "prefixes_rejected_inbound": 1
}
```

## BMP statistics from FRR 10.7.1

FRR 10.7.1 sends these counters (RFC 7854, section 4.8), at the interval set by `bmp stats interval`:

| Type | Counter | GoBMP field | What it tells in a fabric |
| --- | --- | --- | --- |
| 0 | Prefixes rejected by the inbound policy | `prefixes_rejected_inbound` | A filter on the reflector drops routes from a leaf |
| 2 | Duplicate withdraws | `duplicate_withdraws` | A leaf withdraws a route it had already withdrawn |
| 3 | Updates invalidated by a CLUSTER_LIST loop | `invalidated_due_cluster` | A reflected route came back to a reflector of the same cluster |
| 4 | Updates invalidated by an AS_PATH loop | `invalidated_due_aspath` | Matters in an eBGP fabric, where each leaf has its own AS |
| 5 | Updates invalidated by an ORIGINATOR_ID loop | `invalidated_due_originator_id` | A route came back to the router that originated it |
| 7 | Routes in the Adj-RIB-In | `ads_rib_in` | How many routes the peer sends, before the inbound policy. FRR counts them only with `soft-reconfiguration inbound` |
| 8 | Routes in the Loc-RIB | `local_rib` | In FRR 10.7.1, the routes of the peer that passed the inbound policy, selected or not |
| 11 | Updates treated as withdraw (RFC 7606) | `updates_as_withdraw` | A peer sends malformed attributes |
| 65531 | Routes with an invalid next hop (experimental, FRR only) | none | GoBMP logs `unprocessed stats type:65531` and drops it |

The difference between 7 and 8 is what the inbound policy dropped; to count the routes a peer wins, query the Loc-RIB view. The counts 7 and 8 cover every address family of the session; FRR does not send the per-family counters (types 9 and 10). In a fabric where the leaves peer for EVPN only, they count EVPN routes. GoBMP leaves out a counter at 0 ([GoBMP #598](https://github.com/sbezverk/gobmp/issues/598)), so the database reads a missing counter as 0.
