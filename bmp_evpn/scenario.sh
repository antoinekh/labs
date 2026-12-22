#!/bin/bash
# Turns fabric events on and off, and shows what the spines sent over BMP, from ClickHouse.
set -euo pipefail

lab=clab-bmp-evpn

usage() {
  cat <<'EOF'
Usage: scenario.sh COMMAND [on|off]

Commands:
  status             BGP and BMP sessions, then the routes per BMP view and route type
  traffic            Ping the gateways from every host, so the leaves learn MAC/IP routes
  routes [TYPE]      The Loc-RIB of spine1 in ClickHouse, for one route type (1 to 5) or all
  mac-move on|off    h4 (leaf2) takes the MAC address of h2 (leaf3), then gives it back
  mac-flap           h2 and h4 use the same MAC address in turn, six times each
  es-link on|off     Shut the link from leaf1 to h1, one of the two links of Ethernet Segment 1
  leaf3 on|off       Shut the BGP sessions of leaf3 to both spines
  filter on|off      spine1 drops the type 5 route 198.51.100.0/24 from leaf3 (inbound policy)
  nexthop on|off     spine1 sets an unreachable next hop on the type 5 routes of leaf3
  softreconf on|off  Remove soft-reconfiguration inbound on spine2: pre-policy becomes withdraws
  relay              Compare the Loc-RIB of spine1 (BMP on the reflector) with the relay (BMP from a BGP peer)
  relay-nexthop on|off  The relay keeps the routes to the spines only, and loses the routes to the VTEPs
  scale-demo on|off  Add six months of simulated scale snapshots for eight leaves, as the router "simulation"
  sql QUERY          Run a SQL query on the ClickHouse database bmp
  replay             Recreate the database bmp from clickhouse/schema.sql, and read the Kafka topics again

"on" starts the event, "off" reverts it.

Examples:
  ./scenario.sh traffic
  ./scenario.sh mac-move on
  ./scenario.sh sql "select rib, count(*) from evpn_rib group by all"
EOF
}

step() {
  if [[ -t 1 ]]; then
    printf '\n\033[1;36m== %s\033[0m\n' "$*"
  else
    printf '\n== %s\n' "$*"
  fi
}

vtysh() {
  local node=$1
  shift
  local args=()
  for cmd in "$@"; do
    args+=(-c "$cmd")
  done
  docker exec "$lab-$node" vtysh "${args[@]}"
}

sql() {
  docker exec "$lab-clickhouse" clickhouse-client --database bmp --format PrettyCompactMonoBlock --query "$1"
}

kafka_groups() {
  docker exec "$lab-kafka" /opt/kafka/bin/kafka-consumer-groups.sh --bootstrap-server localhost:9092 "$@"
}

# ClickHouse reads Kafka every second.
settle() {
  sleep "${1:-6}"
}

need_state() {
  if [[ ${1:-} != "on" && ${1:-} != "off" ]]; then
    usage
    exit 1
  fi
}

host_ping() {
  local host=$1 target=$2
  docker exec "$lab-$host" ping -c 2 -W 1 "$target" >/dev/null 2>&1 || true
}

cmd_status() {
  step "BGP EVPN sessions of spine1"
  vtysh spine1 "show bgp l2vpn evpn summary" | sed -n '/^Neighbor/,$p'
  step "BMP sessions"
  for node in spine1 spine2 relay; do
    vtysh "$node" "show bmp" | grep -E '^ 172.31.96.10:5000 ' | sed "s/^/$node /"
  done
  step "Routes per BMP view and route type, from ClickHouse"
  sql "select router, route_type, countIf(rib = 'pre-policy') as pre_policy, countIf(rib = 'post-policy') as post_policy,
         countIf(rib = 'loc-rib') as loc_rib
       from evpn_rib group by router, route_type order by router, route_type"
}

cmd_traffic() {
  step "Ping the gateways from every host"
  for host in h1 h2 h3 h4; do
    for target in 10.10.10.1 10.20.20.1 2001:db8:10::1 2001:db8:20::1; do
      host_ping "$host" "$target"
    done
  done
  settle
  sql "select route_type, count(*) as routes from evpn_rib where router = 'spine1' and rib = 'loc-rib' group by all order by all"
}

cmd_routes() {
  local filter=""
  if [[ -n ${1:-} ]]; then
    filter="and route_type = $1"
  fi
  sql "select route_type, rd, vni, eth_tag, esi, mac, ip, ip_len, nexthop, mac_mobility_seq, router_mac, route_targets
       from evpn_rib where router = 'spine1' and rib = 'loc-rib' $filter order by route_type, rd, mac, ip"
}

cmd_mac_move() {
  need_state "${1:-}"
  if [[ $1 == "on" ]]; then
    step "h4 behind leaf2 takes the MAC address of h2 behind leaf3"
    docker exec "$lab-h2" ip link set eth1 down
    docker exec "$lab-h4" ip link set eth1 address 02:00:00:00:00:12
    host_ping h4 10.10.10.1
  else
    step "h4 gives the MAC address back to h2"
    docker exec "$lab-h4" ip link set eth1 address 02:00:00:00:00:14
    docker exec "$lab-h2" ip link set eth1 up
    sleep 1
    host_ping h2 10.10.10.1
    host_ping h4 10.10.10.1
  fi
  settle
  sql "select received, rib, action, nexthop as vtep, mac, ip, mac_mobility_seq, mac_sticky
       from evpn_log where router = 'spine1' and rib = 'loc-rib' and mac = '02:00:00:00:00:12'
       order by seq"
}

cmd_mac_flap() {
  step "h2 and h4 send with the same MAC address in turn"
  docker exec "$lab-h4" ip link set eth1 address 02:00:00:00:00:12
  for _ in 1 2 3 4 5 6; do
    host_ping h4 10.10.10.1
    sleep 2
    host_ping h2 10.10.10.1
    sleep 2
  done
  step "Duplicate address detection on the leaves"
  vtysh leaf3 "show evpn mac vni 110 duplicate"
  vtysh leaf2 "show evpn mac vni 110 duplicate"
  settle
  sql "select received, action, nexthop as vtep, ip, mac_mobility_seq
       from evpn_log where router = 'spine1' and rib = 'loc-rib' and mac = '02:00:00:00:00:12'
       order by seq"
  step "Clear the duplicate state and give h4 its own MAC address back"
  docker exec "$lab-h4" ip link set eth1 address 02:00:00:00:00:14
  vtysh leaf2 "clear evpn dup-addr vni 110 mac 02:00:00:00:00:12" >/dev/null 2>&1 || true
  vtysh leaf3 "clear evpn dup-addr vni 110 mac 02:00:00:00:00:12" >/dev/null 2>&1 || true
  host_ping h2 10.10.10.1
  host_ping h4 10.10.10.1
}

cmd_es_link() {
  need_state "${1:-}"
  local state=down
  [[ $1 == "off" ]] && state=up
  step "leaf1 eth3 (Ethernet Segment 1 member) $state"
  docker exec "$lab-leaf1" ip link set eth3 "$state"
  settle 10
  sql "select received, rib, action, route_type, rd, esi, eth_tag, nexthop as vtep
       from evpn_log where router = 'spine1' and rib = 'loc-rib' and route_type in (1, 4)
       and received > now() - interval 30 second order by seq"
}

cmd_leaf3() {
  need_state "${1:-}"
  local negate=""
  [[ $1 == "off" ]] && negate="no "
  step "leaf3 BGP sessions: ${negate}shutdown"
  vtysh leaf3 "configure terminal" "router bgp 65000" "${negate}neighbor SPINES shutdown"
  settle 8
  sql "select received, router, peer_name, action, bmp_reason from peer_log
       where peer_ip = '10.0.0.13' order by received"
  sql "select router, rib, action, count(*) from evpn_log where router in ('spine1', 'relay')
       and received > now() - interval 15 second group by all order by all"
}

cmd_filter() {
  need_state "${1:-}"
  step "spine1 inbound policy from leaf3: filter $1"
  if [[ $1 == "on" ]]; then
    vtysh spine1 "configure terminal" \
      "ip prefix-list LAB-EXTERNAL seq 5 permit 198.51.100.0/24" \
      "route-map FROM-LEAF3 deny 10" "match evpn route-type prefix" "match ip address prefix-list LAB-EXTERNAL"
  else
    vtysh spine1 "configure terminal" "no route-map FROM-LEAF3 deny 10" "no ip prefix-list LAB-EXTERNAL"
  fi
  settle 10
  sql "select router, peer_ip, rib, count(*) as routes from evpn_rib
       where router in ('spine1', 'relay') and route_type = 5 and ip = '198.51.100.0' group by all order by all"
}

cmd_nexthop() {
  need_state "${1:-}"
  step "spine1 inbound policy from leaf3: unreachable next hop $1"
  if [[ $1 == "on" ]]; then
    vtysh spine1 "configure terminal" \
      "route-map FROM-LEAF3 permit 20" "match evpn route-type prefix" "set ip next-hop 192.0.2.99"
  else
    vtysh spine1 "configure terminal" "no route-map FROM-LEAF3 permit 20"
  fi
  settle 10
  vtysh spine1 "show bgp l2vpn evpn route rd 10.0.0.13:2 type prefix" | grep -E '^ [ *]|192.0.2.99|10.0.0.13' | head -12 || true
  sql "select rib, nexthop, count(*) as routes from evpn_rib
       where router = 'spine1' and route_type = 5 and rd like '10.0.0.13:%' group by all order by all"
}

cmd_softreconf() {
  need_state "${1:-}"
  local negate="no "
  [[ $1 == "off" ]] && negate=""
  step "spine2: ${negate}soft-reconfiguration inbound, then a clear of the sessions"
  vtysh spine2 "configure terminal" "router bgp 65000" "address-family l2vpn evpn" \
    "${negate}neighbor LEAVES soft-reconfiguration inbound"
  vtysh spine2 "clear bgp l2vpn evpn *"
  settle 15
  sql "select rib, action, count(*) from evpn_log where router = 'spine2'
       and received > now() - interval 20 second group by all order by all"
  sql "select rib, count(*) as routes from evpn_rib where router = 'spine2' group by all order by all"
}

cmd_relay() {
  step "Loc-RIB routes of spine1 that the relay does not have, and the reverse"
  sql "select 'only on spine1' as side, * from (
         select route_type, route_key from evpn_rib where router = 'spine1' and rib = 'loc-rib'
         except select route_type, route_key from evpn_rib where router = 'relay' and rib = 'loc-rib')
       union all
       select 'only on the relay', * from (
         select route_type, route_key from evpn_rib where router = 'relay' and rib = 'loc-rib'
         except select route_type, route_key from evpn_rib where router = 'spine1' and rib = 'loc-rib')"
  step "Loc-RIB routes on both, with an attribute that differs"
  sql "select count() as routes,
         countIf(not isNotDistinctFrom(s.nexthop, r.nexthop)) as nexthop,
         countIf(not isNotDistinctFrom(s.vni, r.vni)) as vni,
         countIf(not isNotDistinctFrom(s.esi, r.esi)) as esi,
         countIf(not isNotDistinctFrom(s.mac_mobility_seq, r.mac_mobility_seq)) as mac_mobility,
         countIf(not isNotDistinctFrom(s.router_mac, r.router_mac)) as router_mac,
         countIf(arraySort(s.route_targets) != arraySort(r.route_targets)) as route_targets,
         countIf(not isNotDistinctFrom(s.originator_id, r.originator_id)) as originator_id
       from (select * from evpn_rib where router = 'spine1' and rib = 'loc-rib') as s
       inner join (select * from evpn_rib where router = 'relay' and rib = 'loc-rib') as r
         on s.route_type = r.route_type and s.route_key = r.route_key"
  step "BMP peers of the relay: the reflectors, not the leaves"
  sql "select router, count() as bgp_peers, arrayStringConcat(arraySort(groupArray(peer_name)), ', ') as peers
       from peer_state where action = 'add' and peer_type = 0 and router in ('spine1', 'relay') group by router order by router"
}

cmd_relay_nexthop() {
  need_state "${1:-}"
  step "relay: underlay routes to the VTEPs $1"
  if [[ $1 == "on" ]]; then
    vtysh relay "configure terminal" \
      "ip prefix-list SPINE-LOOPBACKS seq 5 permit 10.0.0.1/32" \
      "ip prefix-list SPINE-LOOPBACKS seq 10 permit 10.0.0.2/32" \
      "route-map UNDERLAY-TO-SPINES permit 10" "match ip address prefix-list SPINE-LOOPBACKS" "exit" \
      "ip protocol ospf route-map UNDERLAY-TO-SPINES"
  else
    vtysh relay "configure terminal" "no ip protocol ospf route-map UNDERLAY-TO-SPINES" \
      "no route-map UNDERLAY-TO-SPINES" "no ip prefix-list SPINE-LOOPBACKS"
  fi
  settle 10
  vtysh relay "show ip route ospf" | grep -E '^O' || true
  sql "select rib, count(*) as routes from evpn_rib where router = 'relay' group by all order by all"
}

cmd_scale_demo() {
  need_state "${1:-}"
  step "Simulated scale snapshots: $1"
  docker exec "$lab-clickhouse" clickhouse-client --query "DELETE FROM bmp.scale WHERE router = 'simulation'"
  if [[ $1 == "on" ]]; then
    docker exec -i "$lab-clickhouse" clickhouse-client --multiquery < "$(dirname "$0")/clickhouse/simulate-scale.sql"
  fi
  sql "select scope, count() as days, max(macs) as macs_now from scale where router = 'simulation' group by scope order by scope"
}

# Kafka keeps the GoBMP topics for seven days: a schema change takes effect on the whole history.
cmd_replay() {
  step "Drop the database bmp: the ClickHouse consumers leave their Kafka groups"
  docker exec "$lab-clickhouse" clickhouse-client --query "DROP DATABASE IF EXISTS bmp SYNC"
  local group
  for group in clickhouse-evpn clickhouse-peer clickhouse-stats; do
    # Kafka refuses an offset reset while the group still has members.
    local tries=0
    until kafka_groups --describe --group "$group" --state 2>/dev/null | grep -q ' Empty '; do
      (( ++tries > 30 )) && { echo "$group is still active" >&2; exit 1; }
      sleep 2
    done
    kafka_groups --group "$group" --reset-offsets --to-earliest --all-topics --execute >/dev/null
  done
  step "Create the database bmp from clickhouse/schema.sql"
  docker exec -i "$lab-clickhouse" clickhouse-client --multiquery < "$(dirname "$0")/clickhouse/schema.sql"
  settle 20
  sql "select 'evpn' as history, count() as rows from evpn union all select 'peer', count() from peer
       union all select 'stats', count() from stats"
}

main() {
  if (( $# < 1 )) || [[ $1 == "-h" || $1 == "--help" ]]; then
    usage
    (( $# < 1 )) && exit 1
    exit 0
  fi
  local command=$1
  shift
  case $command in
    status) cmd_status ;;
    traffic) cmd_traffic ;;
    routes) cmd_routes "$@" ;;
    mac-move) cmd_mac_move "$@" ;;
    mac-flap) cmd_mac_flap ;;
    es-link) cmd_es_link "$@" ;;
    leaf3) cmd_leaf3 "$@" ;;
    filter) cmd_filter "$@" ;;
    nexthop) cmd_nexthop "$@" ;;
    softreconf) cmd_softreconf "$@" ;;
    relay) cmd_relay ;;
    relay-nexthop) cmd_relay_nexthop "$@" ;;
    scale-demo) cmd_scale_demo "$@" ;;
    sql) sql "$1" ;;
    replay) cmd_replay ;;
    *)
      usage
      exit 1
      ;;
  esac
}

main "$@"
