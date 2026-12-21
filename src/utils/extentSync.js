// Keeping the "Map view" chip of a data preview in step with the map.
//
// The chip holds the box the query filters by. The map is the question, so the
// chip follows the map, always. Every move that settles puts the new view in
// the chip and reads the file again, whoever moved the map: a drag of the
// reader's, a zoom to a result, a fit the page made when the page opened.
//
// Nothing here tells one mover from another. An earlier design kept the moves
// the page made itself out of the sync, and that design was wrong twice. The
// chip then held a box the map had left, so the table answered for somewhere
// the reader was not looking. The loop it guarded against is cut at the other
// end instead: a result never moves the camera (see `viewOnly` in
// QueryChipsMixin and `_skipNextQueryFit` in StacMapLayer).
//
// One thing still stands between a move and a read:
//
// - A pan is a stream of events, and each one would be a read of the file.
//   `moved` therefore waits DEBOUNCE_MS for the movement to settle.
//
// A deployment can also turn the re-run into a button — see `extentSyncMode` in
// docs/options.md. The state machine is the same either way: `manual` raises
// `pending` where `auto` starts the timer, and the button calls `apply`.

import CONFIG from '../merged-config.js';

// Long enough that a drag settles before the file is read again, short enough
// that the rows still read as an answer about where the map is.
export const EXTENT_SYNC_DEBOUNCE_MS = 400;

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
 * - `apply()` — run the query now, which is what the manual button does.
 * - `setActive(on)` — the preview is open and the chip is enabled.
 * - `setSuspended(on)` — the map is doing something else, so the chip waits.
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
  let active = true;
  let suspended = false;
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
    get suspended() {return suspended;},
    moved() {
      if (!active || suspended) {return;}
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
    // The reader is drawing a rectangle on the map. The drag that draws it is
    // not a move of the camera, but the mode ends with one, and the box they
    // drew is the filter they want. The chip must not take the view instead.
    setSuspended(on) {
      suspended = Boolean(on);
      if (!suspended) {return;}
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
