// A read cache that the table preview, the snapshot list and the map share.
//
// The three read the same Iceberg files at the same time: metadata.json, the
// manifests, and the geometry column chunks of the data files. Without a cache
// each one fetches its own copy, and the copies compete for bandwidth. With one
// cache, the second reader joins the fetch of the first, or reads from memory.
//
// A read in progress is shared too, so two readers that start together fetch
// once. A failed read is not kept, so a retry fetches again. The fetches carry
// no abort signal, because one reader's abort must not fail the read of another.
// A read that nobody wants any more still finishes, and its bytes are kept for
// the next reader. The loaders check their own signal between rows.

// How long a table's cache serves reads. A table changes with a commit, and the
// cache must not hide a new metadata.json for long.
export const READ_CACHE_TTL_MS = 2 * 60 * 1000;

// How many tables keep a cache. The oldest cache goes first.
export const READ_CACHE_MAX_TABLES = 4;

/**
 * Wrap an icebird resolver so that a path is opened once and each byte range of
 * it is read once.
 *
 * @param {{reader: (path: string, byteLength?: number) => any}} base
 */
export function cachedResolver(base) {
  /** @type {Map<string, Promise<any>>} */
  const sources = new Map();
  return {
    ...base,
    reader(path, byteLength) {
      let opened = sources.get(path);
      if (!opened) {
        opened = (async () => {
          const source = await base.reader(path, byteLength);
          /** @type {Map<string, Promise<ArrayBuffer>>} */
          const slices = new Map();
          return {
            ...source,
            slice(start, end) {
              const key = `${start}:${end ?? ''}`;
              let read = slices.get(key);
              if (!read) {
                read = Promise.resolve(source.slice(start, end));
                slices.set(key, read);
                read.catch(() => {
                  if (slices.get(key) === read) {slices.delete(key);}
                });
              }
              return read;
            },
          };
        })();
        sources.set(path, opened);
        opened.catch(() => {
          if (sources.get(path) === opened) {sources.delete(path);}
        });
      }
      return opened;
    },
  };
}

const tables = new Map();

/**
 * The shared entry of a table, made by `create` when the table has none or its
 * entry is older than the TTL.
 *
 * @template T
 * @param {string} tableUrl
 * @param {() => T} create
 * @param {number} [now] for tests
 * @returns {T}
 */
export function sharedForTable(tableUrl, create, now = Date.now()) {
  const held = tables.get(tableUrl);
  if (held && now - held.at < READ_CACHE_TTL_MS) {return held.value;}
  tables.delete(tableUrl);
  const value = create();
  tables.set(tableUrl, { at: now, value });
  while (tables.size > READ_CACHE_MAX_TABLES) {
    tables.delete(tables.keys().next().value);
  }
  return value;
}

// For tests, and for a caller that needs a fresh read.
export function clearReadCache() {
  tables.clear();
}
