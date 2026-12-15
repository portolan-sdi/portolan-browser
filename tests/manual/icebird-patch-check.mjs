// Check which local icebird patches the real fixture tables still need.
//
// Run it from the repository root after an icebird or hyparquet upgrade:
//
//   node tests/manual/icebird-patch-check.mjs
//
// The script reads every table in the Iceberg fixture catalog. It reads each
// table once with all the patches, and once more with each patch left out.
// It reads the metadata, the snapshots, and the first rows of the table, which
// is the path the browser uses. A patch is still needed when a table fails
// without it. src/utils/icebirdPatches/README.md tells you how to remove a
// patch that no table needs.
//
// Options:
//   --catalog <url>   Catalog to read. Default: the source.coop fixtures.
//   --rows <n>        Rows to read from each table. Default 100.

import process from 'node:process';
import { icebergDataSource, icebergMetadata, icebergQuery, streamRowBatches, urlResolver } from 'icebird';
import { ICEBIRD_PATCHES, locationPrefix, patchedResolver } from '../../src/utils/icebirdPatches/index.js';
import { splitMetadataUrl } from '../../src/utils/icebergShared.js';

const DEFAULT_CATALOG = 'https://data.source.coop/c-loftus/iceberg-geo-test-fixtures/catalog.json';

function option(name, fallback) {
  const at = process.argv.indexOf(name);
  return at > -1 && process.argv[at + 1] ? process.argv[at + 1] : fallback;
}

const catalogUrl = option('--catalog', DEFAULT_CATALOG);
const maxRows = Number(option('--rows', '100'));

async function json(url) {
  const response = await fetch(url);
  if (!response.ok) {throw new Error(`${response.status} ${response.statusText} from ${url}`);}
  return response.json();
}

// The metadata URLs of every Iceberg asset in the catalog's child collections.
async function tables() {
  const catalog = await json(catalogUrl);
  const found = [];
  for (const link of catalog.links.filter(l => l.rel === 'child')) {
    const collectionUrl = new URL(link.href, catalogUrl).href;
    // eslint-disable-next-line no-await-in-loop -- a short, ordered list
    const collection = await json(collectionUrl);
    for (const asset of Object.values(collection.assets ?? {})) {
      if (asset.type === 'application/vnd.apache.iceberg+json') {
        found.push({ id: collection.id, href: new URL(asset.href, collectionUrl).href });
      }
    }
  }
  return found;
}

// Read a table the way src/utils/iceberg.js reads it, with the given patches.
async function readTable(href, patches) {
  const { tableUrl, metadataFileName } = splitMetadataUrl(href);
  const { resolver, rebase } = patchedResolver(urlResolver(), tableUrl, patches);
  const metadata = await icebergMetadata({ tableUrl, metadataFileName, resolver });
  rebase.from = locationPrefix(metadata);
  const source = await icebergDataSource({ tableUrl, metadata, resolver });
  const result = await icebergQuery({ tables: { t: source }, query: `SELECT * FROM t LIMIT ${maxRows}`, resolver });
  let rows = 0;
  for await (const batch of streamRowBatches(result, { batchRows: 1024 })) {rows += batch.length;}
  return rows;
}

async function attempt(href, patches) {
  try {
    return { ok: true, detail: `${await readTable(href, patches)} rows` };
  } catch (error) {
    return { ok: false, detail: error.message.split('\n')[0] };
  }
}

const list = await tables();
console.log(`Catalog: ${catalogUrl}`);
console.log(`Tables: ${list.length}. Rows per table: ${maxRows}.\n`);

const variants = [
  { label: 'all patches', patches: ICEBIRD_PATCHES },
  ...ICEBIRD_PATCHES.map(left => ({
    label: `without ${left.name}`,
    left: left.name,
    patches: ICEBIRD_PATCHES.filter(p => p !== left),
  })),
];

const failures = new Map(variants.map(v => [v.label, 0]));
for (const table of list) {
  console.log(table.id);
  for (const variant of variants) {
    // eslint-disable-next-line no-await-in-loop -- one read at a time keeps the output in order
    const { ok, detail } = await attempt(table.href, variant.patches);
    if (!ok) {failures.set(variant.label, failures.get(variant.label) + 1);}
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${variant.label.padEnd(28)} ${detail}`);
  }
}

console.log('\nResult');
const baseline = failures.get('all patches');
console.log(`  all patches: ${baseline === 0 ? 'every table reads' : `${baseline} ${baseline === 1 ? 'table fails' : 'tables fail'}`}`);
for (const variant of variants.filter(v => v.left)) {
  const count = failures.get(variant.label);
  const verdict = count > baseline
    ? `still needed (${count - baseline} more ${count - baseline === 1 ? 'table fails' : 'tables fail'} without it)`
    : 'no fixture table needs it (see README.md before you remove it)';
  console.log(`  ${variant.left}: ${verdict}`);
}
process.exitCode = baseline === 0 ? 0 : 1;
