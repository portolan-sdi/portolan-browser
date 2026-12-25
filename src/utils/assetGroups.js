// Sorts the assets of a collection or an item into the groups of the Files
// tab: Data, Map tiles, Documentation, Styles, Earlier versions and Other.
// Each asset is in one group only. The first rule that matches wins.

import { isParquetAsset } from './parquetShared.js';
import { isCogAsset, isPmtilesAsset, isXyzRasterAsset, isXyzVectorAsset } from './mapAssets.js';
import { isStyleAsset } from './portolanStyles.js';
import { isZarrAsset } from './zarrSource.js';
import { fileName } from './resourceLinks.js';

export const GROUP_ORDER = ['data', 'tiles', 'docs', 'styles', 'archive', 'other'];

const DOC_TYPES = ['text/markdown', 'text/html', 'text/plain', 'application/pdf'];
const DOC_ROLES = ['metadata', 'documentation', 'readme', 'agents', 'license'];
const DATA_TYPES = [
  'application/geo+json', 'application/json', 'application/x-ndjson', 'text/csv',
  'application/geopackage+sqlite3', 'application/vnd.flatgeobuf', 'application/x-netcdf',
  'application/x-hdf5', 'application/vnd.laszip', 'application/vnd.apache.iceberg'
];

function roles(asset) {
  return Array.isArray(asset?.roles) ? asset.roles : [];
}

function mediaType(asset) {
  return typeof asset?.type === 'string' ? asset.type.toLowerCase() : '';
}

function basename(asset) {
  return fileName(asset?.getAbsoluteUrl?.() || asset?.href).toLowerCase();
}

/**
 * Returns the group key of an asset.
 *
 * @param {object} asset A stac-js Asset or a plain asset object.
 * @returns {string} One of GROUP_ORDER.
 */
export function groupOf(asset) {
  const r = roles(asset);
  if (r.includes('archive')) {
    return 'archive';
  }
  if (isStyleAsset(asset)) {
    return 'styles';
  }
  if (isPmtilesAsset(asset) || isXyzVectorAsset(asset) || isXyzRasterAsset(asset) || r.includes('tiles')) {
    return 'tiles';
  }
  const type = mediaType(asset);
  const name = basename(asset);
  // An author who wrote the `data` role has answered the question. Take that
  // answer before the documentation rules, which otherwise file a declared
  // data asset served as text or PDF under Documentation, and so keep it out
  // of "Use this data".
  if (r.includes('data')) {
    return 'data';
  }
  if (r.some(role => DOC_ROLES.includes(role)) || DOC_TYPES.some(t => type.startsWith(t))
    || /^(readme|agents)(\.[a-z]+)?$/.test(name)) {
    return 'docs';
  }
  if (isParquetAsset(asset) || isCogAsset(asset) || isZarrAsset(asset)
    || DATA_TYPES.some(t => type.startsWith(t))) {
    return 'data';
  }
  return 'other';
}

// The time an earlier version stands for: the asset's own datetime, or when
// it was made. Reads metadata only; it does not parse a time out of the
// version string or the file name.
export function versionTime(asset) {
  for (const key of ['datetime', 'end_datetime', 'created', 'updated']) {
    const value = asset?.[key] ?? asset?.getMetadata?.(key);
    if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) {
      return Date.parse(value);
    }
  }
  return null;
}

/**
 * Groups assets for the Files tab, in GROUP_ORDER, leaving out empty groups.
 * Earlier versions are listed newest first. The other groups keep the order
 * of the document.
 *
 * @param {Array.<object>} assets
 * @returns {Array.<{key: string, assets: Array.<object>}>}
 */
export function groupAssets(assets) {
  const groups = Object.fromEntries(GROUP_ORDER.map(key => [key, []]));
  for (const asset of assets || []) {
    groups[groupOf(asset)].push(asset);
  }
  groups.archive.sort((a, b) => {
    const x = versionTime(a), y = versionTime(b);
    if (x === null && y === null) {
      return 0;
    }
    if (x === null) {
      return 1;
    }
    if (y === null) {
      return -1;
    }
    return y - x;
  });
  return GROUP_ORDER
    .map(key => ({ key, assets: groups[key] }))
    .filter(group => group.assets.length > 0);
}

/**
 * The asset that "Use this data" points at: the first data asset that is
 * GeoParquet or Parquet, then a COG, then Zarr, then any data asset.
 *
 * @param {Array.<object>} assets
 * @returns {object|null}
 */
export function primaryDataAsset(assets) {
  const data = (assets || []).filter(asset => groupOf(asset) === 'data');
  return data.find(isParquetAsset) || data.find(isCogAsset) || data.find(isZarrAsset) || data[0] || null;
}
