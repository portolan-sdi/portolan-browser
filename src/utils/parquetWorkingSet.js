// One explicit query run over one or many parquet files, answered with one
// working set.
//
// The reader asks for a query. The query reads row groups until it has the
// rows it was asked for, and what it brings back is the set the table scrolls
// and sorts over and the set the map draws. There is no fetching more as the
// reader scrolls: the rows on screen are the rows of the query, and a reader
// who wants more rows runs a bigger query.
//
// Three rules shape the read:
//
//   - A row group is the unit. The read stops once it holds `targetRows`
//     matched rows, but it finishes the group it is in and keeps every row that
//     group delivered: the bytes are already paid for, so throwing the rows
//     away would buy nothing. `maxRows` is the one place a group is cut short.
//   - The geometry of the set is bounded in bytes as well as in rows. A row
//     count says little about what the map must hold, so the read stops before
//     the row group whose geometry would carry the set past
//     `maxGeometryBytes`. The first row group always completes, because an
//     empty set is a dead end.
//   - Partitions share one budget. `files` is every partition the query covers,
//     scanned in order, charging one byte budget and watching one signal, and
//     the scan stops at the first partition that satisfies the target. The
//     partitions it never opened are reported, so the caller can say that the
//     answer covers part of the collection.
//   - A shape is reprojected, not refused. A column in a projected CRS gets the
//     reader's lon/lat shape densified and transformed into its own units (see
//     utils/queryShape.js), and the row-group pruning uses the box of the
//     reprojected shape.
//
// The three readers below answer one run between them, and they share one read
// cache (utils/parquetReadCache.js) so that the file's tested columns move once.
// `readWorkingSet` and `countWorkingSet` ask the same row groups the same
// question, so the second of them joins the first; and the span that carries a
// row takes the tested columns from the test that already decoded them instead
// of reading them again.

import {
  bytesByGroup,
  abortError,
  conditionsQuery,
  countMatchingRows,
  FOOTER_FETCH_BYTES,
  loadParquetMetadata,
  matchGroup,
  readColumnSpan,
  rowGroupMissesBbox,
  uncompressedBytesByGroup,
} from './parquet.js';
import { extentOfSource, writeExtentCache } from './partitionExtent.js';
import {
  completeConditions,
  conditionColumns,
  conditionType,
  conditionValueKind,
  CONDITION_ATTRIBUTE,
  OPERATORS,
} from './queryBuilder.js';
import { canQueryGeometry, projectConditions } from './queryShape.js';
import {
  estimateRead,
  MAX_GEOMETRY_BYTES,
  MAX_MAP_PARQUET_BYTES,
  MAX_QUERY_ROWS,
  QUERY_TARGET_ROWS,
  WORKING_COPY_MAX_ROWS,
} from './parquetShared.js';
import { createRangeLimiter } from './parquetTransport.js';

export { canQueryGeometry };

// The byte budget one working set may spend over every partition it reads.
// The same number the map applies to one file: a query that would read more
// than this is a query the browser cannot answer, however it is spread.
export const MAX_WORKING_SET_BYTES = MAX_MAP_PARQUET_BYTES;

// Open files a scan holds at once. The scan itself is sequential; the second
// handle is the footer of the next partition, read while the current one is
// still being scanned, so a collection of many small partitions does not pay a
// full round trip between each.
const OPEN_FILE_LOOKAHEAD = 1;

// ---------------------------------------------------------------------------
// Row-group pruning by attribute statistics
// ---------------------------------------------------------------------------
//
// A parquet footer states the minimum and the maximum of every column chunk, so
// a group whose range of values cannot satisfy a comparison holds no matching
// row and need not be read. This is `rowGroupMissesBbox` applied to the
// attribute columns rather than to the covering, and it costs nothing: the
// footer is already in hand.
//
// Every test fails open. A statistic the writer left out, a column whose name
// holds a dot, a text or a date comparison, an operator whose negation spans the
// range — each one reads the group exactly as before. A prune that is not
// provable is a row the reader never sees.

// The comparisons a min/max range can settle. `ne` is not one of them: a group
// whose values all differ from the value still matches, and only a group of one
// repeated value could ever be pruned by it.
const PRUNING_OPERATORS = new Set([
  OPERATORS.eq, OPERATORS.gt, OPERATORS.gte, OPERATORS.lt, OPERATORS.lte,
]);

// The statistics of one row group's chunk of a column, matched by the dotted
// path the rest of the loader uses (see `rowGroupBbox`). A column whose own name
// holds a dot is not resolved, and the group is then read rather than pruned.
function groupStatistics(group, path) {
  if (typeof path !== 'string') {return null;}
  const segments = path.split('.');
  const chunk = (group?.columns ?? []).find(c => {
    const schemaPath = c.meta_data?.path_in_schema;
    return Array.isArray(schemaPath) && schemaPath.length === segments.length
      && schemaPath.every((segment, i) => segment === segments[i]);
  });
  return chunk?.meta_data?.statistics ?? null;
}

// Past this, a double no longer counts in ones, so neither a bound nor a value
// of that size says which side of the other it falls on.
const SAFE = BigInt(Number.MAX_SAFE_INTEGER);

// A statistic as a number, or null when nothing orders it. hyparquet decodes a
// statistic to the column's own type, so an integer column answers with a
// BigInt and a byte-array column with bytes that no numeric comparison can
// order — and a pruning rule that guessed at those bytes would drop rows. Only
// numbers prune, which is also why the comparisons below are offered for the
// `number` column kind alone.
//
// An int64 outside the safe range is the companion case, and it is not a number
// either: `Number(9007199254740993n)` is 9007199254740992, which is a bound
// moved one step towards the value it is compared with, and a bound that moves
// the wrong way prunes a group holding the very row it was asked for. So the
// statistic is declined rather than rounded, and the group is read.
function statisticNumber(value) {
  if (typeof value === 'bigint') {
    return value > SAFE || value < -SAFE ? null : Number(value);
  }
  if (typeof value === 'number') {return Number.isFinite(value) ? value : null;}
  return null;
}

// The range of one column in one row group, as `[min, max]`, or null when the
// footer does not state a numeric one. Both spellings are read: `min_value` and
// `max_value` are the current statistics, `min` and `max` the older ones some
// writers still emit. A bound that is not exact is still a bound, so an
// inexact statistic prunes on the same arithmetic.
function groupRange(group, column) {
  const statistics = groupStatistics(group, column);
  if (!statistics) {return null;}
  const min = statisticNumber(statistics.min_value ?? statistics.min);
  const max = statisticNumber(statistics.max_value ?? statistics.max);
  if (min === null || max === null || min > max) {return null;}
  return [min, max];
}

// Whether one attribute condition rules the group out.
function conditionMissesGroup(group, condition) {
  if (conditionType(condition) !== CONDITION_ATTRIBUTE) {return false;}
  if (conditionValueKind(condition) !== 'number') {return false;}
  if (!PRUNING_OPERATORS.has(condition.op)) {return false;}
  const value = Number(String(condition.value ?? '').trim());
  if (!Number.isFinite(value)) {return false;}
  // The reader's own value is parsed the same way, and `9007199254740993`
  // parses to ...992. Comparing a rounded value against an exact bound prunes a
  // group that satisfies the filter as typed, so this side of the comparison
  // fails open too.
  if (Math.abs(value) > Number.MAX_SAFE_INTEGER) {return false;}
  const range = groupRange(group, condition.column);
  if (!range) {return false;}
  const [min, max] = range;
  switch (condition.op) {
    case OPERATORS.eq: return value < min || value > max;
    case OPERATORS.gt: return max <= value;
    case OPERATORS.gte: return max < value;
    case OPERATORS.lt: return min >= value;
    case OPERATORS.lte: return min > value;
    default: return false;
  }
}

/**
 * Whether a row group can be skipped for a set of conditions, judged from the
 * statistics of the columns they test.
 *
 * The conditions join with AND, so one condition that cannot match is enough:
 * `bouwjaar = 1850` over a group whose years run 1900 to 2020 matches nothing
 * in that group, and an 800 MB read becomes no read at all.
 *
 * The caller passes the conditions a query has settled on
 * (`completeConditions`, reprojected). Spatial conditions are left to
 * `rowGroupMissesBbox`, which reads the covering statistics the same way.
 *
 * Returns false whenever the statistics do not settle it, so a file that cannot
 * be pruned is read exactly as before. Both `estimateWorkingSet` and the scan
 * in `readWorkingSet` apply it, because an estimate that prunes where the read
 * does not is an estimate of a different read.
 */
export function rowGroupMissesConditions(group, conditions) {
  return (conditions ?? []).some(condition => conditionMissesGroup(group, condition));
}

// The identity of a row in a working set that spans files. A bare position is
// not enough once the rows come from several partitions, and "row 4" of the
// wrong file is another row entirely.
export function rowRef(file, index) {
  return { file, index };
}

/** The key a map of rows by identity uses. See `readRowGeometries`. */
export function rowRefKey(ref) {
  return `${ref.file}\n${ref.index}`;
}

/**
 * Where a scan would carry on, so a later read can take up exactly where this
 * one left off: `{ fileIndex, groupIndex, rowOffset }`.
 *
 * The scan order is deterministic — partitions in the order `files` names them,
 * row groups in footer order, rows in group order — so three indexes name a
 * point in it. `rowOffset` is the rows of `groupIndex` the earlier read already
 * took, which is only ever non-zero where the row ceiling cut a group short;
 * the resumed read reads that group again and skips them, because a row group
 * is the smallest thing this engine can fetch.
 *
 * A cursor belongs to the `files` list and the conditions that produced it. Hand
 * it back with a different file list or a different definition and it names a
 * different point, so a caller that changes either must drop it.
 */
export function readCursor(fileIndex = 0, groupIndex = 0, rowOffset = 0) {
  return {
    fileIndex: Math.max(0, Math.trunc(Number(fileIndex) || 0)),
    groupIndex: Math.max(0, Math.trunc(Number(groupIndex) || 0)),
    rowOffset: Math.max(0, Math.trunc(Number(rowOffset) || 0)),
  };
}

function toUrl(entry) {
  return typeof entry === 'string' ? entry : entry?.url ?? null;
}

/**
 * Open one partition: its handle, its footer and what it says about geometry.
 *
 * An entry that already carries `file` and `metadata` is taken as it is, which
 * is how a caller hands over the file a preview already has open.
 *
 * Every footer this reads also seeds the partition-extent cache. The footer is
 * the only thing an extent costs, the scan has it in hand, and an estimate that
 * runs later prunes by that cache (see utils/partitionExtent.js). Without the
 * seed a dialog over a partitioned collection prices a drawn box against the one
 * partition the preview had open, and a box outside that partition then reads
 * "about 0 rows".
 */
async function openPartition(entry, { signal, limiter }) {
  const url = toUrl(entry);
  if (typeof entry === 'object' && entry?.file && entry?.metadata) {
    const source = { ...entry, url };
    if (url) {writeExtentCache(url, extentOfSource(source));}
    return source;
  }
  const loaded = await loadParquetMetadata(url, { signal, limiter });
  const source = { ...loaded, url };
  if (url) {writeExtentCache(url, extentOfSource(source));}
  return source;
}

// The columns a row of the working set carries: what the caller asked for, or
// every column of the partition but the geometry.
function tableColumns({ columns, columnNames, geometryColumn }) {
  const base = columns ?? columnNames.filter(name => name !== geometryColumn);
  return base.filter(name => columnNames.includes(name));
}

// The columns one read of a partition asks hyparquet for: the row's own
// columns plus whatever the conditions test, because a condition on the
// geometry column must have that column to test.
function wantedColumns({ columns, columnNames, geometryColumn, tested }) {
  return [...new Set([...tableColumns({ columns, columnNames, geometryColumn }), ...tested])];
}

/**
 * Read one explicit query as one working set.
 *
 * @param options.files The partitions to read: URLs, or `{ url, file,
 *   metadata, ... }` as `loadParquetMetadata` returns, in the order they are to
 *   be scanned.
 * @param options.conditions The query, as utils/queryBuilder.js builds it, with
 *   its shapes in lon/lat. They are reprojected per partition.
 * @param options.columns The columns a row carries. Without it, every column of
 *   the partition but the geometry.
 * @param options.targetRows Matched rows the read aims for. It finishes the row
 *   group that reaches the target and keeps every row of it.
 * @param options.maxRows Hard ceiling. The one place a row group is cut short.
 * @param options.maxBytes Compressed bytes the read may **fetch**, over every
 *   partition together. This bounds the transfer and not the answer: a spatial
 *   filter reads the whole geometry column of every surviving row group to find
 *   its matches, and most of those bytes are then thrown away. A caller whose
 *   budget is the size of the answer (a working copy) passes
 *   `Number.POSITIVE_INFINITY` here and bounds the answer with
 *   `maxDecodedBytes`, because a reader told "50 MB" cannot act on a second
 *   50 MB ceiling that counts something else.
 * @param options.maxGeometryBytes Decoded geometry the set may hold. The read
 *   stops before the row group that would carry it past this, and the first
 *   row group is exempt.
 * @param options.maxDecodedBytes Decoded bytes of **every** column the set
 *   fetches, geometry and attributes together. Bounded the same way as
 *   `maxGeometryBytes`, and this is the budget a working copy spends (see
 *   WORKING_COPY_BYTES). Infinite by default, so a plain query run is bounded
 *   by its geometry alone, exactly as before.
 * @param options.signal Aborts the scan, wherever it has reached.
 * @param options.startCursor Where to begin, as `readCursor` names it, or null
 *   for the start of the first partition. The rows a resumed read brings back
 *   are exactly the ones the read that produced the cursor would have gone on
 *   to read, with no gap and no repeat, for a filtered scan as for an
 *   unfiltered one.
 * @param options.waitToContinue An async gate the scan awaits between row
 *   groups and between partitions. It is how a caller pauses a read without
 *   losing it: resolve to carry on, and abort the signal to end it. The signal
 *   is re-checked the moment the gate resolves, so an abort during a pause wins
 *   over the group that was about to be read.
 * @param options.onProgress Called per row group and per partition with
 *   `{ rows, partitionsScanned, partitionsTotal, rowGroups, bytes,
 *   decodedBytes, batch, cursor }`.
 *   `batch` is `{ rows, indexes }` for the rows read since the previous event,
 *   or null when the event added none. A caller that shows rows as they
 *   decode reads it; a caller that only draws a progress bar ignores it.
 *   `cursor` is where a read would resume given exactly the rows reported so
 *   far, which is what lets a caller stop a scan and keep both the rows and the
 *   place.
 * @param options.limiter A shared `createRangeLimiter`. Without one the read
 *   makes its own, so every partition it opens shares one request budget.
 * @returns `{ rows, indexes, columns, totalMatched, scanned, complete, cursor,
 *   sources, unopened, reprojected, geometryColumn, reason, overBytes,
 *   cappedByGeometry, cappedByBytes, cappedByRows }`.
 *   `rows` are row objects and `indexes` their `{ file, index }` identities,
 *   in the order they were read. `totalMatched` is `{ count, exact }`, exact
 *   only when the whole file set was scanned, and it counts the rows **this**
 *   read matched: a resumed read knows nothing of the rows before its cursor.
 *   `complete` says the working set is the whole result: every partition
 *   scanned, no budget and no ceiling hit. `cursor` is where to resume, or null
 *   once the files are exhausted.
 */
export async function readWorkingSet({
  files,
  conditions = [],
  columns = null,
  targetRows = QUERY_TARGET_ROWS,
  maxRows = MAX_QUERY_ROWS,
  maxBytes = MAX_WORKING_SET_BYTES,
  maxGeometryBytes = MAX_GEOMETRY_BYTES,
  maxDecodedBytes = Number.POSITIVE_INFINITY,
  signal,
  startCursor = null,
  waitToContinue = null,
  onProgress = null,
  limiter = null,
} = {}) {
  const list = (files ?? []).filter(entry => toUrl(entry));
  const from = startCursor
    ? readCursor(startCursor.fileIndex, startCursor.groupIndex, startCursor.rowOffset)
    : readCursor();
  const pool = limiter ?? createRangeLimiter();
  // The absolute ceiling any one read may reach. Two deployments' numbers meet
  // here: MAX_QUERY_ROWS bounds a query run, and WORKING_COPY_MAX_ROWS bounds a
  // working copy the reader asked for anyway, which is the larger of the two.
  // A caller still gets what it asked for and no more, because `maxRows`
  // defaults to MAX_QUERY_ROWS: only a caller that names a higher number passes
  // the query ceiling.
  const ceiling = Math.max(1, Math.min(maxRows, Math.max(MAX_QUERY_ROWS, WORKING_COPY_MAX_ROWS)));
  const target = Math.max(1, Math.min(targetRows, ceiling));

  const rows = [];
  const indexes = [];
  const sources = [];
  const scanned = { rowGroups: 0, partitions: 0, bytes: 0, geometryBytes: 0, decodedBytes: 0 };
  let matched = 0;
  // Rows the test looked at, for the share of a group's geometry the set
  // actually keeps. A filter that matches one row in a hundred holds one
  // hundredth of the column, and charging it the whole thing would stop a
  // selective query a hundred times too early.
  let examined = 0;
  let stopped = null; // 'target' | 'bytes' | 'rows' | 'geometry' | 'decoded'
  // Rows already handed to `onProgress`, so each event carries only what the
  // group it reports added. A caller that fills a table as the read runs needs
  // the new rows and not the whole set again.
  let emitted = 0;
  let readColumns = columns ?? [];
  let reprojected = null;
  let geometryColumn = null;
  let reason = null;

  // Where a later read would take over, given the rows this one has reported so
  // far. Kept up to date group by group, because a caller that stops a scan
  // keeps its rows and has to know where they end.
  let resumeAt = { ...from };
  // The last partition this read opened, which is what says how much of the
  // file list is still untouched. Not `scanned.partitions`: a resumed read
  // opens its first partition part way down the list.
  let reached = from.fileIndex - 1;

  const abortIfCancelled = () => {
    if (signal?.aborted) {throw abortError();}
  };
  // The pause gate, between row groups and between partitions. The abort check
  // after it is what lets a reader stop a paused read: the gate resolves, and
  // the signal ends the scan before another group is fetched.
  const holdIfPaused = async () => {
    if (!waitToContinue) {return;}
    await waitToContinue();
    abortIfCancelled();
  };
  // Fired when a partition opens, before each row group is read, and once it
  // is. The before-the-read event is what keeps a loader moving through a
  // single large row group, which on a partitioned collection can be tens of
  // seconds and one event otherwise.
  const progress = (reading = false) => {
    if (!onProgress) {
      emitted = rows.length;
      return;
    }
    const batch = rows.length > emitted
      ? { rows: rows.slice(emitted), indexes: indexes.slice(emitted) }
      : null;
    emitted = rows.length;
    onProgress({
      rows: rows.length,
      partitionsScanned: scanned.partitions,
      partitionsTotal: list.length,
      rowGroups: scanned.rowGroups,
      bytes: scanned.bytes,
      // What the set holds so far, decoded, which is the figure a working copy
      // is bounded by and states. A caller that keeps the rows of a read it
      // stopped needs it: the compressed bytes above describe the scan, not the
      // answer.
      decodedBytes: scanned.decodedBytes,
      reading,
      batch,
      cursor: { ...resumeAt },
    });
  };

  // The footer of the partition after the one being scanned, read ahead so the
  // scan does not stall on a round trip between partitions.
  let lookahead = null;
  const openAt = (position) => {
    if (position >= list.length) {return null;}
    return openPartition(list[position], { signal, limiter: pool });
  };

  for (let position = from.fileIndex; position < list.length && !stopped; position++) {
    abortIfCancelled();
    // eslint-disable-next-line no-await-in-loop -- the gate is the pause itself
    await holdIfPaused();
    reached = position;
    const pending = lookahead ?? openAt(position);
    lookahead = null;
    // eslint-disable-next-line no-await-in-loop -- partitions are scanned in order so the read can stop early
    const source = await pending;
    sources.push(source);
    scanned.partitions++;
    progress(true);
    if (OPEN_FILE_LOOKAHEAD > 0 && position + 1 < list.length) {
      // Started, not awaited: a rejection here must not become an unhandled
      // one if the scan stops before it reaches this partition.
      lookahead = openAt(position + 1);
      lookahead.catch(() => {});
    }

    const { file, metadata, columnNames } = source;
    const geoInfo = {
      geometryColumn: source.geometryColumn,
      crs: source.crs,
      crsDefinition: source.crsDefinition,
    };
    geometryColumn = geoInfo.geometryColumn ?? geometryColumn;
    const shaped = projectConditions(conditions, geoInfo);
    if (shaped.reprojected) {reprojected = shaped.reprojected;}
    if (!shaped.ok) {reason = shaped.reason;}
    const effective = completeConditions(shaped.conditions);
    const filtered = effective.length > 0;
    const tested = filtered ? conditionColumns(effective) : [];
    const query = filtered ? conditionsQuery(effective) : null;
    const wanted = wantedColumns({ columns, columnNames, geometryColumn: geoInfo.geometryColumn, tested });
    readColumns = tableColumns({ columns, columnNames, geometryColumn: geoInfo.geometryColumn });
    const testedBytes = filtered ? bytesByGroup(metadata, tested) : null;
    // The columns the span read still has to fetch once the test has handed
    // over the ones it decoded, and what each of the two costs. A test that
    // comes from the cache hands over nothing, so the span then pays for the
    // tested columns as well — which is the read this charges for.
    const restColumns = wanted.filter(name => !tested.includes(name));
    const spanBytes = bytesByGroup(metadata, restColumns);
    const fullSpanBytes = filtered ? bytesByGroup(metadata, wanted) : spanBytes;
    const groups = metadata.row_groups ?? [];
    const bboxMapping = source.bboxMapping ?? null;
    // What the map must hold for this partition's rows, per row group. The
    // decoded size, not the compressed one: the budget bounds the memory the
    // set costs, and a coastline column compresses tenfold.
    const geometryBytes = geoInfo.geometryColumn
      ? uncompressedBytesByGroup(metadata, [geoInfo.geometryColumn])
      : null;
    // What the whole row costs the browser, per row group: every column the
    // read fetches, decoded. A working copy charges this and not the geometry
    // alone, because the attributes of a wide table of points outweigh their
    // shapes several times over.
    //
    // Totalled whatever the budget is. `scanned.decodedBytes` is the size of the
    // answer, which is the figure a caller states to the reader, so a read with
    // no decoded budget must still report it rather than report nothing.
    const decodedBytes = uncompressedBytesByGroup(metadata, wanted);

    /**
     * Charge bytes to the one budget, and say whether to read on.
     *
     * The budget never refuses the read that answers. A row group is the
     * smallest thing this engine can read, so its bytes are what any answer
     * costs. A budget that stops before the first group hands back an empty
     * set, and an empty set is a dead end: the reader drew an area over data
     * they can see and got a blank table. So the first group goes through
     * whatever it costs. `stopped` is set either way, so the read ends after
     * that group and `overBytes` tells the caller the set is short.
     */
    const afford = (bytes) => {
      // Always count, so progress can report bytes read even when the
      // transfer budget is infinite, as it is for a working-copy fetch.
      scanned.bytes += Number(bytes ?? 0);
      if (scanned.bytes <= maxBytes) {return true;}
      stopped = 'bytes';
      return rows.length === 0;
    };

    // Where in this partition the scan starts. Only the partition the cursor
    // names begins anywhere but the first group, and the rows before that group
    // are counted up rather than read: a row group's position in the file is
    // arithmetic over the footer, not a fetch.
    const firstGroup = position === from.fileIndex ? Math.min(from.groupIndex, groups.length) : 0;
    let groupStart = 0;
    for (let at = 0; at < firstGroup; at++) {groupStart += Number(groups[at].num_rows);}
    // Rows of `firstGroup` an earlier read already took. Non-zero only where
    // the row ceiling cut that group short.
    const resumeSkip = position === from.fileIndex ? from.rowOffset : 0;

    for (let index = firstGroup; index < groups.length && !stopped; index++) {
      abortIfCancelled();
      const group = groups[index];
      const start = groupStart;
      const end = start + Number(group.num_rows);
      groupStart = end;
      const skip = index === firstGroup ? resumeSkip : 0;
      // Nothing of this group is held yet, so a read that resumed now would
      // start here. Set before the pruning and the budgets, so a stop at any of
      // them names this group and not the one before it.
      resumeAt = readCursor(position, index, skip);
      if (shaped.bbox && rowGroupMissesBbox(group, bboxMapping, shaped.bbox)) {continue;}
      // The same prune by value rather than by place. A group whose statistics
      // put every row outside a comparison holds no match, so it costs nothing
      // to skip and the estimate prunes it the same way.
      if (filtered && rowGroupMissesConditions(group, effective)) {continue;}
      // The geometry this group would add, at the rate the filter has matched
      // so far. Over the budget the read stops before the group, so the set
      // ends on a group boundary and holds every row of the groups it took.
      // The first group is exempt: a set the budget emptied draws nothing and
      // tells the reader less than a part of the answer does.
      const groupGeometry = geometryBytes ? geometryBytes[index] : 0;
      const share = examined > 0 ? Math.min(1, matched / examined) : 1;
      if (rows.length > 0 && Number.isFinite(maxGeometryBytes)
        && scanned.geometryBytes + groupGeometry * share > maxGeometryBytes) {
        stopped = 'geometry';
        break;
      }
      // The same rule over every column the read takes. Checked before the
      // group as well, so the set ends on a group boundary and holds every row
      // of the groups it paid for, and the first group is exempt for the same
      // reason: an empty set is a dead end.
      const groupDecoded = decodedBytes ? decodedBytes[index] : 0;
      if (rows.length > 0 && Number.isFinite(maxDecodedBytes)
        && scanned.decodedBytes + groupDecoded * share > maxDecodedBytes) {
        stopped = 'decoded';
        break;
      }
      // The pause, held before the group's bytes are asked for. Placed here and
      // not at the top of the loop because what a reader pauses is the network
      // work: the pruning above costs nothing and the budgets above spend
      // nothing, so there is nothing to hold them for.
      // eslint-disable-next-line no-await-in-loop -- the gate is the pause itself
      await holdIfPaused();
      if (!afford(testedBytes ? testedBytes[index] : null)) {break;}
      examined += Number(group.num_rows);
      progress(true);

      let positions;
      // The tested columns of the matching rows, when the test decoded them
      // here rather than answering from the cache. See matchGroup.
      let carried = null;
      if (filtered) {
        // eslint-disable-next-line no-await-in-loop -- one row group at a time keeps memory bounded and the stop early
        const match = await matchGroup({
          url: source.url, file, metadata, tested, query, groupStart: start, groupEnd: end, signal,
          bytes: testedBytes ? testedBytes[index] : 0,
        });
        positions = match.positions;
        carried = match.values;
      } else {
        positions = null;
      }
      scanned.rowGroups++;
      if (positions && positions.length === 0) {
        // Tested and empty, so a resumed read has nothing to find here either.
        resumeAt = index + 1 < groups.length
          ? readCursor(position, index + 1)
          : readCursor(position + 1);
        progress();
        continue;
      }

      // The tested columns are not fetched twice: the test read them to find
      // the matches, so the span asks only for what is left. On a spatial
      // filter that is the whole geometry column, which is most of the bytes of
      // a vector file.
      const spanColumns = carried ? restColumns : wanted;
      if (!afford(carried ? spanBytes[index] : fullSpanBytes[index])) {break;}
      const first = positions ? positions[0] : start;
      const last = positions ? positions.at(-1) + 1 : end;
      // Skipped only when the test already holds every column a row carries.
      // An unfiltered read always takes this path, whatever it selects.
      let span = null;
      if (spanColumns.length > 0 || !carried) {
        // eslint-disable-next-line no-await-in-loop -- see above
        span = await readColumnSpan({
          url: source.url, file, metadata, columns: spanColumns, rowStart: first, rowEnd: last, signal,
        });
      }
      const rowAt = (at) => {
        const read = span ? span[at - first] : null;
        const held = carried?.get(at) ?? null;
        if (read && held) {return { ...read, ...held };}
        return read ?? held ?? {};
      };
      const groupRows = positions
        ? positions.map(p => ({ index: p, row: rowAt(p) }))
        : (span ?? []).map((_, i) => ({ index: start + i, row: rowAt(start + i) }));
      // The rows of this group an earlier read did not already take. The order
      // a group delivers rows in is the order of the file, and a filter picks
      // the same positions out of it every time, so dropping the first `skip` of
      // them is exactly where the earlier read stopped.
      const fresh = skip > 0 ? groupRows.slice(skip) : groupRows;
      matched += fresh.length;
      // The ceiling is the one place a group is cut short. The target is not:
      // the group's bytes are spent either way, so every row it delivered is
      // kept and the stop happens after it.
      const room = ceiling - rows.length;
      const taken = fresh.length > room ? fresh.slice(0, room) : fresh;
      for (const { index: at, row } of taken) {
        rows.push(row);
        indexes.push(rowRef(source.url, at));
      }
      // The share of the group's geometry the kept rows are. The whole group
      // for an unfiltered read, and a fraction of it for a filter.
      const inGroup = Number(group.num_rows) || 1;
      scanned.geometryBytes += groupGeometry * (taken.length / inGroup);
      scanned.decodedBytes += groupDecoded * (taken.length / inGroup);
      // Whether anything is left to read at all. A set that reaches the target
      // on the last row group of the last partition has not stopped early: it
      // is the whole result, and saying otherwise would make the caller offer
      // to fetch rows that do not exist.
      const more = index + 1 < groups.length || position + 1 < list.length;
      // Where a resumed read takes over: inside this group where the ceiling cut
      // it short, and otherwise at whatever comes after it.
      const afterGroup = index + 1 < groups.length
        ? readCursor(position, index + 1)
        : readCursor(position + 1);
      resumeAt = taken.length < fresh.length
        ? readCursor(position, index, skip + taken.length)
        : afterGroup;

      // A budget stop keeps its reason. The group it paid for can carry the
      // target past its mark, and "stopped at the target" would then hide the
      // one thing the caller must say: the set is short of the result and
      // "Fetch all" needs a larger allowance.
      if (stopped) {/* keep the reason the read already has */}
      else if (taken.length < fresh.length) {stopped = 'rows';}
      else if (rows.length >= ceiling && more) {stopped = 'rows';}
      else if (rows.length >= target && more) {stopped = 'target';}

      progress();
    }
    if (!stopped) {progress();}
  }

  const unopened = list.slice(Math.min(list.length, reached + 1)).map(toUrl);
  const complete = !stopped && unopened.length === 0;
  return {
    rows,
    indexes,
    columns: readColumns,
    totalMatched: { count: matched, exact: complete },
    scanned,
    complete,
    // Where to resume, or null once there is nothing left to read. A cursor
    // past the end of the file list is nothing left: a budget that stopped the
    // read on the last group of the last partition has still read all of them.
    cursor: complete || resumeAt.fileIndex >= list.length ? null : { ...resumeAt },
    sources,
    unopened,
    reprojected,
    geometryColumn,
    reason,
    ...(stopped === 'bytes' ? { overBytes: scanned.bytes } : {}),
    // The geometry budget stopped the read. "Fetch all" cannot grow this set:
    // the rows it would add are the ones the budget already refused.
    ...(stopped === 'geometry' ? { cappedByGeometry: true } : {}),
    // The decoded budget stopped it, which is the bound a working copy meets.
    // The caller states the size the copy reached, so the reader reads "the
    // first 350,990 rows (48 MB)" rather than a bare count.
    ...(stopped === 'decoded' ? { cappedByBytes: true } : {}),
    // The row rail stopped it. A geometry-bounded copy that meets this holds
    // part of its own boundary, and the caller must say so: the boundary is
    // drawn on the map and reads as a promise about every row inside it.
    ...(stopped === 'rows' ? { cappedByRows: true } : {}),
  };
}

/**
 * Count the rows of a file set that match a query.
 *
 * `countMatchingRows` over every partition, summed. Returns `{ count, exact }`:
 * exact only when every partition answered exactly and every partition was
 * read. A byte budget or an abort leaves `count` a lower bound, which is what a
 * reader needs to know before the number is shown as a total.
 *
 * There is no count pushdown in a parquet file, so this is the same scan a read
 * runs over the tested columns — on a large collection it is the expensive
 * answer, and a caller should ask for it only when the reader asked for it.
 */
export async function countWorkingSet({
  files, conditions = [], maxBytes = MAX_WORKING_SET_BYTES, signal, onProgress = null, limiter = null,
} = {}) {
  const list = (files ?? []).filter(entry => toUrl(entry));
  const pool = limiter ?? createRangeLimiter();
  let count = 0;
  let exact = true;
  let bytes = 0;
  let partitions = 0;

  for (const entry of list) {
    if (signal?.aborted) {throw abortError();}
    // eslint-disable-next-line no-await-in-loop -- one partition at a time shares the budget
    const source = await openPartition(entry, { signal, limiter: pool });
    const shaped = projectConditions(conditions, {
      geometryColumn: source.geometryColumn, crs: source.crs, crsDefinition: source.crsDefinition,
    });
    const effective = completeConditions(shaped.conditions);
    if (effective.length === 0) {
      count += Number(source.metadata.num_rows);
      partitions++;
      onProgress?.({ count, partitionsScanned: partitions, partitionsTotal: list.length, bytes });
      continue;
    }
    // eslint-disable-next-line no-await-in-loop -- see above
    const result = await countMatchingRows({
      // The URL is what lets the count join the row-group tests the row read is
      // already running, so one query run scans the tested columns once.
      url: source.url,
      file: source.file,
      metadata: source.metadata,
      conditions: effective,
      maxBytes: Number.isFinite(maxBytes) ? Math.max(0, maxBytes - bytes) : maxBytes,
      signal,
      bbox: shaped.bbox,
      bboxMapping: source.bboxMapping ?? null,
    });
    count += result.count;
    // What the partition charged, not only what it overspent. A count that
    // read nothing back from each partition spent one whole budget per
    // partition and then called the answer exact.
    bytes += Number(result.bytes ?? result.overBytes ?? 0);
    partitions++;
    if (!result.exact) {
      exact = false;
      onProgress?.({ count, partitionsScanned: partitions, partitionsTotal: list.length, bytes });
      break;
    }
    onProgress?.({ count, partitionsScanned: partitions, partitionsTotal: list.length, bytes });
  }

  return { count, exact: exact && partitions === list.length };
}

/**
 * What a query over a file set is likely to cost: `{ bytes, seconds, slow,
 * rows, rowGroups, footerBytes, decodedBytes, bound }`.
 *
 * The estimate models the read that `readWorkingSet` actually runs, from the
 * footers alone, so a caller can warn before a long wait rather than after it:
 *
 * - Row groups the query's box cannot match are left out. The covering
 *   statistics that prune them are in the footer, so this costs nothing and it
 *   is the difference between "about 2 GB" and the truth on a drawn area over
 *   a large collection.
 * - The columns a filter tests are read over every group that survives the
 *   pruning, because that is how the matches are found, and over every
 *   partition the scan covers: `partitions` says how many partitions are like
 *   the ones given. An unfiltered read tests nothing, so it pays none of this.
 * - The columns a row carries are read for the matches alone. With
 *   `targetRows`, the read stops once it holds that many, so they are charged
 *   for the fraction of the rows the target asks for. Without it the whole set
 *   is charged, which is the "fetch all" number.
 * - A filtered read is charged for every row group that survives the pruning,
 *   over every partition, and no budget shortens it. The decoded budget stops
 *   an unfiltered read at a row count the footers can name; a filtered read
 *   charges that budget the matching share of each group (`groupDecoded *
 *   share`), and `share` is unknowable from footers. Projecting the budget onto
 *   a row count made the estimate anti-correlated with the truth: the more
 *   selective the filter, the further the real read is from the budget, the
 *   more groups it reads, and the smaller the estimate became. A filter over
 *   1% of an 11 million row file was priced at 59 MB against a real 803 MB.
 * - `rowGroups` is how many groups the read opens, which is the other half of
 *   the wait: each one is an awaited round trip. See ROW_GROUP_SECONDS.
 *
 * `sources` are opened partitions (`{ metadata, columnNames, geometryColumn,
 * bboxMapping }`), which the caller already has after a read or a footer pass.
 */
export function estimateWorkingSet({
  sources = [], conditions = [], columns = null, targetRows = null, partitions = null,
  maxGeometryBytes = MAX_GEOMETRY_BYTES,
  maxDecodedBytes = Number.POSITIVE_INFINITY,
} = {}) {
  let testedBytes = 0;
  let selectedBytes = 0;
  let rows = 0;
  // The row groups the read opens, after the pruning. Each one is an awaited
  // round trip, which on a sparse filter is the whole wait.
  let rowGroups = 0;
  let filtered = false;
  // Decoded bytes of every column the read fetches, over the groups that
  // survive the pruning, and for the partitions given. Reported whole and
  // never clipped to the budget: a caller compares it against WORKING_COPY_BYTES
  // to decide whether a collection comes down entire, and a figure the budget
  // had already clipped would answer "yes, it fits" for every collection.
  let decodedBytes = 0;
  let decodedRows = 0;
  let decodedCapped = false;
  // The rows the geometry budget leaves room for, which can be fewer than the
  // target asks for. See the `fraction` below.
  let geometryBytes = 0;
  let geometryRows = 0;
  let geometryCapped = false;
  for (const source of sources) {
    const { metadata, columnNames = [], geometryColumn = null } = source ?? {};
    if (!metadata) {continue;}
    const shaped = projectConditions(conditions, {
      geometryColumn, crs: source.crs, crsDefinition: source.crsDefinition,
    });
    const effective = completeConditions(shaped.conditions);
    const tested = effective.length > 0 ? conditionColumns(effective) : [];
    if (tested.length > 0) {filtered = true;}
    const wanted = wantedColumns({ columns, columnNames, geometryColumn, tested });
    const byTested = tested.length > 0 ? bytesByGroup(metadata, tested) : null;
    const bySelected = bytesByGroup(metadata, wanted.filter(name => !tested.includes(name)));
    const byGeometry = geometryColumn ? uncompressedBytesByGroup(metadata, [geometryColumn]) : null;
    const byDecoded = uncompressedBytesByGroup(metadata, wanted);
    const bboxMapping = source.bboxMapping ?? null;
    const groups = metadata.row_groups ?? [];
    for (let index = 0; index < groups.length; index++) {
      if (shaped.bbox && rowGroupMissesBbox(groups[index], bboxMapping, shaped.bbox)) {continue;}
      // The scan prunes by value as well as by place, so the estimate must too.
      if (effective.length > 0 && rowGroupMissesConditions(groups[index], effective)) {continue;}
      if (byTested) {testedBytes += byTested[index];}
      selectedBytes += bySelected[index];
      rowGroups++;
      const groupRows = Number(groups[index].num_rows ?? 0);
      rows += groupRows;
      decodedBytes += byDecoded[index];
      // Where the decoded budget would stop the read, by the same rule the read
      // itself applies: before the group that crosses it, with the first group
      // exempt.
      if (!decodedCapped) {
        if (decodedRows > 0 && Number.isFinite(maxDecodedBytes)
          && decodedBytes > maxDecodedBytes) {
          decodedCapped = true;
        } else {
          decodedRows += groupRows;
        }
      }
      if (geometryCapped) {continue;}
      const add = byGeometry ? byGeometry[index] : 0;
      if (geometryRows > 0 && geometryBytes + add > maxGeometryBytes) {
        geometryCapped = true;
        continue;
      }
      geometryBytes += add;
      geometryRows += groupRows;
    }
  }
  // A filter has to scan the tested columns of every partition to know what
  // matches. An unfiltered read stops at the first partition that fills the
  // target, so it pays for one partition's worth whatever the count.
  const lanes = filtered ? Math.max(1, Number(partitions) || sources.length || 1) : 1;
  // Where the read stops.
  //
  // An unfiltered read stops at whichever bound comes first: a geometry or a
  // decoded budget that bites before the target is the honest figure, and an
  // estimate built on the target alone would describe a read that never
  // happens.
  //
  // A filtered read stops at the target and nowhere else. The two byte budgets
  // are charged the matching share of each row group, and nothing in a footer
  // says what that share is, so neither budget can be projected onto a row
  // count here. Reading them as one was the defect this is written against.
  const bounds = filtered
    ? [targetRows]
    : [targetRows, geometryCapped ? geometryRows : null, decodedCapped ? decodedRows : null];
  const stopRows = (() => {
    const values = bounds.map(Number).filter(value => value > 0);
    return values.length > 0 ? Math.min(...values) : null;
  })();
  const fraction = stopRows && rows > 0 ? Math.min(1, stopRows / rows) : 1;
  // Opening a partition costs a footer read, whatever the pruning then leaves.
  // On a collection of thousands of small partitions that is the whole cost of
  // a drawn box, and an estimate that leaves it out reports "about 0 B" for a
  // read of hundreds of megabytes.
  const footers = lanes * FOOTER_FETCH_BYTES;
  // What the read moves.
  //
  // A filter reads the tested columns of every surviving group of every
  // partition to find its matches, and then the selected columns of the groups
  // that hold one — which, for a value spread thinly through a file, is every
  // group it tested. So both are charged over every lane, and the target is the
  // only thing that takes anything off: the read does stop once it holds that
  // many rows.
  //
  // An unfiltered read stops at the first partition that fills its bounds, so
  // it is charged for one lane and for the fraction of it the bounds allow.
  const bytes = filtered
    ? footers + (testedBytes + selectedBytes * fraction) * lanes
    : footers + selectedBytes * fraction;
  // The groups the read opens, and so the round trips it awaits. A filtered
  // read opens every surviving group of every lane. An unfiltered one stops
  // where its bounds do, which is the same fraction its bytes are charged at,
  // and it never opens fewer than one group: the first group always completes.
  const readGroups = filtered
    ? rowGroups * lanes
    : Math.min(rowGroups, Math.max(rowGroups > 0 ? 1 : 0, Math.ceil(rowGroups * fraction)));
  // The sample is one partition, and pruning can empty it. A box over Asia
  // takes every row group of the first partition of an atlas keyed by country
  // out of the estimate, which says nothing about the partitions that hold the
  // answer. So a filtered scan is charged for opening every partition even
  // when it is charged for no bytes at all.
  // `footerBytes` is reported apart from the total so a caller can tell a read
  // of data from a walk over footers. The two want different words: "reads
  // about 2 GB" and "opens 2,510 partitions" describe very different waits.
  return {
    ...estimateRead({ bytes, partitions: lanes, rowGroups: readGroups }),
    rows: rows * lanes,
    // The row groups the read opens, over every lane. A caller that scales the
    // estimate to more partitions than it sampled scales this with them.
    rowGroups: readGroups,
    footerBytes: footers,
    // Per opened partition, unscaled. The caller knows how many partitions the
    // scan covers and how many it opened, so it scales this itself rather than
    // inherit `lanes`, which an unfiltered read pins to one.
    decodedBytes,
    // How to read `rows` and `decodedBytes`.
    //
    // 'exact' for a read nothing narrows: the footers count every row and every
    // byte the copy will hold. 'upper' once a filter narrows it, because the
    // read keeps the matching share of each row group it opens
    // (`groupDecoded * taken / inGroup`) while the footers can only total the
    // whole group. Covering statistics say where a group's rows are and never
    // how many of them a box or a value matches, so no selectivity is
    // knowable here. A figure called "about" would then be one the reader
    // cannot trust; "at most" is one they can.
    bound: filtered ? 'upper' : 'exact',
  };
}

/**
 * The geometry of the rows of a working set, by row identity.
 *
 * Reads the geometry column of every partition the rows came from, one row
 * group at a time and one span per group, which is the same read the matching
 * rows cost: a read of one row fetches the whole column chunk of its group.
 * Returns `{ geometries, bytes, overBytes }`, where `geometries` is a Map keyed
 * by `rowRefKey`. Over the budget the map holds what was read before it ran
 * out, and `overBytes` says so.
 *
 * The geometry comes back in the file's own CRS, exactly as the column holds
 * it. The caller reprojects, because a spatial filter already hands a row's
 * shape along with the row and that shape is raw: two sources of geometry that
 * disagree about their units would send half a working set to the wrong place.
 * One transform, owned by the one consumer, is the whole rule here.
 */
export async function readRowGeometries({
  sources, indexes, geometryColumn = null, maxBytes = MAX_WORKING_SET_BYTES, signal,
} = {}) {
  const geometries = new Map();
  const byUrl = new Map((sources ?? []).map(source => [source.url, source]));
  const wanted = new Map();
  for (const ref of indexes ?? []) {
    if (!wanted.has(ref.file)) {wanted.set(ref.file, []);}
    wanted.get(ref.file).push(ref.index);
  }

  let bytes = 0;
  for (const [url, positions] of wanted) {
    const source = byUrl.get(url);
    const column = geometryColumn ?? source?.geometryColumn;
    if (!source || !column) {continue;}
    const { file, metadata } = source;
    const groupBytes = bytesByGroup(metadata, [column]);

    // The positions of the wanted rows, by row group, in file order.
    const groups = new Map();
    const ordered = [...positions].sort((a, b) => a - b);
    let groupStart = 0;
    let group = 0;
    for (const index of ordered) {
      while (group < metadata.row_groups.length - 1
        && index >= groupStart + Number(metadata.row_groups[group].num_rows)) {
        groupStart += Number(metadata.row_groups[group].num_rows);
        group++;
      }
      if (!groups.has(group)) {groups.set(group, []);}
      groups.get(group).push(index);
    }

    for (const [at, inGroup] of groups) {
      if (signal?.aborted) {throw abortError();}
      // The budget never refuses the first group. A collection of long lines
      // can hold one group bigger than the whole allowance, and stopping
      // before the first read draws nothing at all, which tells the reader
      // less than a part of the set does.
      const drawnSomething = geometries.size > 0;
      if (drawnSomething && Number.isFinite(maxBytes) && bytes + groupBytes[at] > maxBytes) {
        return { geometries, bytes, overBytes: bytes + groupBytes[at] };
      }
      bytes += groupBytes[at];
      const first = inGroup[0];
      // Shared while it is in flight, so a redraw that asks for the shapes of a
      // set the first draw is still reading joins that read instead of
      // fetching the column again.
      // eslint-disable-next-line no-await-in-loop -- one row group at a time keeps memory bounded
      const span = await readColumnSpan({
        url, file, metadata, columns: [column], rowStart: first, rowEnd: inGroup.at(-1) + 1, signal,
      });
      for (const index of inGroup) {
        const geometry = span[index - first]?.[column] ?? null;
        if (geometry) {geometries.set(rowRefKey(rowRef(url, index)), geometry);}
      }
    }
  }
  return { geometries, bytes };
}
