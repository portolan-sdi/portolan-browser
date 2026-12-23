/**
 * Drawing a rectangle on the map, as `[west, south, east, north]`.
 *
 * Two callers, two ways in. The STAC search map asks for an area beside the
 * map's own panning, so there a drag draws only with Shift held
 * (`requireShift`, the default). A data preview asks for one by putting the map
 * into a drawing mode of its own: there the pointer is a crosshair, a plain
 * drag draws, and Escape leaves the mode without an area — `onCancel`.
 */
export default class BboxDrawInteraction {
  constructor(map, onExtentChanged, { requireShift = true, onCancel = null } = {}) {
    this.map = map;
    this.onExtentChanged = onExtentChanged;
    this.onCancel = onCancel;
    this.requireShift = requireShift;
    this._drawing = false;
    this._startPoint = null;
    this._sourceId = 'bbox-draw-source';
    this._fillLayerId = 'bbox-draw-fill';
    this._lineLayerId = 'bbox-draw-line';

    this._onMouseDown = this._onMouseDown.bind(this);
    this._onMouseMove = this._onMouseMove.bind(this);
    this._onMouseUp = this._onMouseUp.bind(this);
    this._onKeyDown = this._onKeyDown.bind(this);

    // What the map's own handlers were doing before this took them off, so
    // destroy gives back the state it found and not a state it assumed.
    this._hadDragPan = this.map.dragPan?.isEnabled?.() ?? true;
    this._hadBoxZoom = this.map.boxZoom?.isEnabled?.() ?? true;

    this._addSource();
    this._attachEvents();
    if (!this.requireShift) {
      // The pointer says that a drag draws rather than pans, and dragPan is off
      // for the whole mode rather than for the length of one drag: a drag that
      // started as a pan would otherwise move the map under the rectangle.
      this._previousCursor = this.map.getCanvas().style.cursor;
      this.map.getCanvas().style.cursor = 'crosshair';
      this.map.dragPan?.disable?.();
      // Shift and drag is the map's own zoom to a box. Here a drag draws, and
      // the two together would draw a rectangle and then zoom away from it.
      this.map.boxZoom?.disable?.();
    }
  }

  _addSource() {
    if (this.map.getSource(this._sourceId)) {return;}
    this.map.addSource(this._sourceId, {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    });
    this.map.addLayer({
      id: this._fillLayerId,
      type: 'fill',
      source: this._sourceId,
      paint: { 'fill-color': '#4163cc', 'fill-opacity': 0.2 },
    });
    this.map.addLayer({
      id: this._lineLayerId,
      type: 'line',
      source: this._sourceId,
      paint: { 'line-color': '#4163cc', 'line-width': 2, 'line-dasharray': [2, 2] },
    });
  }

  _attachEvents() {
    const canvas = this.map.getCanvas();
    canvas.addEventListener('mousedown', this._onMouseDown);
    canvas.addEventListener('mousemove', this._onMouseMove);
    canvas.addEventListener('mouseup', this._onMouseUp);
    // Also on the window: a reader who releases the button outside the map
    // never gives the canvas its mouseup. The drag stays armed, and their next
    // click on the map finishes a rectangle they had abandoned.
    window.addEventListener('mouseup', this._onMouseUp);
    // On the document, not the canvas: the canvas is only focusable in some
    // browsers, and Escape has to work wherever the reader's focus happens to
    // be when they change their mind.
    if (!this.requireShift) {
      document.addEventListener('keydown', this._onKeyDown);
    }
  }

  _onKeyDown(e) {
    if (e.key !== 'Escape') {return;}
    this._drawing = false;
    this._startPoint = null;
    this.setExtent(null);
    this.onCancel?.();
  }

  _onMouseDown(e) {
    if (this.requireShift && !e.shiftKey) {return;}
    e.preventDefault();
    this._drawing = true;
    this._startPoint = { x: e.offsetX, y: e.offsetY };
    this.map.dragPan.disable();
  }

  _onMouseMove(e) {
    if (!this._drawing || !this._startPoint) {return;}
    const current = { x: e.offsetX, y: e.offsetY };
    this._updateRect(this._startPoint, current);
  }

  _onMouseUp(e) {
    if (!this._drawing || !this._startPoint) {return;}
    this._drawing = false;
    const end = this._canvasPoint(e);
    // In the preview's drawing mode panning stays off until the mode ends, so
    // a second rectangle can be drawn without the map sliding away first.
    if (this.requireShift) {this.map.dragPan.enable();}

    const sw = this.map.unproject([
      Math.min(this._startPoint.x, end.x),
      Math.max(this._startPoint.y, end.y),
    ]);
    const ne = this.map.unproject([
      Math.max(this._startPoint.x, end.x),
      Math.min(this._startPoint.y, end.y),
    ]);

    if (Math.abs(end.x - this._startPoint.x) < 5 && Math.abs(end.y - this._startPoint.y) < 5) {
      this._startPoint = null;
      return;
    }

    this._startPoint = null;
    const extent = [sw.lng, sw.lat, ne.lng, ne.lat];
    this.onExtentChanged(extent);
  }

  // Where an event happened, in canvas pixels. `offsetX` is measured against
  // the element the event reached, so an event the window caught needs the
  // canvas's own box instead.
  _canvasPoint(e) {
    const canvas = this.map.getCanvas();
    const box = e.target === canvas ? null : canvas.getBoundingClientRect?.();
    if (!box) {return { x: e.offsetX, y: e.offsetY };}
    return { x: e.clientX - box.left, y: e.clientY - box.top };
  }

  _updateRect(start, end) {
    const corners = [
      this.map.unproject([Math.min(start.x, end.x), Math.min(start.y, end.y)]),
      this.map.unproject([Math.max(start.x, end.x), Math.min(start.y, end.y)]),
      this.map.unproject([Math.max(start.x, end.x), Math.max(start.y, end.y)]),
      this.map.unproject([Math.min(start.x, end.x), Math.max(start.y, end.y)]),
    ];

    const coords = corners.map(c => [c.lng, c.lat]);
    coords.push(coords[0]);

    const source = this.map.getSource(this._sourceId);
    if (source) {
      source.setData({
        type: 'Feature',
        geometry: { type: 'Polygon', coordinates: [coords] },
        properties: {},
      });
    }
  }

  setExtent(extent) {
    const source = this.map.getSource(this._sourceId);
    if (!source) {return;}

    if (!extent) {
      source.setData({ type: 'FeatureCollection', features: [] });
      return;
    }

    const [w, s, e, n] = extent;
    source.setData({
      type: 'Feature',
      geometry: {
        type: 'Polygon',
        coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]],
      },
      properties: {},
    });
  }

  destroy() {
    const canvas = this.map.getCanvas();
    canvas.removeEventListener('mousedown', this._onMouseDown);
    canvas.removeEventListener('mousemove', this._onMouseMove);
    canvas.removeEventListener('mouseup', this._onMouseUp);
    window.removeEventListener('mouseup', this._onMouseUp);
    document.removeEventListener('keydown', this._onKeyDown);
    if (!this.requireShift) {
      canvas.style.cursor = this._previousCursor ?? '';
      if (this._hadDragPan) {this.map.dragPan?.enable?.();}
      if (this._hadBoxZoom) {this.map.boxZoom?.enable?.();}
    }

    if (this.map.getLayer(this._lineLayerId)) {this.map.removeLayer(this._lineLayerId);}
    if (this.map.getLayer(this._fillLayerId)) {this.map.removeLayer(this._fillLayerId);}
    if (this.map.getSource(this._sourceId)) {this.map.removeSource(this._sourceId);}
  }
}
