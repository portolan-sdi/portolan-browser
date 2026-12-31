// The hyparquet version reconciliation behind the download widget.
//
// The @cngeo packages pin their own hyparquet in the CDN URLs they use when
// they run without a bundler; this app bundles hyparquet 1.35.3 and injects
// it instead (see src/utils/download/hyparquet.js). That is only safe if
// the two read-path flags download-core depends on behave the same way on
// 1.35.3, and if hyparquet-writer -- overridden onto this app's hyparquet in
// pnpm-workspace.yaml -- resolves to that very module rather than a second
// copy, and can still write a file this hyparquet reads back. All three are
// asserted here rather than assumed, because the failure mode of getting it
// wrong is silent: mangled WKB, geometry that decodes to the wrong thing, or
// two parsers quietly disagreeing about metadata shapes.
//
// Re-verified against the *installed* packages (hyparquet 1.35.3,
// hyparquet-writer 0.18.13) rather than carried over from an earlier
// version: both read-path flags behave identically to 1.26.0, which this
// test proves rather than assumes.

import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import * as hyparquet from 'hyparquet'
import { compressors } from 'hyparquet-compressors'
import { parquetWriteBuffer } from 'hyparquet-writer'

/** An AsyncBuffer over an ArrayBuffer, which is all hyparquet needs. */
function asyncBufferFrom(arrayBuffer) {
  return {
    byteLength: arrayBuffer.byteLength,
    slice: (start, end) => arrayBuffer.slice(start, end)
  }
}

// A minimal GeoParquet 1.1: one WKB point column, a bbox covering struct,
// and the `geo` metadata that makes hyparquet treat the column as geometry.
const WKB_POINT = new Uint8Array([
  1, 1, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 36, 64, // x = 10
  0, 0, 0, 0, 0, 0, 72, 64 // y = 48
])

const GEO_METADATA = JSON.stringify({
  version: '1.1.0',
  primary_column: 'geometry',
  columns: {
    geometry: {
      encoding: 'WKB',
      geometry_types: ['Point'],
      bbox: [10, 48, 10, 48],
      covering: { bbox: { xmin: ['bbox', 'xmin'], ymin: ['bbox', 'ymin'], xmax: ['bbox', 'xmax'], ymax: ['bbox', 'ymax'] } }
    }
  }
})

function writeFixture() {
  return parquetWriteBuffer({
    columnData: [
      { name: 'name', data: ['one', 'two'], type: 'STRING' },
      { name: 'geometry', data: [WKB_POINT, WKB_POINT], type: 'BYTE_ARRAY' },
      {
        name: 'bbox',
        data: [
          { xmin: 10, ymin: 48, xmax: 10, ymax: 48 },
          { xmin: 10, ymin: 48, xmax: 10, ymax: 48 }
        ]
      }
    ],
    kvMetadata: [{ key: 'geo', value: GEO_METADATA }]
  })
}

describe('hyparquet-writer writes what this hyparquet reads', () => {
  it('round-trips a GeoParquet fixture', async () => {
    const file = asyncBufferFrom(writeFixture())
    const metadata = await hyparquet.parquetMetadataAsync(file, { geoparquet: false })
    expect(Number(metadata.num_rows)).toBe(2)
    const rows = await hyparquet.parquetReadObjects({
      file,
      metadata,
      columns: ['name', 'bbox'],
      compressors
    })
    expect(rows).toHaveLength(2)
    expect(rows[0].name).toBe('one')
    expect(rows[0].bbox).toEqual({ xmin: 10, ymin: 48, xmax: 10, ymax: 48 })
  })
})

describe('the read-path flags download-core depends on', () => {
  it('geoparquet: false is live on this version, not a no-op', async () => {
    // 1.35.3 *does* implement the auto-marking: by default the geometry
    // column comes back with a GEOMETRY logical type, which is exactly what
    // download-core turns off so it can decode the WKB itself. Verified
    // directly against the installed package rather than carried over from
    // 1.26.0's behaviour.
    const file = asyncBufferFrom(writeFixture())
    const marked = await hyparquet.parquetMetadataAsync(file)
    const plain = await hyparquet.parquetMetadataAsync(file, { geoparquet: false })
    const geometryOf = metadata => metadata.schema.find(element => element.name === 'geometry')
    expect(geometryOf(marked).logical_type).toEqual({ type: 'GEOMETRY' })
    expect(geometryOf(plain).logical_type).toBeUndefined()
  })

  it('utf8: false keeps WKB binary instead of mangling it into a string', async () => {
    const file = asyncBufferFrom(writeFixture())
    const metadata = await hyparquet.parquetMetadataAsync(file, { geoparquet: false })
    const asString = await hyparquet.parquetReadObjects({ file, metadata, columns: ['geometry'], compressors })
    const asBytes = await hyparquet.parquetReadObjects({
      file,
      metadata,
      columns: ['geometry'],
      compressors,
      utf8: false
    })
    expect(typeof asString[0].geometry).toBe('string')
    expect(asBytes[0].geometry).toBeInstanceOf(Uint8Array)
    expect(Array.from(asBytes[0].geometry)).toEqual(Array.from(WKB_POINT))
  })
})

describe('one hyparquet on the page', () => {
  // Node's own resolution algorithm, starting from a package's own
  // directory, is exactly what a bare `import 'hyparquet'` inside that
  // package's source resolves to -- the same algorithm a bundler's
  // dependency graph follows. Walking up from the resolved entry file to
  // the nearest package.json named "hyparquet" sidesteps that package's
  // `exports` map blocking a `./package.json` subpath import.
  const require = createRequire(import.meta.url)

  function hyparquetPackageFrom(entryPath) {
    let dir = path.dirname(entryPath)
    for (;;) {
      const pkgPath = path.join(dir, 'package.json')
      if (fs.existsSync(pkgPath)) {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
        if (pkg.name === 'hyparquet') {
          return { entry: entryPath, version: pkg.version }
        }
      }
      const parent = path.dirname(dir)
      if (parent === dir) {
        throw new Error(`hyparquet package.json not found walking up from ${entryPath}`)
      }
      dir = parent
    }
  }

  it("hyparquet-writer resolves to this app's own hyparquet, not a second copy", () => {
    const appHyparquet = hyparquetPackageFrom(require.resolve('hyparquet'))

    const writerEntry = require.resolve('hyparquet-writer')
    let writerDir = path.dirname(writerEntry)
    while (!fs.existsSync(path.join(writerDir, 'package.json'))) {
      writerDir = path.dirname(writerDir)
    }
    const writerHyparquetEntry = require.resolve('hyparquet', { paths: [writerDir] })
    const writerHyparquet = hyparquetPackageFrom(writerHyparquetEntry)

    // Same file on disk, not merely the same version string: that is what
    // rules out two module instances (and two decoder caches) existing
    // side by side.
    expect(writerHyparquet.entry).toBe(appHyparquet.entry)
    expect(writerHyparquet.version).toBe(appHyparquet.version)
  })
})
