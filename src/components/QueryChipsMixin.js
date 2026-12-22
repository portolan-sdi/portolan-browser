// What the chip bar of a data preview does beyond editing conditions: the
// three places where a chip and the map are the same statement seen twice.
//
// - The map view. The "Map view" chip holds the box the query filters by, and
//   the map moves, so `applyExtent` puts the new box in the chip and reads the
//   file again. The page owns the timing (see utils/extentSync.js); this owns
//   the chip.
// - A drawn area. `setDrawnArea` turns the rectangle the reader dragged on the
//   map into an `area` chip. An area and the map view filter the same column by
//   the same kind of shape, so one is in effect at a time: adding an area
//   switches the map-view chip off, and removing it switches that chip back on.
//   See `reconcileArea`, which is the whole of that bargain.
// - "Show on map". The map keeps showing what the collection publishes until
//   the reader says otherwise. The first finished filter they apply themselves
//   is plainly them asking about their own rows, so this asks the page to tick
//   the box with `request-show-on-map`. The page answers, because the box is
//   one box for the page and the one automatic tick is the page's to give. See
//   QueryMapMixin.
//
// The default query is none of these. It is the preview's doing and not the
// reader's, so it never switches the box on. Neither does a chip the reader
// has started and not finished: a column with no value yet filters nothing.
//
// The host component provides `query` (the query state), `showOnMap`, `open`,
// `runQuery()`, and `geometryColumnForQuery`.

import {
  CONDITION_AREA, CONDITION_EXTENT, bboxFromRing, completeConditions, conditionType,
  conditionsKey, createAreaCondition, isEnabledCondition, normalizeBbox, userConditions,
} from '../utils/queryBuilder';

const isExtent = condition => conditionType(condition) === CONDITION_EXTENT;
const isArea = condition => conditionType(condition) === CONDITION_AREA;
const extentOn = condition => isExtent(condition) && isEnabledCondition(condition);
const areaOn = condition => isArea(condition) && isEnabledCondition(condition);

export default {
  emits: ['extent-state', 'zoom-to-results', 'request-show-on-map'],
  data() {
    return {
      // The query the map's own move produced, by its conditions. The rows of
      // that query must not move the map again: the camera is where the reader
      // put it, and this result is the answer for where that is. Held by query
      // and not as a flag, so the next query the reader runs is free to zoom.
      viewOnlyQueryKey: null,
    };
  },
  computed: {
    // The map view is in effect: the preview is open and the chip that holds it
    // is enabled. The page syncs the chip with the map only while this holds.
    extentActive() {
      if (!this.open) {return false;}
      return (this.query?.conditions ?? []).some(extentOn) || this.canAdoptExtent;
    },
    // Whether this preview would take a map-view chip it does not have yet.
    // A preview that learns its geometry column from its first read has no
    // chip to follow the map with, and the page would stop watching the map
    // before the preview could ask for one. Overridden by such a preview.
    canAdoptExtent() {
      return false;
    },
    // Whether the rows of the query running now came from the map moving.
    viewOnlyChange() {
      return this.viewOnlyQueryKey !== null
        && this.viewOnlyQueryKey === conditionsKey(this.query?.conditions ?? []);
    },
  },
  watch: {
    extentActive: {
      immediate: true,
      handler(active) {
        this.$emit('extent-state', active);
      },
    },
    // Setting the box is the reader asking to see the rows, so the map zooms to
    // them even if the last thing they did was pan it.
    showOnMap(value) {
      if (value) {this.viewOnlyQueryKey = null;}
    },
  },
  methods: {
    // The chip bar emitted a new list of conditions. Everything a reader's own
    // edit implies happens here, and nowhere else: a programmatic change —
    // `applyExtent` — deliberately goes around it.
    applyConditions(conditions) {
      const next = this.reconcileArea(conditions);
      // Asked about what the chip bar emitted, not about what reconcileArea
      // made of it: a chip this switched on is not a chip the reader ticked.
      this.maybeAutoShowOnMap(next, conditions);
      // The reader changed the query itself, so its result is worth a zoom.
      this.viewOnlyQueryKey = null;
      this.query = { ...this.query, conditions: next };
      return this.runQuery();
    },

    /**
     * An area and the map view filter the same column by the same kind of
     * shape, so one of them is in effect at a time. The reader's newest move
     * wins: drawing an area switches the map-view chip off, and re-ticking the
     * map-view chip switches the area off. When the one in effect goes off,
     * whether the reader removed the chip or only unticked it, the other comes
     * back, because a preview with no spatial filter at all answers about a
     * file and not about a map.
     *
     * Read from the two lists and not from a flag of its own, so the same
     * conditions always reconcile to the same thing. `conditions` is what the
     * chip bar emitted and `this.query.conditions` is what stood before it.
     */
    reconcileArea(conditions) {
      const before = this.query?.conditions ?? [];
      const hadArea = before.some(areaOn);
      const hasArea = conditions.some(areaOn);
      const hasExtent = conditions.some(extentOn);
      if (hasArea && hasExtent) {
        const drewArea = !hadArea;
        return conditions.map((c) => {
          if (drewArea && isExtent(c)) {return { ...c, enabled: false };}
          if (!drewArea && isArea(c)) {return { ...c, enabled: false };}
          return c;
        });
      }
      if (!hasArea && !hasExtent && hadArea) {
        return conditions.map(c => (isExtent(c) ? { ...c, enabled: true } : c));
      }
      return conditions;
    },

    /**
     * The reader applied a filter of their own, so ask the page to show their
     * rows. A filter of their own is a finished one they added, or the map-view
     * chip ticked back on by hand. The extent-only state a preview opens in is
     * neither, and neither is a chip they have only started: picking a column
     * from "Add filter" leaves a chip with no value, which filters nothing.
     *
     * `emitted` is what the chip bar sent, before reconcileArea touched it.
     */
    maybeAutoShowOnMap(conditions, emitted = conditions) {
      if (this.showOnMap) {return;}
      const added = completeConditions(userConditions(conditions)).length > 0;
      const ticked = emitted.some(extentOn)
        && (this.query?.conditions ?? []).some(c => isExtent(c) && !isEnabledCondition(c));
      if (!added && !ticked) {return;}
      this.$emit('request-show-on-map');
    },

    /**
     * The map settled somewhere else. Put its view in the map-view chip and
     * read the file again. Returns whether that happened: it does not when
     * there is no such chip, when it is switched off, or when the box has not
     * actually changed.
     *
     * Not through `applyConditions`: the reader moved a map, they did not add a
     * filter, so this must not switch "Show on map" on for them.
     */
    applyExtent(bbox) {
      // Through `normalizeBbox` and not `parseBbox`: the map hands back a view
      // that crosses the antimeridian as a west edge east of its east edge, and
      // the chip holds such a view as it is. See `isCompleteCondition`.
      const box = normalizeBbox(bbox);
      if (!box) {return false;}
      const conditions = this.query?.conditions ?? [];
      const index = conditions.findIndex(extentOn);
      // No chip to put the view in. A preview that is still waiting for one
      // takes this view as its first. See `canAdoptExtent`.
      if (index === -1) {return this.adoptExtent(box);}
      const current = normalizeBbox(conditions[index].bbox);
      if (current && current.every((value, i) => value === box[i])) {return false;}
      const next = conditions.map((c, i) => (i === index ? { ...c, bbox: box } : c));
      this.viewOnlyQueryKey = conditionsKey(next);
      this.query = { ...this.query, conditions: next };
      // The read itself, so the page can say "searching" for as long as it
      // runs. A preview whose runQuery answers nothing still reports that it
      // applied the view.
      return this.runQuery() ?? true;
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
      const editing = id !== null && conditions.some(c => c.id === id);
      this.applyConditions(editing
        ? conditions.map(c => (c.id === id ? { ...c, column, ring, enabled: true } : c))
        : [...conditions, createAreaCondition(column, ring)]);
      return true;
    },

    // Take this view as the map-view chip this preview did not have. Answers
    // false unless the preview overrides it, which only a preview that can
    // learn its geometry column late does.
    adoptExtent() {
      return false;
    },

    // The box around the area one chip holds, so re-entering the drawing mode
    // can show the rectangle the reader drew rather than an empty map.
    areaBbox(id) {
      const condition = (this.query?.conditions ?? []).find(c => c.id === id);
      return condition && isArea(condition) ? bboxFromRing(condition.ring) : null;
    },

    // Which feature of the map a row is, and which row a feature is. A row
    // reaches the map as a feature whose id is the row's position in the
    // result, which is the position in the table for every preview that does
    // not reorder the rows it read. The GeoParquet preview does (it filters, so
    // its rows sit elsewhere in the file) and overrides both.
    featureIdForRow(index) {
      return index;
    },
    rowForFeature(id) {
      return id === null || id === undefined ? null : id;
    },
  },
};
