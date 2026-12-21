import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import QuerySql from '../../src/components/QuerySql.vue'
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
