// What the query bar of a data preview does beyond editing conditions.
//
// The chips are a draft. A reader edits them and nothing reads a file: the
// preview holds one working set, the rows of the last run, and only Run
// replaces it. So this owns the three things that follow from that:
//
// - Dirty. `appliedKey` is the query the rows on screen answer. While the draft
//   says something else, the Run button says so, and the rows stay: a draft is
//   not a reason to take away an answer.
// - The area. "Current extent" captures the camera as a chip, "Draw an area"
//   turns a dragged rectangle into one, and at most one of them exists — two
//   areas would both have to hold, which is an intersection nobody asked for.
//   Choosing again replaces the chip the bar holds, whichever kind it was. The
//   one in effect is outlined on the map (see maps/QueryAreaOverlay), because
//   an area the reader cannot see is a filter they cannot check.
// - "Show on map". The map keeps showing what the collection publishes until
//   the reader says otherwise. Their first explicit Run is plainly them asking
//   about their own rows, so this asks the page to tick the box with
//   `request-show-on-map`. The page answers once, and never after they untick
//   it. The default load is not such a run: the preview ran it, not them.
//
// The host component provides `query` (the query state), `showOnMap`,
// `runQuery()`, `geometryColumnForQuery` and `mapApi`.

import {
  CONDITION_AREA, CONDITION_EXTENT, bboxFromRing, closedRing, completeConditions, conditionType,
  conditionsKey, createAreaCondition, createExtentCondition, isEnabledCondition, normalizeBbox,
  ringFromBbox, splitBbox,
} from '../utils/queryBuilder';

const isExtent = condition => conditionType(condition) === CONDITION_EXTENT;
const isArea = condition => conditionType(condition) === CONDITION_AREA;
const isSpatial = condition => isExtent(condition) || isArea(condition);

export default {
  emits: ['zoom-to-results', 'request-show-on-map', 'area-overlay'],
  data() {
    return {
      // The conditions the rows on screen answer. Null before the first run.
      appliedKey: null,
      // The reader has run a query themselves, so the one automatic tick of
      // "Show on map" has been asked for already.
      askedShowOnMap: false,
    };
  },
  computed: {
    // The draft says something the rows do not answer.
    //
    // No run has landed yet when `appliedKey` is null, either because the
    // preview just opened or because the first read failed. An empty bar is
    // then not a draft to run, but a chip the reader wrote is: the button must
    // offer them the run that answers it.
    queryDirty() {
      const key = conditionsKey(completeConditions(this.query?.conditions ?? []));
      if (this.appliedKey === null) {return key !== conditionsKey([]);}
      return this.appliedKey !== key;
    },
    // The area in effect, as `{ ring, origin }`, or null. `ring` is a closed
    // lon/lat ring. `origin` says what made it — 'extent' for a captured view,
    // 'area' for a hand-drawn shape — because the two draw differently: the
    // outline of a captured extent stands a little inside the box (see
    // maps/QueryAreaOverlay), and a drawn shape sits exactly where it was
    // drawn. One chip at a time, so the first enabled spatial chip is the
    // answer.
    activeArea() {
      const condition = (this.query?.conditions ?? [])
        .find(c => isSpatial(c) && isEnabledCondition(c));
      if (!condition) {return null;}
      if (isArea(condition)) {
        const ring = closedRing(condition.ring);
        return ring && { ring, origin: 'area' };
      }
      const box = normalizeBbox(condition.bbox);
      if (!box) {return null;}
      // A box that wraps the antimeridian is two boxes. The outline follows the
      // half the camera is nearer to, which is the half the reader drew.
      return { ring: ringFromBbox(splitBbox(box)[0]), origin: 'extent' };
    },
    // What the outline draws, as text. The area itself is a new object whenever
    // any chip changes, so watching it would redraw the outline on every
    // keystroke in an unrelated filter. The area has changed when it says
    // something else.
    activeAreaKey() {
      return this.activeArea === null
        ? null
        : JSON.stringify([this.activeArea.origin, this.activeArea.ring]);
    },
  },
  watch: {
    activeAreaKey: {
      immediate: true,
      handler() {
        this.$emit('area-overlay', this.activeArea);
      },
    },
  },
  methods: {
    /**
     * The chip bar emitted a new draft. Nothing is read: the draft is the
     * question, and Run is the asking.
     */
    applyConditions(conditions) {
      this.query = { ...this.query, conditions: this.reconcileAreas(conditions) };
      this.clearRunNotices();
    },

    /**
     * Forget what the last run said about itself.
     *
     * A cost warning and an error belong to the query that raised them. Once
     * the draft says something else neither describes anything: a warning left
     * standing offers "Run anyway" for a run nobody asked for, and an error
     * left standing reports the failure of a query the reader has moved on
     * from. The host overrides this with the notices it actually keeps.
     */
    clearRunNotices() {},

    /**
     * At most one area is in effect. Enabling a second switches the first off,
     * newest wins, because two areas would be an intersection the reader never
     * asked for. A chip switched off or removed leaves the others alone: a
     * preview with no area at all is a preview of the collection, which is a
     * perfectly good thing to ask for.
     *
     * Read from the two lists rather than from a flag, so the same draft always
     * reconciles to the same thing. `conditions` is what the chip bar emitted
     * and `this.query.conditions` is what stood before it.
     */
    reconcileAreas(conditions) {
      const before = this.query?.conditions ?? [];
      const wasOn = new Set(before.filter(c => isSpatial(c) && isEnabledCondition(c)).map(c => c.id));
      const nowOn = conditions.filter(c => isSpatial(c) && isEnabledCondition(c));
      if (nowOn.length < 2) {return conditions;}
      // The one the reader just turned on, else the last in the bar.
      const keep = nowOn.find(c => !wasOn.has(c.id)) ?? nowOn.at(-1);
      return conditions.map(c => (
        isSpatial(c) && isEnabledCondition(c) && c.id !== keep.id ? { ...c, enabled: false } : c
      ));
    },

    // The reader pressed Run. A "Current extent" chip means the view they are
    // looking at now, so the run reads the camera again first: running a box
    // the map has moved away from would answer a question nobody is asking.
    runRequested(options = {}) {
      this.refreshExtentCondition();
      return this.runQuery(options);
    },

    /**
     * Re-capture the camera into the enabled "Current extent" chip, if there is
     * one. Called as a run starts, synchronously, so a map that is mid-move
     * still answers with where it is at this moment. The chip's stored box and
     * its outline (through `activeArea`) both follow, so the box on screen
     * after the run is the box that ran. A drawn area is the reader's own
     * shape and is never recaptured; a chip they switched off asked for
     * nothing and gets nothing.
     */
    refreshExtentCondition() {
      const conditions = this.query?.conditions ?? [];
      const held = conditions.find(c => isExtent(c) && isEnabledCondition(c));
      if (!held) {return;}
      // Through `normalizeBbox`, as in `captureExtent`: a view that crosses
      // the antimeridian keeps its west edge east of its east edge.
      const box = normalizeBbox(this.mapApi?.getBounds?.());
      if (!box) {return;}
      const same = Array.isArray(held.bbox) && held.bbox.length === box.length
        && box.every((v, i) => v === held.bbox[i]);
      if (same) {return;}
      // Not through `applyConditions`: this is part of the run the reader just
      // asked for, not an edit, so it must not clear the notices a forced
      // "Run anyway" is answering.
      this.query = {
        ...this.query,
        conditions: conditions.map(c => (c.id === held.id ? { ...c, bbox: box } : c)),
      };
    },

    /**
     * Ask the page to draw this preview's rows, once.
     *
     * The host calls this when a run truly starts reading, not when the reader
     * presses Run. A run the cost warning holds reads nothing, so ticking the
     * box for it puts the map on a set the reader has not asked for and takes
     * the collection's tiles away for nothing.
     *
     * Once per page, and never after the reader has cleared the box
     * themselves: the box is theirs from the first time they touch it.
     */
    askShowOnMap() {
      if (this.askedShowOnMap) {return;}
      this.askedShowOnMap = true;
      if (!this.showOnMap) {this.$emit('request-show-on-map');}
    },

    // The query the rows now on screen answer. Called by the host when a run
    // lands, so the Run button stops saying "edited".
    markApplied(conditions) {
      this.appliedKey = conditionsKey(completeConditions(conditions));
    },

    /**
     * "Current extent": the box the camera is showing at this moment, taken
     * into a chip. Not a subscription — the map moves on and the chip does not
     * follow it, because the rows answer for the box that was captured and
     * saying otherwise would make the table lie.
     */
    captureExtent() {
      const column = this.geometryColumnForQuery;
      if (!column) {return false;}
      // Through `normalizeBbox` and not `parseBbox`: a view that crosses the
      // antimeridian comes back with its west edge east of its east edge, and
      // the chip holds such a view as it is. See `isCompleteCondition`.
      const box = normalizeBbox(this.mapApi?.getBounds?.());
      if (!box) {return false;}
      // One geometry chip, never a row of them. A capture replaces whatever
      // area stood, extent or drawn: it is the reader saying the area is this
      // one now, and a replace always produces a chip that is in effect.
      const conditions = this.query?.conditions ?? [];
      const held = conditions.find(isSpatial);
      this.applyConditions(held
        ? conditions.map(c => {
          if (c.id !== held.id) {return c;}
          return isExtent(c)
            ? { ...c, column, bbox: box, enabled: true }
            : createExtentCondition(column, box);
        })
        : [...conditions, createExtentCondition(column, box)]);
      return true;
    },

    /**
     * The reader drew a rectangle on the map. `id` names the chip they were
     * editing, or null for a new one. The ring is already closed (see
     * `ringFromBbox`).
     */
    setDrawnArea(ring, id = null) {
      const column = this.geometryColumnForQuery;
      if (!ring || !column) {return false;}
      const conditions = this.query?.conditions ?? [];
      // One geometry chip: the named one, else whatever area stood. Drawing
      // over a captured extent replaces the extent chip, so the bar never
      // holds two areas that would both have to match.
      const held = (id !== null && conditions.find(c => c.id === id))
        || conditions.find(isSpatial);
      this.applyConditions(held
        ? conditions.map(c => {
          if (c.id !== held.id) {return c;}
          return isArea(c)
            ? { ...c, column, ring, enabled: true }
            : createAreaCondition(column, ring);
        })
        : [...conditions, createAreaCondition(column, ring)]);
      return true;
    },

    // The box around the area one chip holds, so re-entering the drawing mode
    // can show the rectangle the reader drew rather than an empty map.
    areaBbox(id) {
      const condition = (this.query?.conditions ?? []).find(c => c.id === id);
      return condition && isArea(condition) ? bboxFromRing(condition.ring) : null;
    },

    // Which feature of the map a row is, and which row a feature is. A row
    // reaches the map as a feature whose id is the row's position in the
    // working set. The GeoParquet preview reads rows from several partitions,
    // so its rows carry a `{ file, index }` identity instead, and it overrides
    // both.
    featureIdForRow(index) {
      return index;
    },
    rowForFeature(id) {
      return id === null || id === undefined ? null : id;
    },
  },
};
