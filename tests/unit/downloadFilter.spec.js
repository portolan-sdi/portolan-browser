import { describe, expect, it } from 'vitest'

import {
  FILTER_SPEC,
  UNEXPRESSED_EXTENT,
  UNEXPRESSED_OPERATOR,
  UNEXPRESSED_PRECISION,
  UNEXPRESSED_SECOND_AREA,
  UNEXPRESSED_SECOND_EXTENT,
  UNEXPRESSED_WILDCARD,
  areaFromConditions,
  filterFromConditions,
  whereFromConditions,
} from '../../src/utils/download/filter.js'
import {
  CONDITION_AREA,
  CONDITION_ATTRIBUTE,
  CONDITION_EXTENT,
  OPERATORS,
  newConditionId,
} from '../../src/utils/queryBuilder.js'

const attr = (column, valueKind, op, value = '', rest = {}) => ({
  id: newConditionId(), kind: CONDITION_ATTRIBUTE, enabled: true, column, valueKind, op, value, ...rest,
})
const extent = (column, bbox) => ({
  id: newConditionId(), kind: CONDITION_EXTENT, enabled: true, column, bbox,
})
const area = (column, shape) => ({
  id: newConditionId(), kind: CONDITION_AREA, enabled: true, column, ...shape,
})

const ring = (west, south, east, north) => [
  [west, south], [east, south], [east, north], [west, north], [west, south],
]

describe('whereFromConditions', () => {
  // Every operator the chip bar offers on a value column, with the predicate
  // the spec reads for it. Keyed `col`: `column` matches nothing.
  it.each([
    [OPERATORS.eq, 'text', 'oak', { col: 'kind', op: '=', value: 'oak' }],
    [OPERATORS.ne, 'text', 'oak', { col: 'kind', op: '!=', value: 'oak' }],
    [OPERATORS.contains, 'text', 'oak', { col: 'kind', op: 'ilike', value: '%oak%' }],
    [OPERATORS.starts, 'text', 'oak', { col: 'kind', op: 'ilike', value: 'oak%' }],
    [OPERATORS.isNull, 'text', '', { col: 'kind', op: 'is_null' }],
    [OPERATORS.notNull, 'text', '', { col: 'kind', op: 'is_not_null' }],
    [OPERATORS.gt, 'number', '5', { col: 'kind', op: '>', value: 5 }],
    [OPERATORS.gte, 'number', '5', { col: 'kind', op: '>=', value: 5 }],
    [OPERATORS.lt, 'number', '5', { col: 'kind', op: '<', value: 5 }],
    [OPERATORS.lte, 'number', '5', { col: 'kind', op: '<=', value: 5 }],
    [OPERATORS.eq, 'boolean', 'true', { col: 'kind', op: '=', value: true }],
    [OPERATORS.ne, 'boolean', 'false', { col: 'kind', op: '!=', value: false }],
  ])('maps %s on a %s column', (op, valueKind, value, expected) => {
    expect(whereFromConditions([attr('kind', valueKind, op, value)])).toEqual([expected])
  })

  it('maps a date to epoch milliseconds, reading a zoneless time as UTC', () => {
    expect(whereFromConditions([attr('seen', 'date', OPERATORS.gte, '2024-03-01')]))
      .toEqual([{ col: 'seen', op: '>=', value: Date.parse('2024-03-01') }])
    expect(whereFromConditions([attr('seen', 'date', OPERATORS.lt, '2024-03-01 10:30:00')]))
      .toEqual([{ col: 'seen', op: '<', value: Date.parse('2024-03-01T10:30:00Z') }])
  })

  it('trims a text value, as the SQL path trims the literal it quotes', () => {
    expect(whereFromConditions([attr('kind', 'text', OPERATORS.eq, ' oak ')]))
      .toEqual([{ col: 'kind', op: '=', value: 'oak' }])
  })

  it('leaves out a chip the reader switched off or has not finished', () => {
    expect(whereFromConditions([
      attr('kind', 'text', OPERATORS.eq, 'oak', { enabled: false }),
      attr('kind', 'text', OPERATORS.eq, ''),
      attr('kind', 'text', OPERATORS.eq, 'elm'),
    ])).toEqual([{ col: 'kind', op: '=', value: 'elm' }])
  })

  it('ANDs several chips, in the order the bar shows them', () => {
    expect(whereFromConditions([
      attr('kind', 'text', OPERATORS.eq, 'oak'),
      attr('height', 'number', OPERATORS.gt, '2'),
    ])).toEqual([
      { col: 'kind', op: '=', value: 'oak' },
      { col: 'height', op: '>', value: 2 },
    ])
  })

  it('carries no predicate for an operator with no mapping', () => {
    expect(whereFromConditions([attr('geom', 'geometry', OPERATORS.intersects, '0,0,1,1')])).toEqual([])
  })
})

describe('filterFromConditions: unexpressed', () => {
  it.each([OPERATORS.intersects, OPERATORS.within, OPERATORS.geoContains, OPERATORS.isNull])(
    'reports %s on the geometry column rather than dropping it',
    (op) => {
      const { filter, unexpressed } = filterFromConditions([attr('geom', 'geometry', op, '0,0,1,1')])
      expect(filter.where).toBeUndefined()
      expect(unexpressed).toEqual([
        { kind: 'attribute', reason: UNEXPRESSED_OPERATOR, op, column: 'geom' },
      ])
    },
  )

  it('warns when a substring value holds a LIKE metacharacter', () => {
    const { filter, unexpressed } = filterFromConditions([attr('kind', 'text', OPERATORS.contains, '50%')])
    // The predicate is still emitted: it is the closest the vocabulary comes,
    // and it matches more rows than the chip does, never fewer.
    expect(filter.where).toEqual([{ col: 'kind', op: 'ilike', value: '%50%%' }])
    expect(unexpressed).toEqual([
      { kind: 'attribute', reason: UNEXPRESSED_WILDCARD, op: OPERATORS.contains, column: 'kind' },
    ])
  })

  it('warns when an integer is too large for a JSON number', () => {
    const { unexpressed } = filterFromConditions([attr('id', 'number', OPERATORS.eq, '9007199254740993')])
    expect(unexpressed).toEqual([
      { kind: 'attribute', reason: UNEXPRESSED_PRECISION, op: OPERATORS.eq, column: 'id' },
    ])
  })

  it('reports an extent chip standing beside an area chip', () => {
    const { filter, unexpressed } = filterFromConditions([
      area('geom', { ring: ring(0, 0, 1, 1) }),
      extent('geom', [-10, -10, 10, 10]),
    ])
    expect(unexpressed).toEqual([{ kind: 'extent', reason: UNEXPRESSED_EXTENT }])
    // The area wins, so the exact test is what the filter asks for.
    expect(filter.spatial).toEqual({ mode: 'intersects' })
  })

  // `appliedConditions` puts the copy's own definition boundary first, so the
  // chip a reader DREW to narrow it is the second one — and it is the one
  // `areaFromConditions` drops. Dropped quietly, the download holds every row
  // of the wider boundary while the dialog lists the narrower filter.
  it('reports every area chip past the first', () => {
    const { filter, unexpressed } = filterFromConditions([
      area('geom', { ring: ring(-10, -10, 10, 10) }),
      area('geom', { ring: ring(0, 0, 1, 1) }),
      area('geom', { ring: ring(0, 0, 2, 2) }),
    ])
    expect(unexpressed).toEqual([
      { kind: 'area', reason: UNEXPRESSED_SECOND_AREA },
      { kind: 'area', reason: UNEXPRESSED_SECOND_AREA },
    ])
    expect(filter.spatial).toEqual({ mode: 'intersects' })
  })

  it('reports a second extent chip when the extent is the spatial test', () => {
    const { unexpressed } = filterFromConditions([
      extent('geom', [-10, -10, 10, 10]),
      extent('geom', [0, 0, 1, 1]),
    ])
    expect(unexpressed).toEqual([{ kind: 'extent', reason: UNEXPRESSED_SECOND_EXTENT }])
  })

  // The area already wins over every extent, and that sentence says so once.
  it('reports the area collision alone when both kinds stand several deep', () => {
    const { unexpressed } = filterFromConditions([
      area('geom', { ring: ring(0, 0, 1, 1) }),
      extent('geom', [-10, -10, 10, 10]),
      extent('geom', [0, 0, 1, 1]),
    ])
    expect(unexpressed).toEqual([{ kind: 'extent', reason: UNEXPRESSED_EXTENT }])
  })

  it('counts only the chips a query would read', () => {
    const { unexpressed } = filterFromConditions([
      area('geom', { ring: ring(-10, -10, 10, 10) }),
      area('geom', { ring: ring(0, 0, 1, 1), enabled: false }),
      extent('geom', null),
    ])
    expect(unexpressed).toEqual([])
  })

  it('says nothing when every chip translates', () => {
    const { unexpressed } = filterFromConditions([
      area('geom', { ring: ring(0, 0, 1, 1) }),
      attr('kind', 'text', OPERATORS.eq, 'oak'),
    ])
    expect(unexpressed).toEqual([])
  })
})

describe('filterFromConditions: the FilterSpec', () => {
  it('states the spec and a spatial mode even with no chips at all', () => {
    const { filter } = filterFromConditions([])
    expect(filter).toEqual({ spec: FILTER_SPEC, spatial: { mode: 'bbox' } })
    expect(filter.area).toBeUndefined()
  })

  it('defers to the Area passed at call time when a shape is in play', () => {
    const { filter } = filterFromConditions([area('geom', { ring: ring(0, 0, 1, 1) })])
    expect(filter.area).toEqual({ ref: 'area' })
    expect(filter.spatial).toEqual({ mode: 'intersects' })
  })

  it('asks for the box test when the only shape is the map view', () => {
    const { filter } = filterFromConditions([extent('geom', [0, 0, 1, 1])])
    expect(filter.area).toEqual({ ref: 'area' })
    expect(filter.spatial).toEqual({ mode: 'bbox' })
  })

  it('carries the columns, the geometry switch and the row cap', () => {
    const { filter } = filterFromConditions([], { limit: 50, dropGeometry: true, columns: ['id', 'name'] })
    expect(filter.columns).toEqual({ include: ['id', 'name'], dropGeometry: true })
    expect(filter.limit).toBe(50)
  })

  it('omits a null row cap rather than stating it', () => {
    // The engines branch on `filter.limit !== undefined`, so a stated null is a
    // cap of null and not an absent cap.
    expect('limit' in filterFromConditions([], { limit: null }).filter).toBe(false)
    expect('columns' in filterFromConditions([], { columns: [] }).filter).toBe(false)
  })
})

describe('areaFromConditions', () => {
  it('is null when the chips name no shape', () => {
    expect(areaFromConditions([attr('kind', 'text', OPERATORS.eq, 'oak')], { name: 'x' })).toBeNull()
    expect(areaFromConditions([], { name: 'x' })).toBeNull()
  })

  it('builds a drawn Area from a ring', () => {
    const built = areaFromConditions([area('geom', { ring: ring(0, 0, 2, 2) })], { name: 'Drawn area' })
    expect(built.type).toBe('Area')
    expect(built.name).toBe('Drawn area')
    expect(built.crs).toBe('EPSG:4326')
    expect(built.provenance.source).toBe('draw')
    expect(built.provenance.features).toEqual([])
    expect(built.provenance.geometryVariant).toBe('full')
    expect(built.geometry.type).toBe('Polygon')
    expect(built.bbox).toEqual([0, 0, 2, 2])
  })

  // The single-exterior-ring reader loses a boundary's islands. This asks for
  // the whole shape through `conditionGeometry`, so every part survives.
  it('keeps every part of a MultiPolygon area, islands included', () => {
    const geometry = {
      type: 'MultiPolygon',
      coordinates: [[ring(0, 0, 2, 2)], [ring(40, 10, 41, 11)]],
    }
    const built = areaFromConditions(
      [area('geom', { ring: ring(0, 0, 2, 2), geometry })],
      { name: 'Country' },
    )
    expect(built.geometry.type).toBe('MultiPolygon')
    expect(built.geometry.coordinates).toHaveLength(2)
    // The box covers the far part, which the exterior ring of the largest part
    // does not reach.
    expect(built.bbox[2]).toBeGreaterThanOrEqual(41)
    expect(built.bbox[3]).toBeGreaterThanOrEqual(11)
    expect(built.filterGeometry.coordinates).toHaveLength(2)
  })

  it('builds the Area from the extent chip when there is no area chip', () => {
    const built = areaFromConditions([extent('geom', [1, 2, 3, 4])], { name: 'This view' })
    expect(built.geometry.type).toBe('Polygon')
    expect(built.bbox).toEqual([1, 2, 3, 4])
  })

  it('reads a map view that crosses the antimeridian as the two boxes it is', () => {
    const built = areaFromConditions([extent('geom', [170, -5, 190, 5])], { name: 'This view' })
    expect(built.geometry.type).toBe('MultiPolygon')
    expect(built.geometry.coordinates).toHaveLength(2)
    expect(built.crossesAntimeridian).toBe(true)
  })

  it('prefers the area chip over the extent chip', () => {
    const built = areaFromConditions([
      extent('geom', [-10, -10, 10, 10]),
      area('geom', { ring: ring(0, 0, 2, 2) }),
    ], { name: 'Drawn area' })
    expect(built.bbox).toEqual([0, 0, 2, 2])
  })

  it('leaves out a disabled chip', () => {
    const disabled = { ...area('geom', { ring: ring(0, 0, 2, 2) }), enabled: false }
    expect(areaFromConditions([disabled], { name: 'x' })).toBeNull()
  })
})
