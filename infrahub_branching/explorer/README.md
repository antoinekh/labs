# Graph Atlas

A 3D explorer of the raw Neo4j graph behind Infrahub: every object, attribute, value and relationship vertex, every edge with its branch, `from`, `to` and `status`. The page replays the Infrahub read rules in the browser, so you can pick a branch and a time and see what Infrahub reads, and why.

It runs on a clean Infrahub `develop` stack with the OpsMill demo data, a 3-site `Net` backbone from the lab, and a scenario of branches, conflicts, merges and a rollback.

## Views

| View | What it shows |
|------|---------------|
| Atlas | Every `Node` vertex in a force layout: your data in the middle, the schema and the core objects beside it. "Flat view" in the top bar shows the same graph as a 2D layout seen from above |
| Raw graph | The vertices and edges of one object, with the state of each edge in the selected context |
| Read path | The Cypher steps that Infrahub runs to read one attribute or one relationship, with the edges the branch filter keeps or drops |
| Branches, Diffs | The branches, and the stored diffs (`DiffRoot`, `DiffNode`, `DiffProperty`, `DiffConflict`) |
| Changes | What a branch changed against its base (main frozen at `branched_from`), with the value of main at the same time and the conflicts; or what main changed between two times, such as the writes of a merge. In 3D: a ring per action, deleted objects as dimmed ghosts, added links solid and removed links dashed; options to show only the changes, arrange them by kind, and add the services that depend on them. The page computes it from the raw edges, not from the stored diffs |
| Traversal | Dependencies and Path modes of Graph Traversal, with every search option. "Show only the result" hides every object outside the result; "Arrange the result by depth" places it in layers from the source (a vertical plane in 3D, the ground in the flat view) |
| Proposed changes, Schema, Load, Scenario | The proposed changes and validators, the schema stored in the graph, a replay of the data load, the story of the branches |

The timeline at the bottom has one lane per branch: drag it to read the graph at another time. The legend in the bottom right corner follows the view.

## Questions to try

The Scenario view has a button for each question.

| Question | What opens |
|----------|------------|
| What did maint-rr-lys-01 change, and where is its conflict with main? | Changes on the branch just before its merge: 26 objects, the conflict on rr-lys-01 status |
| Which value of rr-lys-01 status does Infrahub read, and why? | Read path on main, now (maintenance) and before the merge (down) |
| What did the merge of cleanup-lys write to main? | Changes on main in the merge window: 3 services set to low, svc-pe-lys-02-2 deleted |
| How did the rollback bring back the deleted service? | Changes on rollback-cleanup-lys: the service added again with a new id |
| Which services does the pci-onboarding branch affect? | Changes with the dependent services: svc-pe-par-01-2 through pe-par-01 |
| Which fields does the bulk-owner branch change? | Changes with the summary by field: owner on 10 services |
| Which services sit behind rr-lys-01? | Traversal, 16 services |
| Does the PCI rule hold, before and after the fix? | Path traversal on pci-onboarding: 2 failing paths, then 1 path through fw-par-01 |

## Objects that show the branch effect

The Scenario view has a button per branch for each of these objects.

| Object | What to look at | Branches |
|--------|-----------------|----------|
| `rr-lys-01` | Status active, down on main, maintenance on the branch: a conflict resolved for the branch, then merged | main, maint-rr-lys-01 |
| `pe-lys-02` | Written by three branches: a backup BGP session, the bad cleanup of its services, the rollback | maint-rr-lys-01, cleanup-lys, rollback-cleanup-lys |
| `svc-pe-lys-02-2` | Deleted by the cleanup, created again by the rollback with a new id: two `Node` vertices, one name | cleanup-lys, rollback-cleanup-lys |
| `svc-pe-lys-03-1` | Criticality critical, low, then critical again; another owner on the open bulk-owner branch | cleanup-lys, bulk-owner |
| `svc-pe-par-01-1` | PCI-DSS only on the branch, attached to fw-par-02, then to fw-par-01 | pci-onboarding |
| `svc-pe-par-01-2` | Criticality low on a branch that was rebased after an owner change on main | rebase-demo |
| `atl1-core1` | OpsMill demo device changed in two ways on two open branches | platform-conflict, demo-edge-maintenance |

## Build the data

```bash
cd stack
docker compose -p infrahub-atlas up -d --wait
./run.sh infrahubctl schema load models/base --wait 60
./run.sh infrahubctl menu load models/base_menu.yml
./run.sh infrahubctl run models/infrastructure_edge.py
./run.sh python /lab/explorer/stack/scenario.py
cd .. && uv run extract.py --infrahub "$(docker exec infrahub-atlas-infrahub-server-1 python -c 'import infrahub; print(infrahub.__version__)')"
```

- `stack/docker-compose.yml` is the compose file of the Infrahub `develop` branch; `stack/.env` sets `VERSION=develop`. `stack/docker-compose.override.yml` moves the ports (UI on 8010, Bolt on 7688) so the stack runs beside the `infrahub-bench` lab, and turns off telemetry.
- `stack/scenario.py` reuses the lab scripts: `setup/gen_data.py`, `scenarios/pci_demo.py`, `scenarios/add_backup_rr.py`, `scenarios/rollback_demo.py` and `scenarios/rollback.py`.
- `extract.py` reads Neo4j over Bolt and writes `data/graph.json`, with the 3D and the flat layouts. Password and token values are redacted, also where Infrahub copies them into another attribute (the `human_friendly_id` of a token); the extract stops if a secret is still in its output.

## Run the page

```bash
python3 serve.py   # http://localhost:8791/
```

`index.html` has no document skeleton; `serve.py` adds it. Open the page through `serve.py`, not as a file. Libraries load from jsDelivr (three.js 0.186.1).

## Stop and clean

```bash
docker compose -p infrahub-atlas down      # keep the data
docker compose -p infrahub-atlas down -v   # delete the data
```
