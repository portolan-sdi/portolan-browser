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
export default class QueryAreaOverlay {
  constructor(map, { sourceId = 'query-area-source' } = {}) {
    this.map = map;
    this._sourceId = sourceId;
    this._fillLayerId = `${sourceId}-fill`;
    this._lineLayerId = `${sourceId}-line`;
    this._ring = null;
  }

  // The layers go on top of whatever draws now, so a filled vector layer
  // cannot hide the outline of the area it was filtered by.
  _ensureLayers() {
    if (!this.map?.getSource) {return false;}
    if (this.map.getSource(this._sourceId)) {return true;}
    this.map.addSource(this._sourceId, {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    });
    this.map.addLayer({
      id: this._fillLayerId,
      type: 'fill',
      source: this._sourceId,
      paint: { 'fill-color': '#4163cc', 'fill-opacity': 0.08 },
    });
    this.map.addLayer({
      id: this._lineLayerId,
      type: 'line',
      source: this._sourceId,
      paint: { 'line-color': '#4163cc', 'line-width': 2, 'line-dasharray': [2, 2] },
    });
    return true;
  }

  /** The ring to outline, as closed lon/lat positions, or null for none. */
  setRing(ring) {
    this._ring = ring ?? null;
    if (!this._ensureLayers()) {return;}
    const source = this.map.getSource(this._sourceId);
    if (!source) {return;}
    source.setData(this._ring
      ? { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [this._ring] } }
      : { type: 'FeatureCollection', features: [] });
  }

  /** Draw the ring again after a style change took the source with it. */
  restore() {
    if (!this._ring) {return;}
    this.setRing(this._ring);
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
  }
}
