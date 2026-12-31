/**
 * The outline of the area a query filters by, drawn on the map for as long as
 * the chip that holds it is enabled.
 *
 * A reader who asks for "the current extent" has asked a question about a box
 * they can no longer see: the camera moves on, and nothing on the map says
 * which area the rows answer for. So the box is drawn, dashed, like the
 * rectangle a drag draws (see BboxDrawInteraction) — the same shape language
 * for the same kind of thing, with its own source so the two can be on the map
 * at once.
 *
 * The overlay owns no state beyond the ring it was last given. The chip is the
 * state: `setRing(null)` when the chip goes off or away, and the ring again
 * when it comes back.
 */

/**
 * How far the outline sits inside the area it stands for, as a share of that
 * area's own span, per side.
 *
 * "Current extent" captures the box the camera is showing, so a faithful
 * outline lands on the frame of the map and reads as a focus ring around the
 * canvas rather than as a shape in the data. A few per cent in is unmistakably
 * a rectangle on the map. The inset is the drawing's alone: the chip keeps the
 * box it captured, and the rows answer for that box.
 *
 * The inset belongs to a captured extent and to nothing else. A hand-drawn
 * area is already a shape in the data, at a place the reader chose, and an
 * inset would put its outline beside the rectangle they drew. See `setRing`.
 */
export const AREA_INSET = 0.04;

/** Round to the millionth of a degree: a tenth of a metre, and a short number. */
const round = value => Math.round(value * 1e6) / 1e6;

/**
 * The ring to draw for `ring`: the same shape, pulled in towards its own
 * centre by `inset` of its span on every side. A ring with no width or height
 * of its own, or one too short to be a ring, is drawn as it came.
 */
export function insetRing(ring, inset = AREA_INSET) {
  if (!Array.isArray(ring) || ring.length < 4) {return ring;}
  const xs = ring.map(position => position?.[0]);
  const ys = ring.map(position => position?.[1]);
  if (![...xs, ...ys].every(Number.isFinite)) {return ring;}
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  if (maxX - minX <= 0 || maxY - minY <= 0) {return ring;}
  const centreX = (minX + maxX) / 2, centreY = (minY + maxY) / 2;
  const scale = 1 - inset * 2;
  return ring.map(([x, y]) => [
    round(centreX + (x - centreX) * scale),
    round(centreY + (y - centreY) * scale),
  ]);
}

/**
 * How the outline of a committed area is drawn: the dashed blue of the
 * rectangle a drag draws, which is this browser's one shape language for an
 * area a query answers for.
 */
export const AREA_PAINT = {
  fillColor: '#4163cc', fillOpacity: 0.08,
  lineColor: '#4163cc', lineWidth: 2, lineDasharray: [2, 2],
};

/**
 * How the outline of a place the reader has only *looked at* is drawn: the
 * same dashes, thinner and grey, with barely any fill.
 *
 * It has to be the same shape language — it is the same kind of thing, the
 * boundary of an area — and it must not read as a filter that is already in
 * effect, because nothing has been filtered yet. Grey against blue says
 * "this is what you would get", and the two can be on the map together while a
 * reader searches for a second area to replace the first.
 */
export const PREVIEW_PAINT = {
  fillColor: '#6c757d', fillOpacity: 0.05,
  lineColor: '#6c757d', lineWidth: 1.5, lineDasharray: [2, 2],
};

export default class QueryAreaOverlay {
  constructor(map, { sourceId = 'query-area-source', paint = AREA_PAINT } = {}) {
    this.map = map;
    this._paint = paint;
    this._sourceId = sourceId;
    this._fillLayerId = `${sourceId}-fill`;
    this._lineLayerId = `${sourceId}-line`;
    this._ring = null;
    this._geometry = null;
    this._origin = 'extent';
  }

  // The layers go on top of whatever draws now, so a filled vector layer
  // cannot hide the outline of the area it was filtered by. A layer the map
  // gains later still lands above them, so see `raise`.
  _ensureLayers() {
    if (!this.map?.getSource) {return false;}
    if (this.map.getSource(this._sourceId)) {return true;}
    this.map.addSource(this._sourceId, {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    });
    const paint = this._paint ?? AREA_PAINT;
    this.map.addLayer({
      id: this._fillLayerId,
      type: 'fill',
      source: this._sourceId,
      paint: { 'fill-color': paint.fillColor, 'fill-opacity': paint.fillOpacity },
    });
    this.map.addLayer({
      id: this._lineLayerId,
      type: 'line',
      source: this._sourceId,
      paint: {
        'line-color': paint.lineColor,
        'line-width': paint.lineWidth,
        'line-dasharray': paint.lineDasharray,
      },
    });
    return true;
  }

  /**
   * The ring to outline, as closed lon/lat positions, or null for none.
   *
   * `origin` says where the ring came from: `'extent'` for a captured view,
   * which is drawn inset (see `AREA_INSET`), or `'area'` for a hand-drawn
   * shape, which is drawn exactly where the reader drew it. The ring is kept
   * as it came either way, so a later `restore()` insets a captured ring once
   * rather than the drawing again.
   *
   * `geometry` is the whole shape the ring stands for — a GeoJSON Polygon or
   * MultiPolygon — when the area is more than one ring. The outline then draws
   * the shape itself: a boundary from the place search has holes and islands,
   * and outlining its exterior ring alone would claim the enclave it excludes
   * and lose the islands it covers. Without one the ring is the shape, which is
   * every rectangle and every hand-drawn polygon.
   */
  setRing(ring, origin = 'extent', geometry = null) {
    this._ring = ring ?? null;
    this._geometry = geometry ?? null;
    this._origin = origin;
    if (!this._ensureLayers()) {return;}
    const source = this.map.getSource(this._sourceId);
    if (!source) {return;}
    source.setData(this._ring || this._geometry
      ? { type: 'Feature', properties: {}, geometry: this._shape(origin) }
      : { type: 'FeatureCollection', features: [] });
    this.raise();
  }

  // The GeoJSON geometry to draw. A captured extent is a single inset ring; a
  // shape of several rings is drawn as it stands, because an inset belongs to a
  // box that stands for the camera and to nothing else (see `AREA_INSET`).
  _shape(origin) {
    if (this._geometry) {return this._geometry;}
    return {
      type: 'Polygon',
      coordinates: [origin === 'extent' ? insetRing(this._ring) : this._ring],
    };
  }

  /**
   * Put the outline back on top of every layer the map holds.
   *
   * `_ensureLayers` adds the outline above what draws at that moment, and that
   * is not enough. A reader draws the area first and runs the query second, so
   * the rows of the result become layers *after* the outline and cover it. On a
   * dense result that is tens of thousands of marks over the one shape that
   * says which area the rows answer for, and the reader then reads a correct
   * answer as a filter that did nothing: a named place is one row whose
   * geometry may be a MultiPoint hundreds of kilometres long, so a river that
   * reaches into the area draws its whole course outside it.
   *
   * Called whenever the ring is set and after a query result is drawn.
   */
  raise() {
    if (!this.map?.moveLayer) {return;}
    for (const id of [this._fillLayerId, this._lineLayerId]) {
      if (!this.map.getLayer?.(id)) {continue;}
      try {
        this.map.moveLayer(id);
      } catch {
        // The style is going away. The outline goes with it.
      }
    }
  }

  /** Draw the ring again after a style change took the source with it. */
  restore() {
    if (!this._ring && !this._geometry) {return;}
    this.setRing(this._ring, this._origin, this._geometry);
  }

  destroy() {
    try {
      if (this.map?.getLayer?.(this._lineLayerId)) {this.map.removeLayer(this._lineLayerId);}
      if (this.map?.getLayer?.(this._fillLayerId)) {this.map.removeLayer(this._fillLayerId);}
      if (this.map?.getSource?.(this._sourceId)) {this.map.removeSource(this._sourceId);}
    } catch {
      // The map is going away with its style. Nothing to take off it.
    }
    this._ring = null;
    this._geometry = null;
  }
}
