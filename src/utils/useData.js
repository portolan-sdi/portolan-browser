// The snippets of the "Use this data" box: the address of the data, a DuckDB
// query and a few lines of Python. Only the formats a snippet can read get one.

import { isParquetAsset } from './parquetShared.js';
import { safeHref } from './safeHref.js';
import { isCogAsset } from './mapAssets.js';
import { isZarrAsset } from './zarrSource.js';

function quoteSql(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function quotePython(value) {
  return JSON.stringify(String(value));
}

function isGeoParquet(asset, stac) {
  const type = typeof asset?.type === 'string' ? asset.type.toLowerCase() : '';
  if (type.includes('geoparquet') || type.includes('geo+parquet')) {
    return true;
  }
  const read = key => asset?.[key] ?? asset?.getMetadata?.(key) ?? stac?.[key] ?? stac?.getMetadata?.(key);
  return Boolean(read('geoparquet:geometry_type') || read('geoparquet:feature_count'));
}

/**
 * @param {object} asset The data asset, a stac-js Asset or a plain object.
 * @param {object} [stac] The entity that holds the asset.
 * @returns {Array.<{id: string, language: string, code: string}>} The URL
 *   snippet first, then the ones that apply.
 */
export function useDataSnippets(asset, stac = null) {
  const href = asset?.getAbsoluteUrl?.() || asset?.href;
  if (typeof href !== 'string' || href.length === 0) {
    return [];
  }
  const snippets = [];
  // The URL snippet is copied into a terminal or shell as-is, so it is held to
  // a plain http(s) URL with no whitespace or control characters: a href with
  // an embedded newline would paste a second command.
  // eslint-disable-next-line no-control-regex
  if (safeHref(href) && !/[\s\u0000-\u001f\u007f]/.test(href)) {
    snippets.push({ id: 'url', language: 'text', code: href });
  }
  if (isParquetAsset(asset)) {
    const geo = isGeoParquet(asset, stac);
    const sql = [
      ...(geo ? ['INSTALL spatial;', 'LOAD spatial;'] : []),
      `SELECT * FROM read_parquet(${quoteSql(href)}) LIMIT 10;`
    ].join('\n');
    snippets.push({ id: 'duckdb', language: 'sql', code: sql });
    snippets.push({
      id: 'python',
      language: 'python',
      code: geo
        ? `import geopandas as gpd\n\ngdf = gpd.read_parquet(${quotePython(href)})`
        : `import pandas as pd\n\ndf = pd.read_parquet(${quotePython(href)})`
    });
  }
  else if (isCogAsset(asset)) {
    snippets.push({
      id: 'python',
      language: 'python',
      code: `import rasterio\n\nwith rasterio.open(${quotePython(href)}) as src:\n    print(src.profile)`
    });
  }
  else if (isZarrAsset(asset)) {
    snippets.push({
      id: 'python',
      language: 'python',
      code: `import xarray as xr\n\nds = xr.open_zarr(${quotePython(href)})`
    });
  }
  return snippets;
}
