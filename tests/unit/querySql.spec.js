import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import proj4 from 'proj4'
import QuerySql from '../../src/components/QuerySql.vue'
import { queryToSql } from '../../src/utils/queryBuilder.js'
import { projectConditions } from '../../src/utils/queryShape.js'
import en from '../../src/locales/en/texts.json'

const sql = [
  'SELECT "id", "name"',
  'FROM \'https://example.com/towns.parquet\'',
  'WHERE "population" >= 1000',
  'ORDER BY "name" ASC',
  'LIMIT 100',
].join('\n')

const querySql = (props = {}) => mount(QuerySql, {
  props: { sql, ...props },
  global: { plugins: [createI18n({ legacy: true, locale: 'en', messages: { en } })] },
})

describe('QuerySql', () => {
  // The table is the answer; the statement is for the reader who asks how it
  // was reached, so it stays out of the way until they do.
  it('keeps the statement shut until the toggle is pressed', () => {
    const wrapper = querySql()
    expect(wrapper.find('.query-sql-toggle').text()).toBe('SQL')
    expect(wrapper.find('.query-sql-toggle').attributes('aria-expanded')).toBe('false')
    expect(wrapper.find('.query-sql-body').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('SELECT')
  })

  it('shows the statement as it will run, line for line', async () => {
    const wrapper = querySql()
    await wrapper.find('.query-sql-toggle').trigger('click')

    expect(wrapper.find('.query-sql-toggle').attributes('aria-expanded')).toBe('true')
    expect(wrapper.find('.query-sql-text').text()).toBe(sql)
    expect(wrapper.find('.query-sql-note').text()).toBe(en.query.sql.note)
  })

  it('hands the same statement to the copy button', async () => {
    const wrapper = querySql()
    await wrapper.find('.query-sql-toggle').trigger('click')
    expect(wrapper.findComponent({ name: 'CopyButton' }).props('copyText')).toBe(sql)
  })

  it('shuts again on a second press', async () => {
    const wrapper = querySql()
    await wrapper.find('.query-sql-toggle').trigger('click')
    await wrapper.find('.query-sql-toggle').trigger('click')
    expect(wrapper.find('.query-sql-body').exists()).toBe(false)
  })

  it('follows the statement the parent rebuilds', async () => {
    const wrapper = querySql()
    await wrapper.find('.query-sql-toggle').trigger('click')
    await wrapper.setProps({ sql: 'SELECT *\nFROM data' })
    expect(wrapper.find('.query-sql-text').text()).toBe('SELECT *\nFROM data')
  })
})

describe('the statement a projected query discloses', () => {
  // NAD83 UTM zone 11N, as the Summerland cultural-assets file declares it.
  proj4.defs('EPSG:26911', '+proj=utm +zone=11 +datum=NAD83 +units=m +no_defs')
  const geoInfo = { geometryColumn: 'geometry', crs: 'EPSG:26911', crsDefinition: null }
  const state = {
    conditions: [{ id: 1, kind: 'extent', enabled: true, column: 'geometry', bbox: [-119.75, 49.57, -119.6, 49.65] }],
    limit: 100,
  }

  it('states the lon/lat predicate when the caller hands over nothing else', () => {
    expect(queryToSql(state)).toContain('-119.75')
  })

  // The reader asking how the table was reached is owed the predicate the
  // engine ran, not one in degrees it never saw: the file holds metres, and a
  // lon/lat envelope over a column of metres matches no row at all.
  it('states the reprojected predicate the engine was given', () => {
    const shaped = projectConditions(state.conditions, geoInfo)
    const applied = queryToSql(state, { projectedConditions: shaped.conditions })

    expect(shaped.reprojected).toBe('EPSG:26911')
    expect(applied).toContain('ST_GEOMFROMTEXT')
    expect(applied).not.toContain('-119.7')
    // In metres, over the same ground.
    expect(applied).toMatch(/POLYGON \(\(3\d{5}/)
  })

  it('keeps the SELECT, the ORDER BY and the LIMIT of the state it was given', () => {
    const shaped = projectConditions(state.conditions, geoInfo)
    const applied = queryToSql(
      { ...state, sort: { column: 'name', dir: 'asc' } },
      { table: 'read_parquet(\'x.parquet\')', columns: ['name'], projectedConditions: shaped.conditions },
    )

    expect(applied.split('\n')[0]).toBe('SELECT "name"')
    expect(applied).toContain('FROM read_parquet(\'x.parquet\')')
    expect(applied).toContain('ORDER BY "name" ASC')
    expect(applied).toContain('LIMIT 100')
  })
})
