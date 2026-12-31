<template>
  <div v-if="offer" class="file-formats">
    <!-- A small file: the formats are the offer. Two buttons for the two
         formats most people come here for, and the rest behind one more
         press — seven buttons would be most of the panel. -->
    <template v-if="small">
      <!-- Outlined, not filled: the Download above hands over the published
           bytes and stays the primary answer. -->
      <button type="button" class="btn btn-sm btn-outline-primary" :disabled="busy" @click="open('geojson')">
        GeoJSON
      </button>
      <button type="button" class="btn btn-sm btn-outline-primary" :disabled="busy" @click="open('gpkg')">
        GeoPackage
      </button>
      <button type="button" class="btn btn-sm btn-link px-1" :disabled="busy" @click="open(null)">
        {{ $t('download.moreFormats') }}
      </button>
    </template>
    <!-- A large file: the published GeoParquet beside it already IS the whole
         dataset, and converting gigabytes in a browser tab is not something to
         offer as though it were free. So the formats move behind a sentence
         that says what they are for. -->
    <button v-else type="button" class="btn btn-sm btn-link px-1" :disabled="busy" @click="open(null)">
      {{ $t('download.otherFormats') }}
    </button>
    <!-- A projected file is read into memory before the dialog can say which
         formats it can offer, which on a file of this size is a wait. The
         plainer line covers the other wait: on a cold cache the engine and the
         descriptor are a fetch away, and a button that did nothing visible for
         a second read as a dead button. -->
    <p v-if="preparing" class="file-formats-note" role="status">{{ $t('download.readingFile') }}</p>
    <p v-else-if="busy" class="file-formats-note" role="status">{{ $t('download.opening') }}</p>
    <p v-if="error" class="file-formats-error" role="alert">{{ error }}</p>

    <DownloadDialog
      v-if="mounted"
      v-model="dialogOpen"
      :scope="SCOPE_WHOLE"
      :explain="!small"
      :title="downloadTitle"
      :plan="plan"
      :rowCount="rowCount"
      :schema="schema"
      :preferFormat="preferFormat"
      :sourceCrs="dialogSourceCrs"
      :crsReason="crsReason"
      :reprojectedFrom="reprojectedFrom"
      :echo="echo"
      @focus-table="focusTable"
    />
  </div>
</template>

<script>
import { defineAsyncComponent, markRaw } from 'vue';
import { mapState } from 'vuex';
import { isParquetAsset } from '../../utils/parquetShared.js';
import { downloadFormatsEnabled, downloadLimits } from '../../utils/download/limits.js';
import { downloadSizeClass } from '../../utils/download/support.js';
import { SCOPE_WHOLE } from '../../utils/download/scope.js';
import { descriptorInCrs, isLonLatCrs, stacSourceCrs } from '../../utils/download/crs.js';

/**
 * The formats a published file can be had in, in the Files panel.
 *
 * The plain Download button beside this one hands over the published bytes
 * and is always right. This is the other question — "I need a GeoPackage" —
 * and the answer depends entirely on size: a quarter-megabyte of bus stops
 * converts in a blink, and a gigabyte of building footprints does not convert
 * in a browser at all. So the component asks `downloadSizeClass` first and
 * says one of two different things.
 *
 * The thresholds behind that gate are config keys with placeholder values
 * (`downloadSmallBytes`, `downloadSmallPolygonBytes`) because the right
 * numbers are a measurement that has not been taken yet. Until it has, an
 * asset that declares no `file:size` counts as large: offering a conversion
 * that may never finish is worse than making a reader press one more button.
 */
export default {
  name: 'FileFormats',
  components: {
    DownloadDialog: defineAsyncComponent(() => import('../DownloadDialog.vue')),
  },
  props: {
    asset: { type: Object, required: true },
  },
  data() {
    return {
      SCOPE_WHOLE,
      mounted: false,
      dialogOpen: false,
      preferFormat: null,
      plan: null,
      // The same request in portable form, for the dialog's code echo. Safe to
      // serialize here: a whole-file download already reads the published
      // file, so the descriptor is the one the echo should name.
      echo: null,
      error: null,
      // The reprojecting read, while it runs. See `buildPlan`.
      preparing: false,
      // `open()` from the press to the dialog: the engine import, the
      // descriptor, and the reprojecting read when there is one. Both the
      // re-entry guard and the only feedback there is while it runs — two
      // presses used to start two whole-file reads of the same file.
      busy: false,
      // What that read settled: the CRS the rows were moved out of, the rows it
      // holds, or the marker for why it could not run.
      reprojectedFrom: null,
      copyRows: null,
      crsReason: null,
    };
  },
  computed: {
    ...mapState(['data']),
    sizeClass() {
      // The GeoParquet extension lets a collection declare its geometry type
      // once, for every asset under it, and plenty do that rather than repeat
      // it per asset. Reading only the asset would drop the one signal that
      // lowers the ceiling for polygons. The size is always the asset's own.
      const asset = this.asset;
      const entity = this.data;
      const geometryType = asset['geoparquet:geometry_type']
        ?? asset.getMetadata?.('geoparquet:geometry_type')
        ?? entity?.['geoparquet:geometry_type']
        ?? entity?.properties?.['geoparquet:geometry_type'];
      return downloadSizeClass({
        'file:size': asset['file:size'] ?? asset.getMetadata?.('file:size'),
        'geoparquet:geometry_type': geometryType,
      }, downloadLimits());
    },
    small() {
      return this.sizeClass === 'small';
    },
    /**
     * Whether to offer anything at all.
     *
     * Only a parquet asset with a `data` role, because that is the only thing
     * the reader behind this can read. An asset with no roles declared counts
     * — plenty of catalogs omit them, and refusing those would hide the
     * feature on a good share of real collections.
     */
    offer() {
      if (!downloadFormatsEnabled()) {return false;}
      if (!isParquetAsset(this.asset)) {return false;}
      const roles = Array.isArray(this.asset.roles) ? this.asset.roles : [];
      return roles.length === 0 || roles.includes('data');
    },
    downloadTitle() {
      return this.asset.title || this.data?.title || this.data?.id || this.asset.getKey?.() || '';
    },
    // The declared row count, for the scope sentence and each format's own
    // size model. Never counted here: counting would mean reading the file.
    rowCount() {
      // A reprojecting read has counted the rows it holds, and a counted figure
      // beats a declared one: a collection whose `table:row_count` is stale
      // would otherwise have the dialog name a number the file does not hold.
      if (this.copyRows !== null) {return this.copyRows;}
      const own = this.asset['table:row_count'] ?? this.asset.getMetadata?.('table:row_count');
      const value = Number(own ?? this.data?.['table:row_count']);
      return Number.isFinite(value) && value > 0 ? value : null;
    },
    /**
     * The CRS the file declares, or null for lon/lat.
     *
     * Read from declared metadata alone, like the size gate above it: the whole
     * point of that gate is that the panel decides what to offer without
     * fetching anything. It decides only which route the conversion takes — a
     * projected file is read through the reprojecting reader (see `buildPlan`),
     * and the CRS the rows actually came out of is the file's own footer.
     */
    sourceCrs() {
      const asset = this.asset;
      const plain = typeof asset.toJSON === 'function' ? asset.toJSON() : asset;
      const entity = this.data;
      const entityJson = typeof entity?.toJSON === 'function' ? entity.toJSON() : entity;
      return stacSourceCrs(entityJson, plain);
    },
    /**
     * The CRS the dialog refuses formats over, which is a CRS the OUTPUT would
     * be in — not the file's.
     *
     * Null once the rows have been read through the reprojecting reader: they
     * are lon/lat by then, whatever the file holds, and passing the file's
     * projection would refuse every format over coordinates the download no
     * longer writes.
     */
    dialogSourceCrs() {
      return this.copyRows === null ? this.sourceCrs : null;
    },
    schema() {
      const columns = this.asset['table:columns']
        ?? this.asset.getMetadata?.('table:columns')
        ?? this.data?.['table:columns']
        ?? [];
      return columns.map(column => ({ name: column.name, type: column.type }));
    },
  },
  watch: {
    /**
     * A different asset is a different file, and the plan names a file.
     *
     * `asset` is not fixed for the life of this component: FileRow hands over
     * whichever alternate is current, so a reader who switches to another
     * distribution and presses GeoPackage again would otherwise download the
     * first one — `open()` keeps the plan it already built. The echo goes with
     * it, since it names the same descriptor.
     */
    asset() {
      this.plan = null;
      this.echo = null;
      this.error = null;
      this.reprojectedFrom = null;
      this.copyRows = null;
      this.crsReason = null;
    },
  },
  methods: {
    async open(format) {
      // One press at a time. `buildPlan` is several awaits long and can read
      // the whole file, so a second press before the first resolved started a
      // second read and then raced it to set `plan`.
      if (this.busy) {return;}
      this.preferFormat = format;
      this.mounted = true;
      this.error = null;
      if (!this.plan) {
        this.busy = true;
        try {
          await this.buildPlan();
        } catch (err) {
          this.error = this.$t('download.errors.datasetUnsupported');
          console.error(err);
          return;
        } finally {
          this.preparing = false;
          this.busy = false;
        }
      }
      this.dialogOpen = true;
    },
    /**
     * What `download()` reads from.
     *
     * The authoritative derivation lives in `@cngeo/extract-core` and is
     * reached through a dynamic import, so the panel pays nothing for it until
     * a reader presses one of these buttons. It can disagree with the cheap
     * gate above — a collection whose only `data` asset turns out to be a COG
     * refuses here — and then the dialog says so rather than failing later.
     *
     * ## A file whose coordinates are not lon/lat
     *
     * The streamed read the descriptor describes never reprojects and never
     * carries the source's CRS, so every format written from it would state
     * WGS84 over eastings and northings (see utils/download/crs.js). The rows
     * are therefore read through the working-copy reader instead, which moves
     * every shape into lon/lat off the file's own PROJJSON, and the download is
     * written from those rows. It costs a full read of the file before the
     * dialog opens, which is why only a file the size gate called small takes
     * this route — and if the read cannot hold the whole file, or no transform
     * reaches lon/lat, the streamed descriptor stands and the dialog refuses.
     */
    async buildPlan() {
      const { describeDataset } = await import('../../utils/download/descriptor.js');
      const support = describeDataset(this.data, { assetKey: this.asset.getKey?.() });
      if (!support.supported) {
        throw Object.assign(new Error(support.message || 'unsupported'), { code: support.code });
      }
      // The descriptor holds nothing Vue should walk, and a memory descriptor
      // elsewhere in this feature holds live row arrays, so the whole feature
      // keeps one rule: a dataset never enters reactivity.
      const filter = { spec: 'cng-filter/1.0' };
      const reprojected = await this.readReprojected();
      this.plan = markRaw({
        dataset: reprojected?.dataset ?? support.descriptor, area: null, filter,
      });
      // The echo names the CRS the file is really in. `collectionDownloadSupport`
      // writes `table.crs: 'OGC:CRS84'` whatever the collection declared, so the
      // descriptor the engine runs on says lon/lat for every projected source —
      // only the echo's copy is corrected, because correcting the plan's would
      // be claiming the download does something it does not do.
      this.echo = markRaw({
        dataset: descriptorInCrs(support.descriptor, this.sourceCrs), area: null, filter,
      });
    },
    /**
     * The file's rows in lon/lat, or null when this file needs no reprojecting
     * and nothing but the streamed descriptor.
     *
     * Everything this sets is what the dialog then says about the file: the CRS
     * the rows came out of, the rows it counted, or the reason the read could
     * not stand in for the file.
     */
    async readReprojected() {
      if (!this.small || isLonLatCrs(this.sourceCrs)) {return null;}
      this.preparing = true;
      const module = await import('../../utils/download/reproject.js');
      let read;
      try {
        read = await module.reprojectedWholeFile(this.asset, { title: this.downloadTitle });
      } catch (err) {
        // A read that failed is not a dataset this app cannot download: the
        // dialog still opens on the published file's own descriptor, and the
        // banner says the read is what went wrong rather than blaming the
        // collection for it.
        console.error(err);
        read = { reason: module.REPROJECT_FAILED };
      }
      if (!read.dataset) {
        this.crsReason = read.reason;
        return null;
      }
      // Both set together: the dialog reads `copyRows` to know the plan is the
      // copy's and not the file's, and `reprojectedFrom` to say so.
      this.copyRows = read.rows;
      this.reprojectedFrom = read.crs;
      this.crsReason = null;
      return read;
    },
    // Explain mode points at the table, which lives in another part of the
    // layout. Scrolling to it is the whole affordance: the reader's next move
    // is to draw an area or write a filter there.
    focusTable() {
      this.dialogOpen = false;
      document.querySelector('.parquet-viewer')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    },
  },
};
</script>

<style lang="scss" scoped>
.file-formats {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
  max-width: 100%;
}

.file-formats-error {
  width: 100%;
  margin: 0;
  font-size: 0.78rem;
  color: var(--bs-danger, inherit);
}

.file-formats-note {
  width: 100%;
  margin: 0;
  font-size: 0.78rem;
  color: var(--pb-ink-2, inherit);
}
</style>
