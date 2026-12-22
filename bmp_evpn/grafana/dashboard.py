"""Generate the Grafana dashboard of the lab: python3 dashboard.py dashboards/bmp-evpn.json"""

import json
import sys

DS = {"type": "grafana-clickhouse-datasource", "uid": "evpn-clickhouse"}
TABLE, TIME_SERIES = 1, 0
TYPE_NAME = """multiIf(route_type = 1, '1 Ethernet A-D', route_type = 2, '2 MAC/IP', route_type = 3, '3 Inclusive Multicast',
  route_type = 4, '4 Ethernet Segment', route_type = 5, '5 IP Prefix', toString(route_type))"""
NO_ESI = "'00:00:00:00:00:00:00:00:00:00'"
R = "router = '${router}'"
LOC_RIB = f"{R} and rib = 'loc-rib'"
panels: list[dict] = []


def add(item: dict) -> dict:
    item["id"] = len(panels) + 1
    panels.append(item)
    return item


def panel(kind: str, title: str, sql: str, x: int, y: int, w: int, h: int, fmt: int = TABLE, **extra) -> dict:
    target = {"refId": "A", "datasource": DS, "editorType": "sql", "rawSql": sql.strip(), "format": fmt,
              "queryType": "timeseries" if fmt == TIME_SERIES else "table"}
    return add({"type": kind, "title": title, "datasource": DS, "gridPos": {"x": x, "y": y, "w": w, "h": h},
                "targets": [target], **extra})


def row(title: str, y: int) -> None:
    add({"type": "row", "title": title, "collapsed": False, "gridPos": {"x": 0, "y": y, "w": 24, "h": 1}, "panels": []})


def stat(title: str, sql: str, x: int, y: int, w: int, h: int, color: str, overrides: list[dict] | None = None) -> None:
    panel("stat", title, sql, x, y, w, h,
          options={"reduceOptions": {"values": False, "calcs": ["lastNotNull"], "fields": ""},
                   "textMode": "value_and_name", "colorMode": "background", "graphMode": "none",
                   "orientation": "vertical"},
          fieldConfig={"defaults": {"color": {"mode": "fixed", "fixedColor": color}}, "overrides": overrides or []})


def top(title: str, sql: str, x: int, y: int, w: int, h: int) -> None:
    """A horizontal bar per row: the text column names the bar, the number column sets its length."""
    panel("bargauge", title, sql, x, y, w, h,
          options={"reduceOptions": {"values": True, "calcs": [], "fields": ""}, "orientation": "horizontal",
                   "displayMode": "gradient", "showUnfilled": True, "valueMode": "color", "namePlacement": "left"},
          fieldConfig={"defaults": {"color": {"mode": "continuous-BlPu"}, "min": 0}, "overrides": []})


def series(title: str, sql: str, x: int, y: int, w: int, h: int, bars: bool = False) -> None:
    custom = {"drawStyle": "bars", "fillOpacity": 80, "stacking": {"mode": "normal"}} if bars else \
        {"drawStyle": "line", "lineInterpolation": "stepAfter", "fillOpacity": 0}
    defaults: dict = {"custom": custom}
    # A query in long format (time, metric, value) gets one series per metric, named "value <metric>" by default.
    if " as metric" in sql:
        defaults["displayName"] = "${__field.labels.metric}"
    panel("timeseries", title, sql, x, y, w, h, fmt=TIME_SERIES, fieldConfig={"defaults": defaults, "overrides": []})


def vteps(condition: str = "") -> str:
    """The VTEPs of a group as one sorted string."""
    if condition:
        return f"arrayStringConcat(arraySort(groupUniqArrayIf(vtep, {condition})), ', ')"
    return "arrayStringConcat(arraySort(groupUniqArray(vtep)), ', ')"


def red_when_above_zero(name: str) -> dict:
    return {"matcher": {"id": "byName", "options": name}, "properties": [
        {"id": "color", "value": {"mode": "thresholds"}},
        {"id": "thresholds", "value": {"mode": "absolute", "steps": [{"color": "green", "value": None},
                                                                     {"color": "red", "value": 1}]}}]}


row("Fabric now", 0)
stat("Routes in the Loc-RIB, per route type", f"""
select countIf(route_type = 1) as "1 Ethernet A-D", countIf(route_type = 2) as "2 MAC/IP",
  countIf(route_type = 3) as "3 Inclusive Multicast", countIf(route_type = 4) as "4 Ethernet Segment",
  countIf(route_type = 5) as "5 IP Prefix"
from evpn_rib where {LOC_RIB}""", 0, 1, 11, 5, "blue")
stat("Fabric", f"""
select uniqExactIf(nexthop, route_type = 3) as "VTEPs", uniqExactIf((vni, mac), route_type = 2) as "MAC addresses",
  uniqExactIf(esi, route_type = 4) as "Ethernet Segments", uniqExactIf((ip, ip_len), route_type = 5) as "IP prefixes"
from evpn_rib where {LOC_RIB}""", 11, 1, 8, 5, "purple")
stat("BGP peers seen by BMP", f"""
select countIf(action = 'add') as "up", countIf(action = 'down') as "down"
from peer_state where {R} and peer_type = 0""", 19, 1, 5, 5, "green", [red_when_above_zero("down")])

row("Find a host", 6)
panel("table", "Where is this IP address connected?", f"""
select ip, mac, vlan, vni, vtep, if(esi = {NO_ESI}, '', esi) as esi, received as since
from evpn_rib where {LOC_RIB} and route_type = 2 and ip = '${{ip}}' order by vtep""", 0, 7, 12, 6)
panel("table", "Where was it? (history)", f"""
select received as time, action, vtep, mac, vlan, mac_mobility_seq
from evpn_log where {LOC_RIB} and route_type = 2 and ip = '${{ip}}' and $__timeFilter(received)
order by seq desc limit 100""", 12, 7, 12, 6)

row("Top", 13)
top("VTEPs with the most MAC addresses", f"""
select vtep, uniqExact(vni, mac) as macs from evpn_rib where {LOC_RIB} and route_type = 2
group by vtep order by macs desc limit 10""", 0, 14, 8, 6)
top("MAC addresses per VLAN", f"""
select vlan, uniqExact(mac) as macs from evpn_rib where {LOC_RIB} and route_type = 2
group by vlan order by macs desc limit 10""", 8, 14, 8, 6)
top("VTEPs with the most route changes", f"""
select vtep, count() as changes from evpn_log where {LOC_RIB} and not is_eor and $__timeFilter(received)
group by vtep order by changes desc limit 10""", 16, 14, 8, 6)
panel("table", "Top 10 moved MAC addresses (MAC Mobility)", f"""
-- Each move raises the MAC Mobility sequence number (RFC 7432): a move is a new sequence number.
select vlan, mac, uniqExact(mac_mobility_seq) as moves, max(mac_mobility_seq) as last_seq,
  argMax(vtep, seq) as "now behind", {vteps()} as "VTEPs seen", max(mac_sticky) as sticky, max(received) as "last move"
from evpn_log where {LOC_RIB} and route_type = 2 and action = 'add' and mac_mobility_seq is not null
  and $__timeFilter(received)
group by vlan, mac order by moves desc limit 10""", 0, 20, 12, 7)
panel("table", "Top 10 flapping MAC addresses (route churn)", f"""
-- MAC-only routes, so each MAC counts once and not once per IP address.
select vlan, mac, count() as updates, countIf(action = 'del') as withdraws, uniqExact(vtep) as vteps,
  max(received) as "last update"
from evpn_log where {LOC_RIB} and route_type = 2 and ip is null and $__timeFilter(received)
group by vlan, mac order by updates desc limit 10""", 12, 20, 12, 7)

row("Scale", 27)
series("MAC addresses behind each VTEP", f"""
select time, scope as metric, macs as value
from scale where {R} and scope != 'fabric' and $__timeFilter(time) order by time""", 0, 28, 7, 9)
series("Fabric: what each leaf must hold", f"""
select time, macs as "MAC addresses", hosts as "MAC+IP hosts"
from scale where {R} and scope = 'fabric' and $__timeFilter(time) order by time""", 7, 28, 7, 9)
panel("table", "Scale now, per VTEP", f"""
select scope as vtep, macs as "MACs", hosts as "MAC+IP hosts", vnis as "VNIs", prefixes as "prefixes",
  segments as "ES"
from scale where {R} and time = (select max(time) from scale where {R})
order by scope != 'fabric', scope""", 14, 28, 10, 9,
      fieldConfig={"defaults": {"custom": {"minWidth": 60}}, "overrides": []})

row("Changes", 37)
series("Loc-RIB updates per route type", f"""
select toStartOfInterval(received, interval 10 second) as time, concat({TYPE_NAME}, ' ', action) as metric, count() as value
from evpn_log where {LOC_RIB} and not is_eor and $__timeFilter(received)
group by time, metric order by time""", 0, 38, 12, 8, bars=True)
panel("table", "MAC moves (MAC Mobility sequence)", f"""
select received as time, vlan, mac, ip, vtep, mac_mobility_seq, mac_sticky as sticky
from evpn_log where {LOC_RIB} and route_type = 2 and action = 'add'
  and mac_mobility_seq is not null and $__timeFilter(received)
order by seq desc limit 200""", 12, 38, 12, 8)

row("Layer 2", 46)
panel("table", "MAC addresses behind more than one VTEP", f"""
-- Multihomed MACs (non-zero ESI) and the anycast gateway MAC are expected on several VTEPs.
select vlan, mac, {vteps()} as vteps, max(mac_mobility_seq) as last_seq
from evpn_rib where {LOC_RIB} and route_type = 2 and esi = {NO_ESI} and mac != '${{anycast_gw_mac}}'
group by vlan, mac having uniqExact(nexthop) > 1 order by vlan, mac""", 0, 47, 12, 6)
panel("table", "Ethernet Segments", f"""
select esi,
  {vteps("route_type = 4")} as "ES route (type 4)",
  {vteps("route_type = 1 and eth_tag = 4294967295")} as "per-ES A-D (type 1)",
  {vteps("route_type = 1 and eth_tag != 4294967295")} as "per-EVI A-D (type 1)",
  anyIf(arrayFirst(c -> startsWith(c, 'df-elect='), ext_communities), route_type = 4) as "DF election"
from evpn_rib where {LOC_RIB} and route_type in (1, 4) group by esi order by esi""", 12, 47, 12, 6)
panel("table", "Flood lists (type 3, ingress replication)", f"""
select vlan, vni, uniqExact(nexthop) as vteps, {vteps()} as members
from evpn_rib where {LOC_RIB} and route_type = 3 group by vlan, vni order by vni""", 0, 53, 12, 5)
panel("table", "MAC and IP per VTEP (type 2)", f"""
select vlan, vtep, uniqExact(mac) as macs, countIf(ip is not null and not startsWith(ip, 'fe80:')) as "MAC+IP",
  countIf(esi != {NO_ESI}) as "multihomed routes"
from evpn_rib where {LOC_RIB} and route_type = 2 group by vlan, vtep order by vlan, vtep""", 12, 53, 12, 5)

row("Layer 3 and policy", 58)
panel("table", "IP prefixes (type 5)", f"""
select concat(ip, '/', toString(ip_len)) as prefix, vlan as vrf, vni as l3vni, {vteps()} as vteps,
  arrayStringConcat(arraySort(groupUniqArray(router_mac)), ', ') as router_macs,
  arrayStringConcat(arraySort(groupUniqArrayArray(route_targets)), ', ') as route_targets
from evpn_rib where {LOC_RIB} and route_type = 5 group by prefix, vrf, l3vni order by prefix""", 0, 59, 12, 7)
panel("table", "Received but not accepted (pre-policy minus post-policy)", f"""
-- What the inbound policy dropped, or what FRR hides from post-policy (next hop not reachable).
select pre.peer_ip as peer, {TYPE_NAME.replace('route_type', 'pre.route_type')} as "type", pre.rd as rd, pre.mac as mac,
  pre.ip as ip, pre.ip_len as ip_len, pre.received as since
from (select * from evpn_rib where {R} and rib = 'pre-policy') as pre
left anti join (select * from evpn_rib where {R} and rib = 'post-policy') as post
  on post.peer_ip = pre.peer_ip and post.route_key = pre.route_key
order by peer, rd""", 12, 59, 12, 7)

row("BGP and BMP health", 66)
panel("table", "BGP peers (BMP Peer Up and Peer Down)", """
-- Peer Down reasons (RFC 7854): 1 and 2 local, 3 and 4 remote, 5 BMP stopped for this peer.
select router, peer_name as peer, peer_ip as address, if(peer_type = 3, 'Loc-RIB', 'Adj-RIB-In') as view,
  action as state, bmp_reason as reason, received as since
from peer_state order by router, view, peer""", 0, 67, 12, 8,
      fieldConfig={"defaults": {}, "overrides": [{"matcher": {"id": "byName", "options": "state"}, "properties": [
          {"id": "custom.cellOptions", "value": {"type": "color-text"}},
          {"id": "mappings", "value": [{"type": "value", "options": {
              "add": {"text": "up", "color": "green"}, "down": {"text": "down", "color": "red"}}}]}]}]})
panel("table", "BMP statistics now, per peer", f"""
-- FRR sends a Statistics Report per peer every ten seconds; the counters are cumulative.
select peer_name as peer, adj_rib_in as "Adj-RIB-In", loc_rib as "Loc-RIB", rejected,
  cluster_list_loops as "cluster loops", originator_id_loops as "originator loops", as_path_loops as "AS path loops",
  duplicate_withdraws as "dup withdraws", updates_as_withdraw as "treat-as-withdraw", received as updated
from stats_now where {R} and peer_type = 0 order by peer""", 12, 67, 12, 8)
series("Adj-RIB-In size per peer (BMP statistic 7)", f"""
select received as time, peer_name as metric, adj_rib_in as value
from stats_log where {R} and peer_type = 0 and $__timeFilter(received) order by time""", 0, 75, 8, 7)
series("Routes rejected by the inbound policy (BMP statistic 0)", f"""
select received as time, peer_name as metric, rejected as value
from stats_log where {R} and peer_type = 0 and $__timeFilter(received) order by time""", 8, 75, 8, 7)
panel("table", "Peer Up and Peer Down events", """
select received as time, router, peer_name as peer, if(action = 'add', 'up', action) as event, bmp_reason as reason
from peer_log where $__timeFilter(received) and peer_type = 0 order by seq desc limit 100""", 16, 75, 8, 7)

row("Event log", 82)
panel("table", "Last EVPN events", f"""
select received as time, rib, action, {TYPE_NAME} as "type", rd, vlan, esi, mac, ip, ip_len, vtep, peer_ip as peer,
  mac_mobility_seq
from evpn_log where {R} and not is_eor and $__timeFilter(received) order by seq desc limit 300""", 0, 83, 24, 10)

ROUTERS = ["spine1", "spine2", "relay", "simulation"]
dashboard = {
    "uid": "bmp-evpn", "title": "EVPN fabric seen through BMP", "schemaVersion": 41, "version": 1,
    "time": {"from": "now-30m", "to": "now"}, "refresh": "10s", "timezone": "browser", "editable": True,
    "templating": {"list": [
        {"name": "router", "label": "BMP router", "type": "custom", "query": ",".join(ROUTERS),
         "current": {"text": ROUTERS[0], "value": ROUTERS[0]},
         "options": [{"text": r, "value": r, "selected": r == ROUTERS[0]} for r in ROUTERS]},
        {"name": "ip", "label": "IP address", "type": "textbox", "query": "10.10.10.11",
         "current": {"text": "10.10.10.11", "value": "10.10.10.11"}},
        {"name": "anycast_gw_mac", "label": "Anycast gateway MAC", "type": "textbox", "query": "00:00:5e:00:01:01",
         "current": {"text": "00:00:5e:00:01:01", "value": "00:00:5e:00:01:01"}},
    ]},
    "panels": panels,
}
with open(sys.argv[1], "w", encoding="utf-8") as output:
    json.dump(dashboard, output, indent=2)
