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

export default {
  created() {
    // The working set of a preview that reported before the map was ready.
    // Not reactive: nothing renders it.
    this._pendingRows = null;
    this._pendingRowsTimer = null;
    // The last selection the Zarr store drawer emitted, and the retry that
    // waits for the map's chunk to load. See onZarrSelection.
    this._zarrSelection = null;
    this._zarrSelectionTimer = null;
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
      // asked, and which of its chips is being drawn (null for a new one).
      drawing: false,
      drawingSource: null,
      drawingFor: null,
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
    // Called from both views' `beforeUnmount`. The name used to fit: it
    // cleared only the rows retry. It now also clears the Zarr selection
    // retry below, so it is named for what it stops waiting for — the map —
    // rather than for one of the two things it used to be.
    stopPendingMapRetries() {
      clearTimeout(this._pendingRowsTimer);
      this._pendingRows = null;
      clearTimeout(this._zarrSelectionTimer);
    },

    // A preview says the reader ran a query of their own, so their own rows are
    // what they want to see. The page gives that tick once.
    onRequestShowOnMap() {
      if (this.showQueryOnMap || this.autoShownOnMap || this.showOnMapRefused) {return;}
      this.autoShownOnMap = true;
      this.showQueryOnMap = true;
    },

    // --- The Zarr store drawer ----------------------------------------------

    // The reader picked a variable, or moved a pin, in the store drawer. The
    // drawer reads metadata and the map holds the layers, so the page is what
    // joins them — the same shape as `rows-change` above.
    //
    // MapView loads as its own chunk, and the drawer emits its first selection
    // as soon as it mounts, so the map may not be there yet. The selection is
    // the whole state (not a delta), so the last one is all that has to be
    // kept, and it is re-sent when the map turns up.
    onZarrSelection(selection) {
      this._zarrSelection = selection;
      this.sendZarrSelection();
    },
    sendZarrSelection(tries = 40) {
      clearTimeout(this._zarrSelectionTimer);
      if (!this._zarrSelection) {return;}
      const map = this.$refs.mapView;
      if (map?.setZarrSelection) {
        map.setZarrSelection(this._zarrSelection);
      } else if (tries > 0) {
        this._zarrSelectionTimer = setTimeout(() => this.sendZarrSelection(tries - 1), 50);
      }
    },

    // --- The area a preview filters by --------------------------------------

    // The outline of the area one preview's enabled chip holds, as
    // `{ ring, origin }`, or null when it has none. Drawn for exactly as long
    // as the chip is in effect. The origin rides along because only a captured
    // extent draws inset: a hand-drawn area sits where it was drawn.
    onAreaOverlay(format, area) {
      this.$refs.mapView?.setQueryArea?.(format, area?.ring ?? null, area?.origin);
    },
    // A preview is gone from the page, and its outline goes with it.
    forgetArea(format) {
      this.$refs.mapView?.setQueryArea?.(format, null);
    },

    // --- Drawing an area ----------------------------------------------------

    // The reader asked to draw an area, or to stop drawing one. `id` is the
    // chip they want to redraw, or null for a new area.
    startDraw(format, id = null) {
      if (this.drawing) {
        this.cancelDraw();
        return;
      }
      this.drawingSource = format;
      this.drawingFor = id ?? null;
      const bbox = id === null ? null : (this.previewFor(format)?.areaBbox?.(id) ?? null);
      this.drawing = true;
      this.$refs.mapView?.startAreaDraw?.(bbox);
    },
    cancelDraw() {
      this.endDraw();
      this.$refs.mapView?.stopAreaDraw?.();
    },
    onAreaDrawn(bbox) {
      const preview = this.previewFor(this.drawingSource);
      const id = this.drawingFor;
      this.endDraw();
      const ring = ringFromBbox(bbox);
      if (ring) {preview?.setDrawnArea?.(ring, id);}
    },
    endDraw() {
      this.drawing = false;
      this.drawingSource = null;
      this.drawingFor = null;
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
