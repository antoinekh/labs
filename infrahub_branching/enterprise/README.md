# Enterprise: change approvals

The same lab on Infrahub Enterprise 1.11.12, to test the change approval policy that the Community edition does not enforce: one approval before a merge, revoked by any later change on the branch. Same `Net` schema and data as the first post, same checks repository, same maintenance change on `maint-rr-lys-01`. No timing here: only the behaviour of the reviewer workflow.

## Files

| Path | Content |
|------|---------|
| `docker-compose.yml` | The release compose file of Infrahub Enterprise 1.11.12 (`curl https://infrahub.opsmill.io/enterprise`), unchanged |
| `docker-compose.override.yml` | The approval policy, the Neo4j evaluation license, the proxy bypass, Neo4j on 7474/7687, and Gitea on 3000 |
| `setup_accounts.py` | The accounts, roles and groups of the scenarios |
| `approvals.py` | The three scenarios, each step run as the account that a team would use |
| `../results/enterprise/` | The raw output of the scenarios |

## Licenses

- The image `registry.opsmill.io/opsmill/infrahub-enterprise` is public, and Infrahub asks for no license key.
- The database is Neo4j Enterprise. The release file sets `NEO4J_ACCEPT_LICENSE_AGREEMENT=yes`, which says that you have a commercial Neo4j license. The override sets `eval`: Neo4j then runs as a time-limited trial of 30 days, and says so in its log.

## Setup

The Community stack (`infrahub-bench`) and this one use the same host ports: stop one before you start the other. The volumes are separate, so the Community data stays as it is.

```bash
WEB_CONCURRENCY=1 INFRAHUB_TASK_WORKER_REPLICAS=1 \
  docker compose -p infrahub-ent -f enterprise/docker-compose.yml -f enterprise/docker-compose.override.yml up -d --wait
curl -s localhost:8000/api/config | python3 -c 'import json, sys; print(json.load(sys.stdin)["policy"])'
```

One API worker and one task worker are enough for one user; pipelines then run one after another. Run the commands from the lab folder. `run.sh` runs a script in a one-off task-worker container of this stack when `STACK=enterprise` is set.

Load the `Net` data of the first post (no OpsMill demo, it plays no part in the scenarios):

```bash
export STACK=enterprise
./run.sh infrahubctl schema load /lab/setup/net.yml --wait 30
./run.sh python /lab/setup/gen_data.py --sites 2
./run.sh python /lab/setup/gen_data.py --first-site 2 --sites 150
```

Add the checks repository as in the [main README](../README.md#add-the-checks-repository), with the container `infrahub-ent-gitea-1`. Then create the accounts:

```bash
./run.sh python /lab/enterprise/setup_accounts.py
```

| Account | Groups | What it can do |
|---------|--------|----------------|
| `alice` | Network Engineers | Edit branches, open, comment and merge a proposed change, merge and rebase a branch. No review |
| `bob`, `carol` | Network Engineers, Network Change Reviewers | The same, plus approve or reject a proposed change |
| `admin` | Super Administrators | Everything (break-glass) |

The password of every account is `infrahub`. Engineers have `edit_default_branch` because opening, reviewing and merging a proposed change are mutations on `main`; their object permission `any:allow_other` still refuses an edit of data on `main`.

## Scenarios

```bash
./run.sh python /lab/enterprise/approvals.py gate
./run.sh python /lab/enterprise/approvals.py self-review
./run.sh python /lab/enterprise/approvals.py break-glass
```

Each scenario creates its own branches, so run it once on a fresh stack, or delete its branches first. Output: `../results/enterprise/approvals.log`.

| Scenario | What it shows |
|----------|---------------|
| `gate` | The maintenance change of the post. The approval check comes before the check results; an approval does not override a failed check; the fix on the branch revokes the approval; a rejection does not block a merge that has the required approval |
| `self-review` | The author of a proposed change cannot review it, but the author is the account that opened the proposed change, not the one that wrote the change. A rebase after the approval revokes it |
| `break-glass` | An engineer cannot merge a branch outside a proposed change, edit `main`, or write the list of approvers. A Super Administrator can edit `main`, merge with no approval, and merge a branch with no proposed change, but cannot approve their own proposed change |

## How it works

Based on the source code of the image (`/source/enterprise/backend/infrahub_enterprise` and `/source/community/backend/infrahub`):

- The merge mutation checks the number of approvals before the merge flow reads the check results, so a change with no approval and a failed check shows the approval error first.
- With the revoke policy on, an approval is revoked when the source branch has a change after its time. The check runs at each merge attempt, every 10 minutes (the flow `revoke-approvals-on-updated-proposed-changes`), and on request (the mutation `CoreProposedChangeCheckForApprovalRevoke`). Between two checks, the UI still shows the old approval.
- Only approvals count at merge time: `rejected_by` is not read.
- The rule "you cannot review your own proposed changes" compares the reviewer with the creator of the proposed change. It is in the Community code too, and it has no exception for a Super Administrator.
- A Super Administrator skips the approval check of a proposed change merge and of `BranchMerge`.

## Merge before the repository checks exist

The merge refuses a proposed change when a validator is not a success, an in-progress one included, but a validator that does not exist yet does not block it. The repository checks get their validators some time after the proposed change opens: between about 15 and 45 seconds in this lab, with one task worker. In the first run of `gate`, Bob approved and Alice merged in that window: the merge went through with `rr-lys-01` in maintenance, and the check validators then failed to start with `MERGE_IN_PROGRESS`. In a test in the web interface, the merge went through and the check ran after it, with a failure on a proposed change that was already merged. Log: `../results/enterprise/merge-before-checks.log`. `approvals.py` waits until each check definition has a completed validator.
