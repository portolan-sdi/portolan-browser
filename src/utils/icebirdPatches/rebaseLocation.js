// icebird patch: rebase-location
//
// Upstream: icebird 0.10.4 `urlResolver`.
// Issue: https://github.com/hyparam/icebird/issues/67
//
// Defect: the table metadata names every file by an absolute path under the
// table `location`. A writer that uses object storage names the files
// `s3://bucket/path`. icebird turns an `s3://` path into an Amazon S3 host.
// That host is wrong for every other S3-compatible store, such as MinIO, R2
// or a lakehouse service. A `gs://` or `s3a://` path is not a URL that a
// browser can fetch at all.
//
// Patch: the browser fetched the metadata file from a URL that works. Every
// file of the table sits beside the metadata, so a path under `location` maps
// onto the same place under the table URL. The caller fills in `target.from`
// after it reads the metadata, because `location` is not known before.
//
// Removal: see README.md in this folder.

/**
 * The path under the table URL for a path under the table `location`. A path
 * outside the location passes through. The match stops at a path boundary, so
 * `s3://bucket/table-archive/x` is not under the location `s3://bucket/table`.
 *
 * @param {string} path
 * @param {{from: string | null, to: string}} target
 * @returns {string}
 */
export function rebasePath(path, target) {
  const { from, to } = target;
  if (!from) {return path;}
  if (path === from) {return to;}
  return path.startsWith(`${from}/`) ? to + path.slice(from.length) : path;
}

/**
 * Wrap an icebird resolver so paths under the table's own `location` are read
 * from the URL the table was loaded from.
 *
 * @param {{reader: (path: string, byteLength?: number) => any}} base
 * @param {{from: string | null, to: string}} target
 * @returns {{reader: (path: string, byteLength?: number) => any}}
 */
export function rebasedResolver(base, target) {
  return {
    ...base,
    reader(path, byteLength) {
      return base.reader(rebasePath(path, target), byteLength);
    },
  };
}

/**
 * The prefix that `rebasedResolver` must replace, from the table metadata.
 * A location that is already an http(s) URL needs no mapping, so the result
 * is null there.
 *
 * @param {{location?: unknown}} metadata
 * @returns {string | null}
 */
export function locationPrefix(metadata) {
  if (typeof metadata.location !== 'string' || /^https?:\/\//i.test(metadata.location)) {return null;}
  return metadata.location.replace(/\/+$/, '');
}
