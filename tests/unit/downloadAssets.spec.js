// parquetDataAssets/narrowToAsset against a catalog that publishes many
// data-role parquet assets in one collection, the way FEMA's USA Structures
// collection does: 56 assets, one per US state, under a `state={XX}`
// pattern (see the catalog-grader smoke matrix). The caller only ever uses
// the simple one-asset path (the first candidate), so this is not testing
// a picker UI -- it is proving that a long asset list is handled correctly
// and without quadratic blow-up, since both functions are plain scans over
// the asset map.

import { describe, it, expect } from 'vitest'
import { parquetDataAssets, narrowToAsset, primaryAssetKey } from '../../src/utils/download/assets.js'

const STATES = [
  'AK', 'AL', 'AR', 'AZ', 'CA', 'CO', 'CT', 'DC', 'DE', 'FL',
  'GA', 'HI', 'IA', 'ID', 'IL', 'IN', 'KS', 'KY', 'LA', 'MA',
  'MD', 'ME', 'MI', 'MN', 'MO', 'MS', 'MT', 'NC', 'ND', 'NE',
  'NH', 'NJ', 'NM', 'NV', 'NY', 'OH', 'OK', 'OR', 'PA', 'RI',
  'SC', 'SD', 'TN', 'TX', 'UT', 'VA', 'VT', 'WA', 'WI', 'WV',
  'WY', 'PR', 'VI', 'GU', 'AS', 'MP'
]

function femaStructures() {
  const assets = {};
  for (const state of STATES) {
    assets[`structures_${state}`] = {
      href: `./state=${state}/structures.parquet`,
      type: 'application/vnd.apache.parquet',
      roles: ['data'],
      title: `USA Structures - ${state}`,
      'file:size': 48_242_380
    };
  }
  assets.thumbnail = { href: './thumb.png', type: 'image/png', roles: ['thumbnail'] };
  return {
    id: 'structures',
    assets
  };
}

describe('parquetDataAssets with 56 data-role parquet candidates', () => {
  it('lists every one of the 56 states, in document order, plus none of the non-candidates', () => {
    const json = femaStructures();
    const candidates = parquetDataAssets(json);
    expect(candidates).toHaveLength(STATES.length);
    expect(candidates.map(candidate => candidate.key)).toEqual(STATES.map(state => `structures_${state}`));
    expect(candidates.every(candidate => candidate.bytes === 48_242_380)).toBe(true);
  });

  it('does not hang or blow up picking the primary asset out of 56', () => {
    const json = femaStructures();
    const start = Date.now();
    const key = primaryAssetKey(json);
    expect(key).toBe('structures_AK');
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it('narrows to one chosen asset out of 56 and drops the other 55 candidates, keeping non-candidates', () => {
    const json = femaStructures();
    const narrowed = narrowToAsset(json, 'structures_TX');
    const keys = Object.keys(narrowed.assets);
    expect(keys).toContain('structures_TX');
    expect(keys).toContain('thumbnail');
    expect(keys).toHaveLength(2);
    // The chosen asset already had role `data`, so it is untouched.
    expect(narrowed.assets.structures_TX.roles).toEqual(['data']);
  });

  it('narrowing to a non-primary asset drops the (absent) entity-level table fields rather than keeping stale ones', () => {
    const json = femaStructures();
    // FEMA's collection has no entity-level table:* fields at all -- each
    // state asset carries none of its own either, in this fixture -- so
    // narrowing to a non-primary asset should leave the document with no
    // table:* fields, not crash looking for them.
    const narrowed = narrowToAsset(json, 'structures_WY');
    expect(Object.keys(narrowed).some(key => key.startsWith('table:'))).toBe(false);
  });
});
