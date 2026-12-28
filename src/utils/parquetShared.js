// Parquet constants and predicates shared between the map layer and the
// parquet loader. This module must stay free of hyparquet imports so that
// StacMapLayer can import it statically without pulling hyparquet into the
// map bundle (hyparquet lives behind utils/parquet.js, which is lazy-loaded
// via StacMapLayer._loadParquetDeps).
//
// The row caps below are read from the deployment's configuration. They are
// read once, at import: a cap decides how much of a file the browser will ever
// read, which is a property of the deployment, not something a reader changes
// while a preview is open.

import CONFIG from '../merged-config.js';

export const PARQUET_MEDIA_TYPES = [
  'application/vnd.apache.parquet',
  'application/x-parquet',
];

// A deployment's own cap, when it set one. Anything that is not a positive
// whole number is ignored in favour of the default, because a cap of 0, -1 or
// "lots" would otherwise read as "show nothing".
function configuredCap(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

// How many matching rows one query run aims to bring back. The reader asks for
// a query, the query answers with a working set, and the table and the map both
// show that one set of rows. This is a target and not a cap: the read stops
// once it has this many, but it finishes the row group it is in, because the
// bytes of that group are already paid for.
// Configurable as `queryTargetRows` (see docs/options.md).
export const QUERY_TARGET_ROWS = configuredCap(CONFIG.queryTargetRows, 5000);

// The hard ceiling on one working set, "Fetch all" included. Past this the
// browser holds more rows than it can sort and draw, so the read stops even in
// the middle of a row group.
// Configurable as `maxQueryRows` (see docs/options.md).
export const MAX_QUERY_ROWS = configuredCap(CONFIG.maxQueryRows, 100000);

// The decoded geometry one working set may hold, in bytes.
//
// A row count alone is a poor bound on a working set: 100,000 points are a few
// megabytes, and 10,000 coastline polygons are hundreds. So the read charges
// the geometry column's own uncompressed size, which the parquet footer states
// per row group, and stops before the group that would cross this budget.
// The set is then short of the result, exactly as it is at `maxQueryRows`.
//
// 128 MB, because the browser holds that geometry about three times over: the
// decoded column, the GeoJSON the map builds from it, and the tile index
// MapLibre builds from that. GeoJSON arrays of JavaScript numbers cost several
// times the packed bytes they come from, so 128 MB of column is already close
// to a gigabyte of live heap, which is as much as a desktop tab carries before
// the renderer dies. Points and small polygons never reach it, so the budget
// binds only on the reads that would otherwise freeze the tab.
// Configurable as `maxGeometryBytes` (see docs/options.md).
export const MAX_GEOMETRY_BYTES = configuredCap(CONFIG.maxGeometryBytes, 128 * 1024 * 1024);

// The decoded size a default working copy may hold, in bytes.
//
// A working copy is the rows a reader has local, and the only network action a
// viewer takes (see utils/workingCopy.js). A collection that fits this comes
// down whole, and the reader then filters it with no further read at all. Past
// it the copy is a real geometry-bounded subset, and the reader is told so.
//
// The budget counts **every column the copy fetches**, the geometry and the
// attributes together, because all of them sit in the browser's memory and all
// of them travel over the network. A geometry-only budget priced points far too
// low: a table of 438,738 named places states 18 MB of shapes and 60 MB in
// total, so a geometry count called it small and the row ceiling then cut it to
// a quarter of itself for no reason the reader could see.
//
// 50 MB, which is what MAX_MAP_PARQUET_BYTES already allows one file to spend,
// and about the point where the fetch stays under the fifteen seconds that
// SLOW_QUERY_SECONDS calls slow.
// Configurable as `workingCopyBytes` (see docs/options.md).
export const WORKING_COPY_BYTES = configuredCap(CONFIG.workingCopyBytes, 50 * 1024 * 1024);

// The ceiling on a copy the reader asked for anyway, over the default budget.
//
// The dialog offers "get everything anyway" when a definition is over
// WORKING_COPY_BYTES, and these two numbers are where that offer stops. Past
// them the browser holds more than it can filter inside a keystroke, which is
// the one promise the whole model rests on.
//
// The row number is a safety rail and not the bound a reader meets. Bytes
// decide the scope of a copy; this stops the table and the sort from taking on
// more rows than one keystroke can walk. 500,000 rows sort in about a second on
// a laptop, so a copy of points can reach its whole byte budget before the rail
// binds.
// Configurable as `workingCopyMaxBytes` and `workingCopyMaxRows`
// (see docs/options.md).
export const WORKING_COPY_MAX_BYTES = configuredCap(CONFIG.workingCopyMaxBytes, 256 * 1024 * 1024);
export const WORKING_COPY_MAX_ROWS = configuredCap(CONFIG.workingCopyMaxRows, 500000);

/**
 * What is left of WORKING_COPY_MAX_BYTES once a copy holds `heldBytes`.
 *
 * The ceiling is on **the copy**, not on one read of it. A read that resumes
 * ("Get more") starts every counter it has at zero, so each resume measures its
 * own budget against nothing and the copy grows by another budget's worth on
 * every click. Ten clicks then leave the browser holding several times the most
 * it can filter inside a keystroke, which is the one promise the whole model
 * rests on, and the ceiling that says so is never consulted.
 *
 * So a caller that extends a copy asks here what the copy may still take, and
 * budgets the next read with that rather than with the budget of a copy that
 * starts empty. Zero means the copy is at its ceiling: there is no read left to
 * make, and the reader is told the copy is as large as it gets.
 *
 * `heldBytes` is the decoded size of every column the copy holds, which is what
 * a copy's provenance reports as `totalBytes` and what the budget counts.
 *
 * @param heldBytes Decoded bytes the copy already holds. Anything that is not a
 *   finite number counts as nothing held, because a caller that cannot say is
 *   better served by the whole budget than by none of it.
 * @param options.maxBytes The ceiling. Defaults to WORKING_COPY_MAX_BYTES.
 */
export function remainingCopyBytes(heldBytes, { maxBytes = WORKING_COPY_MAX_BYTES } = {}) {
  const held = Number(heldBytes);
  if (!Number.isFinite(held) || held <= 0) {return maxBytes;}
  return Math.max(0, maxBytes - held);
}

// Row cap for the table preview in ParquetViewer and the Iceberg viewer.
// An alias of `queryTargetRows`: one query run brings back one working set, and
// the table shows exactly the rows that set holds. `maxTableRows` stays as the
// older spelling and still wins when a deployment sets it.
// Configurable as `maxTableRows` (see docs/options.md).
export const MAX_ROWS = configuredCap(CONFIG.maxTableRows, QUERY_TARGET_ROWS);

// How fast a query reads, for the estimate a warning is built on. Deliberately
// pessimistic: a parquet read is many ranged requests over a CDN, and the
// number exists to warn before a long wait, not to predict one.
//
// 2.5 MB/s, from the read path as it is measured rather than from raw
// bandwidth. A single large range from data.source.coop moves 2.9 MB/s, and 16
// of them at once reach 6.8 MB/s, but the scan awaits one row group at a time
// and decodes between requests, which measured 1.68 MB/s end to end over a
// 977 MB file. The earlier 5 MiB/s priced that read at a third of its wait.
export const ESTIMATED_BYTES_PER_SECOND = 2_500_000;

// What reading one row group costs in time, whatever its size.
//
// `readWorkingSet` awaits each row group before it starts the next, so every
// group pays one round trip however few bytes it holds. Measured against
// data.source.coop: a ranged request of about 100 KB answered in 0.97 to 1.45
// seconds, and a scan of one 7 MB column over 93 row groups took 137.6 seconds
// — entirely round trips, since the decode of each slice was 12 to 16 ms. Bytes
// alone called that read two seconds.
export const ROW_GROUP_SECONDS = 1.4;

// A read the reader should be warned about before it starts.
export const SLOW_QUERY_SECONDS = 15;

// What opening one partition costs in time, whatever it then reads. A scan
// over a partitioned collection pays this for every partition: two ranged
// requests to find and read the footer, and the round trips dominate them.
// A collection of 58 partitions therefore costs about a minute before a single
// row is read, which is a wait worth warning about.
//
// One second, from the runs that were measured. A drawn-area scan over the 58
// partitions of vida/dre-atlas took 40 to 90 seconds, against the 18 seconds
// that 0.3 predicted. The round trips queue behind the request budget the whole
// read shares, so they do not overlap the way a single partition's do.
export const PARTITION_OPEN_SECONDS = 1;

/**
 * Roughly what a read of `bytes` costs: `{ bytes, seconds, slow }`.
 *
 * `bytes` is the compressed size of the columns the query tests and selects,
 * over the row groups it will read, which is what the caller totals from the
 * file footers. `seconds` is that at ESTIMATED_BYTES_PER_SECOND plus the time
 * to open `partitions` of them and to read `rowGroups` of them, and `slow` says
 * the wait passes SLOW_QUERY_SECONDS.
 *
 * The partition term is what makes a wide scan honest. Pruning can take every
 * row group of a collection out of a query and leave almost no bytes to read,
 * and the browser still opens every partition to find that out. Bytes alone
 * would then call a minute of round trips instant.
 *
 * The row-group term is the same point inside one file. A filter over a sparse
 * column reads a few megabytes spread over hundreds of row groups, each one its
 * own awaited round trip, so the wait is the trips and not the bytes.
 * `rowGroups` defaults to 0, so a caller that counts no groups prices a read
 * exactly as before.
 *
 * Dependency-free on purpose, so a component can warn before it loads a reader.
 */
export function estimateRead({
  bytes, partitions = 1, rowGroups = 0, bytesPerSecond = ESTIMATED_BYTES_PER_SECOND,
} = {}) {
  const total = Number(bytes);
  const rate = Number(bytesPerSecond) > 0 ? Number(bytesPerSecond) : ESTIMATED_BYTES_PER_SECOND;
  const opens = Number.isFinite(Number(partitions)) ? Math.max(1, Number(partitions)) : 1;
  const groups = Number.isFinite(Number(rowGroups)) ? Math.max(0, Number(rowGroups)) : 0;
  const overhead = opens * PARTITION_OPEN_SECONDS + groups * ROW_GROUP_SECONDS;
  if (!Number.isFinite(total) || total < 0) {
    return { bytes: 0, seconds: overhead, slow: overhead > SLOW_QUERY_SECONDS };
  }
  const seconds = total / rate + overhead;
  return { bytes: total, seconds, slow: seconds > SLOW_QUERY_SECONDS };
}

/**
 * How long the copy a reader opens a large collection with should take.
 *
 * The default copy is not a copy the reader asked for: they opened a collection
 * and the browser decided to read something. For a collection that fits
 * WORKING_COPY_BYTES that decision is easy, because the whole of it is the right
 * answer and it arrives in seconds. Past that the old behaviour read a full
 * 50 MB of a cluster, which over 58 partitions of ranged requests is minutes of
 * staring at a spinner before the first question can be asked.
 *
 * Eight seconds is about as long as a page may take to become useful without
 * the reader concluding it is broken. What lands in that time is a smaller copy,
 * honestly labelled, and the reader extends it with "Get more" or defines their
 * own — a wait they chose rather than one they were given.
 */
export const FAST_COPY_TARGET_SECONDS = 8;

/**
 * The smallest decoded budget the fast default copy may be cut to.
 *
 * A copy of a few hundred rows answers almost nothing: the filters the reader
 * types find nothing to match, and the map draws a speck. So a connection slow
 * enough to make even this a long wait gets the long wait instead of a copy too
 * small to use. 4 MB is a few tens of thousands of typical rows.
 */
export const FAST_COPY_MIN_BYTES = 4 * 1024 * 1024;

/**
 * The decoded byte budget for a copy that must land in about
 * FAST_COPY_TARGET_SECONDS, from the figures `estimateCopy` reports for the
 * whole read.
 *
 * The time model is `estimateRead`'s, and the row-group term is why this exists
 * as arithmetic rather than a constant: on many connections a read is round
 * trips and not bytes, so the share of a collection that fits eight seconds is
 * decided by how many row groups those bytes are spread over. A budget picked
 * from bytes alone was minutes out on exactly the collections this is for.
 *
 * @param options.totalBytes Decoded bytes the whole read would hold, which is
 *   the figure a budget is compared against.
 * @param options.bytes Compressed bytes the whole read would move.
 * @param options.rowGroups Row groups the whole read would open.
 * @param options.partitions Partitions it would open.
 * @param options.bytesPerSecond The reader's own measured rate, or null to fall
 *   back to ESTIMATED_BYTES_PER_SECOND.
 * @param options.targetSeconds How long the copy may take.
 * @param options.maxBytes Never over this, which is the default copy's own
 *   budget: a fast copy is a smaller copy and never a larger one.
 * @param options.minBytes Never under this. See FAST_COPY_MIN_BYTES.
 * @returns Decoded bytes, clamped into `[minBytes, maxBytes]`.
 *
 * The partition term is charged whole and not scaled: opening a partition is
 * what the scan pays to find out whether it holds anything, and a smaller
 * budget does not make it cheaper. A collection whose partitions alone cost more
 * than the target therefore falls to `minBytes`, which is the most this can do
 * about a wait it cannot shorten.
 */
export function fastCopyBudget({
  totalBytes = 0,
  bytes = 0,
  rowGroups = 0,
  partitions = 1,
  bytesPerSecond = null,
  targetSeconds = FAST_COPY_TARGET_SECONDS,
  maxBytes = WORKING_COPY_BYTES,
  minBytes = FAST_COPY_MIN_BYTES,
} = {}) {
  const floor = Math.min(minBytes, maxBytes);
  const whole = Number(totalBytes);
  if (!Number.isFinite(whole) || whole <= 0) {return floor;}
  if (whole <= maxBytes) {return Math.min(whole, maxBytes);}

  const rate = Number(bytesPerSecond) > 0 ? Number(bytesPerSecond) : ESTIMATED_BYTES_PER_SECOND;
  const opens = Math.max(1, Number(partitions) || 1);
  const groups = Math.max(0, Number(rowGroups) || 0);
  const transfer = Math.max(0, Number(bytes) || 0);
  // What the whole read would spend on the work a budget can shorten: the round
  // trip per row group and the bytes themselves. Both scale with the share of
  // the collection the copy takes.
  const scalable = groups * ROW_GROUP_SECONDS + transfer / rate;
  const spare = Number(targetSeconds) - opens * PARTITION_OPEN_SECONDS;
  if (spare <= 0) {return floor;}
  if (scalable <= 0) {return maxBytes;}
  const share = Math.min(1, spare / scalable);
  return Math.min(maxBytes, Math.max(floor, whole * share));
}

// Feature-count cap for rendering a GeoParquet or an Iceberg table directly on
// the map, which is what the map does when no tile asset is linked and no query
// has run. Beyond this the whole-file download and main-thread decode get
// expensive; MapLibre handles the rendering itself fine (geojson-vt tiles
// client-side). The map refuses such a file and says so, rather than draw part
// of it.
//
// A query result is not bounded by this. One query run makes one working set,
// the table and the map both show that whole set, and MAX_GEOMETRY_BYTES is
// what bounds it.
// Configurable as `maxMapFeatures` (see docs/options.md).
export const MAX_MAP_FEATURES = configuredCap(CONFIG.maxMapFeatures, 10000);

// Byte cap for rendering GeoParquet directly: files this large are too
// expensive to download and decode on the main thread even if their row
// count passes MAX_MAP_FEATURES (few rows, huge geometries).
export const MAX_MAP_PARQUET_BYTES = 50 * 1024 * 1024;

// Reasons carried by the vector-fallback notice channel (StacMapLayer's
// `onVectorNotice` option). Produced by StacMapLayer/utils/parquet.js,
// consumed by MapView — named here so producer and consumer share one
// definition instead of matching magic strings across files.
export const VECTOR_NOTICE_TOO_LARGE = 'tooLarge';
export const VECTOR_NOTICE_TOO_BIG = 'tooBig';
export const VECTOR_NOTICE_ERROR = 'error';
// Distinct from ERROR: the file downloaded and parsed fine, but every feature
// reprojected outside the transform's usable domain, so there is nothing to
// draw. Calling that a load failure points the user at the network when the
// problem is the declared CRS or the coordinates themselves.
export const VECTOR_NOTICE_REPROJECTION = 'reprojection';
// Iceberg only. The table has no geometry or geography column to draw.
export const VECTOR_NOTICE_NO_GEOMETRY = 'noGeometry';
// The map draws a table or a file directly because no tile asset is linked. This
// is a warning and not a failure. Something is on the map beside it.
export const VECTOR_NOTICE_NO_TILES = 'noTiles';
// Iceberg only. The table has a geometry column, but no row in the page on
// screen has a geometry in it, so the map has nothing to draw. A filter can
// cause this, and so can a stretch of a sparse table.
export const VECTOR_NOTICE_NO_GEOMETRY_IN_ROWS = 'noGeometryInRows';
// The central tile server does not serve this layer, and the direct PMTiles
// fallback is switched off, so nothing was drawn for it.
export const VECTOR_NOTICE_TILE_SERVER = 'tileServer';
// Iceberg only. The geometry column names its CRS with the `srid:` spelling,
// which the browser does not read. The notice carries `crs`, the spelling the
// column declares, and `recommend`, the `EPSG:` spelling of the same code.
// The browser asks for the `EPSG:` spelling because an `srid:` code carries no
// reference to the authority that defines it.
export const VECTOR_NOTICE_CRS_SRID = 'crsSrid';
// Iceberg only. The geometry column says it has no coordinate reference system,
// which `srid:0` means. The coordinates are plain numbers, so no map of the
// Earth can hold them. The notice carries `crs`. This is not a defect in the
// table, so the message says what the reader can still do with it.
export const VECTOR_NOTICE_CRS_NONE = 'crsNone';

// Codes on a rejection from the bounded transport (utils/parquetTransport.js).
// They live here, not there, because telling a budget from a network error must
// not cost a consumer the reader: StacMapLayer imports this module statically
// and hyparquet only behind a lazy import.
/** A ranged GET was answered with 200: the host ignored `Range`. */
export const PARQUET_RANGE_IGNORED = 'rangeIgnored';
/** A ranged response did not cover the range that was asked for. */
export const PARQUET_RANGE_MISMATCH = 'rangeMismatch';
/** The metadata footer is larger than the footer budget. */
export const PARQUET_FOOTER_TOO_LARGE = 'footerTooLarge';
/** The trailer declares a footer length the file cannot hold. */
export const PARQUET_FOOTER_INVALID = 'footerInvalid';
/** A read would have passed its byte budget. */
export const PARQUET_BYTE_BUDGET = 'byteBudget';

/**
 * The rejection every read path throws when its signal is aborted.
 *
 * Here rather than in the reader, so the read cache and the loader throw the one
 * rejection every consumer already knows without the cache importing the reader
 * it is called from. Re-exported by utils/parquet.js.
 */
export function abortError() {
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

/**
 * An error a caller can act on: `code` is one of the constants above, and the
 * remaining fields carry the numbers a message needs (`bytes`, `maxBytes`).
 */
export class ParquetTransportError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ParquetTransportError';
    this.code = code;
    Object.assign(this, details);
  }
}

// Error code on a rejection that says the files a pattern names cannot be
// reached from the browser: an href whose wildcard no item expands, or a
// `partition:glob` whose listing fails, matches nothing or passes its cap.
// Defined here so utils/parquetGlob.js (which re-exports it as its public
// GLOB_UNRESOLVED) and utils/partitionList.js share one literal. The caller
// turns the code into its own message, because neither module localizes.
export const GLOB_UNRESOLVED = 'globUnresolved';

// Both spellings of the wildcard that marks a glob href, such as the
// `./country=*/*.parquet` asset portolan-cli writes beside `partition:glob` on
// a partitioned collection. stac-js resolves an href through a URI library
// that percent-encodes `*`, so a published `zone=*/utm*.parquet` reaches a
// caller as `zone=%2A/utm%2A.parquet`.
// Not a global regex: `test` on one carries `lastIndex` between calls, and
// `split` matches every occurrence either way.
export const WILDCARD = /\*|%2A/i;

// Only the path is examined. A wildcard in a query string or a fragment is a
// literal character of the URL, not a pattern over object keys — a signed URL
// such as `data.parquet?token=ab*cd` names one file.
export function hasGlobPattern(url) {
  if (!url) {
    return false;
  }
  return WILDCARD.test(url.split('#')[0].split('?')[0]);
}

function matchesParquet(type, href) {
  return PARQUET_MEDIA_TYPES.some(mt => type.includes(mt)) || href.endsWith('.parquet');
}

// Matches the sibling predicates in StacMapLayer (isCogAsset/isPmtilesAsset):
// substring media-type match — so parameterized types like
// `application/vnd.apache.parquet; charset=binary` are detected — plus an
// `.parquet` href fallback for untyped assets. Shared by the map render path
// and the table preview so both detect the same assets. A glob asset is a
// parquet asset: the table preview resolves its pattern to one partition
// through utils/parquetGlob.js. A caller that fetches the href as one file
// filters with isLoadableParquetAsset below.
export function isParquetAsset(asset) {
  const href = asset.getAbsoluteUrl?.() || asset.href || '';
  return matchesParquet(asset.type || '', href);
}

// A parquet asset whose href names one fetchable file. The map render path
// downloads an asset's bytes directly and cannot expand a glob, so it filters
// with this predicate and leaves glob assets to the table preview. The href
// is computed once: stac-js builds the absolute URL on every getAbsoluteUrl
// call, and the map filters whole asset lists with this predicate.
export function isLoadableParquetAsset(asset) {
  const href = asset.getAbsoluteUrl?.() || asset.href || '';
  return matchesParquet(asset.type || '', href) && !hasGlobPattern(href);
}
