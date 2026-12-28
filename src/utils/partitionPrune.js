// Partition-key pruning: the files of a hive-partitioned collection that an
// attribute filter can still match.
//
// A hive layout states a column's value in the path, as `key=value`. A
// collection partitioned that way — `country_iso3=ZWE/part-0.parquet` over 58
// countries, `state=AL/01001C.parquet` over 2,510 county deliveries — answers a
// filter on the partition key from the path alone: every row of a file under
// `country_iso3=AGO` carries `AGO`, so a query for `ZWE` cannot match one of
// them and the file need not be opened at all. Opening it costs a footer read
// and a round trip each, so a query that walks every partition of a large
// collection spends minutes to return the rows of one.
//
// This module is pure: it reads the file list, the query's conditions and the
// partition keys the collection declares, and hands back the shorter list. No
// fetch, no footer, no guess. A file it cannot classify — one whose path holds
// no segment for the key — is kept, because a wrong skip is a missing row and
// a kept file only costs time.
//
// Import-light, like partitionList.js: utils/queryBuilder.js has no
// dependencies of its own, so the viewer and the loaders can prune before
// either pulls in hyparquet.

import {
  CONDITION_ATTRIBUTE,
  OPERATORS,
  completeConditions,
  conditionType,
  conditionValueKind,
  isEnabledCondition,
} from './queryBuilder.js';
import { partitionKeyNames } from './partitionList.js';

export { partitionKeyNames };

// The operator a reader has not yet been given, but that the condition model
// leaves room for: one column against several values. Pruning reads it, so a
// list filter prunes the moment the builder offers it.
const OPERATOR_IN = 'in';

// Whether a condition carries its list in a `values` array rather than in
// `value`. `isCompleteCondition` reads `value` alone, so such a condition is
// not "complete" under the model and `completeConditions` leaves it out; it is
// read here so the two spellings of a list filter prune the same way.
function hasValueList(condition) {
  return condition?.op === OPERATOR_IN && Array.isArray(condition.values) && condition.values.length > 0;
}

// The conditions pruning reads: the ones every other reader of the model reads,
// plus a list filter written as a `values` array.
function prunableConditions(conditions) {
  const complete = completeConditions(conditions);
  const extra = (conditions ?? []).filter(
    condition => isEnabledCondition(condition) && hasValueList(condition) && !complete.includes(condition)
  );
  return [...complete, ...extra];
}

// A percent-decoded path segment. A key or a value with a character a URL must
// encode — a space, a slash, a plus — reaches the list encoded, and the
// condition carries the plain text the reader typed. Decoding is what makes the
// two comparable. A segment that is not valid percent-encoding is compared as
// it stands rather than thrown over.
function decodeSegment(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

// The path of a file entry, without a query string or a fragment.
function filePath(entry) {
  const url = typeof entry === 'string' ? entry : entry?.url ?? '';
  return String(url).split(/[?#]/)[0];
}

/**
 * The value a file's path states for one partition key, or null when the path
 * states none.
 *
 * Null is "this file is not classified by that key", which is not the same as
 * a file whose value is the empty string (`key=/part-0.parquet`): the first is
 * kept whatever the filter says, the second is compared like any other value.
 */
export function partitionValueOf(entry, key) {
  for (const raw of filePath(entry).split('/')) {
    // The segment is decoded first. A glob resolves to an encoded URL, where
    // `country_iso3=AGO` reaches this function as `country_iso3%3DAGO`, and a
    // split on a literal `=` finds nothing in it.
    //
    // Every `=` of the decoded segment is tried, because the key itself may
    // hold one. The first split whose left side is the key wins, so a key of
    // `city` and a key of `city=state` each read their own value out of the
    // same text.
    const segment = decodeSegment(raw);
    for (let at = segment.indexOf('='); at > 0; at = segment.indexOf('=', at + 1)) {
      if (segment.slice(0, at) === key) {return segment.slice(at + 1);}
    }
  }
  return null;
}

/**
 * The values one condition allows for its column, or null when the condition
 * cannot prune.
 *
 * Only equality and IN prune. `!=` keeps every partition but one and the rows
 * it keeps are in all of them; `<`, `>` and the text operators order or match
 * values the path cannot be compared on without knowing the column's type and
 * collation. Each of those returns null, and the caller then prunes nothing on
 * that condition — slower, and right.
 */
function allowedValues(condition) {
  if (condition?.op === OPERATORS.eq) {
    return [String(condition.value ?? '').trim()];
  }
  if (condition?.op === OPERATOR_IN) {
    const list = hasValueList(condition)
      ? condition.values
      : String(condition.value ?? '').split(',');
    const values = list.map(value => String(value ?? '').trim()).filter(value => value !== '');
    return values.length > 0 ? values : null;
  }
  return null;
}

/**
 * The partitions a query can still match, and how many it ruled out.
 *
 * @param files The partitions, as URL strings or as `{ url, … }` objects. The
 *   entries come back as they went in, in their original order, so a caller can
 *   pass the objects it already holds.
 * @param conditions The query, as utils/queryBuilder.js builds it. Disabled and
 *   unfinished conditions are left out, exactly as every other reader of the
 *   model leaves them out.
 * @param partitionKeys The key names, as `partition:keys` declares them: a list
 *   of names, or the list of `{ name, type, … }` objects portolan-cli writes.
 *   See `readPartitionMetadata` in utils/partitionList.js.
 * @returns `{ files, pruned }`. `pruned` is how many entries were removed, so
 *   the caller can say how much of the collection the answer covers.
 *
 * Several keys AND together: a query for `country=DE` and `year=2021` keeps the
 * files that state both. A value is compared as the text the path states, after
 * percent-decoding, case-sensitively — a hive value is a path segment, and a
 * writer that spells it `ZWE` means something else by `zwe`.
 *
 * The list comes back untouched when no condition names a partition key, when
 * the collection declares none, and when the only conditions on a key are ones
 * no path can settle.
 */
export function prunePartitions(files, conditions, partitionKeys) {
  const list = Array.isArray(files) ? files : [];
  const keys = partitionKeyNames(partitionKeys);
  if (list.length === 0 || keys.length === 0) {
    return { files: list, pruned: 0 };
  }

  const filters = [];
  for (const condition of prunableConditions(conditions)) {
    if (conditionType(condition) !== CONDITION_ATTRIBUTE) {continue;}
    // A box typed against a geometry column is an attribute condition in the
    // model. It is not a partition key filter, and its `eq` is not equality.
    if (conditionValueKind(condition) === 'geometry') {continue;}
    if (!keys.includes(condition.column)) {continue;}
    const values = allowedValues(condition);
    if (!values) {continue;}
    filters.push({ key: condition.column, values });
  }
  if (filters.length === 0) {
    return { files: list, pruned: 0 };
  }

  const kept = list.filter(entry => filters.every(({ key, values }) => {
    const value = partitionValueOf(entry, key);
    return value === null || values.includes(value);
  }));
  return { files: kept, pruned: list.length - kept.length };
}
