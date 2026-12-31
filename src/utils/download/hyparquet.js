// One hyparquet on the page.
//
// The @cngeo packages are built to run with no bundler, so they load
// hyparquet with `import(CDN.hyparquet)` from a pinned jsdelivr URL (their
// design doc §4.2: a bare specifier would not resolve in a zero-build page
// and an inlined copy would blow their size budget). That specifier is
// computed at runtime, so no bundler can rewrite it -- which means inside
// this app the default behaviour would be to fetch a *second* hyparquet
// from the network, next to the 1.35.3 this app already bundles for
// ParquetViewer and the map's GeoParquet layer. Two parsers, two module
// caches, two sets of bytes, no benefit.
//
// So we hand `@cngeo/extract-core` our own modules through its documented
// injection seam, once, before the first read.
//
// This module must not import `@cngeo/geocoder-core`: `src/utils/download/`
// is the download widget's own code, and the geocoder is a separate
// feature (the place-search box) with its own hyparquet injection, done
// once by `src/utils/areaTools.js` when the area tools are first loaded.
// Injecting it again here would mean two modules racing to set the same
// module-level state in a package neither of them owns.
//
// Verified against hyparquet 1.35.3 (see tests/unit/downloadHyparquet.spec.js):
//   - `geoparquet: false` is honoured. It is not cosmetic and it is not a
//     no-op on this version: 1.35.3 marks a GeoParquet geometry column with
//     a GEOMETRY logical type by default, and download-core needs the raw
//     BYTE_ARRAY so it can decode WKB itself.
//   - `utf8: false` is honoured, so WKB stays a Uint8Array instead of being
//     mangled into a String.
// hyparquet-writer is pinned to the app's hyparquet by a pnpm override
// (`pnpm-workspace.yaml`'s `'hyparquet-writer>hyparquet': '$hyparquet'`),
// so the reader and the writer agree on metadata shapes.

import * as hyparquet from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import { setHyparquetModules as setDownloadHyparquet } from '@cngeo/extract-core';

let writerPromise = null;
let injected = false;

function inject(writer) {
  setDownloadHyparquet({ hyparquet, compressors, writer });
  injected = true;
}

/**
 * Point `@cngeo/extract-core` at this app's hyparquet.
 *
 * @param {{ writer?: boolean }} [options] `writer: true` also loads
 *   hyparquet-writer, which only GeoParquet *output* needs -- it is a
 *   separate ~30 KB that a GeoJSON download should not pay for, so it is
 *   imported on demand.
 */
export async function useAppHyparquet(options = {}) {
  if (!options.writer) {
    if (!injected) {
      inject(undefined);
    }
    return;
  }
  if (!writerPromise) {
    writerPromise = import('hyparquet-writer');
  }
  inject(await writerPromise);
}
