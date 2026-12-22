"""Delete a Custom Object Type in main while a branch has changes to its objects, then again after the branch is deleted."""

import argparse
import urllib.error
import urllib.request

from branch_merge import NETBOX_TOKEN, NETBOX_URL, api, wait_for_status


def try_delete(path: str) -> str:
    request = urllib.request.Request(
        f"{NETBOX_URL}/api/{path}",
        method="DELETE",
        headers={"Authorization": f"Bearer {NETBOX_TOKEN}", "Accept": "application/json"},
    )
    try:
        with urllib.request.urlopen(request) as response:
            return f"HTTP {response.status}"
    except urllib.error.HTTPError as error:
        return f"HTTP {error.code} {error.read().decode()[:400]}"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--suffix", required=True, help="Makes the type, slug and branch names unique for this run")
    args = parser.parse_args()

    cot = api(
        "POST",
        "plugins/custom-objects/custom-object-types/",
        {"name": f"delete_test_{args.suffix}", "slug": f"delete-tests-{args.suffix}"},
    )
    type_path = f"plugins/custom-objects/custom-object-types/{cot['id']}/"
    objects_path = f"plugins/custom-objects/delete-tests-{args.suffix}/"
    api("POST", "plugins/custom-objects/custom-object-type-fields/",
        {"custom_object_type": cot["id"], "name": "name", "type": "text", "primary": True})
    obj = api("POST", objects_path, {"name": "in-main"})

    branch = api("POST", "plugins/branching/branches/", {"name": f"delete-test-{args.suffix}"})
    schema = wait_for_status(branch["id"], "ready")["schema_id"]
    api("PATCH", f"{objects_path}{obj['id']}/", {"name": "changed-in-branch"}, branch=schema)
    print(f"type {cot['id']} ({cot['name']}): object {obj['id']} changed in branch {schema}")

    print(f"delete the type in main, branch open: {try_delete(type_path)}")
    in_main = api("GET", f"{objects_path}{obj['id']}/")
    print(f"object {obj['id']} in main: {in_main['name']}")
    branch_path = f"plugins/branching/branches/{branch['id']}/"
    print(f"delete the branch: {try_delete(branch_path)}")
    print(f"delete the type in main, branch deleted: {try_delete(type_path)}")


if __name__ == "__main__":
    main()
