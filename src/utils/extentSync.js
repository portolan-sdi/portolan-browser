// Keeping the "Map view" chip of a data preview in step with the map.
//
// The chip holds the box the query filters by. The reader moves the map, so the
// box is out of date, and the preview has to read the file again to answer for
// where the map is now. Two things stand between the two:
//
// - A pan is a stream of events, and each one would be a read of the file.
//   `moved` therefore waits DEBOUNCE_MS for the movement to settle.
// - Zooming to the result of a query moves the map, which would ask for the
//   query again, which would zoom again. `suppress` covers the moves the page
//   makes itself, so only the reader's own moves re-run the query.
//
// A deployment can also turn the re-run into a button — see `extentSyncMode` in
// docs/options.md. The state machine is the same either way: `manual` raises
// `pending` where `auto` starts the timer, and the button calls `apply`.

import CONFIG from '../merged-config.js';

// Long enough that a drag settles before the file is read again, short enough
// that the rows still read as an answer about where the map is.
export const EXTENT_SYNC_DEBOUNCE_MS = 400;

// How long a move the page made itself keeps the sync quiet. A `fitBounds` is
// animated, so its `moveend` lands well after the call that asked for it.
export const PROGRAMMATIC_MOVE_MS = 1200;

export const EXTENT_SYNC_MODES = ['auto', 'manual'];

/**
 * How the deployment wants the map view applied: `auto` re-runs the query when
 * the map settles, `manual` offers a button instead. Anything else is `auto`,
 * which is the default.
 */
export function configuredExtentSyncMode(config = CONFIG) {
  return config?.extentSyncMode === 'manual' ? 'manual' : 'auto';
}

/**
 * The sync itself, as a small state machine a view drives:
 *
 * - `moved()` — the map settled, from `moveend` or `idle`.
 * - `suppress(ms)` — the page is about to move the map itself.
 * - `apply()` — run the query now, which is what the manual button does.
 * - `setActive(on)` — the preview is open and the chip is enabled.
 * - `destroy()` — the view is going away.
 *
 * `pending` says that the map has moved and the reader has not asked for the
 * area yet, which is what the manual button shows. In `auto` it is never set:
 * there is nothing to ask for.
 */
export function createExtentSync({
  mode = 'auto',
  delay = EXTENT_SYNC_DEBOUNCE_MS,
  apply = () => {},
  onPendingChange = () => {},
} = {}) {
  let timer = null;
  let suppressedUntil = 0;
  let active = true;
  let pending = false;

  const setPending = (value) => {
    if (pending === value) {return;}
    pending = value;
    onPendingChange(pending);
  };

  const clearTimer = () => {
    if (timer === null) {return;}
    clearTimeout(timer);
    timer = null;
  };

  const run = () => {
    timer = null;
    setPending(false);
    apply();
  };

  return {
    get mode() {return mode;},
    get pending() {return pending;},
    get active() {return active;},
    // For tests and for a view that wants to know whether a move was its own.
    isSuppressed() {return Date.now() < suppressedUntil;},
    suppress(ms = PROGRAMMATIC_MOVE_MS) {
      suppressedUntil = Math.max(suppressedUntil, Date.now() + ms);
      // A move already waiting to be applied was the page's doing after all.
      clearTimer();
    },
    moved() {
      if (!active || Date.now() < suppressedUntil) {return;}
      if (mode === 'manual') {
        setPending(true);
        return;
      }
      clearTimer();
      timer = setTimeout(run, delay);
    },
    apply() {
      clearTimer();
      run();
    },
    setActive(on) {
      active = Boolean(on);
      if (active) {return;}
      clearTimer();
      setPending(false);
    },
    destroy() {
      active = false;
      clearTimer();
      pending = false;
    },
  };
}
