// Live latency checks for the place search over the deployment's own index
// (the Overture gazetteer named by `areaSearchIndexUrl`). Not part of
// `vitest run`: network. Run with `corepack pnpm run test:smoke`.
//
// What is measured: the cold index load, two prefix searches, and the
// polygon fetch behind selecting a city and a country. The numbers print in
// a `[bench]` line each, so a benchmark run can collect them with grep.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as hyparquet from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import { Geocoder, setHyparquetModules } from '@cngeo/geocoder-core';
import CONFIG from '@stac-browser-external-config';
import { instrumentFetch, record, printTable } from './helpers/exportHarness.js';

let geocoder;
let net;

beforeAll(() => {
  setHyparquetModules({ hyparquet, compressors });
  net = instrumentFetch();
  geocoder = new Geocoder({
    indexUrl: CONFIG.areaSearchIndexUrl,
    geometry: { resolution: 'both' },
  });
}, 600000);

afterAll(() => {
  net?.restore();
  printTable();
});

describe('place search against the live index', () => {
  it('loads the index cold', async () => {
    net.reset();
    const started = Date.now();
    await geocoder.load();
    record({
      name: 'geocoder',
      format: 'cold load',
      wallMs: Date.now() - started,
      requests: net.stats.requests,
      netMB: Math.round((net.stats.bytes / 1024 ** 2) * 100) / 100,
    });
    expect(geocoder.state).not.toBe('error');
  }, 600000);

  it.each([['lux'], ['port']])('answers the prefix "%s"', async (prefix) => {
    net.reset();
    const started = Date.now();
    const results = await geocoder.search(prefix);
    record({
      name: 'geocoder',
      format: `search "${prefix}"`,
      rows: results.length,
      wallMs: Date.now() - started,
      requests: net.stats.requests,
      netMB: Math.round((net.stats.bytes / 1024 ** 2) * 100) / 100,
      note: results.slice(0, 3).map((r) => `${r.name} (${r.level ?? r.type ?? '?'})`).join('; '),
    });
    expect(results.length).toBeGreaterThan(0);
  }, 600000);

  async function selectCase(query, pick, label) {
    const results = await geocoder.search(query);
    expect(results.length, `${query}: no results`).toBeGreaterThan(0);
    const result = pick(results) ?? results[0];
    net.reset();
    const started = Date.now();
    const area = await geocoder.select(result, { resolution: 'full' });
    const vertexCount = typeof area.vertexCount === 'object' ? JSON.stringify(area.vertexCount) : area.vertexCount;
    record({
      name: 'geocoder',
      format: `select ${label}`,
      rows: vertexCount,
      wallMs: Date.now() - started,
      requests: net.stats.requests,
      netMB: Math.round((net.stats.bytes / 1024 ** 2) * 100) / 100,
      note: `${result.name} (${result.level ?? result.type ?? '?'})`,
    });
    expect(Array.isArray(area.bbox)).toBe(true);
    expect(area.geometry || area.bboxes?.length).toBeTruthy();
    return area;
  }

  // The Overture index states levels as numbers: 0 is a country, higher is
  // deeper. A "city" is therefore the deepest level on offer, not a word.
  it('fetches a city polygon', async () => {
    await selectCase('luxembourg city', (results) => results.find((r) => Number(r.level) >= 2)
      ?? results.find((r) => Number(r.level) >= 1), 'city');
  }, 600000);

  it('fetches a country polygon', async () => {
    await selectCase('luxembourg', (results) => results.find((r) => Number(r.level) === 0), 'country');
  }, 600000);
});
