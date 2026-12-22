# netbox_custom_objects

NetBox 4.7.4 with the NetBox Labs plugins [Custom Objects](https://github.com/netboxlabs/netbox-custom-objects) 1.0.1 and [Branching](https://github.com/netboxlabs/netbox-branching) 1.2.5, and a `Firewall policy` custom object type. Lab of the blog post [NetBox Custom Objects 1.0: your own data model without a plugin, and what happens underneath](https://blog.antoinekh.dev/posts/netbox-custom-objects/).

No containerlab: the lab is [netbox-docker](https://github.com/netbox-community/netbox-docker) 5.1.1 with a small overlay, and scripts that talk to the NetBox REST API.

## Layout

| Path | Content |
|------|---------|
| `setup.sh` | Clones netbox-docker 5.1.1, adds the overlay, loads the NetBox 4.7 demo data and starts the stack |
| `overlay/` | The plugin image (`Dockerfile-Plugins`), port 8890 (`docker-compose.override.yml`) and the plugin configuration (`configuration/plugins.py`) |
| `setup/base_data.py` | Firewalls, HA pairs, the virtual firewall cluster, the management VMs, the owners and the compliance choice set |
| `setup/firewall_policy.sh` | Creates the `Firewall policy` type from `schema/firewall_policy.yaml`, its display expression and the Panorama config template |
| `setup/policies.py` | The nine firewall policies |
| `schema/` | The schema documents: the base type, the type after the branch scenario, and versions 1.1.0 and 2.0.0 for the preview |
| `templates/panorama.j2` | The config template of `panorama-01` |
| `scenarios/` | The scripts of the post: fields through the API, constraint violations, filters, branch merge |
| `results/` | Raw outputs of the scenarios |

## 1. Setup

### Start the stack

```bash
./setup.sh
```

`setup.sh --help` lists the options. `DEMO_SQL` points to a local copy of `netbox-demo-v4.7.sql`; without it, the script downloads it from [netbox-demo-data](https://github.com/netbox-community/netbox-demo-data). `--reset` deletes the stack and its volumes first.

- UI: `http://localhost:8890` (`admin` / `admin`, from the demo data).
- The compose project is `netbox-co`, so it runs next to another netbox-docker stack.
- The netbox-docker clone in `netbox-docker/` and the demo data file are not in Git.

| Component | Version |
|-----------|---------|
| NetBox | 4.7.4 (image `netboxcommunity/netbox:v4.7.4-5.1.1`) |
| netbox-docker | 5.1.1 |
| Custom Objects | 1.0.1 (`netboxlabs-netbox-custom-objects`) |
| NetBox Branching | 1.2.5 (`netboxlabs-netbox-branching`) |
| PostgreSQL | 18 |
| Demo data | `netbox-demo-v4.7.sql` |

The first tests ran on Custom Objects 1.0.0 and Branching 1.2.3. To get their results again, set these versions in `overlay/Dockerfile-Plugins` and run `./setup.sh --reset`.

### Create an API token

```bash
docker compose -p netbox-co --project-directory netbox-docker exec -T netbox /opt/netbox/netbox/manage.py nbshell <<'PY'
from users.models import Token, User
token = Token(user=User.objects.get(username="admin"), description="lab", write_enabled=True)
token.save()
print(f"NETBOX_TOKEN=nbt_{token.key}.{token.token}")
PY
```

Put the printed line in `.env` (not in Git), then export it in each shell: `set -a && source .env && set +a`.

### Load the data

```bash
python3 setup/base_data.py
./setup/firewall_policy.sh
python3 setup/policies.py
```

`setup/firewall_policy.sh` is the fast path: it applies the schema document in one request. The post builds the same type by hand: the type and the `cluster` field in the UI, the other fields with `scenarios/add_fields.sh`, the `pci_needs_audit` constraint in the UI and `name_per_cluster` with the API:

```bash
curl -X POST http://localhost:8890/api/plugins/custom-objects/custom-object-type-constraints/ \
  -H "Authorization: Bearer $NETBOX_TOKEN" -H "Content-Type: application/json" \
  -d '{"custom_object_type": 1, "name": "name_per_cluster", "type": "unique", "fields": [1, 3]}'
```

`fields` takes the field ids, not the names; check them with `GET /api/plugins/custom-objects/custom-object-type-fields/?custom_object_type_id=1`.

## 2. The type

| Field | Type | Target or values |
|-------|------|------------------|
| `name` | text, primary, required | |
| `compliance` | selection, required | choice set `Firewall compliance`: Non-prod, Standard prod, PCI, Other |
| `cluster` | object, polymorphic, required | `dcim.virtualchassis` or `virtualization.cluster` |
| `vendor` | object, on delete: protect | `dcim.manufacturer` |
| `manager` | object, filter `{"role": "firewall-manager"}` | `virtualization.virtualmachine` |
| `last_audit` | date | |

| Constraint | Kind | Rule |
|------------|------|------|
| `name_per_cluster` | unique | `cluster` and `name` |
| `pci_needs_audit` | check | when `compliance` is `pci`, `last_audit` is not empty |

The owner of a policy is the built-in NetBox owner (`Security team` or `Network team`). The display expression is `{{ cluster }} / {{ name }}`.

## 3. Scenarios

All scenarios read `NETBOX_URL` (default `http://localhost:8890`) and `NETBOX_TOKEN`.

| Script | What it shows | Result |
|--------|---------------|--------|
| `scenarios/constraints.sh` | Four invalid API writes and one SQL insert, all refused | `results/constraints.txt` |
| `scenarios/filters.sh` | REST date lookups (ignored by 1.0.0, applied by 1.0.1), the same filter in GraphQL | `results/filters.txt` (1.0.0), `results/filters-1.0.1.txt` |
| `scenarios/branch_merge.py --suffix <x>` | A field added in a branch and set on an existing object: 1.0.0 loses the value at the merge, 1.0.1 keeps it | `results/branch-merge.txt` (1.0.0), `results/branch-merge-1.0.1.txt` |
| `scenarios/delete_type.py --suffix <x>` | 1.0.1 refuses to delete a type in `main` while an open branch has changes to its objects | `results/delete-type-1.0.1.txt` |

`branch_merge.py` creates its own type (`merge_test_<x>`) and branch (`merge-test-<x>`), so it never touches the firewall policies; use a new suffix for each run. The API has no option for the merge strategy: to test the squash strategy, add `--no-merge` and merge the branch in the UI. `results/branch-merge-main-b34ee80.txt` is the same scenario with the plugin code of `main` at commit `b34ee80` (9 November 2026), installed by hand in the running containers.

The schema preview and apply outputs of the post are in `results/schema-*.yaml`. They were made against the type after the branch scenario (`schema/firewall_policy-after-branch.yaml`), which has the extra `audit_ticket` field:

```bash
curl -X POST http://localhost:8890/api/plugins/custom-objects/schema/preview/ \
  -H "Authorization: Bearer $NETBOX_TOKEN" -H "Content-Type: application/yaml" -H "Accept: application/yaml" \
  --data-binary @schema/firewall_policy-2.0.0.yaml
```

The schema export has no API endpoint; it runs in the NetBox shell:

```bash
docker compose -p netbox-co --project-directory netbox-docker exec -T netbox /opt/netbox/netbox/manage.py nbshell <<'PY'
import yaml
from netbox_custom_objects.models import CustomObjectType
from netbox_custom_objects.schema.exporter import export_cots
print(yaml.safe_dump(export_cots(CustomObjectType.objects.filter(slug="firewall-policies")), sort_keys=False))
PY
```

## 4. Look inside

```bash
# The table of the type, its indexes and its constraints
docker compose -p netbox-co --project-directory netbox-docker exec -T postgres psql -U netbox -d netbox -c '\d custom_objects_1'

# The tables of the plugin, in main and in every branch schema
docker compose -p netbox-co --project-directory netbox-docker exec -T postgres psql -U netbox -d netbox -c '\dt *.*custom_object*'
```

## Clean up

```bash
docker compose -p netbox-co --project-directory netbox-docker down -v
```
