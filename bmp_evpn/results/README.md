# Results

The recorded output of `scenario.sh`, from the runs of 16 December 2026. Compare it with your own run. Back to the [lab README](../README.md).

| File | Content |
| --- | --- |
| [`01-baseline.txt`](01-baseline.txt) | Routes per view and route type, and the full Loc-RIB of spine1 |
| [`02-mac-move.txt`](02-mac-move.txt) | The MAC move and its MAC Mobility sequence numbers |
| [`03-mac-flap.txt`](03-mac-flap.txt) | 15 moves in about one minute |
| [`04-es-link.txt`](04-es-link.txt) | The type 1 and type 4 routes withdrawn when one ES link goes down |
| [`05-leaf3-down.txt`](05-leaf3-down.txt) | Peer Down of leaf3, with FRR 10.7.1 |
| [`06-leaf3-down-frr-fix.txt`](06-leaf3-down-frr-fix.txt) | The same with an FRR build of [PR #23532](https://github.com/FRRouting/frr/pull/23532) |
| [`07-filter.txt`](07-filter.txt) | The filtered route: in pre-policy, not in post-policy and Loc-RIB |
| [`08-nexthop.txt`](08-nexthop.txt) | The unreachable next hop: in pre-policy only |
| [`09-softreconf.txt`](09-softreconf.txt) | spine2 without `soft-reconfiguration inbound`: every pre-policy route arrives as a withdraw |
| [`10-relay-baseline.txt`](10-relay-baseline.txt) | The Loc-RIB of the relay and of spine1: the same routes, the same attributes |
| [`11-relay-filter.txt`](11-relay-filter.txt) | The route filtered on spine1: the relay gets it from spine2 only |
| [`12-relay-leaf3-down.txt`](12-relay-leaf3-down.txt) | leaf3 down: withdraws and no Peer Down on the relay; no stale route on the relay, every route of leaf3 on each spine |
| [`13-relay-nexthop.txt`](13-relay-nexthop.txt) | The relay without routes to the VTEPs: pre-policy only |
| [`14-relay-mac-move.txt`](14-relay-mac-move.txt) | The MAC move seen by spine1 and by the relay, with the same MAC Mobility sequence numbers |
| [`15-relay-es-link.txt`](15-relay-es-link.txt) | The ES link failure seen by spine1 and by the relay: the same type 1 and type 4 withdraws |

## What the runs show

- **All five route types arrive and decode**: ESI, Ethernet Tag, MAC, IPv4 and IPv6, VNI, Router MAC, route targets, ES-Import RT, DF election, PMSI tunnel. Each view of each spine has the same 48 routes after the initial sync.
- **A MAC move is a withdraw and a new route**, not an update: each VTEP has its own RD. The MAC Mobility sequence number goes up on each move (1, 2, then up to 15 with `mac-flap`).
- **An ES link failure** withdraws the type 4 route and the per-ES type 1 route of leaf1; the per-EVI type 1 route stays.
- **FRR 10.7.1 needs `soft-reconfiguration inbound` for the pre-policy view.** Without it, every pre-policy route arrives as a withdraw without attributes, and the initial sync sends none. With it, FRR 10.7.1 drops the PMSI Tunnel type of received type 3 routes (PR #22896 fixes it): the reflected routes say "No info", and leaf1 had no flood list for its remote VTEPs.
- **FRR 10.7.1 sends no Loc-RIB withdraw for the routes lost with a peer**: the dashboard keeps every best path of leaf3 (16 in `05`) while leaf3 is down. PR #23532 fixes it (merged in master and `stable/10.8`, not in a release yet).
- **FRR leaves a route with an unreachable next hop out of the post-policy view**, not only out of the Loc-RIB. FRR counts these routes in the experimental BMP statistic 65531.
- **The relay sees the same Loc-RIB as a reflector**: the same routes, with the same next hop, VNI, ESI, MAC Mobility, Router MAC and route targets. It loses what happens inside the reflector: the routes a reflector filters or does not select, the BGP sessions of the leaves (a leaf down is a set of withdraws, not a Peer Down), and the reason of a change.
- **With two reflectors, the relay shows a filter as a difference between them**: the route filtered on spine1 still comes from spine2. With one reflector, the route would just be absent.
- **The relay needs the underlay routes to the VTEPs.** Without them, its BGP sessions stay up, but FRR leaves every route out of post-policy and Loc-RIB: the BMP feed has pre-policy only.
