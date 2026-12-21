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
//   the reader says otherwise — but the first filter they apply themselves is
//   plainly them asking about their own rows, so it turns the box on. Once per
//   preview: `autoShownOnMap` means they have had their one, and a box they
//   then switch off stays off.
//
// The default query is none of these. It is the preview's doing and not the
// reader's, so it never switches the box on.
//
// The host component provides `query` (the query state), `showOnMap`, `open`,
// `runQuery()`, and `geometryColumnForQuery`.

import {
  CONDITION_AREA, CONDITION_EXTENT, bboxFromRing, conditionType, createAreaCondition,
  isEnabledCondition, parseBbox, userConditions,
} from '../utils/queryBuilder';

const isExtent = condition => conditionType(condition) === CONDITION_EXTENT;
const isArea = condition => conditionType(condition) === CONDITION_AREA;

export default {
  emits: ['extent-state', 'zoom-to-results'],
  data() {
    return {
      // The reader has had the one automatic "Show on map" this preview gives.
      autoShownOnMap: false,
      // The map-view chip is off because an area is drawn, so removing the area
      // is what switches it back on — and a chip the reader switched off
      // themselves is left alone.
      extentOffForArea: false,
      // The last thing that changed the query was the map moving, so the rows
      // that come back must not move the map again. The reader placed the
      // camera; a query they did not run is no reason to take it from them.
      viewOnlyChange: false,
    };
  },
  computed: {
    // The map view is in effect: the preview is open and the chip that holds it
    // is enabled. The page syncs the chip with the map only while this holds.
    extentActive() {
      return Boolean(this.open) && (this.query?.conditions ?? []).some(c => isExtent(c) && isEnabledCondition(c));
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
      if (value) {this.viewOnlyChange = false;}
    },
  },
  methods: {
    // The chip bar emitted a new list of conditions. Everything a reader's own
    // edit implies happens here, and nowhere else: a programmatic change —
    // `applyExtent` — deliberately goes around it.
    applyConditions(conditions) {
      const next = this.reconcileArea(conditions);
      this.maybeAutoShowOnMap(next);
      // The reader changed the query itself, so its result is worth a zoom.
      this.viewOnlyChange = false;
      this.query = { ...this.query, conditions: next };
      this.runQuery();
    },

    // An area and the map view must not filter the same column at once, and
    // neither may silently win. The one the reader just drew wins; when it
    // goes, the map view comes back.
    reconcileArea(conditions) {
      const hasArea = conditions.some(isArea);
      if (hasArea && !this.extentOffForArea) {
        // Only a chip that is on now is a chip this switches off. One the
        // reader switched off themselves is not ours to switch back on later.
        if (!conditions.some(c => isExtent(c) && isEnabledCondition(c))) {return conditions;}
        this.extentOffForArea = true;
        return conditions.map(c => (isExtent(c) ? { ...c, enabled: false } : c));
      }
      if (!hasArea && this.extentOffForArea) {
        this.extentOffForArea = false;
        return conditions.map(c => (isExtent(c) ? { ...c, enabled: true } : c));
      }
      return conditions;
    },

    // The reader applied a filter of their own, so the map shows their rows.
    // A filter of their own is one they added, or the map-view chip switched
    // back on by hand. The extent-only state a preview opens in is neither.
    maybeAutoShowOnMap(conditions) {
      if (this.autoShownOnMap || this.showOnMap) {return;}
      const added = userConditions(conditions).length > 0;
      const extentOn = conditions.some(c => isExtent(c) && isEnabledCondition(c));
      const extentWasOff = (this.query?.conditions ?? []).some(c => isExtent(c) && !isEnabledCondition(c));
      if (!added && !(extentOn && extentWasOff)) {return;}
      this.autoShownOnMap = true;
      this.$emit('update:showOnMap', true);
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
      const box = parseBbox(bbox);
      if (!box) {return false;}
      const conditions = this.query?.conditions ?? [];
      const index = conditions.findIndex(c => isExtent(c) && isEnabledCondition(c));
      if (index === -1) {return false;}
      const current = parseBbox(conditions[index].bbox);
      if (current && current.every((value, i) => value === box[i])) {return false;}
      this.viewOnlyChange = true;
      this.query = {
        ...this.query,
        conditions: conditions.map((c, i) => (i === index ? { ...c, bbox: box } : c)),
      };
      this.runQuery();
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
      const editing = id !== null && conditions.some(c => c.id === id);
      this.applyConditions(editing
        ? conditions.map(c => (c.id === id ? { ...c, column, ring, enabled: true } : c))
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
