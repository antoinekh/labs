# Rollback with full debug

`rollback_debug.py` is the same rollback as [`../rollback.py`](../rollback.py), with full debug output. Use it to understand the data structures: it prints each GraphQL request with its variables, each response, the diff of `main`, the decision for each object, the old and current values, and the relationship checks.

- `--dry-run` reads everything but sends no write. Each write is printed as "NOT SENT".
- `--save PATH` also writes the output to a file: in color with `.html`, else as text.
- `--log-level` sets the level of the script logs (default `DEBUG`).

```bash
./run.sh python /lab/scenarios/rollback_debug/rollback_debug.py --before 2026-10-30T07:34:50Z --after 2026-10-30T07:40:00Z --branch rollback-cleanup-lys --dry-run --save /lab/rollback-debug.html
```
