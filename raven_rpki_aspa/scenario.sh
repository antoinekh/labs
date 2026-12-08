#!/bin/bash
# Turns the lab events on and off: a route leak at the customer, a hijack of
# our prefix by the peer, ROV enforcement and BGP Roles on our border router.
set -euo pipefail

LAB="clab-raven-rpki-aspa"
RAVEN_API="127.0.0.1:11020"

usage() {
  cat <<'EOF'
Usage: scenario.sh <event> <on|off>
       scenario.sh status | routes [raven routes options]

Events:
  leak    on|off  The customer (AS64503, SR Linux) sends us the routes of its
                  other provider, AS64504: a route leak.
  hijack  on|off  The peer (AS64502, SR Linux) originates 203.0.113.128/25, a
                  more specific of our 203.0.113.0/24.
  rov     on|off  Our border router (AS64500, FRR) drops RPKI invalid routes
                  from every eBGP neighbor.
  role    on|off  BGP Roles (RFC 9234) on the two FRR sessions to the
                  customer: AS64504 marks its routes with OTC, and our border
                  drops OTC routes from the customer. Resets both sessions.

Views:
  status          raven status: postures, RIBs, RTR and BMP peers.
  routes [opts]   raven routes --format wide, sorted by prefix and RIB. Extra
                  options go to raven routes (for example --rib loc-rib).

Options:
  -h, --help      Show this help.

Examples:
  ./scenario.sh leak on
  ./scenario.sh routes --posture path-suspect
  ./scenario.sh rov on
  ./scenario.sh role on
EOF
}

if [[ -t 1 ]]; then
  BOLD=$'\e[1;36m'
  RESET=$'\e[0m'
else
  BOLD=""
  RESET=""
fi

step() {
  printf '\n%s== %s%s\n' "$BOLD" "$1" "$RESET"
}

raven() {
  docker exec "$LAB-raven" raven --address "$RAVEN_API" "$@"
}

# sr_cli -e enters candidate mode and commits when its input ends.
srl() {
  local node=$1
  shift
  printf '%s\n' "$@" | docker exec -i "$LAB-$node" sr_cli -ec
}

frr() {
  local node=$1
  shift
  local args=()
  for line in "$@"; do
    args+=(-c "$line")
  done
  docker exec "$LAB-$node" vtysh -c "configure terminal" "${args[@]}"
}

leak() {
  if [[ $1 == "on" ]]; then
    srl customer "set / network-instance default protocols bgp neighbor 10.0.3.1 export-policy [ LEAK ]"
  else
    srl customer "delete / network-instance default protocols bgp neighbor 10.0.3.1 export-policy"
  fi
}

hijack() {
  if [[ $1 == "on" ]]; then
    srl peer \
      "set / interface lo0 subinterface 0 ipv4 address 203.0.113.129/25" \
      "set / routing-policy prefix-set OWN prefix 203.0.113.128/25 mask-length-range exact"
  else
    srl peer \
      "delete / interface lo0 subinterface 0 ipv4 address 203.0.113.129/25" \
      "delete / routing-policy prefix-set OWN prefix 203.0.113.128/25 mask-length-range exact"
  fi
}

rov() {
  local map
  for map in FROM-TRANSIT FROM-PEER FROM-CUSTOMER; do
    if [[ $1 == "on" ]]; then
      frr border "route-map $map deny 5" "match rpki invalid"
    else
      frr border "no route-map $map deny 5"
    fi
  done
}

# FRR applies a new local role only after a session reset.
role() {
  local no=""
  [[ $1 == "off" ]] && no="no "
  frr internet "router bgp 64504" "${no}neighbor 10.0.5.1 local-role provider"
  frr border "router bgp 64500" "${no}neighbor 10.0.3.2 local-role provider"
  docker exec "$LAB-internet" vtysh -c "clear bgp 10.0.5.1"
  docker exec "$LAB-border" vtysh -c "clear bgp 10.0.3.2"
}

if (( $# == 0 )); then
  usage >&2
  exit 1
fi

case $1 in
  -h|--help)
    usage
    ;;
  leak|hijack|rov|role)
    if (( $# != 2 )) || [[ $2 != "on" && $2 != "off" ]]; then
      usage >&2
      exit 1
    fi
    step "$1 $2"
    "$1" "$2"
    ;;
  status)
    step "raven status"
    raven status
    ;;
  routes)
    shift
    step "raven routes $*"
    raven routes --format wide "$@" | { IFS= read -r header; echo "$header"; sort -k1,1V -k4,4; }
    ;;
  *)
    usage >&2
    exit 1
    ;;
esac
