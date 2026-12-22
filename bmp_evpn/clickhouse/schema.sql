-- GoBMP publishes one JSON message per route or event, on one Kafka topic per message type.
-- Per topic: a Kafka engine table reads the topic, a materialized view parses the JSON into a history
-- table, and a second materialized view keeps the last state of each key in a _current twin.
CREATE DATABASE IF NOT EXISTS bmp;

-- History: every message, in arrival order.

CREATE TABLE bmp.evpn
(
    seq UInt64,
    received DateTime64(3, 'UTC'),
    bmp_time Nullable(DateTime64(6, 'UTC')),
    router_ip String,
    peer_ip Nullable(String),
    peer_asn Nullable(Int64),
    peer_type Nullable(Int16),
    rib LowCardinality(String),
    action LowCardinality(String),
    is_eor Bool,
    route_type Int16,
    route_key String,
    rd String,
    esi Nullable(String),
    eth_tag Nullable(Int64),
    mac Nullable(String),
    ip Nullable(String),
    ip_len Nullable(Int16),
    gw_ip Nullable(String),
    vni Nullable(Int32),
    nexthop Nullable(String),
    originator_id Nullable(String),
    route_targets Array(String),
    ext_communities Array(String),
    mac_mobility_seq Nullable(Int32),
    mac_sticky Nullable(Bool),
    router_mac Nullable(String),
    raw String
)
ENGINE = MergeTree
ORDER BY (router_ip, received, seq);

CREATE TABLE bmp.peer
(
    seq UInt64,
    received DateTime64(3, 'UTC'),
    bmp_time Nullable(DateTime64(6, 'UTC')),
    router_name Nullable(String),
    router_ip String,
    speaker_ip Nullable(String),
    peer_ip String,
    peer_asn Nullable(Int64),
    peer_bgp_id Nullable(String),
    peer_hostname Nullable(String),
    peer_type Int16,
    action LowCardinality(String),
    bmp_reason Nullable(Int32),
    raw String
)
ENGINE = MergeTree
ORDER BY (router_ip, received, seq);

-- GoBMP leaves out a counter at 0, so a missing counter reads as 0.
CREATE TABLE bmp.stats
(
    seq UInt64,
    received DateTime64(3, 'UTC'),
    router_ip String,
    peer_ip String,
    peer_type Int16,
    rejected UInt32,
    duplicate_withdraws UInt32,
    cluster_list_loops UInt32,
    as_path_loops UInt32,
    originator_id_loops UInt32,
    updates_as_withdraw UInt32,
    adj_rib_in UInt64,
    loc_rib UInt64,
    raw String
)
ENGINE = MergeTree
ORDER BY (router_ip, received, seq);

-- Current state: the row with the highest Kafka offset wins; a withdraw marks the route deleted.
-- Read these tables with FINAL: merges replace rows in the background, not at insert.

CREATE TABLE bmp.evpn_current
(
    seq UInt64,
    received DateTime64(3, 'UTC'),
    router_ip String,
    peer_ip String,
    peer_type Nullable(Int16),
    rib LowCardinality(String),
    route_type Int16,
    route_key String,
    rd String,
    esi Nullable(String),
    eth_tag Nullable(Int64),
    mac Nullable(String),
    ip Nullable(String),
    ip_len Nullable(Int16),
    gw_ip Nullable(String),
    vni Nullable(Int32),
    nexthop Nullable(String),
    originator_id Nullable(String),
    route_targets Array(String),
    ext_communities Array(String),
    mac_mobility_seq Nullable(Int32),
    mac_sticky Nullable(Bool),
    router_mac Nullable(String),
    is_deleted UInt8
)
ENGINE = ReplacingMergeTree(seq, is_deleted)
ORDER BY (router_ip, peer_ip, rib, route_key);

CREATE TABLE bmp.peer_current
(
    seq UInt64,
    received DateTime64(3, 'UTC'),
    router_ip String,
    peer_ip String,
    peer_asn Nullable(Int64),
    peer_bgp_id Nullable(String),
    peer_hostname Nullable(String),
    peer_type Int16,
    action LowCardinality(String),
    bmp_reason Nullable(Int32)
)
ENGINE = ReplacingMergeTree(seq)
ORDER BY (router_ip, peer_ip, peer_type);

CREATE TABLE bmp.stats_current
(
    seq UInt64,
    received DateTime64(3, 'UTC'),
    router_ip String,
    peer_ip String,
    peer_type Int16,
    rejected UInt32,
    duplicate_withdraws UInt32,
    cluster_list_loops UInt32,
    as_path_loops UInt32,
    originator_id_loops UInt32,
    updates_as_withdraw UInt32,
    adj_rib_in UInt64,
    loc_rib UInt64
)
ENGINE = ReplacingMergeTree(seq)
ORDER BY (router_ip, peer_ip, peer_type);

-- BMP carries the VNI, not the VLAN: the VLAN of each VNI comes from the leaf configuration.
CREATE TABLE bmp.vni_vlan (vni Int32, vlan Int32, name String) ENGINE = MergeTree ORDER BY vni;
INSERT INTO bmp.vni_vlan VALUES (110, 10, 'VLAN 10'), (120, 20, 'VLAN 20'), (1000, 4001, 'VRF RED');

-- Kafka consumers. A one-second flush keeps the dashboard close to real time; the default is several seconds.

CREATE TABLE bmp.evpn_queue (raw String)
ENGINE = Kafka
SETTINGS kafka_broker_list = '172.31.96.11:9092', kafka_topic_list = 'gobmp.parsed.evpn',
    kafka_group_name = 'clickhouse-evpn', kafka_format = 'JSONAsString', kafka_flush_interval_ms = 1000;

CREATE TABLE bmp.peer_queue (raw String)
ENGINE = Kafka
SETTINGS kafka_broker_list = '172.31.96.11:9092', kafka_topic_list = 'gobmp.parsed.peer',
    kafka_group_name = 'clickhouse-peer', kafka_format = 'JSONAsString', kafka_flush_interval_ms = 1000;

CREATE TABLE bmp.stats_queue (raw String)
ENGINE = Kafka
SETTINGS kafka_broker_list = '172.31.96.11:9092', kafka_topic_list = 'gobmp.parsed.statistics',
    kafka_group_name = 'clickhouse-stats', kafka_format = 'JSONAsString', kafka_flush_interval_ms = 1000;

-- seq is the Kafka offset: GoBMP creates each topic with one partition, so it orders the events of
-- a topic. received is the Kafka message time: it orders events across topics.
CREATE MATERIALIZED VIEW bmp.evpn_queue_mv TO bmp.evpn AS
WITH
    JSONExtract(raw, 'base_attrs', 'ext_community_list', 'Array(String)') AS communities,
    toInt16(JSONExtractInt(raw, 'route_type')) AS rt,
    JSONExtractString(raw, 'vpn_rd') AS rd_,
    nullIf(JSONExtractString(raw, 'eth_segment_id'), '') AS esi_,
    -- GoBMP encodes the Ethernet Tag as a byte array, which JSON carries in base64.
    if(JSONHas(raw, 'eth_tag'),
       toInt64(reinterpretAsUInt32(reverse(base64Decode(JSONExtractString(raw, 'eth_tag'))))), NULL) AS tag_,
    nullIf(JSONExtractString(raw, 'mac'), '') AS mac_,
    nullIf(JSONExtractString(raw, 'ip_address'), '') AS ip_,
    if(JSONHas(raw, 'ip_len'), toInt16(JSONExtractInt(raw, 'ip_len')), NULL) AS len_,
    JSONExtract(raw, 'rawlabels', 'Array(Int64)') AS labels,
    -- GoBMP prints MAC Mobility as macmob=<flags>:<sequence>; flag bit 0 is the sticky bit.
    splitByChar(':', replaceOne(arrayFirst(c -> startsWith(c, 'macmob='), communities), 'macmob=', '')) AS macmob
SELECT
    _offset AS seq,
    coalesce(_timestamp_ms, now64(3)) AS received,
    parseDateTime64BestEffortOrNull(JSONExtractString(raw, 'timestamp'), 6, 'UTC') AS bmp_time,
    JSONExtractString(raw, 'router_ip') AS router_ip,
    nullIf(JSONExtractString(raw, 'peer_ip'), '') AS peer_ip,
    if(JSONHas(raw, 'peer_asn'), JSONExtractInt(raw, 'peer_asn'), NULL) AS peer_asn,
    if(JSONHas(raw, 'peer_type'), toInt16(JSONExtractInt(raw, 'peer_type')), NULL) AS peer_type,
    multiIf(
        JSONExtractBool(raw, 'is_loc_rib'), 'loc-rib',
        JSONExtractBool(raw, 'is_adj_rib_out'),
            if(JSONExtractBool(raw, 'is_adj_rib_out_post_policy'), 'adj-rib-out-post', 'adj-rib-out-pre'),
        if(JSONExtractBool(raw, 'is_adj_rib_in_post_policy'), 'post-policy', 'pre-policy')) AS rib,
    JSONExtractString(raw, 'action') AS action,
    JSONExtractBool(raw, 'is_eor') AS is_eor,
    rt AS route_type,
    -- The route key of RFC 7432 and RFC 9136: the NLRI fields that identify a route.
    concat(rd_, '|', toString(rt), '|', multiIf(
        rt = 1, concat(ifNull(esi_, ''), '|', ifNull(toString(tag_), '')),
        rt = 2, concat(ifNull(toString(tag_), ''), '|', ifNull(mac_, ''), '|', ifNull(ip_, '')),
        rt = 3, concat(ifNull(toString(tag_), ''), '|', ifNull(ip_, '')),
        rt = 4, concat(ifNull(esi_, ''), '|', ifNull(ip_, '')),
        rt = 5, concat(ifNull(toString(tag_), ''), '|', ifNull(ip_, ''), '/', ifNull(toString(len_), '')),
        concat(ifNull(esi_, ''), '|', ifNull(toString(tag_), ''), '|', ifNull(mac_, ''), '|',
               ifNull(ip_, ''), '/', ifNull(toString(len_), '')))) AS route_key,
    rd_ AS rd,
    esi_ AS esi,
    tag_ AS eth_tag,
    mac_ AS mac,
    ip_ AS ip,
    len_ AS ip_len,
    nullIf(JSONExtractString(raw, 'gw_address'), '') AS gw_ip,
    -- With VXLAN, the label carries the VNI (RFC 8365); a type 3 route carries it in its PMSI Tunnel.
    -- A withdraw, a type 4 route and a per-ES type 1 route carry the label 0: no VNI.
    nullIf(if(length(labels) > 0, toInt32(labels[1]),
       if(JSONHas(raw, 'pmsi_tunnel'), toInt32(JSONExtractInt(raw, 'pmsi_tunnel', 'raw_label')), NULL)), 0) AS vni,
    nullIf(JSONExtractString(raw, 'nexthop'), '') AS nexthop,
    nullIf(JSONExtractString(raw, 'base_attrs', 'originator_id'), '') AS originator_id,
    arrayMap(c -> substring(c, 4), arrayFilter(c -> startsWith(c, 'rt='), communities)) AS route_targets,
    communities AS ext_communities,
    if(length(macmob) = 2, toInt32OrNull(macmob[2]), NULL) AS mac_mobility_seq,
    if(length(macmob) = 2, bitAnd(toUInt8OrZero(macmob[1]), 1) = 1, NULL) AS mac_sticky,
    nullIf(replaceOne(arrayFirst(c -> startsWith(c, 'rmac='), communities), 'rmac=', ''), '') AS router_mac,
    raw
FROM bmp.evpn_queue;

-- The FQDN capability (code 73) holds a length-prefixed hostname, then a length-prefixed domain.
CREATE MATERIALIZED VIEW bmp.peer_queue_mv TO bmp.peer AS
WITH base64Decode(JSONExtractString(raw, 'recv_cap', '73', 1, 'capability_value')) AS fqdn
SELECT
    _offset AS seq,
    coalesce(_timestamp_ms, now64(3)) AS received,
    parseDateTime64BestEffortOrNull(JSONExtractString(raw, 'timestamp'), 6, 'UTC') AS bmp_time,
    nullIf(JSONExtractString(raw, 'router_name'), '') AS router_name,
    JSONExtractString(raw, 'router_ip') AS router_ip,
    nullIf(JSONExtractString(raw, 'speaker_ip'), '') AS speaker_ip,
    JSONExtractString(raw, 'remote_ip') AS peer_ip,
    if(JSONHas(raw, 'remote_asn'), JSONExtractInt(raw, 'remote_asn'), NULL) AS peer_asn,
    nullIf(JSONExtractString(raw, 'remote_bgp_id'), '') AS peer_bgp_id,
    if(length(fqdn) > 1, substring(fqdn, 2, reinterpretAsUInt8(substring(fqdn, 1, 1))), NULL) AS peer_hostname,
    toInt16(JSONExtractInt(raw, 'peer_type')) AS peer_type,
    JSONExtractString(raw, 'action') AS action,
    if(JSONHas(raw, 'bmp_reason'), toInt32(JSONExtractInt(raw, 'bmp_reason')), NULL) AS bmp_reason,
    raw
FROM bmp.peer_queue;

CREATE MATERIALIZED VIEW bmp.stats_queue_mv TO bmp.stats AS
SELECT
    _offset AS seq,
    coalesce(_timestamp_ms, now64(3)) AS received,
    JSONExtractString(raw, 'router_ip') AS router_ip,
    JSONExtractString(raw, 'remote_ip') AS peer_ip,
    toInt16(JSONExtractInt(raw, 'peer_type')) AS peer_type,
    toUInt32(JSONExtractUInt(raw, 'prefixes_rejected_inbound')) AS rejected,
    toUInt32(JSONExtractUInt(raw, 'duplicate_withdraws')) AS duplicate_withdraws,
    toUInt32(JSONExtractUInt(raw, 'invalidated_due_cluster')) AS cluster_list_loops,
    toUInt32(JSONExtractUInt(raw, 'invalidated_due_aspath')) AS as_path_loops,
    toUInt32(JSONExtractUInt(raw, 'invalidated_due_originator_id')) AS originator_id_loops,
    toUInt32(JSONExtractUInt(raw, 'updates_as_withdraw')) AS updates_as_withdraw,
    JSONExtractUInt(raw, 'ads_rib_in') AS adj_rib_in,
    JSONExtractUInt(raw, 'local_rib') AS loc_rib,
    raw
FROM bmp.stats_queue;

CREATE MATERIALIZED VIEW bmp.evpn_current_mv TO bmp.evpn_current AS
SELECT seq, received, router_ip, ifNull(peer_ip, '') AS peer_ip, peer_type, rib, route_type, route_key, rd, esi,
    eth_tag, mac, ip, ip_len, gw_ip, vni, nexthop, originator_id, route_targets, ext_communities,
    mac_mobility_seq, mac_sticky, router_mac, toUInt8(action = 'del') AS is_deleted
FROM bmp.evpn
WHERE NOT is_eor;

CREATE MATERIALIZED VIEW bmp.peer_current_mv TO bmp.peer_current AS
SELECT seq, received, router_ip, peer_ip, peer_asn, peer_bgp_id, peer_hostname, peer_type, action, bmp_reason
FROM bmp.peer;

CREATE MATERIALIZED VIEW bmp.stats_current_mv TO bmp.stats_current AS
SELECT * EXCEPT raw FROM bmp.stats;

-- Names. GoBMP names a router by the local address of its BGP sessions in the Adj-RIB-In views, and
-- by the BMP speaker address in the Loc-RIB view: the routers view maps both to the sysName.
CREATE VIEW bmp.routers AS
SELECT DISTINCT router_ip, router_name FROM (
    SELECT router_ip, assumeNotNull(router_name) AS router_name FROM bmp.peer WHERE router_name IS NOT NULL
    UNION ALL
    SELECT assumeNotNull(speaker_ip) AS router_ip, assumeNotNull(router_name) AS router_name FROM bmp.peer
    WHERE router_name IS NOT NULL AND speaker_ip IS NOT NULL
);

-- The hostname each BGP peer sends in its FQDN capability. The leaves peer from the loopback that is
-- also their VTEP address, so it also names the VTEP of a route.
CREATE VIEW bmp.peer_names AS
SELECT peer_ip, argMax(peer_hostname, seq) AS hostname
FROM bmp.peer WHERE peer_type = 0 AND peer_hostname IS NOT NULL
GROUP BY peer_ip;

-- The joined columns get their own names: ClickHouse prefixes a column that both sides of a join have.
-- A withdraw has no next hop and no label. Its VTEP comes from the RD, which FRR builds from the
-- router ID, and the router ID of a leaf is its VTEP address in this fabric. Its VNI comes from the
-- announcements with the same RD: one RD names one EVI.
CREATE VIEW bmp.evpn_log AS
SELECT coalesce(nullIf(r_name, ''), router_ip) AS router, coalesce(nullIf(h_name, ''), vtep_ip) AS vtep,
    coalesce(nullIf(n_name, ''), toString(coalesce(vni, d_vni))) AS vlan, e.* EXCEPT vtep_ip REPLACE (coalesce(vni, d_vni) AS vni)
FROM (SELECT *, coalesce(nexthop, splitByChar(':', rd)[1]) AS vtep_ip FROM bmp.evpn) AS e
LEFT JOIN (SELECT rd AS d_rd, any(vni) AS d_vni FROM bmp.evpn WHERE action = 'add' AND vni IS NOT NULL GROUP BY rd) AS d
    ON d_rd = rd
LEFT JOIN (SELECT router_ip AS r_ip, router_name AS r_name FROM bmp.routers) AS r ON r_ip = router_ip
LEFT JOIN (SELECT peer_ip AS h_ip, hostname AS h_name FROM bmp.peer_names) AS h ON h_ip = vtep_ip
LEFT JOIN (SELECT vni AS n_vni, name AS n_name FROM bmp.vni_vlan) AS n ON n_vni = coalesce(vni, d_vni);

CREATE VIEW bmp.peer_log AS
SELECT coalesce(nullIf(r_name, ''), router_ip) AS router, if(peer_type = 3, 'Loc-RIB', coalesce(nullIf(h_name, ''), peer_ip)) AS peer_name, p.*
FROM bmp.peer AS p
LEFT JOIN (SELECT router_ip AS r_ip, router_name AS r_name FROM bmp.routers) AS r ON r_ip = router_ip
LEFT JOIN (SELECT peer_ip AS h_ip, hostname AS h_name FROM bmp.peer_names) AS h ON h_ip = peer_ip;

-- GoBMP can publish a Peer Down under the BMP address and the next Peer Up under the BGP address
-- of the same router: the last state is kept per router name, not per address.
CREATE VIEW bmp.peer_state AS
SELECT coalesce(nullIf(r_name, ''), router_ip) AS router, if(peer_type = 3, 'Loc-RIB', coalesce(nullIf(h_name, ''), peer_ip)) AS peer_name, p.*
FROM (SELECT * FROM bmp.peer_current FINAL) AS p
LEFT JOIN (SELECT router_ip AS r_ip, router_name AS r_name FROM bmp.routers) AS r ON r_ip = router_ip
LEFT JOIN (SELECT peer_ip AS h_ip, hostname AS h_name FROM bmp.peer_names) AS h ON h_ip = peer_ip
ORDER BY seq DESC
LIMIT 1 BY router, peer_ip, peer_type;

-- A Peer Down removes every Adj-RIB-In route of that peer, without a withdraw (RFC 7854): an
-- Adj-RIB-In route counts only if its peer is up and the route came after the last Peer Up.
CREATE VIEW bmp.evpn_rib AS
SELECT coalesce(nullIf(r_name, ''), router_ip) AS router, coalesce(nullIf(h_name, ''), nexthop) AS vtep, coalesce(nullIf(n_name, ''), toString(vni)) AS vlan,
    e.* EXCEPT is_deleted
FROM (SELECT * FROM bmp.evpn_current FINAL) AS e
LEFT JOIN (SELECT router_ip AS r_ip, router_name AS r_name FROM bmp.routers) AS r ON r_ip = router_ip
LEFT JOIN (SELECT router AS p_router, peer_ip AS p_peer_ip, action AS p_action, received AS p_received
           FROM bmp.peer_state WHERE peer_type != 3) AS p
    ON p_router = coalesce(nullIf(r_name, ''), router_ip) AND p_peer_ip = peer_ip
LEFT JOIN (SELECT peer_ip AS h_ip, hostname AS h_name FROM bmp.peer_names) AS h ON h_ip = nexthop
LEFT JOIN (SELECT vni AS n_vni, name AS n_name FROM bmp.vni_vlan) AS n ON n_vni = vni
WHERE rib = 'loc-rib' OR (p_action = 'add' AND received >= p_received);

CREATE VIEW bmp.stats_log AS
SELECT coalesce(nullIf(r_name, ''), router_ip) AS router, if(peer_type = 3, 'Loc-RIB', coalesce(nullIf(h_name, ''), peer_ip)) AS peer_name, s.*
FROM bmp.stats AS s
LEFT JOIN (SELECT router_ip AS r_ip, router_name AS r_name FROM bmp.routers) AS r ON r_ip = router_ip
LEFT JOIN (SELECT peer_ip AS h_ip, hostname AS h_name FROM bmp.peer_names) AS h ON h_ip = peer_ip;

CREATE VIEW bmp.stats_now AS
SELECT coalesce(nullIf(r_name, ''), router_ip) AS router, if(peer_type = 3, 'Loc-RIB', coalesce(nullIf(h_name, ''), peer_ip)) AS peer_name, s.*
FROM (SELECT * FROM bmp.stats_current FINAL) AS s
LEFT JOIN (SELECT router_ip AS r_ip, router_name AS r_name FROM bmp.routers) AS r ON r_ip = router_ip
LEFT JOIN (SELECT peer_ip AS h_ip, hostname AS h_name FROM bmp.peer_names) AS h ON h_ip = peer_ip;

-- Scale: a snapshot of the Loc-RIB counts, per VTEP and for the whole fabric, for capacity trends.
-- One row per router, scope and minute: small enough to keep a year of history.
CREATE TABLE bmp.scale
(
    time DateTime('UTC'),
    router String,
    scope LowCardinality(String),
    macs UInt64,
    hosts UInt64,
    vnis UInt64,
    prefixes UInt64,
    segments UInt64
)
ENGINE = MergeTree
ORDER BY (router, scope, time)
TTL time + INTERVAL 1 YEAR;

-- The fabric row counts each MAC address and each prefix once: a multihomed host is behind two VTEPs,
-- and two leaves can announce the same prefix in a VRF.
CREATE MATERIALIZED VIEW bmp.scale_mv REFRESH EVERY 1 MINUTE APPEND TO bmp.scale AS
SELECT now() AS time, router, if(grouping(vtep) = 1, 'fabric', vtep) AS scope,
    uniqExactIf(mac, route_type = 2) AS macs,
    uniqExactIf((mac, ip), route_type = 2 AND ip IS NOT NULL) AS hosts,
    uniqExactIf(vni, route_type = 3) AS vnis,
    uniqExactIf((ip, ip_len, vni), route_type = 5) AS prefixes,
    uniqExactIf(esi, route_type = 4) AS segments
FROM bmp.evpn_rib
WHERE rib = 'loc-rib'
GROUP BY GROUPING SETS ((router, vtep), (router));
