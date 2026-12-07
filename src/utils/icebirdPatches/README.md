# Local icebird patches

The local patches for defects in [icebird](https://github.com/hyparam/icebird) and the libraries that it uses are in this folder, because the icebird maintainers do not plan to fix these defects upstream.

Each patch wraps the icebird resolver. The resolver is the object that icebird uses to read every file of a table. `index.js` applies the patches in order. `src/utils/iceberg.js` gets its resolver from `patchedResolver` in `index.js` and from no other place. No other code imports a patch module.

## Patches

| Patch | Module | Upstream code | Issue | Symptom without the patch |
| --- | --- | --- | --- | --- |
| `rebase-location` | `rebaseLocation.js` | icebird 0.9.9 `urlResolver` | [hyparam/icebird#67](https://github.com/hyparam/icebird/issues/67) | A table with `s3://` file paths on a host that is not Amazon S3 fails to load. The browser sends the reads to `<bucket>.s3.amazonaws.com`. |
| `short-reads` | `shortReads.js` | hyparquet 1.33.0 | None filed | A range read that a network hop cuts short fails with "Invalid typed array length" or a similar parse error. |

The order in `ICEBIRD_PATCHES` is the wrap order, innermost first. `rebase-location` must be innermost, because the other patches see the paths that icebird passes to the resolver.

## Dependency override

icebird 0.9.9 pins hyparquet-compressors 1.1.3. The `gunzip` function in 1.1.3 throws "offset is out of bounds" on the Avro manifests that Apache Iceberg Go writes ([hyparam/hyparquet-compressors#4](https://github.com/hyparam/hyparquet-compressors/issues/4)). The `icebird>hyparquet-compressors` override in `pnpm-workspace.yaml` installs 1.1.4, which has the fix. Remove the override and its `minimumReleaseAgeExclude` entry when the installed icebird depends on hyparquet-compressors 1.1.4 or later.

## Check if a patch is still necessary

Do this check after each upgrade of icebird or hyparquet.

1. Run the patch check from the repository root:

   ```sh
   node tests/manual/icebird-patch-check.mjs
   ```

2. Read the "Result" lines at the end of the output.
   - "still needed" means that one or more fixture tables fail without the patch.
   - "no fixture table needs it" means that every fixture table reads without the patch.

The default catalog is the [Iceberg geospatial test fixtures](https://data.source.coop/c-loftus/iceberg-geo-test-fixtures/catalog.json) on Source Cooperative. Use `--catalog <url>` to read a different catalog.

The fixture tables cannot show that two of the patches are unnecessary:

- `rebase-location`: the fixture tables have `https://` locations. Use `--catalog` with a catalog whose tables have `s3://` locations on a host that is not Amazon S3. Also read the linked issue.
- `short-reads`: the defect depends on the network, not on the table. Remove this patch only when hyparquet checks the length of each range read itself.

## Remove a patch

1. Confirm that the upstream fix is in the installed version. Read the linked issue and run the patch check.
2. Delete the entry for the patch from `ICEBIRD_PATCHES` in `index.js`.
3. Delete the import of the patch module from `index.js`.
4. Delete the patch module.
5. Delete the unit tests for the patch:
   - `rebase-location`: the `rebasedResolver` and `a table whose files are named with s3:// paths` blocks in `tests/unit/icebergGeojson.spec.js`
   - `short-reads`: the `verifiedResolver` block in `tests/unit/icebergGeojson.spec.js`
6. Delete the row for the patch from the table in this file.
7. Run `pnpm test:unit` and the patch check.

If you remove `rebase-location`, also remove `locationPrefix` and the `rebase.from` line in `openTable` in `src/utils/iceberg.js`. When no patches remain, delete this folder. Then pass the `urlResolver` result to icebird directly in `openTable`.
