#!/bin/bash
# Builds the Linux data plane of an FRR EVPN leaf: VRF RED, a VLAN-aware bridge, one VXLAN
# device per VNI, the anycast gateway SVIs and the access ports. FRR reads the result from the kernel.
set -eu

usage() {
  cat <<'EOF'
Usage: setup.sh VTEP_IP PORT...

Builds the data plane of an EVPN leaf. Each PORT is IFACE:VLAN, or BOND+IFACE:VLAN for an
Ethernet Segment member: the bond uses LACP with the system MAC 44:38:39:ff:00:01, the
es-sys-mac of the FRR configuration.

VNIs: 110 (VLAN 10), 120 (VLAN 20), 1000 (L3VNI of VRF RED, VLAN 4001).

Example:
  setup.sh 10.0.0.12 bond1+eth3:10 eth4:10
EOF
}

if (( $# < 2 )) || [[ $1 == "-h" || $1 == "--help" ]]; then
  usage
  exit 1
fi

vtep=$1
shift
id=${vtep##*.}

sysctl -qw net.ipv4.ip_forward=1
sysctl -qw net.ipv6.conf.all.forwarding=1
sysctl -qw net.ipv6.conf.default.accept_dad=0

ip link add RED type vrf table 1000
ip link set RED up

ip link add br0 type bridge vlan_filtering 1 vlan_default_pvid 0
# A fixed bridge MAC gives a fixed router MAC in the type 5 and type 2 routes of each leaf.
ip link set br0 address "02:00:00:00:01:$id"
ip link set br0 addrgenmode none
ip link set br0 up

for map in 110:10 120:20 1000:4001; do
  vni=${map%%:*}
  vlan=${map##*:}
  ip link add "vxlan$vni" type vxlan id "$vni" dstport 4789 local "$vtep" nolearning
  ip link set "vxlan$vni" master br0 addrgenmode none
  ip link set "vxlan$vni" type bridge_slave neigh_suppress on learning off
  bridge vlan add dev "vxlan$vni" vid "$vlan" pvid untagged
  bridge vlan add dev br0 vid "$vlan" self
  ip link set "vxlan$vni" up
done

# The same gateway MAC and addresses on every leaf: the distributed anycast gateway.
for vlan in 10 20; do
  ip link add "vlan$vlan" link br0 type vlan id "$vlan"
  ip link set "vlan$vlan" address 00:00:5e:00:01:01 master RED
  ip addr add "10.$vlan.$vlan.1/24" dev "vlan$vlan"
  ip -6 addr add "2001:db8:$vlan::1/64" dev "vlan$vlan" nodad
  ip link set "vlan$vlan" up
done
ip link add vlan4001 link br0 type vlan id 4001
ip link set vlan4001 master RED addrgenmode none
ip link set vlan4001 up

for port in "$@"; do
  iface=${port%%:*}
  vlan=${port##*:}
  if [[ $iface == *+* ]]; then
    bond=${iface%%+*}
    member=${iface##*+}
    ip link add "$bond" type bond mode 802.3ad lacp_rate fast ad_actor_system 44:38:39:ff:00:01
    ip link set "$member" down
    ip link set "$member" master "$bond"
    iface=$bond
  fi
  ip link set "$iface" master br0
  bridge vlan add dev "$iface" vid "$vlan" pvid untagged
  ip link set "$iface" up
done
