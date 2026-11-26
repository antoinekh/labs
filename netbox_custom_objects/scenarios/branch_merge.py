"""Add a field to a Custom Object Type in a branch, set it on an existing object, merge, and compare the value in main and in the branch."""

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request

NETBOX_URL: str = os.environ.get("NETBOX_URL", "http://localhost:8890")
NETBOX_TOKEN: str = os.environ["NETBOX_TOKEN"]


def api(method: str, path: str, body: dict | None = None, branch: str | None = None) -> dict:
    headers = {
        "Authorization": f"Bearer {NETBOX_TOKEN}",
        "Content-Type": "application/json",
        "Accept": "application/json",
    }
    if branch:
        headers["X-NetBox-Branch"] = branch
    request = urllib.request.Request(
        f"{NETBOX_URL}/api/{path}",
        method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers=headers,
    )
    # After a schema change in a branch, each web worker can answer its first request with a 500, so retry those.
    for attempt in range(1, 11):
        try:
            with urllib.request.urlopen(request) as response:
                return json.loads(response.read() or b"{}")
        except urllib.error.HTTPError as error:
            detail = error.read().decode()[:200]
            if error.code != 500 or attempt == 10:
                sys.exit(f"{method} {path}: {error.code} {detail}")
            print(f"  retry {attempt}: {method} {path} returned 500: {detail.splitlines()[0]}")
            time.sleep(1)
    raise AssertionError("unreachable")


def wait_for_status(branch_id: int, wanted: str) -> dict:
    for _ in range(60):
        branch = api("GET", f"plugins/branching/branches/{branch_id}/")
        if branch["status"]["value"] == wanted:
            return branch
        time.sleep(1)
    sys.exit(f"branch {branch_id} did not reach {wanted}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--suffix", required=True, help="Makes the type, slug and branch names unique for this run")
    parser.add_argument("--no-merge", action="store_true", help="Stop before the merge, to merge by hand")
    args = parser.parse_args()

    cot = api(
        "POST",
        "plugins/custom-objects/custom-object-types/",
        {"name": f"merge_test_{args.suffix}", "slug": f"merge-tests-{args.suffix}"},
    )
    api("POST", "plugins/custom-objects/custom-object-type-fields/",
        {"custom_object_type": cot["id"], "name": "name", "type": "text", "primary": True})
    obj = api("POST", f"plugins/custom-objects/merge-tests-{args.suffix}/", {"name": "before-branch"})
    print(f"main: type {cot['id']} ({cot['name']}), object {obj['id']}")

    branch = api("POST", "plugins/branching/branches/", {"name": f"merge-test-{args.suffix}"})
    schema = wait_for_status(branch["id"], "ready")["schema_id"]
    api("POST", "plugins/custom-objects/custom-object-type-fields/",
        {"custom_object_type": cot["id"], "name": "ticket", "type": "text"}, branch=schema)
    updated = api("PATCH", f"plugins/custom-objects/merge-tests-{args.suffix}/{obj['id']}/", {"ticket": "CHG-1"}, branch=schema)
    created = api("POST", f"plugins/custom-objects/merge-tests-{args.suffix}/", {"name": "in-branch", "ticket": "CHG-2"}, branch=schema)
    print(f"branch {schema}: field ticket added, object {obj['id']} ticket={updated['ticket']}, new object {created['id']} ticket={created['ticket']}")

    if args.no_merge:
        print(f"branch {branch['id']} left unmerged")
        return
    api("POST", f"plugins/branching/branches/{branch['id']}/merge/", {"commit": True})
    wait_for_status(branch["id"], "merged")
    for object_id in (obj["id"], created["id"]):
        in_main = api("GET", f"plugins/custom-objects/merge-tests-{args.suffix}/{object_id}/")
        print(f"after merge, object {object_id} ({in_main['name']}) in main: ticket={in_main.get('ticket')!r}")


if __name__ == "__main__":
    main()
