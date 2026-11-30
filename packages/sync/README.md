# tachiai-sync

The canonical setup sync schema and merge engine shared by Tachiai
applications. The design is in
[`docs/src/project/setup-sync.md`](../../docs/src/project/setup-sync.md).

- `document`: the sync envelope, records and structural validation, with size
  limits. Structural rules apply to every record, known or not.
- `schema`: the record types and fields this version knows, version
  compatibility (each app supports its own major version and the previous
  one), and the uniqueness rules a merge can break.
- `merge`: field-level merging with version vectors, conflicts and decisions,
  delete-versus-edit handling, local edit detection, change summaries and
  tombstone pruning.

The engine doesn't need to understand a field to merge it. An older app keeps
fields and record types written by a newer one and sends them on unchanged.

There are no platform bindings yet; they come with the first platform adapter.

```sh
cargo test --locked -p tachiai-sync
```
