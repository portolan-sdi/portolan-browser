// The deployment's own download numbers, validated in one place.
//
// docs/options.md promises the same thing of all four: "must be a positive
// whole number; any other value falls back to the default". Nothing enforced
// it, and the two that reach the engine fail in ways a reader cannot read:
// `downloadBlobMaxBytes: 0` becomes `blobSink({ maxBytes: 0 })` — the sink
// takes it with `??`, so zero survives — and every download on Firefox and
// Safari then refuses with `SINK_QUOTA_EXCEEDED` before a byte is written.
// `downloadSmallBytes: 0` makes every file large, which is the whole dataset
// put behind explain mode.
//
// So the validation lives here, beside the defaults it falls back to, and
// every reader of these keys goes through it. This module imports the config
// and nothing else: it is reached from the Files panel, which renders
// eagerly, so it must stay as cheap as `utils/parquetShared.js`.

import CONFIG from '../../merged-config.js';

/**
 * The same rule as `utils/parquetShared.js`'s own `configuredCap`, and for the
 * same reason: a cap of 0, -1 or "lots" would otherwise read as a cap of
 * nothing at all. Not shared with that module, which must stay free of this
 * feature, but deliberately the same test — a deployment that sets a bad
 * number should see it ignored the same way wherever it set it.
 */
function configuredCap(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

/** The defaults in config.js, repeated here as the fallback each key falls to. */
export const DOWNLOAD_DEFAULTS = {
  smallBytes: 52428800,
  smallPolygonBytes: 20971520,
  maxOutputBytes: 4294967296,
  blobMaxBytes: 268435456,
};

/**
 * Whether to offer the other formats at all.
 *
 * `downloadFormats: false` is the one switch that turns the whole feature off,
 * so it is asked at every entry point: the Files panel's format buttons, and
 * the table's own "Download N rows". A gate honoured in one place and not the
 * other leaves a deployment that said no with a Download button that works.
 */
export function downloadFormatsEnabled() {
  return CONFIG.downloadFormats !== false;
}

/** The four byte limits, each a positive whole number or its default. */
export function downloadLimits() {
  return {
    smallBytes: configuredCap(CONFIG.downloadSmallBytes, DOWNLOAD_DEFAULTS.smallBytes),
    smallPolygonBytes: configuredCap(CONFIG.downloadSmallPolygonBytes, DOWNLOAD_DEFAULTS.smallPolygonBytes),
    maxOutputBytes: configuredCap(CONFIG.downloadMaxOutputBytes, DOWNLOAD_DEFAULTS.maxOutputBytes),
    blobMaxBytes: configuredCap(CONFIG.downloadBlobMaxBytes, DOWNLOAD_DEFAULTS.blobMaxBytes),
  };
}
