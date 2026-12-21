import Utils from '../utils';
import { mapGetters, mapState } from 'vuex';
import { stacBrowserSpecialHandling } from "../rels";
import { orderedRenderLayers } from '../utils/renderOrder.js';
import { resolveRenders } from '../utils/renders.js';
import { isHttpZarrHref, isZarrAsset } from '../utils/zarrSource.js';
import { fetchableAssetHref } from '../utils/fetchableHref.js';

const COG_MIME_TYPES = [
  'image/tiff',
  'image/tiff; application=geotiff',
  'image/tiff; application=geotiff; profile=cloud-optimized',
  'image/vnd.stac.geotiff',
  'application/x-geotiff',
];

// `tab`, `tabIds` and `handleEmptyMap` come from upstream, where the page puts
// the assets and the thumbnails in two tabs. The redesigned panel owns its own
// tabs, and both views pin `tab` to the map, so the thumbnails branches here
// never run and `handleEmptyMap` has no caller. They stay for the next
// upstream sync. Fork code must not add a branch on `tab`.
export default {
  data() {
    return {
      tabIds: {
        map: 'map',
        thumbnails: 'thumbnails'
      },
      tab: null,
      shownOnMap: [],
      selectedAssets: [],
      hasAutoSelected: false
    };
  },
  watch: {
    assets: {
      immediate: true,
      handler(assets) {
        if (this.hasAutoSelected || !assets || assets.length === 0) {return;}
        this._autoSelectCogAsset(assets);
      }
    }
  },
  computed: {
    ...mapState(['showThumbnailsAsAssets']),
    ...mapGetters(['data']),
    hasAssets() {
      return this.assets.length > 0;
    },
    assets() {
      if (!this.data) {
        return [];
      }
      let assets = this.data.getAssets();
      if (!this.showThumbnailsAsAssets) {
        assets = assets.filter(asset => !this.isThumbnail(asset));
      }
      return assets;
    },
    hasThumbnails() {
      return this.thumbnails.length > 0;
    },
    thumbnails() {
      if (!this.data) {
        return [];
      }
      return this.data.getThumbnails(true, null, true);
    },
    additionalLinks() {
      if (!this.data) {
        return [];
      }
      return this.data.getLinksWithOtherRels(stacBrowserSpecialHandling)
        .filter(link => link.rel !== 'preview' || !link.canBrowserDisplayImage());
    },
    selectedReferences() {
      if (this.tab === this.tabIds.map) {
        return this.shownOnMap;
      }
      else {
        return this.thumbnails;
      }
    }
  },
  methods: {
    isAssetEqual(a, b) {
      if (!a?.isAsset || !b?.isAsset) {
        return false;
      }
      if (a === b) {
        return true;
      }
      if (a.getAbsoluteUrl() === b.getAbsoluteUrl()) {
        return true;
      }
      if (a.isAlternate) {
        return this.isAssetEqual(a.getContext(), b);
      }
      if (b.isAlternate) {
        return this.isAssetEqual(a, b.getContext());
      }
      return false;
    },
    isThumbnail(asset) {
      return this.thumbnails.some(t => this.isAssetEqual(t, asset));
    },
    showAsset(asset) {
      if (this.isThumbnail(asset)) {
        this.tab = this.tabIds.thumbnails;
      }
      else {
        this.tab = this.tabIds.map;
        this.selectedAssets = [asset];
      }
      if (this.$refs.tabs) {
        Utils.scrollTo(this.$refs.tabs.$el);
      }
    },
    dataChanged(data) {
      if (Array.isArray(data)) {
        this.shownOnMap = data;
      }
      else {
        this.shownOnMap = [];
      }
    },
    handleEmptyMap() {
      if (this.hasThumbnails) {
        this.tab = this.tabIds.thumbnails;
      }
    },
    _autoSelectCogAsset(assets) {
      const cogAssets = assets.filter(asset => {
        const type = asset.type || '';
        return COG_MIME_TYPES.some(mt => type.includes(mt));
      });
      if (cogAssets.length === 0) {
        // A Zarr store is the other raster the map draws directly, and it
        // reaches the map the same way: nothing is rendered until an asset is
        // selected. The map then lists one layer per variable of the store and
        // shows the one the render targets, so the whole asset is selected
        // rather than a choice being made here. See utils/zarrLayers.
        //
        // Only a store the browser can actually read counts. Many catalogs
        // list an `s3://` store beside its https twin, and the map leaves that
        // one out (see StacMapLayer._collectZarrAssets). Selecting it here
        // would say "show only this asset" about an asset that draws nothing,
        // which would take the item's other layers — its children, its vector
        // tiles, its GeoParquet — off the map with it.
        // A store whose href is `s3://` still counts when the asset names a
        // readable URL in its `alternate`: the map opens the store there.
        const zarrAssets = assets.filter(asset => {
          const url = fetchableAssetHref(asset);
          return isZarrAsset(asset) && url !== null && isHttpZarrHref(url);
        });
        if (zarrAssets.length === 0) {return;}
        this.selectedAssets = zarrAssets;
        this.hasAutoSelected = true;
        return;
      }

      // A declared `portolan:render_order` answers the question this method
      // guesses at, for several layers at once. Guess only where nothing was
      // declared.
      const declared = orderedRenderLayers(this.data, resolveRenders(this.data), cogAssets);
      const visual = cogAssets.find(a =>
        Array.isArray(a.roles) && a.roles.includes('visual')
      );
      const overview = cogAssets.find(a =>
        Array.isArray(a.roles) && a.roles.includes('overview')
      );
      this.selectedAssets = declared.length
        ? declared.map(l => l.asset)
        : [visual || overview || cogAssets[0]];
      this.hasAutoSelected = true;
    }
  }
};
