// Does this STAC entity plausibly hold downloadable vector data?
//
// This is the cheap gate the Files panel and the data table's toolbar run
// before offering a "Download" affordance at all. It is deliberately *not*
// the authoritative answer: that is `@cngeo/extract-core`'s §2.4
// derivation, which `utils/download/descriptor.js` runs inside the
// download feature's own lazy chunk. The split exists because this module
// is imported from code paths that render eagerly -- so anything it pulls
// in lands in the main bundle -- and `@cngeo/extract-core` plus
// `@cngeo/spec` is not something every catalog page should pay for to
// decide not to show a button.
//
// So: this module must stay dependency-light (it imports only the app's own
// parquet predicates), must never throw, and must only ever be *more*
// permissive than the real derivation. When it says yes and the derivation
// then refuses, the caller renders that refusal and nothing is lost. When
// it says no, the affordance is simply absent -- which is how the design
// wants "unsupported" to read: an absence, not an error dialog.

import { isParquetAsset } from '../parquetShared.js';

// A hive-partitioned Portolan collection may carry no parquet *asset* at
// all: FIRMS publishes `partition:glob` plus one `item` link per year, and
// its only `data`-role asset is PMTiles. Those collections are exactly the
// ones the download feature is for, so the partition keys count as evidence.
function isPartitioned(data) {
  return Boolean(data['partition:scheme'] || data['partition:glob']);
}

function hasVectorParquetAsset(data) {
  const assets = typeof data.getAssets === 'function' ? data.getAssets() : Object.values(data.assets || {});
  return assets.some(asset => {
    const roles = Array.isArray(asset.roles) ? asset.roles : [];
    // §2.4 derives the source from a `data`-role asset. An asset with no
    // roles at all is still worth a look -- plenty of catalogs omit them --
    // but a thumbnail or an overview is not the dataset.
    if (roles.length > 0 && !roles.includes('data')) {
      return false;
    }
    return isParquetAsset(asset);
  });
}

/**
 * True when the download feature should offer itself for this entity.
 * @param {object} data the STAC entity from the Vuex store (a stac-js object)
 * @returns {boolean}
 */
export function mayHaveDownloadableVector(data) {
  if (!data || typeof data !== 'object') {
    return false;
  }
  // Collections and items only. A catalog is a container; the landing page
  // has no dataset to download.
  if (!data.isCollection && !data.isItem) {
    return false;
  }
  try {
    return isPartitioned(data) || hasVectorParquetAsset(data);
  } catch {
    return false;
  }
}

// Which geometry types read as "polygon" for the size gate below. Matched
// case-insensitively and by substring, so `Polygon`, `MultiPolygon`,
// `3D Polygon` and the GeoParquet-spec-cased variants all count, without a
// separate entry for each.
const POLYGON_PATTERN = /polygon/i;

function mentionsPolygon(geometryType) {
  if (Array.isArray(geometryType)) {
    return geometryType.some(mentionsPolygon);
  }
  return typeof geometryType === 'string' && POLYGON_PATTERN.test(geometryType);
}

/**
 * The small/large gate a format picker or a size caption reads to decide
 * whether an asset is cheap enough to offer every format for, or large
 * enough to warn about first.
 *
 * Verified against the live Portolan registry (see the catalog-grader smoke
 * matrix): most published 0.3.0 collections carry no
 * `geoparquet:geometry_type` at any level -- publishers declare
 * `table:primary_geometry`, `table:row_count` and `file:size`, and stop
 * there. `file:size` is therefore the primary signal here, and the
 * geometry type is an optional refinement on top of it, never a
 * precondition for one. An asset with no geometry type declared must still
 * be sized by `smallBytes`: trimet/stops (278,310 bytes, 5,947 rows, no
 * `geoparquet:geometry_type`) is exactly the common case this has to get
 * right, and refusing to size it at all would hide every format offer on
 * most real catalogs.
 *
 * `geoparquet:geometry_type` may be a string or an array of strings (the
 * GeoParquet spec allows both, and luxembourg-act's communes collection
 * publishes `["MultiPolygon", "Polygon"]`, 1,165,697 bytes). When it is
 * present and mentions Polygon or MultiPolygon, `smallPolygonBytes` is the
 * ceiling instead of `smallBytes`, because a polygon's *bytes per row* run
 * far higher than a point's or a line's at the same row count -- it is
 * decoded geometry bytes, not row count, that actually drives the cost of
 * reading and writing a format, which is why this gate is bytes-based
 * rather than row-based in the first place.
 *
 * The thresholds are passed in rather than read from this module's own
 * config, so this stays a pure, testable function; the dialog that chooses
 * `smallBytes`/`smallPolygonBytes` calibrates them.
 *
 * @param {object} asset a stac-js Asset, or a plain asset object
 * @param {{ smallBytes: number, smallPolygonBytes: number }} ceilings
 * @returns {'small'|'large'|'unknown'}
 */
export function downloadSizeClass(asset, { smallBytes, smallPolygonBytes }) {
  const bytes = asset?.['file:size'] ?? asset?.getMetadata?.('file:size');
  if (typeof bytes !== 'number' || !Number.isFinite(bytes)) {
    // No declared size at all. The caller decides what "unknown" means for
    // its own UI (today: treat it as large, and warn before reading
    // further) -- this function only ever reports that the asset did not
    // say, never a guess dressed up as large or small.
    return 'unknown';
  }
  const geometryType = asset?.['geoparquet:geometry_type'] ?? asset?.getMetadata?.('geoparquet:geometry_type');
  const ceiling = mentionsPolygon(geometryType) ? smallPolygonBytes : smallBytes;
  return bytes <= ceiling ? 'small' : 'large';
}
