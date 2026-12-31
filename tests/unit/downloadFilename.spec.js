import { describe, expect, it } from 'vitest'

import { downloadFilename, PART_SUBSET, PART_WHOLE } from '../../src/utils/download/filename.js'

// The name is the only part of a download the reader keeps, so every rule
// here is read off a filename a reader would actually find in their folder,
// not off the slugging regex itself.

describe('downloadFilename slugs the title', () => {
  it('turns spaces and punctuation into single dashes', () => {
    expect(downloadFilename({ title: 'Parks & Rec, 2024!', extension: 'geojson' }))
      .toBe('parks-rec-2024.geojson')
  })

  // NFKD splits "ä" into "a" plus a combining mark, which the regex then
  // drops, so the diacritic is folded rather than dropped as a whole letter.
  it('folds accented letters through NFKD rather than dropping them', () => {
    expect(downloadFilename({ title: 'Beschränkte Gebäude', extension: 'gpkg' }))
      .toBe('beschrankte-gebaude.gpkg')
  })

  it('strips dashes the punctuation left at either edge', () => {
    expect(downloadFilename({ title: '---Edge Case---', extension: 'csv' }))
      .toBe('edge-case.csv')
  })

  it('caps the slug at 80 characters, ahead of the suffix and extension', () => {
    const name = downloadFilename({ title: 'x'.repeat(90), extension: 'csv' })
    expect(name).toBe(`${'x'.repeat(80)}.csv`)
    expect(name.length).toBe(80 + '.csv'.length)
  })
})

describe('downloadFilename suffixes a subset and nothing else', () => {
  it('adds no suffix for PART_WHOLE', () => {
    expect(downloadFilename({ title: 'Parks', extension: 'geojson', part: PART_WHOLE }))
      .toBe('parks.geojson')
  })

  it('adds -subset for PART_SUBSET', () => {
    expect(downloadFilename({ title: 'Parks', extension: 'geojson', part: PART_SUBSET }))
      .toBe('parks-subset.geojson')
  })

  it('adds no suffix when part is left out', () => {
    expect(downloadFilename({ title: 'Parks', extension: 'geojson' }))
      .toBe('parks.geojson')
  })
})

describe('downloadFilename keeps the extension as the format plugin declares it', () => {
  // A save picker's own `accept` entry cannot carry more than one dot. That is
  // the picker's problem and not this function's: its job is to keep the
  // writer's real extension whole.
  //
  // `createSink` passes `suggestedName` and no `accept`, so nothing in the app
  // needs that cut today -- which is why the helper that used to make it has
  // been removed rather than kept warm.
  it('keeps a multi-dot extension like shapefile\'s whole', () => {
    expect(downloadFilename({ title: 'Streets', extension: 'shp.zip' }))
      .toBe('streets.shp.zip')
  })

  it('strips a leading dot off the extension', () => {
    expect(downloadFilename({ title: 'Streets', extension: '.geojson' }))
      .toBe('streets.geojson')
  })

  it('strips more than one leading dot', () => {
    expect(downloadFilename({ title: 'Streets', extension: '..geojson' }))
      .toBe('streets.geojson')
  })

  it('falls back to "bin" when no extension is given', () => {
    expect(downloadFilename({ title: 'Streets' })).toBe('streets.bin')
  })
})

describe('downloadFilename falls back to "data" for an empty title', () => {
  it('falls back when the title is an empty string', () => {
    expect(downloadFilename({ title: '', extension: 'csv' })).toBe('data.csv')
  })

  it('falls back when the title is left out entirely', () => {
    expect(downloadFilename({ extension: 'csv' })).toBe('data.csv')
  })

  it('falls back when the title slugs away to nothing', () => {
    expect(downloadFilename({ title: '!!!', extension: 'csv' })).toBe('data.csv')
  })
})
