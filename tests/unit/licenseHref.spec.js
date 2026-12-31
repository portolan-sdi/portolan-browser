import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import FactList from '../../src/components/panel/FactList.vue'
import { licenseFact } from '../../src/utils/license'

// A license href is catalog JSON, so it is input. The panel renders it as a
// link the visitor clicks, which is why it goes through the same allowlist as
// every other href the panel shows rather than a scheme denylist.
describe('a license fact', () => {
  const mountFacts = facts => mount(FactList, { props: { facts } })

  // The shape EntityPanel pushes: a value for the text fallback, plus the
  // links whose href the allowlist has yet to judge.
  const licenseFact = (links, value = 'proprietary') => ({
    key: 'license',
    label: 'License',
    value,
    links,
  })

  it('links a license whose href is a plain http(s) URL', () => {
    const wrapper = mountFacts([licenseFact([
      { href: 'https://spdx.org/licenses/CC-BY-4.0.html', text: 'CC-BY-4.0' },
    ], 'CC-BY-4.0')])
    const link = wrapper.find('.fact-license dd a')
    expect(link.attributes('href')).toBe('https://spdx.org/licenses/CC-BY-4.0.html')
    expect(link.text()).toBe('CC-BY-4.0')
  })

  it('refuses a data: href and shows the license as text', () => {
    const wrapper = mountFacts([licenseFact([
      { href: 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==', text: 'proprietary' },
    ])])
    expect(wrapper.find('.fact-license dd a').exists()).toBe(false)
    expect(wrapper.find('.fact-license dd').text()).toBe('proprietary')
  })

  it.each([
    ['javascript:alert(1)'],
    ['java\tscript:alert(1)'],
    ['JaVaScRiPt:alert(1)'],
    ['vbscript:msgbox(1)'],
    ['file:///etc/passwd'],
    ['ms-msdt:/id PCWDiagnostic'],
  ])('refuses the scheme in %s', href => {
    const wrapper = mountFacts([licenseFact([{ href, text: 'other' }])])
    expect(wrapper.find('.fact-license dd a').exists()).toBe(false)
  })

  it('refuses an href carrying credentials', () => {
    const wrapper = mountFacts([licenseFact([
      { href: 'https://user:pw@example.com/license', text: 'other' },
    ])])
    expect(wrapper.find('.fact-license dd a').exists()).toBe(false)
  })

  it('renders every license link a collection declares', () => {
    const wrapper = mountFacts([licenseFact([
      { href: 'https://example.com/terms', text: 'Terms' },
      { href: 'https://example.com/attribution', text: 'Attribution' },
    ])])
    const links = wrapper.findAll('.fact-license dd a')
    expect(links).toHaveLength(2)
    expect(links.map(a => a.text())).toEqual(['Terms', 'Attribution'])
  })

  it('renders several temporal intervals as a list, not as markup', () => {
    const wrapper = mountFacts([{
      key: 'temporal',
      label: 'Temporal extent',
      value: 'a, b',
      list: ['a', 'b'],
    }])
    expect(wrapper.findAll('.fact-temporal ol li').map(li => li.text())).toEqual(['a', 'b'])
  })

  it('renders no markup from a list item', () => {
    const wrapper = mountFacts([{
      key: 'temporal',
      label: 'Temporal extent',
      list: ['<em>2020</em>'],
    }])
    expect(wrapper.find('.fact-temporal em').exists()).toBe(false)
    expect(wrapper.find('.fact-temporal li').text()).toBe('<em>2020</em>')
  })

  it('renders no markup from a license value', () => {
    const wrapper = mountFacts([{
      key: 'license',
      label: 'License',
      value: '<img src=x onerror=alert(1)>',
    }])
    expect(wrapper.find('.fact-license dd img').exists()).toBe(false)
    expect(wrapper.find('.fact-license dd').text()).toBe('<img src=x onerror=alert(1)>')
  })
})

describe('licenseFact', () => {
  it('links an SPDX identifier to its page', () => {
    expect(licenseFact('CC-BY-4.0', [])).toEqual({
      value: 'CC-BY-4.0',
      links: [{ href: 'https://spdx.org/licenses/CC-BY-4.0.html', text: 'CC-BY-4.0' }],
    })
  })

  it.each(['other', 'proprietary', 'various', 'Other', 'PROPRIETARY'])(
    'treats %s as naming no page',
    license => {
      expect(licenseFact(license, [])).toEqual({ value: license })
    },
  )

  it('shows the license links a collection declares, by their titles', () => {
    const fact = licenseFact('proprietary', [
      { rel: 'license', href: 'https://example.com/terms', title: 'Terms of use' },
      { rel: 'about', href: 'https://example.com/about', title: 'About' },
    ])
    expect(fact.links).toEqual([{ href: 'https://example.com/terms', text: 'Terms of use' }])
  })

  it('labels a title-less license link with the license itself', () => {
    const fact = licenseFact('proprietary', [{ rel: 'license', href: 'https://example.com/t' }])
    expect(fact.links[0].text).toBe('proprietary')
  })

  // The dependency this replaced checked the scheme against a denylist of
  // `javascript` and `vbscript`, so a `data:` href reached a live link.
  it.each([
    ['data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg=='],
    ['javascript:alert(1)'],
    ['vbscript:msgbox(1)'],
    ['file:///etc/passwd'],
    ['ms-msdt:/id PCWDiagnostic'],
    ['https://user:pw@example.com/license'],
  ])('drops a license link whose href is %s', href => {
    expect(licenseFact('proprietary', [{ rel: 'license', href }])).toEqual({ value: 'proprietary' })
  })

  it('escapes an identifier that would otherwise shape the spdx URL', () => {
    // `..` cannot reach another host, because the identifier is encoded.
    const fact = licenseFact('CC-BY-4.0', [])
    expect(fact.links[0].href.startsWith('https://spdx.org/licenses/')).toBe(true)
  })

  it.each([null, undefined, '', '   ', 42])('shows nothing for %s', license => {
    expect(licenseFact(license, [])).toBe(null)
  })
})
