// The one place the download engine is loaded, and the one place a file is
// handed to the browser.
//
// Nothing in this module is imported at the top of it. `@cngeo/extract-core`
// brings a parquet planner, a pruning cascade and seven format writers with
// it, and a reader who never downloads anything should pay for none of them —
// so every import here is dynamic, exactly as utils/areaTools.js and
// utils/sceneSearch.js do for their own packages. The dialog is itself lazy
// (`defineAsyncComponent`), so the chunk this builds is fetched only once a
// reader has opened it.
//
// Loading does three things in one place, because doing any of them twice is
// a bug: it injects this app's own hyparquet into the package (see
// ./hyparquet.js — otherwise the package fetches a second copy from a CDN),
// it registers the optional format plugins' descriptors (see ./formats.js —
// cheap, and no plugin's heavy `load()` runs), and it hands back the
// package's own API so a caller never imports it directly and never has to
// remember the other two steps.

/**
 * `showSaveFilePicker` is not driven under automation.
 *
 * A WebDriver session cannot dismiss a modal the page did not draw, so every
 * Playwright test that reached the picker would hang. The prior download
 * branch learned the harder half of this lesson too: skipping the dialog does
 * not only skip a dialog, it swaps the whole sink, so the picker path goes
 * completely unexercised by the e2e suite and a bug that lived in it shipped
 * (a 0-byte file under a card that said "Saved … 7.3 MB"). Picker coverage
 * belongs in a real-bytes verify script, not here.
 */
function automated() {
  return Boolean(globalThis.navigator?.webdriver);
}

let enginePromise = null;

/**
 * The download API, with this app's parquet reader injected and the optional
 * formats registered.
 *
 * @returns `{ core, formats }` — `core` is `@cngeo/extract-core`'s own module
 *   namespace, `formats` is this app's ./formats.js.
 *
 * A failed load is not remembered: the next attempt should try the network
 * again rather than repeat a stale failure for the rest of the session.
 */
export function loadDownloadEngine() {
  if (!enginePromise) {
    enginePromise = (async () => {
      const [core, hyparquet, formats] = await Promise.all([
        import('@cngeo/extract-core'),
        import('./hyparquet.js'),
        import('./formats.js'),
      ]);
      await hyparquet.useAppHyparquet();
      formats.registerOptionalFormats();
      return { core, formats };
    })().catch((err) => {
      enginePromise = null;
      throw err;
    });
  }
  return enginePromise;
}

/** For tests: forget the loaded engine. */
export function clearDownloadEngine() {
  enginePromise = null;
}

/**
 * The hyparquet writer, loaded only for the formats that write parquet.
 *
 * GeoParquet output is the only thing that needs it, and it is a separate
 * ~30 KB, so a GeoJSON download must not pay for it. Call this before
 * starting a download whose format writes parquet; it is idempotent.
 */
export async function ensureParquetWriter() {
  const hyparquet = await import('./hyparquet.js');
  await hyparquet.useAppHyparquet({ writer: true });
}

/** Format ids whose writer needs hyparquet-writer. */
export const PARQUET_OUTPUT_FORMATS = ['geoparquet'];

/**
 * Where the bytes go.
 *
 * **Must be called inside the user's own gesture.** `showSaveFilePicker`
 * refuses outside one, and an `await` between the click and the call is
 * enough to lose it — which is why this is a separate function the dialog
 * calls first rather than something `download()` is left to arrange through
 * its own `autoSink`.
 *
 * Two kinds come back and the caller has to tell them apart:
 * - `filesystem` — the reader chose a file and the engine writes straight
 *   into it. Nothing more to do when the run finishes.
 * - `blob` — this browser has no picker (Firefox, Safari) or the session is
 *   automated. The whole output is held in memory until the run finishes, so
 *   it carries a hard byte cap, and the caller must call `saveBlob` to put it
 *   on disk.
 *
 * @param options.suggestedName The filename to offer.
 * @param options.blobMaxBytes The cap for the blob fallback, from
 *   `downloadBlobMaxBytes`. The engine reads it off the sink
 *   (`Sink.maxBytes`) when it decides whether the request is over the
 *   ceiling, so a reader on Firefox is refused *before* the read rather than
 *   part way through it.
 */
export async function createSink({ suggestedName, blobMaxBytes } = {}) {
  // The picker is opened FIRST, before the engine is awaited. The comment
  // above says one `await` loses the gesture, and loading the engine is one:
  // on a cold cache it is a network fetch of the whole extract chunk, after
  // which Chrome refuses the picker outright. So the only thing between the
  // caller's click and `showSaveFilePicker` is a synchronous feature test.
  const canPick = typeof globalThis.showSaveFilePicker === 'function' && !automated();
  let handle = null;
  let pickerError = null;
  if (canPick) {
    try {
      handle = await globalThis.showSaveFilePicker({ suggestedName });
    } catch (err) {
      pickerError = err;
    }
  }
  // Only now: the engine is what `blobSink`, `fileSystemSink` and `CngError`
  // come from, and nothing above needed any of them.
  const { core } = await loadDownloadEngine();
  // Not `autoSink`: it falls back to a `blobSink` with the package's own
  // 256 MiB default rather than this deployment's `downloadBlobMaxBytes`, and
  // it has no reason to know about `navigator.webdriver`.
  if (pickerError) {
    if (pickerError?.name === 'AbortError') {
      throw new core.CngError('Save dialog was dismissed.', 'SINK_PERMISSION_DENIED', { cause: pickerError });
    }
    return core.blobSink({ maxBytes: blobMaxBytes });
  }
  if (!handle) {
    return core.blobSink({ maxBytes: blobMaxBytes });
  }
  return core.fileSystemSink({ handle, suggestedName });
}

/**
 * Put a finished blob on disk.
 *
 * The anchor is created, clicked and thrown away, so there is never a
 * rendered link for the reader to find and wonder about. The object URL is
 * revoked on the next frame rather than immediately: Safari has not started
 * reading it yet at the moment `click()` returns.
 */
export function saveBlob(blob, filename) {
  if (!blob) {return;}
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename || 'download';
  anchor.style.display = 'none';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/**
 * This deployment's own ceiling, over the package's derived one.
 *
 * The package already derives `outputBytes` from the format's memory factor
 * and the sink's kind, which is the part that actually protects a browser
 * tab, so only two fields are worth overriding: `outputBytes`, as the honest
 * upper bound a deployment is willing to write at all, and `blobBytes`, which
 * is what a browser with no file picker can hold.
 *
 * Both are placeholders calibrated in PR 3. They are config keys and not
 * constants precisely because the right numbers are a measurement nobody has
 * taken yet (see `downloadMaxOutputBytes`, `downloadBlobMaxBytes` in
 * docs/options.md).
 */
export function downloadCeiling({ maxOutputBytes, blobMaxBytes } = {}) {
  const ceiling = {};
  if (Number.isFinite(maxOutputBytes) && maxOutputBytes > 0) {
    ceiling.outputBytes = maxOutputBytes;
  }
  if (Number.isFinite(blobMaxBytes) && blobMaxBytes > 0) {
    ceiling.blobBytes = blobMaxBytes;
  }
  return ceiling;
}

/**
 * Whether this browser can write a large file at all.
 *
 * False means every download lands in memory first and is therefore bounded
 * by `downloadBlobMaxBytes`, which the dialog has to say out loud rather than
 * let a reader start a 3 GB read that cannot be kept.
 */
export function canStreamToDisk() {
  return typeof globalThis.showSaveFilePicker === 'function' && !automated();
}
