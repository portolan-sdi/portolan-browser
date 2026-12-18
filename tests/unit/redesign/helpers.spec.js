import { describe, it, expect } from 'vitest'
import { buildCrumbs, collapse } from '../../../src/utils/breadcrumb.js'
import { formatBytes, formatCount, htmlToText } from '../../../src/utils/format.js'
import { summarizeFeature } from '../../../src/utils/hoverFeature.js'
import { pickResourceLinks, sourceLink } from '../../../src/utils/resourceLinks.js'
import { byLineParts, byLineText, formatDay, providerRoles } from '../../../src/utils/providers.js'
import { firstSentence } from '../../../src/components/panel/CatalogRow.vue'

const stac = (url, title) => ({ title, getAbsoluteUrl: () => url })

describe('buildCrumbs', () => {
  const root = stac('https://x/catalog.json', 'Root')
  const parent = stac('https://x/a/catalog.json', 'A')
  const current = stac('https://x/a/b/collection.json', 'B')

  it('lists the registry, the root, the parents and the page', () => {
    const crumbs = buildCrumbs({
      registry: { label: 'Registry', to: '/' }, root, parents: [parent, root], current,
      parentUrl: 'https://x/a/catalog.json'
    })
    expect(crumbs.map(c => c.label)).toEqual(['Registry', 'Root', 'A', 'B'])
    expect(crumbs.at(-1).to).toBeNull()
    expect(crumbs[1].to).toBe('https://x/catalog.json')
  })

  it('uses only the root while the parents still describe the last page', () => {
    const crumbs = buildCrumbs({
      root, parents: [stac('https://x/other/catalog.json', 'Other')], current,
      parentUrl: 'https://x/a/catalog.json'
    })
    expect(crumbs.map(c => c.label)).toEqual(['Root', 'B'])
  })

  it('shows the root once on the root page', () => {
    expect(buildCrumbs({ root, current: root }).map(c => c.label)).toEqual(['Root'])
  })

  it('links the page when a sub-page follows it', () => {
    const crumbs = buildCrumbs({ root, current, extra: 'Validation' })
    expect(crumbs.map(c => c.label)).toEqual(['Root', 'B', 'Validation'])
    expect(crumbs[1].to).toBe('https://x/a/b/collection.json')
    expect(crumbs[2].to).toBeNull()
  })

  it('folds the middle of a deep trail', () => {
    const trail = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(key => ({ key, label: key, to: key }))
    const folded = collapse(trail, 5)
    expect(folded.map(c => c.label)).toEqual(['a', '…', 'e', 'f', 'g'])
    expect(folded[1].hidden.map(c => c.key)).toEqual(['b', 'c', 'd'])
    expect(collapse(trail.slice(0, 5), 5)).toHaveLength(5)
  })
})

describe('formatBytes and formatCount', () => {
  it('uses decimal units with one decimal place below 100', () => {
    expect(formatBytes(0, 'en')).toBe('0 B')
    expect(formatBytes(84938497, 'en')).toBe('84.9 MB')
    expect(formatBytes(127348100, 'en')).toBe('127 MB')
    expect(formatBytes(4997791821756, 'en')).toBe('5.0 TB')
  })

  it('returns nothing for a value that is not a size', () => {
    expect(formatBytes(null)).toBe('')
    expect(formatBytes(-1)).toBe('')
    expect(formatBytes(Number.NaN)).toBe('')
    expect(formatCount('12')).toBe('')
  })

  it('groups a count for the locale', () => {
    expect(formatCount(608310, 'en')).toBe('608,310')
    expect(formatCount(608310, 'es')).toBe('608.310')
  })
})

describe('summarizeFeature', () => {
  it('takes a title and up to four other attributes', () => {
    const summary = summarizeFeature({ name: 'Park', a: 1, b: 'x', c: 2, d: 3, e: 4, geometry: 'POINT' })
    expect(summary.title).toBe('Park')
    expect(summary.rows.map(r => r.key)).toEqual(['a', 'b', 'c', 'd'])
  })

  it('leaves out geometry, nested and empty values', () => {
    const summary = summarizeFeature({ geom: 'x', nested: { a: 1 }, empty: '', none: null, kept: 5 })
    expect(summary).toEqual({ title: null, rows: [{ key: 'kept', value: '5' }] })
  })

  it('groups a measure but not an id, a code or a year', () => {
    const { rows } = summarizeFeature({ objectid: 11713, area: 11713, zip_code: 19104, year: 2023 })
    expect(rows.map(r => r.value)).toEqual(['11713', (11713).toLocaleString(), '19104', '2023'])
  })

  it('shortens a long value', () => {
    const { rows } = summarizeFeature({ text: 'x'.repeat(100) })
    expect(rows[0].value).toHaveLength(48)
    expect(rows[0].value.endsWith('…')).toBe(true)
  })

  it('returns null when there is nothing to show', () => {
    expect(summarizeFeature({ geometry: 'x' })).toBeNull()
    expect(summarizeFeature()).toBeNull()
  })
})

describe('pickResourceLinks', () => {
  it('picks the links by relation type, in a fixed order', () => {
    const picked = pickResourceLinks([
      { rel: 'issues', href: 'https://gh/x/issues' },
      { rel: 'vcs', href: 'https://gh/x' },
      { rel: 'agents', href: './AGENTS.md' },
      { rel: 'describedby', href: './README.md' },
      { rel: 'license', href: './LICENSE' }
    ])
    expect(picked.map(p => p.kind)).toEqual(['readme', 'agents', 'vcs', 'issues'])
  })

  it('prefers a describedby link to an earlier about link', () => {
    const picked = pickResourceLinks([
      { rel: 'about', href: 'https://stacspec.org' },
      { rel: 'describedby', href: './README.md' }
    ])
    expect(picked).toEqual([{ kind: 'readme', link: { rel: 'describedby', href: './README.md' } }])
  })

  it('falls back to the file name for older catalogs', () => {
    const picked = pickResourceLinks([
      { rel: 'related', href: 'https://x/README.md' },
      { rel: 'related', href: 'https://x/AGENTS.md?raw=1' }
    ])
    expect(picked.map(p => p.kind)).toEqual(['readme', 'agents'])
  })

  it('ignores broken links and input that is not a list', () => {
    expect(pickResourceLinks([{ rel: 'vcs' }, null])).toEqual([])
    expect(pickResourceLinks(null)).toEqual([])
  })

  it('finds the source link', () => {
    expect(sourceLink([{ rel: 'via', href: 'https://src' }])).toEqual({ rel: 'via', href: 'https://src' })
    expect(sourceLink([{ rel: 'self', href: 'x' }])).toBeNull()
  })
})

describe('providers', () => {
  const providers = [
    { name: 'City of Philadelphia', roles: ['producer', 'licensor'] },
    { name: 'Nissim', roles: ['processor'] },
    { name: 'Source Cooperative', roles: ['host'] },
    { roles: ['producer'] }
  ]
  const t = (key, values) => `${key}:${JSON.stringify(values)}`

  it('sorts the named providers by role', () => {
    const { producers, processors, hosts } = providerRoles(providers)
    expect(producers.map(p => p.name)).toEqual(['City of Philadelphia'])
    expect(processors.map(p => p.name)).toEqual(['Nissim'])
    expect(hosts.map(p => p.name)).toEqual(['Source Cooperative'])
  })

  it('counts a licensor as the producer when no producer is named', () => {
    expect(providerRoles([{ name: 'L', roles: ['licensor'] }]).producers.map(p => p.name)).toEqual(['L'])
  })

  it('fills the by-line from the registry entry', () => {
    const parts = byLineParts(null, {
      kind: 'official',
      producers: [{ name: 'BAFU' }, { name: 'Other' }],
      host: { name: 'Host' }
    })
    expect(parts).toEqual({ producer: 'BAFU', others: 1, host: 'Host', official: true })
  })

  it('leaves out a host that is the producer', () => {
    expect(byLineParts([{ name: 'X', roles: ['producer', 'host'] }]).host).toBeNull()
  })

  it('writes an official by-line without the host', () => {
    const text = byLineText(t, { producer: 'BAFU', others: 0, host: 'H', official: true }, null)
    expect(text).toBe('index.byLine.official:{"producer":"BAFU"}')
  })

  it('writes the host and the date', () => {
    const text = byLineText(t, { producer: 'P', others: 0, host: 'H', official: false }, '1 Dec 2026')
    expect(text).toBe('panel.byLine.updated:{"who":"index.byLine.hosted:{\\"producer\\":\\"P\\",\\"host\\":\\"H\\"}","date":"1 Dec 2026"}')
  })

  it('writes the date alone when nobody is named', () => {
    expect(byLineText(t, { producer: null, others: 0, host: null, official: false }, 'D')).toBe('panel.byLine.updatedOnly:{"date":"D"}')
    expect(byLineText(t, { producer: null, others: 0, host: null, official: false }, null)).toBe('')
  })

  it('formats a date as the same day everywhere', () => {
    expect(formatDay('2026-12-12', 'en-GB')).toBe('12 Dec 2026')
    expect(formatDay('not a date', 'en')).toBeNull()
    expect(formatDay(null, 'en')).toBeNull()
  })
})

describe('firstSentence', () => {
  it('takes the first sentence without Markdown', () => {
    expect(firstSentence('Land use for **each** parcel. More text follows.')).toBe('Land use for each parcel.')
  })

  it('keeps a text without an end mark whole', () => {
    expect(firstSentence('No full stop here')).toBe('No full stop here')
    expect(firstSentence('')).toBe('')
  })
})

describe('htmlToText', () => {
  it('returns the text of the formatter markup', () => {
    expect(htmlToText('<abbr title="GeoParquet">GeoParquet</abbr>&nbsp;file')).toBe('GeoParquet file')
  })

  it('decodes entities', () => {
    expect(htmlToText('Tom &amp; Jerry &lt;b&gt;')).toBe('Tom & Jerry <b>')
  })

  it('drops nested and split tags, and runs no script', () => {
    globalThis.__htmlToTextRan = false
    const text = htmlToText('<scr<script>ipt>globalThis.__htmlToTextRan = true</script>ok<img src=x onerror="globalThis.__htmlToTextRan = true">')
    expect(text).not.toContain('<script')
    expect(text).toContain('ok')
    expect(globalThis.__htmlToTextRan).toBe(false)
  })

  it('returns an empty string for null', () => {
    expect(htmlToText(null)).toBe('')
  })
})
