// What a page does to keep its map and its data previews describing the same
// thing. The collection page and the item page both hold a map and both hold
// the two previews, so this is their shared half of the linkage; the chips'
// half is QueryChipsMixin.
//
// The page is the only place that knows about both sides, so it is where the
// state that belongs to neither preview alone lives:
//
// - "Show on map" is one box for the page, so the one automatic tick it gives
//   is the page's to give. A preview asks with `request-show-on-map` on the
//   reader's first Run, and the page answers once, and never again after the
//   reader unticks the box.
// - A preview reports its working set when a run lands. The page forwards it;
//   whether it goes on the map is the layer's decision, which is where the
//   "Show on map" opt-in lives (see StacMapLayer.setQueryRows).
// - The area a preview filters by is outlined on the map. The preview owns the
//   chip; the page owns the map, so it owns the outline.
//
// Nothing here follows the camera. The map is where the reader is looking, and
// the rows are the answer to a question they asked: the two move apart, and
// that is honest. "Current extent" is how the two are joined, once, by them.
//
// The host page provides `previewFor(format)` and `previewRefs()`, because the
// previews are its own template refs and only it can name them.

import { ringFromBbox } from '../utils/queryBuilder';

// Whether a drawn shape is the four numbers of a box, which is what the
// rectangle tool hands over. A polygon arrives as GeoJSON.
function isBbox(shape) {
  return Array.isArray(shape) && shape.length === 4 && shape.every(Number.isFinite);
}

export default {
  created() {
    // The working set of a preview that reported before the map was ready.
    // Not reactive: nothing renders it.
    this._pendingRows = null;
    this._pendingRowsTimer = null;
  },
  data() {
    return {
      // The "Show on map" box of the data previews, which both previews share.
      showQueryOnMap: false,
      // The map draws a query result now, in place of the tiles.
      mapShowsQuery: false,
      // The page has given its one automatic tick of the box, or the reader has
      // unticked it. Either way the box is theirs alone from then on.
      autoShownOnMap: false,
      showOnMapRefused: false,
      // The map is in its drawing mode for one of the previews: which preview
      // asked, which of its chips is being drawn (null for a new one), and
      // which tool is armed.
      drawing: false,
      drawingSource: null,
      drawingFor: null,
      drawingTool: null,
      // The map is in its editing mode for one of the previews: which preview
      // asked, and which of its chips is being reshaped.
      editing: false,
      editingSource: null,
      editingFor: null,
      // The row of a result the pointer is over on the map, by feature id.
      hoveredFeature: null,
      // The preview the hovered shape belongs to, so the other one does not
      // mark a row of its own that happens to share the id.
      hoveredFormat: null,
    };
  },
  computed: {
    // What each column means, by name, from the entity's `table:columns`.
    // The previews hand it to the table, which shows a description as the
    // tooltip of its column header.
    columnDescriptions() {
      const columns = this.data?.getMetadata?.('table:columns') ?? this.data?.['table:columns'];
      if (!Array.isArray(columns)) {return {};}
      const described = {};
      for (const column of columns) {
        if (typeof column?.name === 'string' && typeof column.description === 'string') {
          described[column.name] = column.description;
        }
      }
      return described;
    },
  },
  watch: {
    // The box went off, and nothing here switches it off, so the reader did.
    // They have said what they want to see, and the page does not argue.
    showQueryOnMap(value) {
      if (!value) {this.showOnMapRefused = true;}
    },
  },
  methods: {
    // --- The rows of a preview ---------------------------------------------

    // A preview reported the working set a run produced. MapView loads as its
    // own chunk, which can resolve after the first run lands, so a set that
    // arrives before the map waits for it.
    onRowsChange(format, payload) {
      if (this.$refs.mapView?.setQueryRows) {
        this.$refs.mapView.setQueryRows(format, payload);
        return;
      }
      this._pendingRows = { format, payload };
      this.sendPendingRows();
    },
    sendPendingRows(tries = 40) {
      clearTimeout(this._pendingRowsTimer);
      if (!this._pendingRows) {return;}
      const map = this.$refs.mapView;
      if (map?.setQueryRows) {
        const { format, payload } = this._pendingRows;
        this._pendingRows = null;
        map.setQueryRows(format, payload);
      } else if (tries > 0) {
        this._pendingRowsTimer = setTimeout(() => this.sendPendingRows(tries - 1), 50);
      } else {
        this._pendingRows = null;
      }
    },
    stopPendingRows() {
      clearTimeout(this._pendingRowsTimer);
      this._pendingRows = null;
    },

    // A preview says the reader ran a query of their own, so their own rows are
    // what they want to see. The page gives that tick once.
    onRequestShowOnMap() {
      if (this.showQueryOnMap || this.autoShownOnMap || this.showOnMapRefused) {return;}
      this.autoShownOnMap = true;
      this.showQueryOnMap = true;
    },

    // --- The area a preview filters by --------------------------------------

    // The outline of the area one preview's enabled chip holds, as
    // `{ ring, origin }`, or null when it has none. Drawn for exactly as long
    // as the chip is in effect. The origin rides along because only a captured
    // extent draws inset: a hand-drawn area sits where it was drawn.
    onAreaOverlay(format, area) {
      this.$refs.mapView?.setQueryArea?.(
        format, area?.ring ?? null, area?.origin, area?.geometry ?? null,
      );
    },
    // A preview is gone from the page, and its outline goes with it.
    forgetArea(format) {
      this.$refs.mapView?.setQueryArea?.(format, null);
    },

    // --- Drawing an area ----------------------------------------------------

    /**
     * The reader asked to draw an area, or to stop drawing one.
     *
     * `request` is `{ id, tool }`: `id` is the chip they want to redraw, or
     * null for a new area, and `tool` is 'rectangle' or 'polygon'. A null tool
     * is the reader asking to leave the mode, which is also what asking for the
     * tool that is already armed means — the chip bar words that entry as
     * "Cancel drawing".
     */
    startDraw(format, request = {}) {
      const { id = null, tool = 'rectangle' } = request ?? {};
      if (tool === 'edit') {
        // Reshaping while the draw tool is armed leaves the page in its drawing
        // mode forever otherwise: MapView.stopAreaDraw tears the tool down
        // without it emitting a cancel, so nothing else clears the flag.
        this.cancelDraw();
        this.toggleEdit(format, id);
        return;
      }
      if (this.drawing && (tool === null || tool === this.drawingTool)) {
        this.cancelDraw();
        return;
      }
      // Drawing a new shape replaces the one being reshaped, so the editor
      // comes off rather than leaving its handles over an area that is going.
      this.stopEdit();
      this.drawingSource = format;
      this.drawingFor = id ?? null;
      this.drawingTool = tool ?? 'rectangle';
      // A rectangle resumes from the box the chip holds; a polygon starts
      // clean, because the map cannot put the reader back mid-ring.
      const bbox = id === null || this.drawingTool !== 'rectangle'
        ? null
        : (this.previewFor(format)?.areaBbox?.(id) ?? null);
      this.drawing = true;
      this.$refs.mapView?.startAreaDraw?.(bbox, this.drawingTool);
    },
    cancelDraw() {
      // The preview is told now and not through a watcher on `drawing`: a
      // watcher runs a tick later, and `filterToArea` cancels the draw and
      // hands the area over within the one tick. See
      // ParquetViewer.onDrawCancelled.
      const preview = this.drawingSource ? this.previewFor(this.drawingSource) : null;
      this.endDraw();
      this.$refs.mapView?.stopAreaDraw?.();
      preview?.onDrawCancelled?.();
    },
    /**
     * The reader finished a shape. The rectangle tool hands over a lon/lat box
     * and the polygon tool a GeoJSON Polygon; both become the one area chip the
     * bar holds.
     */
    onAreaDrawn(shape) {
      const preview = this.previewFor(this.drawingSource);
      const id = this.drawingFor;
      this.endDraw();
      const drawn = isBbox(shape) ? ringFromBbox(shape) : shape;
      // Null, and not left out: a shape drawn over the chip that held a named
      // boundary is a new area, and the name of the old one must go with it.
      // Reshaping that boundary keeps the name — see `onAreaEdited`.
      if (drawn) {preview?.setDrawnArea?.(drawn, id, null);}
    },
    endDraw() {
      this.drawing = false;
      this.drawingSource = null;
      this.drawingFor = null;
      this.drawingTool = null;
    },

    // --- An area the reader searched for ------------------------------------

    /**
     * Which preview a searched area belongs to: the first on the page that can
     * be filtered by area at all. A page holds at most one table a reader is
     * working on, and an area is one question about one table.
     */
    previewFormatForArea() {
      for (const format of ['parquet', 'iceberg']) {
        if (this.previewFor(format)?.geometryColumnForQuery) {return format;}
      }
      return null;
    },

    /**
     * "Filter table to this area": the boundary the reader picked becomes the
     * one area chip, exactly as a drawn shape does.
     *
     * The rows it answers for are the rows that *meet* the area, not the rows
     * wholly inside it: a river that reaches into a region is a row of that
     * region. The chip bar's own wording says so.
     *
     * `name` is the place's own name, which the chip takes as its label: a
     * reader who searched for Bern gets a chip that says Bern, where every
     * other area the bar holds can only be called the area it is.
     */
    filterToArea(shape, name = null) {
      const format = this.previewFormatForArea();
      if (!format || !shape) {return false;}
      this.stopEdit();
      this.cancelDraw();
      return Boolean(this.previewFor(format)?.setDrawnArea?.(shape, null, name ?? null));
    },

    /**
     * "Edit shape": the boundary becomes the chip first, and the handles open
     * on it. A reader adjusting a boundary before filtering by it is adjusting
     * a filter they can see the effect of, which is the point.
     */
    editSearchArea(shape, name = null) {
      const format = this.previewFormatForArea();
      if (!this.filterToArea(shape, name)) {return;}
      const id = this.previewFor(format)?.areaChipId?.() ?? null;
      if (id !== null) {this.toggleEdit(format, id);}
    },

    // --- Reshaping an area --------------------------------------------------

    /**
     * The reader asked to reshape the area a chip holds, or to stop. `id` names
     * the chip; without a shape there is nothing to reshape and nothing
     * happens, which is what a captured extent is.
     */
    toggleEdit(format, id = null) {
      if (this.editing) {
        this.stopEdit();
        return;
      }
      const shape = this.previewFor(format)?.areaGeometryFor?.(id) ?? null;
      if (!shape) {return;}
      this.editing = true;
      this.editingSource = format;
      this.editingFor = id;
      this.$refs.mapView?.startAreaEdit?.(shape, format);
    },

    /**
     * The reader moved a vertex. The reshaped geometry replaces the shape the
     * chip holds, and the table answers for it at once — the map coalesces a
     * flurry of edits before this is called at all.
     */
    onAreaEdited(shape) {
      if (!this.editing) {return;}
      this.previewFor(this.editingSource)?.setDrawnArea?.(shape, this.editingFor);
    },

    // The map says the editing mode is over, or the page ends it.
    onEditEnded() {
      this.editing = false;
      this.editingSource = null;
      this.editingFor = null;
    },
    stopEdit() {
      if (!this.editing) {return;}
      // The map flushes the last coalesced edit as it stops, and onAreaEdited
      // drops a shape once `editing` is false, so the teardown comes first.
      // onEditEnded is idempotent, so the map's own edit-ended event, which
      // arrives during this call, costs nothing.
      this.$refs.mapView?.stopAreaEdit?.();
      this.onEditEnded();
    },

    // --- Rows and shapes ----------------------------------------------------

    zoomToResults() {
      this.$refs.mapView?.zoomToQueryResult?.();
    },
    // The pointer is over a shape on the map. The preview that owns it marks
    // the row.
    onFeatureHover(id, format = null) {
      this.hoveredFeature = id ?? null;
      this.hoveredFormat = id === null || id === undefined ? null : format;
    },
    // The id to hand one preview: its own, or nothing.
    hoveredFeatureFor(format) {
      return this.hoveredFormat === format ? this.hoveredFeature : null;
    },
    // The pointer is over a row of a preview. The map marks the shape.
    onHighlightFeature(id) {
      this.$refs.mapView?.setQueryFeatureHover?.(id ?? null);
    },
  },
};
