# raven_bgp_role

A containerlab lab for BGP Roles (RFC 9234) in [RAVEN](https://github.com/nokia-steward/bgp-routing-security-monitor). Our edge router sends its Adj-RIB-In pre-policy and its Loc-RIB over BMP to RAVEN, built from a local checkout, and to a capture node that writes the raw BMP stream. Each of the five neighbors shows one role case, and every router runs FRR, so both ends of a session can announce a role. A script shows the roles as FRR and RAVEN see them, extracts the captured Peer Up messages as test fixtures, and turns on the two role failures that BMP cannot show.

It is the test lab of [issue #153](https://github.com/nokia-steward/bgp-routing-security-monitor/issues/153): part 1 reads the roles from the Peer Up; part 2 will use them for `aspa-default-procedure: auto`.

Tested in December 2026 with FRR 10.7.1, NLnet Labs RTRTR 0.3.3 and RAVEN from the branch `feat/bgp-role-peer-up`.

## Topology

```text
  RAVEN   ◄── BMP ──┐
  capture ◄── BMP ──┤
                  edge AS64500 ──┬── provider AS64501
  RTRTR ── RTR ──► RAVEN         ├── customer AS64502
                                 ├── peer     AS64503
                                 ├── rs       AS64504
                                 └── core     AS64500 (iBGP)
```

| Neighbor | Case | Role of the edge | Role of the neighbor |
| --- | --- | --- | --- |
| provider | both sides | customer | provider |
| customer | ours only | provider | none |
| peer | theirs only | none | peer |
| rs | route server, both sides | rs-client | rs-server (FRR's name for rs) |
| core | iBGP | none | none: FRR refuses a role on iBGP |

Each neighbor announces one prefix of its own: `198.51.100.0/26` (provider), `198.51.100.64/26` (customer), `198.51.100.128/26` (peer), `198.51.100.192/26` (rs) and `203.0.113.0/24` (core). The edge announces `192.0.2.0/24`.

RAVEN ingests no route before its first RTR sync, so the lab has an RTR cache: RTRTR serves `rpki/rpki.json`, with a ROA for each prefix and two ASPA records. RAVEN runs with `aspa-default-procedure: auto` and no `aspa-peers`, so every route shows which procedure RAVEN picks with only the BGP Roles to go on.

## Run

Containerlab needs root or the `clab_admins` group. Build the RAVEN image first:

```bash
./scenario.sh build ~/tools/bgp-routing-security-monitor   # docker build -t raven:local
containerlab deploy -t raven_bgp_role.clab.yml
./scenario.sh status                                       # raven peers, with the roles
containerlab destroy -t raven_bgp_role.clab.yml --cleanup
```

After a code change, run `build` again and redeploy (or `containerlab deploy -t raven_bgp_role.clab.yml --reconfigure`).

`./scenario.sh --help` lists the commands:

| Command | Effect |
| --- | --- |
| `./scenario.sh status` | `raven peers`: the roles RAVEN read from each Peer Up |
| `./scenario.sh bgp` | The edge router's view: state, local and remote role per neighbor |
| `./scenario.sh peerups` | Lists the Peer Up messages of the newest capture with the role in each OPEN, and writes each one to `captures/peerup-<n>-<peer>.bmp` |
| `./scenario.sh mismatch on` | The provider announces `customer`, like the edge: a Role Mismatch (RFC 9234 §4.2). The session goes down and stays down |
| `./scenario.sh strict on` | The edge requires a role from the customer (`strict-mode`), which sends none. Same result |

Each event takes `off` to revert it.

## Results

At start:

```text
$ ./scenario.sh status
ROUTER  VRF     PEER      TYPE     ASN    ROUTER ID   LOCAL ROLE  REMOTE ROLE  STATE  ROUTES  UP SINCE
edge    global  10.0.1.2  global   64501  10.255.0.2  customer    provider     up     1       2026-12-13T15:58:06Z
edge    global  10.0.2.2  global   64502  10.255.0.3  provider    -            up     1       2026-12-13T15:58:06Z
edge    global  10.0.3.2  global   64503  10.255.0.4  -           peer         up     1       2026-12-13T15:58:06Z
edge    global  10.0.4.2  global   64504  10.255.0.5  rs-client   rs           up     1       2026-12-13T15:58:06Z
edge    global  loc-rib   loc-rib  64500  10.255.0.1  -           -            up     6       2026-12-13T15:58:03Z
edge    global  10.0.5.2  global   64500  10.255.0.6  -           -            up     1       2026-12-13T15:58:06Z
```

With `mismatch on` or `strict on`, FRR shows the session `Idle`, and RAVEN gets a BMP Peer Down and then no Peer Up: the session never reaches Established, so BMP has nothing to report. RAVEN keeps the roles of the last Peer Up on the peer, with the state `down`. Only the router logs say why.

## Notes

- **FRR role names.** FRR calls the route server role `rs-server`; RFC 9234 and RAVEN call it `rs`.
- **iBGP.** FRR refuses `local-role` on an iBGP session: `External roles can be set only on eBGP session`. The core session shows that RAVEN reports no role there.
- **Session reset.** A new `local-role` applies only after a hard reset (`clear bgp <neighbor>`); the scenario events do it.
- **Pre-policy over BMP.** FRR sends the Adj-RIB-In pre-policy only for neighbors with `soft-reconfiguration inbound`.
- **Domain name.** FRR sends the kernel domain name in the FQDN capability, and a container copies the host's. Each FRR node sets its own to `lab.example` at start (`/proc/sys/kernel/domainname`, in its own UTS namespace), so the captures carry no host domain. The `domainname` command of FRR does not change it.
- **Captures.** The capture node writes one file per BMP session in `captures/`, owned by root; you can still delete them, because the directory is yours.
