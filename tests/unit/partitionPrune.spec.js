import { describe, expect, it } from 'vitest'
import { partitionKeyNames, partitionValueOf, prunePartitions } from '../../src/utils/partitionPrune.js'

// The 58 countries of vida/dre-atlas, one hive partition each. ZWE is last, so
// a scan that walks the list in order reaches it only after 57 other footers.
const COUNTRIES = [
  'AGO', 'BDI', 'BEN', 'BFA', 'BWA', 'CAF', 'CIV', 'CMR', 'COD', 'COG',
  'COM', 'CPV', 'DJI', 'DZA', 'EGY', 'ERI', 'ESH', 'ETH', 'GAB', 'GHA',
  'GIN', 'GMB', 'GNB', 'GNQ', 'KEN', 'LBR', 'LBY', 'LSO', 'MAR', 'MDG',
  'MLI', 'MOZ', 'MRT', 'MUS', 'MWI', 'NAM', 'NER', 'NGA', 'RWA', 'SDN',
  'SEN', 'SLE', 'SOM', 'SSD', 'STP', 'SWZ', 'SYC', 'TCD', 'TGO', 'TUN',
  'TZA', 'UGA', 'ZAF', 'ZMB', 'ZWE', 'SHN', 'REU', 'MYT',
]
const DRE_FILES = COUNTRIES.map(
  iso => `https://data.source.coop/vida/dre-atlas/1.0/settlements/country_iso3=${iso}/part-0.parquet`
)

const KEYS = [{ name: 'country_iso3', type: 'string', description: 'ISO 3166-1 alpha-3 code.' }]

const condition = extra => ({
  id: 1, kind: 'attribute', enabled: true, column: 'country_iso3', valueKind: 'text', ...extra,
})

describe('partitionKeyNames', () => {
  it('reads the list of objects a published collection declares', () => {
    expect(partitionKeyNames(KEYS)).toEqual(['country_iso3'])
    expect(partitionKeyNames([{ name: 'state' }, { name: 'year' }])).toEqual(['state', 'year'])
  })

  it('reads a list of bare names and a single name', () => {
    expect(partitionKeyNames(['state', ' year '])).toEqual(['state', 'year'])
    expect(partitionKeyNames('state')).toEqual(['state'])
  })

  it('gives an empty list for anything it cannot read', () => {
    expect(partitionKeyNames(null)).toEqual([])
    expect(partitionKeyNames([{ type: 'string' }, 42, ''])).toEqual([])
  })
})

describe('partitionValueOf', () => {

  // A glob resolves to an encoded URL, so the separator arrives as `%3D`.
  it('reads a key whose separator the URL encoded', () => {
    const url = 'https://example.com/d/country_iso3%3DAGO/AGO.parquet'
    expect(partitionValueOf(url, 'country_iso3')).toBe('AGO')
  })

  it('reads a key whose whole segment the URL encoded', () => {
    const url = 'https://example.com/d/state%3DNew%20York/part-0.parquet'
    expect(partitionValueOf(url, 'state')).toBe('New York')
  })
  it('reads the value a hive segment states', () => {
    expect(partitionValueOf(DRE_FILES.at(-4), 'country_iso3')).toBe('ZWE')
    expect(partitionValueOf({ url: DRE_FILES[0] }, 'country_iso3')).toBe('AGO')
  })

  it('percent-decodes the segment', () => {
    expect(partitionValueOf('https://host/city=New%20York/part-0.parquet', 'city')).toBe('New York')
    expect(partitionValueOf('https://host/city%3Dstate=NY/p.parquet', 'city=state')).toBe('NY')
  })

  it('ignores a query string', () => {
    expect(partitionValueOf('https://host/state=AL/p.parquet?x=1', 'state')).toBe('AL')
  })

  it('is null when the path states nothing for the key', () => {
    expect(partitionValueOf('https://host/data/part-0.parquet', 'country_iso3')).toBeNull()
    expect(partitionValueOf(DRE_FILES[0], 'state')).toBeNull()
  })
})

describe('prunePartitions', () => {
  it('keeps the one partition an equality condition can match', () => {
    const result = prunePartitions(DRE_FILES, [condition({ op: 'eq', value: 'ZWE' })], KEYS)

    expect(result.files).toEqual([DRE_FILES[COUNTRIES.indexOf('ZWE')]])
    expect(result.pruned).toBe(57)
  })

  it('hands back the entries it was given, objects included', () => {
    const entries = DRE_FILES.map(url => ({ url, label: url.slice(-20) }))
    const result = prunePartitions(entries, [condition({ op: 'eq', value: 'KEN' })], KEYS)

    expect(result.files).toHaveLength(1)
    expect(result.files[0]).toBe(entries[COUNTRIES.indexOf('KEN')])
  })

  it('keeps the three partitions an IN condition names', () => {
    const result = prunePartitions(
      DRE_FILES, [condition({ op: 'in', values: ['ZWE', 'KEN', 'NGA'] })], KEYS
    )

    expect(result.files.map(url => url.match(/country_iso3=(\w+)/)[1]).sort())
      .toEqual(['KEN', 'NGA', 'ZWE'])
    expect(result.pruned).toBe(55)
  })

  it('reads an IN condition written as one comma-separated value', () => {
    const result = prunePartitions(
      DRE_FILES, [condition({ op: 'in', value: 'ZWE, KEN ,NGA' })], KEYS
    )

    expect(result.files).toHaveLength(3)
  })

  it('prunes nothing for an operator a path cannot settle', () => {
    for (const op of ['ne', 'lt', 'gt', 'gte', 'lte', 'contains', 'starts', 'isNull', 'notNull']) {
      const result = prunePartitions(DRE_FILES, [condition({ op, value: 'ZWE' })], KEYS)
      expect({ op, kept: result.files.length, pruned: result.pruned })
        .toEqual({ op, kept: 58, pruned: 0 })
    }
  })

  it('leaves a flat, non-hive list untouched', () => {
    const flat = ['https://host/a.parquet', 'https://host/b.parquet']
    const result = prunePartitions(flat, [condition({ op: 'eq', value: 'ZWE' })], KEYS)

    expect(result).toEqual({ files: flat, pruned: 0 })
  })

  it('matches a percent-encoded segment against the plain text a reader typed', () => {
    const files = [
      'https://host/city=New%20York/p.parquet',
      'https://host/city=Los%20Angeles/p.parquet',
    ]
    const city = { id: 2, kind: 'attribute', enabled: true, column: 'city', valueKind: 'text' }
    const result = prunePartitions(files, [{ ...city, op: 'eq', value: 'New York' }], ['city'])

    expect(result).toEqual({ files: [files[0]], pruned: 1 })
  })

  it('matches case-sensitively, as a path segment is written', () => {
    const result = prunePartitions(DRE_FILES, [condition({ op: 'eq', value: 'zwe' })], KEYS)

    expect(result.files).toEqual([])
    expect(result.pruned).toBe(58)
  })

  it('ANDs several keys', () => {
    const files = [
      'https://host/state=AL/year=2021/p.parquet',
      'https://host/state=AL/year=2022/p.parquet',
      'https://host/state=TX/year=2021/p.parquet',
    ]
    const result = prunePartitions(files, [
      { id: 1, kind: 'attribute', enabled: true, column: 'state', valueKind: 'text', op: 'eq', value: 'AL' },
      { id: 2, kind: 'attribute', enabled: true, column: 'year', valueKind: 'text', op: 'eq', value: '2021' },
    ], [{ name: 'state' }, { name: 'year' }])

    expect(result).toEqual({ files: [files[0]], pruned: 2 })
  })

  it('keeps a file whose path states nothing for the key', () => {
    const files = [...DRE_FILES, 'https://data.source.coop/vida/dre-atlas/1.0/settlements/extra.parquet']
    const result = prunePartitions(files, [condition({ op: 'eq', value: 'ZWE' })], KEYS)

    expect(result.files).toHaveLength(2)
    expect(result.files).toContain(files.at(-1))
  })

  it('prunes nothing when no condition names a partition key', () => {
    const other = {
      id: 3, kind: 'attribute', enabled: true, column: 'population', valueKind: 'number',
      op: 'eq', value: '100',
    }
    expect(prunePartitions(DRE_FILES, [other], KEYS)).toEqual({ files: DRE_FILES, pruned: 0 })
  })

  it('prunes nothing when the collection declares no keys', () => {
    const conditions = [condition({ op: 'eq', value: 'ZWE' })]
    expect(prunePartitions(DRE_FILES, conditions, null)).toEqual({ files: DRE_FILES, pruned: 0 })
  })

  it('ignores a condition the reader switched off or has not finished', () => {
    const off = condition({ op: 'eq', value: 'ZWE', enabled: false })
    const blank = condition({ op: 'eq', value: '' })

    expect(prunePartitions(DRE_FILES, [off], KEYS).pruned).toBe(0)
    expect(prunePartitions(DRE_FILES, [blank], KEYS).pruned).toBe(0)
  })

  it('ignores an extent or area condition on a key-named column', () => {
    const area = {
      id: 4, kind: 'area', enabled: true, column: 'country_iso3',
      ring: [[0, 0], [1, 0], [1, 1], [0, 0]],
    }
    expect(prunePartitions(DRE_FILES, [area], KEYS).pruned).toBe(0)
  })

  it('takes an empty or missing file list', () => {
    const conditions = [condition({ op: 'eq', value: 'ZWE' })]
    expect(prunePartitions([], conditions, KEYS)).toEqual({ files: [], pruned: 0 })
    expect(prunePartitions(null, conditions, KEYS)).toEqual({ files: [], pruned: 0 })
  })
})
