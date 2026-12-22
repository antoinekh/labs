-- Six months of simulated scale snapshots, one a day, for a fabric of eight leaves, under the router
-- name "simulation": the lab fabric is too small and too young to show a capacity trend.
-- leaf5 and leaf6 serve a rack that grows fast; leaf7 and leaf8 join the fabric after four months.
INSERT INTO bmp.scale
SELECT toDateTime(today() - 180 + d) + INTERVAL 12 HOUR AS time, 'simulation' AS router, leaf.1 AS scope,
    toUInt64(round(leaf.2 + leaf.3 * (d - leaf.4) + 25 * sin(d / 4 + leaf.5))) AS macs,
    toUInt64(round(macs * 1.7)) AS hosts,
    toUInt64(12 + intDiv(d, 30)) AS vnis,
    toUInt64(3 + intDiv(d + leaf.5 * 20, 60)) AS prefixes,
    toUInt64(round(macs / 30)) AS segments
FROM (SELECT number AS d FROM numbers(181))
ARRAY JOIN [('leaf1', 900, 2.0, 0, 1), ('leaf2', 880, 2.1, 0, 2), ('leaf3', 700, 1.2, 0, 3), ('leaf4', 720, 1.1, 0, 4),
            ('leaf5', 400, 4.5, 0, 5), ('leaf6', 410, 4.4, 0, 6), ('leaf7', 60, 14.0, 120, 7), ('leaf8', 50, 14.5, 120, 8)] AS leaf
WHERE d >= leaf.4;

-- Every server is dual-homed to a pair of leaves, so the fabric counts each MAC address once for two VTEPs.
INSERT INTO bmp.scale
SELECT time, router, 'fabric', toUInt64(round(sum(macs) / 2)), toUInt64(round(sum(hosts) / 2)),
    toUInt64(max(vnis) + 6), toUInt64(round(sum(prefixes) * 0.7)), toUInt64(round(sum(segments) / 2))
FROM bmp.scale WHERE router = 'simulation' AND scope != 'fabric'
GROUP BY time, router;
