#!/bin/bash
# Builds RAVEN from a local checkout, shows the BGP Roles of each session as
# FRR and RAVEN see them, extracts the captured Peer Up messages, and turns on
# the two role failures that BMP cannot show.
set -euo pipefail

LAB="clab-raven-bgp-role"
RAVEN_API="127.0.0.1:11020"

usage() {
  cat <<'EOF'
Usage: scenario.sh build <raven checkout>
       scenario.sh status | bgp | peerups
       scenario.sh <event> <on|off>

Setup:
  build <dir>     docker build -t raven:local <dir>. Run it before
                  containerlab deploy, and again after a code change (then
                  redeploy the raven node).

Views:
  status          raven peers: the roles RAVEN read from each Peer Up.
  bgp             The edge router's view: state, local and remote role per
                  neighbor.
  peerups         Lists the Peer Up messages of the newest capture, with the
                  role in each OPEN, and writes each one to
                  captures/peerup-<n>-<peer>.bmp.

Events (each resets the session it changes):
  mismatch on|off The provider announces customer, like the edge: a Role
                  Mismatch (RFC 9234 §4.2). The session goes down and stays
                  down; RAVEN sees the Peer Down and no Peer Up.
  strict   on|off The edge requires a role from the customer (strict-mode),
                  which sends none. Same result.

Options:
  -h, --help      Show this help.

Examples:
  ./scenario.sh build ~/tools/bgp-routing-security-monitor
  containerlab deploy -t raven_bgp_role.clab.yml
  ./scenario.sh status
  ./scenario.sh mismatch on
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

frr() {
  local node=$1
  shift
  local args=()
  for line in "$@"; do
    args+=(-c "$line")
  done
  docker exec "$LAB-$node" vtysh -c "configure terminal" "${args[@]}"
}

# FRR applies a new local role only after a hard session reset.
mismatch() {
  local role="provider"
  [[ $1 == "on" ]] && role="customer"
  frr provider "router bgp 64501" "neighbor 10.0.1.1 local-role $role"
  docker exec "$LAB-provider" vtysh -c "clear bgp 10.0.1.1"
}

strict() {
  local mode=""
  [[ $1 == "on" ]] && mode=" strict-mode"
  frr edge "router bgp 64500" "neighbor 10.0.2.2 local-role provider$mode"
  docker exec "$LAB-edge" vtysh -c "clear bgp 10.0.2.2"
}

bgp() {
  # FRR prints a neighbor's roles before its state.
  docker exec "$LAB-edge" vtysh -c "show bgp neighbors" | awk '
    /^BGP neighbor is/ { gsub(",", "", $4); gsub(",", "", $7); peer = $4; asn = $7 }
    /Local Role:/ { local = $3 }
    /Remote Role:/ { remote = $3 }
    /BGP state =/ {
      split($0, s, "= "); split(s[2], t, ",")
      printf "%-10s AS%-6s %-12s local %-10s remote %s\n", peer, asn, t[1], local, remote
    }
  '
}

if (( $# == 0 )); then
  usage >&2
  exit 1
fi

case $1 in
  -h|--help)
    usage
    ;;
  build)
    if (( $# != 2 )) || [[ ! -f $2/Dockerfile ]]; then
      usage >&2
      exit 1
    fi
    step "docker build -t raven:local $2"
    docker build -t raven:local \
      --build-arg VERSION="$(git -C "$2" describe --tags --always --dirty)" \
      --build-arg COMMIT="$(git -C "$2" rev-parse --short HEAD)" "$2"
    ;;
  status)
    step "raven peers"
    raven peers
    ;;
  bgp)
    step "edge: BGP Roles per neighbor"
    bgp
    ;;
  peerups)
    step "Peer Up messages in the newest capture"
    docker exec "$LAB-capture" python3 /capture/peerups.py
    ;;
  mismatch|strict)
    if (( $# != 2 )) || [[ $2 != "on" && $2 != "off" ]]; then
      usage >&2
      exit 1
    fi
    step "$1 $2"
    "$1" "$2"
    ;;
  *)
    usage >&2
    exit 1
    ;;
esac
