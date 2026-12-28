// Iceberg constants and predicates shared between the map layer and the Iceberg
// loader. This module must stay free of icebird imports so that StacMapLayer
// and mapAssets can import it statically without pulling icebird into the map
// bundle. icebird lives behind utils/iceberg.js, which StacMapLayer loads
// lazily.
//
// The metadata fields follow the Portolan STAC Iceberg extension, which uses
// the `iceberg:` prefix:
// https://github.com/portolan-sdi/stac-iceberg-extension

import { hasGlobPattern, MAX_QUERY_ROWS, QUERY_TARGET_ROWS } from './parquetShared.js';
import { fetchableAssetHref } from './fetchableHref.js';

export const ICEBERG_MEDIA_TYPE = 'application/vnd.apache.iceberg+json';

// Rows one run of the Iceberg preview asks for: the working-set target, the
// same one the GeoParquet preview starts from. An Iceberg table can hold far
// more rows than the browser can draw, so the loader stops here and reports a
// truncated result. It does not refuse the table.
export const MAX_ICEBERG_PREVIEW_ROWS = QUERY_TARGET_ROWS;

// The most rows the map will draw for one Iceberg working set.
//
// The whole set, and nothing less. A copy the reader asks for reaches
// MAX_QUERY_ROWS, and a map held below that would draw a fraction of the rows
// the table lists while claiming to draw the set. The rows the map draws are
// the rows the table shows, because both come from one read with the same
// filter, order and offset. What bounds the set is the geometry the map must hold, which the
// preview applies (see MAX_GEOMETRY_BYTES), not a feature count of the map's.
export const MAX_ICEBERG_MAP_ROWS = MAX_QUERY_ROWS;

/**
 * Where a read of an Iceberg table would carry on, so a later read can take up
 * exactly where this one left off: `{ rowOffset, snapshotId }`.
 *
 * One number is enough where the GeoParquet reader needs three. That reader
 * drives the scan itself, partition by partition and row group by row group, so
 * a place in it is a place in that structure. An Iceberg read is one SQL
 * statement the engine answers, and the engine takes an OFFSET: the rows of a
 * statement arrive in one deterministic order, so the count of rows already held
 * names the next one.
 *
 * `snapshotId` is the snapshot the rows were read at, and the resumed read is
 * pinned to it. Without it a table that was committed to between the two reads
 * would answer the second one from a different set of rows, and an OFFSET into
 * those rows would skip some and repeat others — the one thing a cursor exists
 * to prevent.
 *
 * A cursor belongs to the definition that produced it, exactly as the
 * GeoParquet one does. Hand it back with a different definition and it names a
 * point in a statement nobody ran.
 */
export function icebergReadCursor(rowOffset = 0, snapshotId = null) {
  return {
    rowOffset: Math.max(0, Math.trunc(Number(rowOffset) || 0)),
    snapshotId: snapshotId == null ? null : String(snapshotId),
  };
}

// Read an `iceberg:` field from the asset first, then from its parent
// Collection or Item. The extension allows the field at both levels.
export function icebergField(asset, name) {
  return asset?.[name] ?? asset?.getMetadata?.(name);
}

function hrefOf(asset) {
  return asset.getAbsoluteUrl?.() || asset.href || '';
}

// Substring media-type match, so a parameterized type is detected. The
// `.metadata.json` fallback covers an untyped asset, because every Iceberg
// writer names the table metadata file that way.
export function isIcebergAsset(asset) {
  if (!asset) {return false;}
  const type = asset.type || '';
  if (type.includes(ICEBERG_MEDIA_TYPE)) {return true;}
  const path = hrefOf(asset).split('#')[0].split('?')[0];
  return /\.metadata\.json(\.gz)?$/i.test(path);
}

// The URL of the table's metadata.json that a browser can fetch. The asset
// href is the first choice, because the extension defines it as the
// metadata.json URL. An https alternate covers a non-browser href such as
// `s3://`. The `iceberg:metadata_location` field is the last choice. It is
// used only when it is already an absolute http(s) URL, because a relative
// value would need the Collection URL that an asset does not carry.
export function icebergMetadataUrl(asset) {
  const fromAsset = fetchableAssetHref(asset);
  if (fromAsset) {return fromAsset;}
  const location = icebergField(asset, 'iceberg:metadata_location');
  return typeof location === 'string' && /^https?:\/\//i.test(location) ? location : null;
}

// icebird addresses a table by its base URL plus a metadata file name, and it
// joins them as `<table>/metadata/<file>`. Split a metadata.json URL back into
// those two parts. Returns null for a URL that does not follow that layout.
export function splitMetadataUrl(url) {
  if (typeof url !== 'string' || url.includes('?') || url.includes('#')) {return null;}
  const match = url.match(/^(.+)\/metadata\/([^/]+\.metadata\.json(?:\.gz)?)$/i);
  if (!match) {return null;}
  const [, tableUrl, metadataFileName] = match;
  return { tableUrl, metadataFileName };
}

// An Iceberg asset the browser can read: one with a concrete metadata.json URL
// that a browser can fetch. The catalog type does not matter. The browser reads
// the table from its files and never talks to a catalog, so a table in a REST,
// Glue or Hive catalog is as readable as a static one. The extension adds the
// asset to a managed table only when its metadata file is fetchable, and a
// metadata file that needs credentials fails at read time with a message.
//
// The URL must also follow the layout the loader addresses: a query-free
// `/metadata/<file>.metadata.json` path (see splitMetadataUrl). The preview and
// the map do not offer an asset that every read would fail on.
export function isLoadableIcebergAsset(asset) {
  if (!isIcebergAsset(asset)) {return false;}
  if (hasGlobPattern(hrefOf(asset))) {return false;}
  return splitMetadataUrl(icebergMetadataUrl(asset)) !== null;
}
