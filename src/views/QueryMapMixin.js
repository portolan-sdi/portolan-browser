// What a page does to keep its map and its data previews describing the same
// thing. The collection page and the item page both hold a map and both hold
// the two previews, so this is their shared half of the linkage; the chips'
// half is QueryChipsMixin, and the timing of the map view is utils/extentSync.
//
// The page is the only place that knows about both sides, so it is where the
// state that belongs to neither preview alone lives:
//
// - "Show on map" is one box for the page, so the one automatic tick it gives
//   is the page's to give. A preview asks with `request-show-on-map`, and the
//   page answers once, and never again after the reader unticks the box.
// - A preview reports its rows on every batch. The page forwards them; whether
//   they go on the map is the layer's decision, which is where the "Show on
//   map" opt-in lives (see StacMapLayer.setQueryRows).
// - The map-view chip follows the map, whoever moved it. Nothing here keeps
//   the page's own moves out of the sync. The loop that would make is cut at
//   the other end: a result never moves the camera. See utils/extentSync.js.
//
// The host page provides `previewFor(format)` and `previewRefs()`, because the
// previews are its own template refs and only it can name them.

import { ringFromBbox } from '../utils/queryBuilder';
import { configuredExtentSyncMode, createExtentSync } from '../utils/extentSync';

export default {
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
      // The map has moved and the reader has not asked for the new area yet.
      // Only ever set in the manual mode; see docs/options.md.
      areaSearchPending: false,
      // A read for the new area is in flight, so the button says so.
      areaSearchBusy: false,
      // The row of a result the pointer is over on the map, by feature id.
      hoveredFeature: null,
      // Whether each preview has the map view in effect, by format.
      extentActive: {},
    };
  },
  created() {
    this.extentSync = createExtentSync({
      mode: configuredExtentSyncMode(),
      apply: () => this.applyMapExtent(),
      onPendingChange: (pending) => { this.areaSearchPending = pending; },
    });
    this.extentSync.setActive(false);
  },
  beforeUnmount() {
    this.extentSync?.destroy();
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

    // A preview reported its loaded rows: a new query, or a batch a scroll
    // appended to the one already drawn.
    onRowsChange(format, payload) {
      this.$refs.mapView?.setQueryRows?.(format, payload);
    },

    // A preview says the reader has applied a filter of their own, so their
    // own rows are what they want to see. The page gives that tick once.
    onRequestShowOnMap() {
      if (this.showQueryOnMap || this.autoShownOnMap || this.showOnMapRefused) {return;}
      this.autoShownOnMap = true;
      this.showQueryOnMap = true;
    },

    // --- The map view -------------------------------------------------------

    // Whether any preview has the map-view chip in effect. The sync costs a
    // read of a file per move, so it runs only while one of them does.
    onExtentState(format, active) {
      this.extentActive = { ...this.extentActive, [format]: Boolean(active) };
      this.extentSync?.setActive(Object.values(this.extentActive).some(Boolean));
    },
    // A preview is gone from the page. Its answer goes with it, or a closed
    // preview keeps the sync running for a chip that is no longer there.
    forgetExtentState(format) {
      if (!(format in this.extentActive)) {return;}
      const next = { ...this.extentActive };
      delete next[format];
      this.extentActive = next;
      this.extentSync?.setActive(Object.values(next).some(Boolean));
    },
    // The map came to rest. In the automatic mode this starts the debounce; in
    // the manual one it raises the "Search this area" button.
    onCameraIdle() {
      this.extentSync?.moved();
    },
    // The "Search this area" button of the manual mode.
    searchThisArea() {
      this.extentSync?.apply();
    },
    async applyMapExtent() {
      const bbox = this.$refs.mapView?.getBoundsArray?.();
      if (!bbox) {return;}
      // Both previews filter by the same view, and each says whether it had an
      // enabled map-view chip to put it in.
      const applied = this.previewRefs().map(preview => preview.applyExtent?.(bbox));
      if (!applied.some(Boolean)) {return;}
      this.areaSearchBusy = true;
      try {
        // A preview that reads answers when its read is done, so the button
        // says "searching" for as long as the search runs.
        // A preview that fails its read says so itself, under its own table.
        // Here it only means that the button stops saying "searching".
        await Promise.all(applied.map(result => (
          result === true ? null : Promise.resolve(result).catch(() => null)
        )));
      } finally {
        this.areaSearchBusy = false;
      }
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
      // The drag that draws the rectangle ends in a map event. The chip must
      // take the rectangle the reader drew, not the view behind it.
      this.extentSync?.setSuspended(true);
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
      this.extentSync?.setSuspended(false);
    },

    // --- Rows and shapes ----------------------------------------------------

    zoomToResults() {
      this.$refs.mapView?.zoomToQueryResult?.();
    },
    // The pointer is over a shape on the map. The previews mark the row.
    onFeatureHover(id) {
      this.hoveredFeature = id ?? null;
    },
    // The pointer is over a row of a preview. The map marks the shape.
    onHighlightFeature(id) {
      this.$refs.mapView?.setQueryFeatureHover?.(id ?? null);
    },
  },
};
