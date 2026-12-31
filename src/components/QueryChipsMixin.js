// What the query bar of a data preview does beyond editing conditions.
//
// The preview holds one working copy and filters it locally, so a chip answers
// as it is typed. So this owns the four things that follow from that:
//
// - What the rows on screen answer. `appliedKey` is that query, and
//   `queryDirty` compares it with the chips.
// - The area. "Current extent" captures the camera as a chip, "Draw an area"
//   turns a dragged rectangle into one, and at most one of them exists — two
//   areas would both have to hold, which is an intersection nobody asked for.
//   Choosing again replaces the chip the bar holds, whichever kind it was. The
//   one in effect is outlined on the map (see maps/QueryAreaOverlay), because
//   an area the reader cannot see is a filter they cannot check.
// - "Show on map". The map keeps showing what the collection publishes until
//   the reader says otherwise. A copy the reader asked for themselves is
//   plainly them asking about their own rows, so this asks the page to tick
//   the box with `request-show-on-map`. The page answers once, and never after
//   they untick it. The copy the preview fetches on open is not such a fetch.
//
// - Whether a chip says something the engine can read. A chip mid-edit is
//   left alone, but one carrying a value the compilers would drop is named,
//   because such a chip otherwise reads as a filter that does nothing.
//
// The host component provides `query` (the query state), `showOnMap`,
// `geometryColumnForQuery`, `mapApi` and `validationError`.

import {
  CONDITION_AREA, CONDITION_EXTENT, areaShapeFields, bboxFromRing, completeConditions,
  conditionGeometry, conditionRings, conditionType, conditionsKey, createAreaCondition,
  createExtentCondition, isEnabledCondition, mergeBoxes, normalizeBbox,
  ringBbox, ringFromBbox, splitBbox, validateConditions,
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
        // Both fields through their one writer, so the ring here is the same
        // ring the chip holds and the drawing tool reopens. `geometry` is the
        // whole shape when the area is more than one ring — a boundary the
        // place search returned — so the outline draws its islands and holes
        // and not just the ring around its largest part.
        const { ring, geometry } = areaShapeFields(conditionGeometry(condition));
        if (!ring) {return null;}
        return { ring, geometry, origin: 'area' };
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
        : JSON.stringify([this.activeArea.origin, this.activeArea.ring, this.activeArea.geometry]);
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
     * The chip bar emitted new conditions. Nothing is read: the host filters
     * the working copy it already holds.
     */
    applyConditions(conditions) {
      const reconciled = this.reconcileAreas(conditions);
      this.query = { ...this.query, conditions: reconciled };
      // After the host has cleared its notices, so this is not cleared with
      // them. A chip answers as it is typed, so the check runs on every edit
      // rather than at a run that no longer exists.
      this.clearRunNotices();
      this.validationError = this.conditionProblem(reconciled);
    },

    /**
     * What to tell the reader about the first condition the engine cannot
     * read, or null when every chip is either finished and sound or still
     * being written.
     *
     * The compilers drop a chip carrying a value they cannot parse, so without
     * this the only sign would be a filter that silently does nothing. See
     * `validateConditions`, which names the chip by its place in the bar.
     */
    conditionProblem(conditions) {
      const problem = validateConditions(conditions);
      if (!problem) {return null;}
      return this.$t(`query.errors.${problem.reason}`, { row: problem.index + 1 });
    },

    /**
     * Forget what the last read said about itself.
     *
     * An error belongs to the query that raised it. Once the chips say
     * something else it describes nothing: it reports the failure of a query
     * the reader has moved on from. The host overrides this with the notices
     * it actually keeps.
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

    /**
     * Ask the page to draw this preview's rows, once.
     *
     * The host calls this when a fetch truly starts reading. Ticking the box
     * for a fetch that reads nothing puts the map on a set the reader has not
     * asked for and takes the collection's tiles away for nothing.
     *
     * Once per page, and never after the reader has cleared the box
     * themselves: the box is theirs from the first time they touch it.
     */
    askShowOnMap() {
      if (this.askedShowOnMap) {return;}
      this.askedShowOnMap = true;
      if (!this.showOnMap) {this.$emit('request-show-on-map');}
    },

    // The query the rows now on screen answer. Called by the host when a read
    // lands, so `queryDirty` compares against it.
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
     * The reader settled on an area: a rectangle or a polygon they drew, or a
     * boundary the place search found. `shape` is anything `areaShapeFields`
     * reads — a closed ring, or a GeoJSON Polygon/MultiPolygon. `id` names the
     * chip they were editing, or null for a new one.
     *
     * `name` is what to call the area: the place's own name for a boundary the
     * search found, and null for a shape drawn by hand. Left out altogether, a
     * name the chip already carries stands — which is what reshaping a boundary
     * is, a reader adjusting the area they named, not a new area. A shape drawn
     * over the chip passes null and the name goes with the shape it belonged to.
     *
     * Both shape fields of the chip are rewritten together, through the one
     * writer that owns them: setting `ring` alone would leave the shape of a
     * boundary the reader has replaced standing in `geometry`, and the table
     * would answer for it.
     */
    setDrawnArea(shape, id = null, name) {
      const column = this.geometryColumnForQuery;
      const fields = areaShapeFields(shape ?? null);
      if (!fields.ring || !column) {return false;}
      const conditions = this.query?.conditions ?? [];
      // One geometry chip: the named one, else whatever area stood. Drawing
      // over a captured extent replaces the extent chip, so the bar never
      // holds two areas that would both have to match.
      const held = (id !== null && conditions.find(c => c.id === id))
        || conditions.find(isSpatial);
      // Undefined keeps what the chip is called; a name given, null included,
      // replaces it. See the note above.
      const named = name === undefined ? {} : { name: name ?? null };
      this.applyConditions(held
        ? conditions.map(c => {
          if (c.id !== held.id) {return c;}
          return isArea(c)
            ? { ...c, column, ...fields, ...named, enabled: true }
            : createAreaCondition(column, shape, name ?? null);
        })
        : [...conditions, createAreaCondition(column, shape, name ?? null)]);
      return true;
    },

    // The box around the area one chip holds, so re-entering the drawing mode
    // can show the rectangle the reader drew rather than an empty map. Over
    // every part of the shape, so the box round a boundary holds its islands.
    areaBbox(id) {
      const condition = (this.query?.conditions ?? []).find(c => c.id === id);
      if (!condition || !isArea(condition)) {return null;}
      const rings = conditionRings(condition);
      return rings.length === 1
        ? bboxFromRing(rings[0])
        : normalizeBbox(rings.map(ringBbox).reduce(mergeBoxes, null));
    },

    // The id of the area chip the bar holds, or null. One geometry chip at a
    // time, so there is at most one — see `reconcileAreas`.
    areaChipId() {
      return (this.query?.conditions ?? []).find(isArea)?.id ?? null;
    },

    /**
     * The area one chip holds, as the shape the editing tool takes: a GeoJSON
     * Polygon or MultiPolygon in lon/lat, or null when the chip holds none.
     */
    areaGeometryFor(id) {
      const condition = (this.query?.conditions ?? []).find(c => c.id === id);
      return condition && isArea(condition) ? conditionGeometry(condition) : null;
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
