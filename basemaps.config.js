import { Collection, STAC } from 'stac-js';

const ESRI_IMAGERY = {
  type: 'raster',
  tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
  tileSize: 256,
  maxzoom: 19,
  attribution: 'Esri, Maxar, Earthstar Geographics',
};

const PORTOLAN_STYLES = 'https://tiles.portolan-sdi.org/basemaps/styles';

const BASEMAPS = {
  earth: [
    {
      url: `${PORTOLAN_STYLES}/portolan-paper.json`,
      title: 'Paper',
    },
    {
      url: `${PORTOLAN_STYLES}/portolan-positron.json`,
      title: 'Positron',
    },
    {
      url: `${PORTOLAN_STYLES}/portolan-dark.json`,
      title: 'Dark',
    },
    {
      // The hybrid style carries only lines and labels. The map puts this
      // raster source under its first drawn layer, so the imagery shows
      // through.
      url: `${PORTOLAN_STYLES}/portolan-paper-hybrid.json`,
      title: 'Satellite',
      underlay: {
        id: 'esri-imagery',
        source: ESRI_IMAGERY,
      },
    },
  ],
  europa: [
    {
      title: 'USGS Europa',
      raster: true,
      attribution: 'USGS Astrogeology',
      tiles: ['https://planetarymaps.usgs.gov/cgi-bin/mapserv?map=/maps/jupiter/europa_simp_cyl.map&SERVICE=WMS&VERSION=1.1.1&REQUEST=GetMap&LAYERS=GALILEO_VOYAGER&SRS=EPSG:3857&BBOX={bbox-epsg-3857}&WIDTH=256&HEIGHT=256&FORMAT=image/png'],
    },
  ],
  mars: [
    {
      title: 'USGS Mars',
      raster: true,
      attribution: 'USGS Astrogeology',
      tiles: ['https://planetarymaps.usgs.gov/cgi-bin/mapserv?map=/maps/mars/mars_simp_cyl.map&SERVICE=WMS&VERSION=1.1.1&REQUEST=GetMap&LAYERS=MDIM21&SRS=EPSG:3857&BBOX={bbox-epsg-3857}&WIDTH=256&HEIGHT=256&FORMAT=image/png'],
    },
  ],
  moon: [
    {
      title: 'USGS Moon',
      raster: true,
      attribution: 'USGS Astrogeology',
      tiles: ['https://planetarymaps.usgs.gov/cgi-bin/mapserv?map=/maps/earth/moon_simp_cyl.map&SERVICE=WMS&VERSION=1.1.1&REQUEST=GetMap&LAYERS=LROC_WAC&SRS=EPSG:3857&BBOX={bbox-epsg-3857}&WIDTH=256&HEIGHT=256&FORMAT=image/png'],
    },
  ],
};

/**
 * Portolan's basemaps are MapLibre GL style/raster definitions, not the
 * OpenLayers layers upstream configures here, so this takes only the STAC
 * object. Upstream's `i18n` and `store` arguments — the latter used to pick a
 * dark basemap variant from `store.state.colorMode` — arrive when the MapLibre
 * stack learns to follow the color mode.
 *
 * @param {Object} stac The STAC object
 * @returns {Array.<BasemapOptions>}
 */
export default function configureBasemap(stac) {
  let targets;
  if (stac instanceof Collection) {
    targets = stac.getSummary('ssys:targets');
  }
  if (stac instanceof STAC && !targets) {
    targets = stac.getMetadata('ssys:targets');
  }
  if (!targets) {
    targets = ['earth'];
  }

  let layers = [];
  for (const target of targets) {
    const maps = BASEMAPS[target.toLowerCase()];
    if (!Array.isArray(maps)) {
      continue;
    }
    layers = layers.concat(maps);
  }
  return layers;
}
