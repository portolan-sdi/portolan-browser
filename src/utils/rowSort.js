import { collect, executeSql } from 'squirreling';
import { orderByToSql } from './queryBuilder.js';

// The column that carries a row's position in the file through the query.
export const ROW_INDEX = '__portolan_row';

// Whether a sort can run over a read: it names a column that read holds.
// A sort on any other column — the geometry column, which the table preview
// never reads, or a column the reader has since dropped — is no order at all.
export function sortApplies(sort, columns) {
  return Boolean(sort?.column) && columns.includes(sort.column);
}

/**
 * The rows of a finished read, in the order `sort` asks for.
 *
 * One ORDER BY pass over the whole collected set, run after the read and never
 * inside a row group. A row group is a slice of the file, so an order
 * established within one would interleave the slices: the result would be each
 * group sorted in turn, which is not the file sorted. The order therefore
 * covers the rows that were loaded, and when the read stopped early — at
 * `limit`, at the byte budget, or wherever the reader has scrolled to — those
 * are not every row of the file, so the result is the loaded rows in order and
 * not the first rows of the ordered file.
 *
 * `rows` are objects. `indexes`, when given, are the rows' positions in the
 * file, and they come back reordered alongside the rows, because the map and
 * "zoom to feature" look a row up in the file by that position. They ride
 * through the query under ROW_INDEX, the same carrier `matchIndexesInGroup`
 * uses, and are stripped from the rows that come back.
 *
 * The engine's ORDER BY is stable, puts nulls first and compares dates as
 * dates, so none of that is repeated here.
 */
export async function sortCollectedRows({ rows, indexes, columns, sort, signal }) {
  if (!sortApplies(sort, columns)) {return { rows, indexes };}
  // A result of no rows carries no columns for the engine to read, so an ORDER
  // BY over it answers "Unknown columns" and the viewer paints a failed read.
  // No rows in order are still no rows, whatever the sort names.
  if (!rows?.length) {return { rows, indexes };}
  const order = orderByToSql(sort);
  const tagged = indexes
    ? rows.map((row, i) => ({ ...row, [ROW_INDEX]: indexes[i] }))
    : rows;
  const sorted = await collect(executeSql({
    tables: { t: tagged }, query: `SELECT * FROM t ORDER BY ${order}`, signal,
  }));
  if (!indexes) {return { rows: sorted, indexes };}
  return {
    rows: sorted.map((row) => {
      const copy = { ...row };
      delete copy[ROW_INDEX];
      return copy;
    }),
    indexes: sorted.map(row => row[ROW_INDEX]),
  };
}

/**
 * The value arrays of a batch, in the order `sort` asks for.
 *
 * `sortCollectedRows` works on row objects, because an ORDER BY needs column
 * names; the table preview holds a value array per row, in `columns` order.
 * This converts both ways around that one pass and carries `indexes` with the
 * rows. A `sort` the read cannot honour leaves both untouched.
 *
 * This is what a table that loads more rows as the reader scrolls re-runs when
 * a batch lands: the order has to cover the batches together, not each batch in
 * turn, and the only way to that is one pass over the whole loaded set.
 */
export async function sortRowValues({ rows, indexes = null, columns, sort, signal }) {
  if (!sortApplies(sort, columns)) {return { rows, indexes };}
  const objects = rows.map(values => Object.fromEntries(
    columns.map((name, i) => [name, values[i]]),
  ));
  const ordered = await sortCollectedRows({
    rows: objects, indexes: indexes ?? undefined, columns, sort, signal,
  });
  return {
    rows: ordered.rows.map(row => columns.map(name => row[name])),
    indexes: ordered.indexes ?? indexes,
  };
}
