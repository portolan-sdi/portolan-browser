<template>
  <b-modal
    :title="$t('download.dialogTitle')"
    :model-value="modelValue"
    class="download-dialog"
    :no-close-on-backdrop="running"
    :no-close-on-esc="running"
    @update:model-value="close($event)"
  >
    <!-- What the reader is about to get, in words, before any format or
         number. A download that cannot say what is in it is a download
         nobody can check. -->
    <p class="download-scope" role="status">{{ scopeSentence }}</p>
    <!-- What the download is bounded by is the selection the reader made, not
         the part of it the map happens to be showing. Said here because the
         map moves on its own — it refits to a new working copy — and a reader
         who has just watched it zoom out has every reason to think the file
         follows it. -->
    <p v-if="showsSelection" class="download-note download-selection">
      {{ $t('download.scope.selection') }}
    </p>
    <ul v-if="activeFilterLabels.length > 0" class="download-filters">
      <li v-for="(label, at) in activeFilterLabels" :key="at">{{ label }}</li>
    </ul>
    <!-- ST_Intersects is true for a shared boundary, so a download of one
         country's municipalities returns its neighbours' border units too,
         and the library has no clip mode to offer instead. Saying it here is
         cheaper than a reader discovering it in QGIS. -->
    <p v-if="spatialNote" class="download-note">{{ $t('download.scope.intersects') }}</p>

    <!-- The rows were moved into lon/lat as the file was read, so the writers'
         hardcoded WGS84 is the truth here. One quiet line: it is a fact about
         the file, not a question the reader has to answer. -->
    <p v-if="reprojectedFrom" class="download-note">
      {{ $t('download.crs.reprojected', { crs: reprojectedFrom }) }}
    </p>

    <!-- The file is not in lon/lat and could not be reprojected, so nothing
         here can write a file that says where its coordinates are. Said once,
         above the picker, and never repeated per format: seven near-identical
         refusals are seven ways of saying this one sentence. -->
    <div v-if="crsBlocked" class="alert alert-warning py-2" role="alert">
      <p class="mb-0">{{ crsBlockedText }}</p>
    </div>

    <!-- The honesty gate. A copy that stopped short, or that never held the
         ground the filters now ask about, cannot be shipped as "what you see":
         the reader is sent back to the one action that fixes it, which fetches
         the copy and comes back here with the same selection. The other way
         out — reading the source file — is the choice below, which is a choice
         the reader can see and undo rather than a door that only opens one
         way. -->
    <div v-if="showBlocked" class="alert alert-warning py-2" role="alert">
      <p class="mb-1">{{ $t(`download.update.${blocked}`) }}</p>
      <button type="button" class="btn btn-sm btn-warning" @click="$emit('update-copy')">
        {{ $t('download.update.action') }}
      </button>
      <p class="download-note mb-0 mt-1">{{ $t('download.update.actionNote') }}</p>
    </div>

    <!-- Where the rows come from, as one reversible choice.
         The two sources do not offer the same formats — a buffering writer
         holds its whole output in memory, which is safe over a copy and not
         over a streamed read of a file the browser never held — so the count
         is stated on each option, BEFORE the reader commits to one. -->
    <fieldset v-if="hasSourceChoice" class="download-source">
      <legend class="download-legend">{{ $t('download.source.legend') }}</legend>
      <div class="form-check">
        <input
          id="download-source-copy"
          class="form-check-input"
          type="radio"
          name="download-source"
          :checked="!streaming"
          @change="chooseSource('copy')"
        >
        <label class="form-check-label" for="download-source-copy">
          {{ $t('download.source.copy') }}
          <span class="download-help">{{ $t('download.source.copyHelp') }}</span>
          <span v-if="formatTotal > 0" class="download-help">
            {{ $t('download.source.formatCount', { count: copyFormatCount, total: formatTotal }) }}
          </span>
        </label>
      </div>
      <div class="form-check">
        <input
          id="download-source-stream"
          class="form-check-input"
          type="radio"
          name="download-source"
          :checked="streaming"
          :disabled="!streamPlan"
          @change="chooseSource('stream')"
        >
        <label class="form-check-label" for="download-source-stream">
          {{ $t('download.source.stream') }}
          <span class="download-help">{{ $t('download.source.streamHelp') }}</span>
          <span v-if="streamPlan && formatTotal > 0" class="download-help">
            {{ $t('download.source.formatCount', { count: streamFormatCount, total: formatTotal }) }}
          </span>
          <!-- There is no streamed read to offer, and the reason is not
               obvious from anything else on screen. -->
          <span v-else-if="streamRefusal" class="download-help">
            {{ $t(`download.update.${streamRefusal}`, { crs: crsLabel }) }}
          </span>
        </label>
      </div>
    </fieldset>

    <!-- A filter this app can state but the reader cannot send. Never dropped
         quietly: the download would then answer a different question from the
         table. -->
    <p v-for="(item, at) in unexpressedText" :key="`u${at}`" class="download-note download-unexpressed">
      {{ item }}
    </p>

    <!-- Explain mode: a dataset too large to convert whole. GeoParquet is
         offered as the dataset itself rather than as one format among seven,
         and the converted formats are pointed at a selection the reader has
         not made yet. -->
    <template v-if="explain">
      <p class="download-explain">{{ $t('download.explain.body') }}</p>
      <button type="button" class="btn btn-primary btn-sm" @click="$emit('focus-table')">
        {{ $t('download.explain.action') }}
      </button>
    </template>

    <template v-else>
      <!-- Kept mounted through the run, and locked rather than removed.
           Unmounting it collapsed the modal the moment Download was pressed,
           which dropped the footer up the page and put Stop under the pointer
           that had just pressed Download. The native `disabled` on the
           fieldset cascades to every radio inside it, so the picker goes on
           saying which format is being written without being changeable. -->
      <fieldset class="download-formats" :disabled="state !== 'idle'">
        <legend class="download-legend">{{ $t('download.format.legend') }}</legend>
        <p v-if="loadingEngine" class="download-note">{{ $t('download.format.preparing') }}</p>
        <p v-else-if="engineError" class="alert alert-warning py-2 mb-0" role="alert">
          {{ engineError }}
        </p>
        <div v-for="entry in formatChoices" :key="entry.id" class="form-check">
          <input
            :id="`download-format-${entry.id}`"
            class="form-check-input"
            type="radio"
            name="download-format"
            :value="entry.id"
            :checked="chosen === entry.id"
            :disabled="Boolean(entry.refusal)"
            @change="chosen = entry.id"
          >
          <label class="form-check-label" :for="`download-format-${entry.id}`">
            {{ entry.label }}
            <span v-if="entry.outputSize" class="download-weight">· {{ entry.outputSize }}</span>
            <span v-if="entry.refusalNote" class="download-help">
              {{ refusalText(entry.refusalNote) }}
            </span>
            <span v-else-if="entry.loadState === 'failed'" class="download-help download-failed">
              {{ $t('download.format.loadFailed') }}
            </span>
          </label>
        </div>
      </fieldset>

      <!-- This browser has no save picker, so the whole file is held in
           memory until it is written. The cap is real and is said before the
           reader starts, not after a refusal. -->
      <p v-if="state === 'idle' && !canStream" class="download-note">
        {{ $t('download.blobCap', { size: blobCapText }) }}
      </p>

      <!-- The run. Rows and bytes, not only a bar: with no bbox covering the
           bar sits still for a long time while the numbers move. -->
      <div v-if="running || state === 'blocked'" class="download-progress">
        <!-- No spinner over a run that is not running: a spinner above
             "Paused" or above a ceiling the reader has to answer is the one
             thing that would make either look like a hang. -->
        <span
          v-if="running && !paused" class="spinner-border spinner-border-sm text-primary"
          aria-hidden="true"
        />
        <!-- The live region is the phase line alone. The counters beside it
             tick several times a second, and a region that wrapped both had a
             screen reader narrating every frame of the download. The phase
             changes a handful of times in a whole run, which is the part worth
             hearing. -->
        <span class="download-phase" role="status">{{ phaseText }}</span>
        <span v-if="progressText" class="download-counters">{{ progressText }}</span>
      </div>

      <!-- The ceiling is a pause, not a failure: the engine has planned the
           read and is waiting to be told to go on. -->
      <div v-if="state === 'blocked'" class="alert alert-warning py-2 mt-2" role="alert">
        <p class="mb-1">{{ ceilingText }}</p>
      </div>

      <div v-if="state === 'done'" class="alert alert-success py-2" role="status">
        <p class="mb-0">{{ successText }}</p>
        <!-- What the writer had to change to fit its own format: a dBase
             field name truncated to ten characters, a mixed geometry column
             split. Beside the file they are about, not in a log. -->
        <ul v-if="formatWarnings.length > 0" class="download-warnings mb-0">
          <li v-for="(warning, at) in formatWarnings" :key="`w${at}`">
            {{ warning.message || warning.code }}
          </li>
          <!-- The list is capped, so the cap is stated. A download that says
               what it had to change to the data cannot drop the tail of that
               list without saying it has one. -->
          <li v-if="moreWarnings > 0" class="download-warnings-more">
            {{ $t('download.warningsMore', { count: moreWarnings }, moreWarnings) }}
          </li>
        </ul>
      </div>
      <div v-if="state === 'cancelled'" class="alert alert-secondary py-2" role="status">
        {{ $t('download.cancelled') }}
      </div>
      <div v-if="state === 'failed'" class="alert alert-warning py-2" role="alert">
        {{ errorText }}
      </div>

      <!-- The request as code, on the same terms as the statement under the
           table: shown when asked for, never in the way. -->
      <template v-if="hasCode">
        <button type="button" class="btn btn-link btn-sm px-0" @click="showCode = !showCode">
          {{ showCode ? $t('download.code.hide') : $t('download.code.show') }}
        </button>
        <template v-if="showCode">
          <!-- The statement reads the published file. A boundary of several
               parts travels as the exterior ring of its largest, and a shared
               boundary is an intersection either way, so the statement can
               select rows the file itself does not hold. -->
          <p class="download-note mb-1">{{ $t('download.code.note') }}</p>
          <!-- The statement and the download part ways over a reprojected
               source: DuckDB reads the published file in its own CRS and
               transforms nothing, while the file saved here is lon/lat. -->
          <p v-if="reprojectedFrom" class="download-note mb-1">
            {{ $t('download.code.reprojected', { crs: reprojectedFrom }) }}
          </p>
          <template v-if="echoSql">
            <h6 class="download-code-title">{{ $t('download.code.sql') }}</h6>
            <pre class="download-code"><code>{{ echoSql }}</code></pre>
            <CopyButton :copyText="echoSql" size="sm" variant="outline-secondary">
              {{ $t('query.sql.copy') }}
            </CopyButton>
          </template>
        </template>
      </template>
    </template>

    <template #footer>
      <template v-if="explain">
        <b-button variant="secondary" @click="close(false)">{{ $t('close') }}</b-button>
      </template>
      <template v-else-if="state === 'idle'">
        <b-button variant="primary" :disabled="!canStart" @click="start">
          {{ $t('download.start') }}
        </b-button>
        <b-button variant="secondary" @click="close(false)">{{ $t('cancel') }}</b-button>
      </template>
      <template v-else-if="state === 'blocked'">
        <b-button variant="outline-warning" @click="acceptCeiling">
          {{ $t('download.ceiling.accept') }}
        </b-button>
        <b-button variant="secondary" @click="stop">{{ $t('cancel') }}</b-button>
      </template>
      <template v-else-if="running">
        <b-button v-if="paused" variant="outline-primary" @click="resume">
          {{ $t('download.resume') }}
        </b-button>
        <!-- `handle.pause()` early-returns unless the engine is `running`,
             and `start()` says `running` the moment it is called — so during
             planning the button was a no-op that looked like a dead UI. -->
        <b-button
          v-else variant="outline-primary" :disabled="!canPause"
          :title="canPause ? null : $t('download.pauseWaiting')" @click="pause"
        >
          {{ $t('download.pause') }}
        </b-button>
        <b-button variant="secondary" @click="stop">{{ $t('download.stop') }}</b-button>
      </template>
      <template v-else>
        <b-button variant="primary" @click="reset">{{ $t('download.again') }}</b-button>
        <b-button variant="secondary" @click="close(false)">{{ $t('close') }}</b-button>
      </template>
    </template>
  </b-modal>
</template>

<script>
import { defineAsyncComponent, markRaw } from 'vue';
import { BButton, BModal } from 'bootstrap-vue-next';
import DuckDbSqlGenerator from '../codegen/DuckDbSqlGenerator.js';
import { formatBytes } from '../utils/format';
import {
  describeError, formatCount, isDismissal, mergeProgress,
} from '../utils/download/present.js';
import { downloadLimits } from '../utils/download/limits.js';
import {
  canStreamToDisk, createSink, downloadCeiling, ensureParquetWriter,
  loadDownloadEngine, PARQUET_OUTPUT_FORMATS, saveBlob,
} from '../utils/download/engine.js';
import { downloadFilename, PART_SUBSET, PART_WHOLE } from '../utils/download/filename.js';
import { formatRefusal, SCOPE_STREAM, SCOPE_WHOLE } from '../utils/download/scope.js';
import { crsFormatRefusal, isLonLatCrs, UNKNOWN_CRS } from '../utils/download/crs.js';

// How many of a writer's own warnings the success box lists before it says
// how many more there were. Four fills the box; a Shapefile of a wide table
// can report one per truncated field name.
const WARNING_LIMIT = 4;

/**
 * One download, from the choice of format to the file on disk.
 *
 * The three things a reader can download — a whole published file, the rows
 * the table already holds, and a filtered slice of something far too large to
 * hold — differ only in the dataset descriptor and the filter the host hands
 * over. Everything after that is the same machine: a format, a sink, a
 * progress line, and three end states. So there is one dialog, and `scope`
 * decides what it says rather than which code runs.
 *
 * What this component deliberately does NOT do:
 *
 *   - It never runs `estimate()` of its own. Every number it shows before the
 *     run comes from the row count the host already knows and each format
 *     plugin's own synchronous `estimateBytes` — no request, no waiting, no
 *     button to press. The real estimate happens inside `download()`, where
 *     it is part of the run.
 *   - It never builds a dataset. `plan.dataset` arrives built and `markRaw`'d,
 *     because a memory dataset holds the host's live row arrays by reference
 *     and Vue must not walk them.
 */
export default {
  name: 'DownloadDialog',
  components: {
    BButton,
    BModal,
    CopyButton: defineAsyncComponent(() => import('./CopyButton.vue')),
  },
  props: {
    modelValue: { type: Boolean, default: false },
    /** SCOPE_WHOLE, SCOPE_COPY or SCOPE_STREAM. */
    scope: { type: String, default: SCOPE_WHOLE },
    /**
     * Explain mode: a dataset too large to convert whole. No format picker,
     * no run — the dialog says what GeoParquet is for and points at the table.
     */
    explain: { type: Boolean, default: false },
    /** The collection's or asset's title, for the filename. */
    title: { type: String, default: '' },
    /**
     * What `download()` is to be called with: `{ dataset, area, filter }`.
     * Already `markRaw`'d by the host. Null in explain mode.
     */
    plan: { type: Object, default: null },
    /** Rows the download will write, when the host knows exactly. */
    rowCount: { type: Number, default: null },
    /** Rows the working copy holds, for "N of M". */
    totalRows: { type: Number, default: null },
    /** The columns, as `[{ name, type }]`, for each format's own size model. */
    schema: { type: Array, default: () => [] },
    /** The filters applied, worded as the chip bar words them. */
    filterLabels: { type: Array, default: () => [] },
    /**
     * The filters a streamed read applies, when they differ.
     *
     * They do differ. A copy download answers the copy's own definition *and*
     * the live chips over it, so `filterLabels` lists both; a streamed read
     * owes the copy's definition nothing and compiles the live chips alone. One
     * list over both would have the dialog name a filter the streamed file does
     * not apply — a file holding rows the dialog says were filtered out.
     * Selected by `activeScope`, exactly as the plan and the unexpressed notes
     * already are. Null means the host has no separate list to offer.
     */
    streamFilterLabels: { type: Array, default: null },
    /**
     * An area bounds these rows.
     *
     * Decides whether the dialog says the shared-boundary sentence. Both
     * paths select by intersection — the working copy's own `areaTest` and the
     * library's `spatial.intersects` alike — so the note is as true of a copy
     * as it is of a streamed read.
     */
    areaFiltered: { type: Boolean, default: false },
    /** 'incomplete', 'outside' or 'partial' — the honesty gate. Null when clear. */
    blocked: { type: String, default: null },
    /** `{ kind, reason }` entries the FilterSpec could not carry. */
    unexpressed: { type: Array, default: () => [] },
    /**
     * The same download as a portable request, for the code echo.
     *
     * `{ dataset, area, filter }`, all of it serializable and all of it over
     * the REMOTE source — never the memory dataset a copy download actually
     * runs on, whose `source.rows` holds the host's live arrays and whose
     * `JSON.stringify` would write every row. A reader who takes this to
     * DuckDB or the QGIS plugin reads the published file, which is the only
     * form of it anything outside this tab can reach.
     */
    echo: { type: Object, default: null },
    /**
     * The same download, read from the source file instead.
     *
     * `{ dataset, area, filter }` over the remote parquet, with the chips
     * compiled into a real `FilterSpec` and the area condition's whole
     * geometry as an `Area`. Offered when the working copy cannot honestly
     * answer: a selection larger than this browser will hold is still
     * downloadable, it just has to be read again as it is written — and only
     * a streaming format can be written that way.
     */
    streamPlan: { type: Object, default: null },
    /** `{ kind, reason }` entries the streamed filter could not carry. */
    streamUnexpressed: { type: Array, default: () => [] },
    /**
     * Why no streamed read is offered, when the reason is worth saying.
     *
     * A bare string the dialog maps to a sentence, said beside the source-file
     * option, which the reader then sees refused rather than missing. Today
     * the only one is a projected source, which no writer in the library can
     * label honestly.
     */
    streamRefusal: { type: String, default: null },
    /**
     * The CRS the file this plan READS declares, or null for lon/lat.
     *
     * Only for a plan that reads the remote file. A working copy's rows are
     * reprojected to lon/lat on the way in, so a memory dataset writes lon/lat
     * whatever its source file holds — passing the source's CRS for one of
     * those would refuse every format over a projection the rows are no longer
     * in. See `crsFormatRefusal`.
     */
    sourceCrs: { type: String, default: null },
    /**
     * Why that CRS could not be reprojected away, when the host knows.
     *
     * A bare marker the dialog maps to a sentence: `tooLarge` for a file the
     * reprojecting read could not hold whole, `unresolved` for a CRS no
     * transform reaches lon/lat from. Null falls back to the plain refusal,
     * which is what a host that never tried to reproject should get.
     */
    crsReason: { type: String, default: null },
    /**
     * The CRS the rows were reprojected OUT OF on the way in, when they were.
     *
     * Null for rows that were lon/lat in the file, which is the common case and
     * needs no note. Set beside a `sourceCrs` of null, never instead of a
     * non-null one: the rows this dialog writes are lon/lat either way, and
     * this only says what had to happen for that to be true.
     */
    reprojectedFrom: { type: String, default: null },
    /**
     * The format to start on.
     *
     * The Files panel offers GeoJSON and GeoPackage as buttons of their own,
     * so a reader who pressed one has already chosen and should not have to
     * choose again inside the dialog.
     */
    preferFormat: { type: String, default: null },
  },
  emits: ['update:modelValue', 'update-copy', 'focus-table'],
  data() {
    return {
      loadingEngine: false,
      engineError: null,
      // Bumped by the registry's own `onFormatState` push subscription. The
      // format registry is module-scoped plain JavaScript and invisible to
      // Vue, so without this a lazy load that finished would not re-render
      // the picker that triggered it.
      formatsVersion: 0,
      api: null,
      chosen: null,
      state: 'idle',
      paused: false,
      handle: null,
      progress: null,
      // The engine's own state, mirrored off its `state` events. See `canPause`.
      engineState: null,
      result: null,
      error: null,
      ceiling: null,
      showCode: false,
      unsubscribe: null,
      // The reader has the source control on the streamed read.
      streaming: false,
      // The format each source was last left on, so moving between them is a
      // move back and not a reset: the two offer different sets, and a reader
      // who tries the source file and returns should find their GeoPackage
      // still chosen.
      heldChoice: { copy: null, stream: null },
      // Measured here and not read off `DownloadResult.elapsedMs`, which is
      // the *estimate's* elapsed time — on a one-minute read that is the one
      // number a reader would never mean.
      elapsedMs: 0,
      startedAt: 0,
    };
  },
  computed: {
    running() {
      return this.state === 'running';
    },
    /**
     * Which of the three roles is live.
     *
     * The host decides the first one; the source control moves the reader
     * between the copy and the streamed read, which answers the same question
     * from the source file instead of from rows the browser does not hold.
     */
    activeScope() {
      return this.streaming ? SCOPE_STREAM : this.scope;
    },
    activePlan() {
      return this.streaming ? this.streamPlan : this.plan;
    },
    activeUnexpressed() {
      return this.streaming ? this.streamUnexpressed : this.unexpressed;
    },
    // The filters this run actually applies. See `streamFilterLabels`.
    activeFilterLabels() {
      if (this.activeScope === SCOPE_STREAM && this.streamFilterLabels) {
        return this.streamFilterLabels;
      }
      return this.filterLabels;
    },
    // A streamed read answers from the source file, so the copy's coverage is
    // no longer a reason to refuse.
    showBlocked() {
      return Boolean(this.blocked) && !this.streaming;
    },
    canStream() {
      return canStreamToDisk();
    },
    blobCapText() {
      return formatBytes(downloadLimits().blobMaxBytes, this.$i18n.locale);
    },
    spatialNote() {
      return this.activeScope === SCOPE_STREAM || this.areaFiltered;
    },
    /**
     * Whether to say that the file is the selection and not the view.
     *
     * Only where a selection bounds the rows, and never for a whole published
     * file, which is bounded by nothing and has no view to be confused with.
     */
    showsSelection() {
      return this.areaFiltered && this.activeScope !== SCOPE_WHOLE;
    },
    /**
     * Both sources are on the table, so the reader picks between them.
     *
     * Shown for a refusal too: a source-file option the reader can see is
     * refused, with the reason beside it, says more than no option at all.
     */
    hasSourceChoice() {
      return !this.explain && Boolean(this.streamPlan || this.streamRefusal);
    },
    copyFormatCount() {
      return this.choicesFor(this.scope).filter(entry => !entry.refusal).length;
    },
    streamFormatCount() {
      return this.choicesFor(SCOPE_STREAM).filter(entry => !entry.refusal).length;
    },
    // Every format the picker could list, offerable or not. Zero until the
    // engine has loaded, which is when the counts mean nothing anyway.
    formatTotal() {
      return this.choicesFor(this.scope).length;
    },
    /**
     * The source is not in lon/lat, so every converted format is refused.
     *
     * Not shown in explain mode, which offers no formats to refuse and already
     * points at the published GeoParquet — the one file of a projected dataset
     * that is right by definition, since it is the dataset.
     */
    crsBlocked() {
      return !this.explain && !isLonLatCrs(this.sourceCrs);
    },
    /**
     * The CRS as the refusal copy names it. `UNKNOWN` is this app's marker for
     * a source that declares a CRS it does not name (an explicit `null`, or
     * PROJJSON with no authority code) — a reader shown "this file is in
     * UNKNOWN" would go looking for a system called that, so the marker is
     * replaced with words that say what is actually known.
     */
    crsLabel() {
      if (this.sourceCrs === UNKNOWN_CRS) {
        return this.$t('download.crs.undeclared');
      }
      return this.sourceCrs ?? '';
    },
    /**
     * The refusal, in one sentence.
     *
     * A reason with no sentence of its own falls back to the plain refusal
     * rather than printing a marker: a new reason arriving from a host must
     * still read as a sentence, and the plain one is true whatever the reason.
     */
    crsBlockedText() {
      const key = `download.crs.${this.crsReason ?? 'blocked'}`;
      const args = { crs: this.crsLabel };
      return this.$te(key) ? this.$t(key, args) : this.$t('download.crs.blocked', args);
    },
    part() {
      return this.activeScope === SCOPE_WHOLE ? PART_WHOLE : PART_SUBSET;
    },
    /** What this download is, in one sentence, from what the host knows. */
    scopeSentence() {
      const count = this.rowCount === null ? null : formatCount(this.rowCount, this.$i18n.locale);
      if (this.activeScope === SCOPE_WHOLE) {
        return count
          ? this.$t('download.scope.whole', { rows: count }, this.rowCount)
          : this.$t('download.scope.wholePlain');
      }
      if (this.activeScope === SCOPE_STREAM) {
        return this.$t('download.scope.stream');
      }
      if (count === null) {
        return this.$t('download.scope.copyPlain');
      }
      if (this.totalRows && this.totalRows !== this.rowCount) {
        return this.$t('download.scope.copyFiltered', {
          rows: count, total: formatCount(this.totalRows, this.$i18n.locale),
        }, this.rowCount);
      }
      return this.$t('download.scope.copy', { rows: count }, this.rowCount);
    },
    /**
     * The formats on offer, each with roughly what it would write.
     *
     * `formatsVersion` is read so Vue re-runs this when a lazy load changes
     * state; the registry itself is not reactive.
     */
    formatChoices() {
      return this.choicesFor(this.activeScope);
    },
    /**
     * Whether the engine is at a point it can be paused at.
     *
     * Read off the `state` events rather than `handle.state`: the handle is
     * `markRaw`'d — it has to be — so its own getter is invisible to Vue and a
     * button bound to it would never re-render.
     */
    canPause() {
      return this.engineState === 'running';
    },
    canStart() {
      return Boolean(this.chosen) && !this.showBlocked && !this.loadingEngine && Boolean(this.activePlan);
    },
    phaseText() {
      const phase = this.progress?.phase;
      if (this.paused) {return this.$t('download.phase.paused');}
      if (phase === 'loading-format') {
        const label = this.formatChoices.find(e => e.id === this.chosen)?.label ?? this.chosen;
        return this.$t('download.phase.loadingFormat', { format: label });
      }
      const key = `download.phase.${String(phase || 'planning').replace(/-/g, '')}`;
      return this.$te(key) ? this.$t(key) : this.$t('download.phase.planning');
    },
    progressText() {
      const p = this.progress;
      if (!p) {return null;}
      const parts = [];
      // `??` kept a `rowsMatched: 0` from a first `reading` event in
      // preference to rows the writer has already written, so the line said
      // nothing while the file grew.
      const rows = p.rowsMatched || p.rowsWritten || 0;
      if (rows > 0) {
        parts.push(this.$t('download.progress.rows', { count: formatCount(rows, this.$i18n.locale) }, rows));
      }
      if (p.bytesRead > 0) {
        parts.push(this.$t('download.progress.read', { size: formatBytes(p.bytesRead, this.$i18n.locale) }));
      }
      return parts.length > 0 ? parts.join(' · ') : null;
    },
    successText() {
      const r = this.result;
      if (!r) {return '';}
      const size = formatBytes(r.bytes, this.$i18n.locale);
      const seconds = Math.max(1, Math.round((this.elapsedMs ?? 0) / 1000));
      if (typeof r.rows === 'number') {
        return this.$t('download.success.saved', {
          filename: r.filename, rows: formatCount(r.rows, this.$i18n.locale), size, seconds,
        });
      }
      return this.$t('download.success.savedPlain', { filename: r.filename, size, seconds });
    },
    ceilingText() {
      const est = this.ceiling;
      if (!est) {return this.$t('download.ceiling.plain');}
      return this.$t('download.ceiling.note', {
        size: formatBytes(est.outputBytes?.estimate ?? 0, this.$i18n.locale),
        limit: formatBytes(
          est.ceiling?.limits?.outputBytes ?? downloadLimits().maxOutputBytes, this.$i18n.locale,
        ),
      });
    },
    errorText() {
      if (!this.error) {return '';}
      const described = describeError(this.error);
      if (described.key && this.$te(described.key)) {
        return this.$t(described.key);
      }
      return described.code ? `${described.code}: ${described.message}` : described.message;
    },
    /**
     * The name this download would be saved under.
     *
     * The echo names it too, so the SQL beside the button writes to the same
     * file the button would — otherwise a reader who ran the statement would
     * get a `.parquet` holding GeoJSON.
     */
    suggestedFilename() {
      const entry = this.formatChoices.find(e => e.id === this.chosen);
      return downloadFilename({ title: this.title, extension: entry?.extension, part: this.part });
    },
    /** Shapefile's field-name truncation and the like, as the writer reports it. */
    formatWarnings() {
      return (this.result?.formatWarnings ?? []).slice(0, WARNING_LIMIT);
    },
    /** How many warnings the cap above dropped, so the list can own its tail. */
    moreWarnings() {
      return Math.max(0, (this.result?.formatWarnings?.length ?? 0) - WARNING_LIMIT);
    },
    /**
     * Each filter the FilterSpec could not carry, said in words.
     *
     * A reason with no sentence of its own falls back to the generic one
     * rather than printing a code: a new refusal code arriving from the
     * library must still read as a sentence, and it must still be shown —
     * dropping it is the one outcome that would make the download quietly
     * answer a different question from the table.
     */
    unexpressedText() {
      return (this.activeUnexpressed ?? []).map((item) => {
        const key = `download.unexpressed.${item.reason}`;
        const args = {
          column: item.column ?? item.kind, kind: item.kind, op: item.op ?? '', crs: item.crs ?? '',
        };
        return this.$te(key) ? this.$t(key, args) : this.$t('download.unexpressed.unsupported', args);
      });
    },
    hasCode() {
      return Boolean(this.echo?.dataset) && !this.explain;
    },
    /**
     * The portable request, with the format the reader has chosen in it.
     *
     * Built here and not handed over whole, because `output.format` is the one
     * field only the picker knows — and a request echoing a format the reader
     * did not pick is worse than no echo.
     *
     * The area is **inlined into `filter.area`**, and there is no top-level
     * `area` field. `cng-request/1.0` has none (see `DownloadRequest` in
     * @cngeo/extract-core's types.js): a serialized request either inlines the
     * `AreaDocument` in the filter or carries `{ ref: 'area' }`, and a ref
     * resolves only against the live `Area` that `downloadRequest()` is handed
     * beside it. Nothing reading this echo has one. Left as a ref, the SQL
     * generator reads "no area" and emits a statement with no spatial WHERE at
     * all, and the JSON carries a pointer at nothing — so the echo would select
     * the whole file while the download selects an area.
     */
    echoRequest() {
      if (!this.echo?.dataset) {return null;}
      const filter = { ...(this.echo.filter ?? { spec: 'cng-filter/1.0' }) };
      if (this.echo.area) {
        filter.area = this.echo.area;
      } else {
        // `filterFromConditions` states the ref whenever a spatial chip is
        // live. With no document to inline, an unresolvable ref is worse than
        // silence: the generators read it as an area and cannot draw it.
        delete filter.area;
      }
      return {
        spec: 'cng-request/1.0',
        dataset: this.echo.dataset,
        filter,
        output: { format: this.chosen ?? 'geoparquet', filename: this.suggestedFilename },
      };
    },
    echoSql() {
      const request = this.echoRequest;
      if (!request) {return null;}
      try {
        return new DuckDbSqlGenerator().generate(request) || null;
      } catch {
        return null;
      }
    },
  },
  watch: {
    modelValue: {
      immediate: true,
      handler(open) {
        if (open) {
          // A reopened dialog is a fresh question. Leaving the last run's
          // success box up would have the reader press Download under a
          // sentence that already says "Saved".
          this.streaming = false;
          this.heldChoice = { copy: null, stream: null };
          this.reset();
          this.prepare();
          if (this.api) {this.chooseDefault();}
        }
      },
    },
    scope() {
      this.chosen = null;
      if (this.api) {this.chooseDefault();}
    },
    preferFormat() {
      if (this.api && this.state === 'idle') {this.chooseDefault();}
    },
  },
  beforeUnmount() {
    this.unsubscribe?.();
    this.unsubscribe = null;
    // A run outlives its dialog otherwise: the handle would go on reading and
    // writing into a sink nothing is watching.
    this.handle?.cancel?.('dialog closed');
    this.handle = null;
  },
  methods: {
    async prepare() {
      if (this.api || this.explain || this.loadingEngine) {return;}
      this.loadingEngine = true;
      this.engineError = null;
      try {
        const api = await loadDownloadEngine();
        this.api = markRaw(api);
        this.unsubscribe = api.core.onFormatState(() => {
          this.formatsVersion += 1;
        });
        this.formatsVersion += 1;
        this.chooseDefault();
      } catch (err) {
        this.engineError = this.$t('download.engineFailed');
        console.error(err);
      } finally {
        this.loadingEngine = false;
      }
    },
    /**
     * Why one format is not on offer, in words.
     *
     * Only for a refusal that is about that one format. A CRS refusal is the
     * same for all of them and is said once in the banner instead.
     */
    refusalText(reason) {
      return this.$t(`download.format.${reason}`, { crs: this.crsLabel });
    },
    /**
     * The formats one scope would offer, each with roughly what it would
     * write.
     *
     * Asked of a scope rather than of the live one, because the source control
     * above the picker states how many formats the OTHER source has — which is
     * the whole point of putting the two sources in one dialog.
     *
     * `formatsVersion` is read so Vue re-runs its callers when a lazy load
     * changes state; the registry itself is not reactive.
     */
    choicesFor(scope) {
      void this.formatsVersion;
      if (!this.api) {return [];}
      const buffering = new Set(this.api.formats.bufferingFormats?.() ?? []);
      return this.api.formats.listFormats()
        // The raw passthrough is a verbatim copy of the published file, which
        // the Files panel's own Download button already is. Offering it here
        // would be the same bytes under a second name.
        .filter(entry => entry.id !== this.api.core.RAW_FORMAT_ID)
        .map((entry) => {
          // Two rules, and the CRS one is checked second because it is the
          // narrower answer: a buffering format over a streamed read is
          // refused for its size whatever the coordinates are, and telling a
          // reader about a projection when the real obstacle is memory would
          // send them off to fix the wrong thing.
          const sized = buffering.has(entry.id) ? formatRefusal(scope, entry.id) : null;
          const refusal = sized ?? crsFormatRefusal(entry.id, this.sourceCrs);
          return {
            ...entry,
            refusal,
            // A CRS refusal has no note of its own: it is the same refusal for
            // every format, and the banner above the picker already states it.
            refusalNote: sized,
            outputSize: this.outputSizeOf(entry, scope),
          };
        });
    },
    /**
     * Answer from the working copy, or from the source file.
     *
     * Both ways, and as often as the reader likes: the streamed read offers
     * fewer formats, and a reader who finds that out by pressing the button
     * has to be able to press it back.
     */
    chooseSource(source) {
      const stream = source === 'stream';
      if (stream === this.streaming || (stream && !this.streamPlan)) {return;}
      this.heldChoice[this.streaming ? 'stream' : 'copy'] = this.chosen;
      this.streaming = stream;
      const held = this.heldChoice[stream ? 'stream' : 'copy'];
      const offerable = this.formatChoices.find(entry => entry.id === held && !entry.refusal);
      if (offerable) {this.chosen = offerable.id;}
      else {this.chooseDefault();}
    },
    // The format the picker starts on: the one the reader already pressed a
    // button for, or the first that this scope can actually offer.
    chooseDefault() {
      const choices = this.formatChoices;
      const preferred = choices.find(entry => entry.id === this.preferFormat && !entry.refusal);
      this.chosen = (preferred ?? choices.find(entry => !entry.refusal))?.id ?? null;
    },
    /**
     * Roughly what this format would write, from its own model — never from a
     * request.
     *
     * The models are driven by column count and a sampled geometry size, so
     * they are soft for boundary polygons with thousands of vertices (the
     * prior branch measured CSV modelled at 134 kB writing 618 kB). That is
     * why this is a quiet caption beside a button and not a promise.
     */
    outputSizeOf(entry, scope = this.activeScope) {
      // A streamed read has no row count to model from: how many features a
      // multi-gigabyte file holds inside an area is the thing the run is
      // about to find out. A caption here would be a guess wearing a suit.
      if (scope === SCOPE_STREAM) {return null;}
      if (typeof entry.estimateBytes !== 'function' || this.rowCount === null) {
        return null;
      }
      try {
        const bounded = entry.estimateBytes(this.schema, this.api.core.boundedExact(this.rowCount));
        const bytes = bounded?.estimate;
        return Number.isFinite(bytes) ? this.$t('download.format.about', {
          size: formatBytes(bytes, this.$i18n.locale),
        }) : null;
      } catch {
        return null;
      }
    },
    async start() {
      if (!this.canStart) {return;}
      const filename = this.suggestedFilename;
      this.state = 'running';
      this.progress = null;
      this.error = null;
      this.result = null;
      this.ceiling = null;
      this.paused = false;
      let sink;
      try {
        // Inside the click, before any other await: a save picker refuses
        // outside the user's own gesture, and one `await` is enough to lose it.
        sink = await createSink({
          suggestedName: filename,
          blobMaxBytes: downloadLimits().blobMaxBytes,
        });
        if (PARQUET_OUTPUT_FORMATS.includes(this.chosen)) {
          await ensureParquetWriter();
        }
      } catch (err) {
        this.fail(err);
        return;
      }
      this.run(sink, filename);
    },
    run(sink, filename) {
      const { core } = this.api;
      this.startedAt = Date.now();
      let handle;
      try {
        handle = core.download(
          this.activePlan.dataset,
          this.activePlan.area ?? null,
          this.activePlan.filter,
          { format: this.chosen, filename },
          {
            sink,
            ceiling: downloadCeiling({
              maxOutputBytes: downloadLimits().maxOutputBytes,
              blobMaxBytes: downloadLimits().blobMaxBytes,
            }),
          },
        );
      } catch (err) {
        this.fail(err);
        return;
      }
      this.handle = markRaw(handle);
      this.engineState = handle.state ?? 'planning';
      handle.on('progress', (p) => {
        // Phases interleave on the memory engine — `writing` can precede the
        // first `reading` — so nothing here may assume an order. They also
        // carry different fields: the engines count `rowsMatched` cumulatively
        // while the writer reports `rowsWritten` for the batch it just wrote.
        // Replacing the object made the line alternate between the two counts
        // and drop the bytes clause every other frame, so they are merged.
        this.progress = markRaw(mergeProgress(this.progress, p));
      });
      handle.on('state', ({ state }) => {
        this.engineState = state;
        this.paused = state === 'paused';
      });
      handle.on('ceiling', ({ estimate }) => {
        this.ceiling = markRaw(estimate);
        this.state = 'blocked';
      });
      this.settle(handle.result);
    },
    /**
     * Wait for the run, through a ceiling breach.
     *
     * `handle.result` is a getter, not a fixed promise: a breach rejects the
     * promise the run owned and `acceptCeiling()` installs a fresh one. So a
     * rejection while the handle is still `blocked` is not the end of the run
     * and must not be reported as one.
     */
    async settle(promise) {
      try {
        const result = await promise;
        this.elapsedMs = Date.now() - this.startedAt;
        this.result = markRaw(result);
        // A blob sink held every byte in memory and nothing has saved it yet.
        if (result.sink?.kind === 'blob') {
          saveBlob(result.sink.blob, result.filename || this.suggestedFilename);
        }
        this.state = 'done';
        this.handle = null;
      } catch (err) {
        // Either the handle or our own ceiling handler will have said so by
        // now; the two are set a microtask apart and neither order is promised.
        if (err?.code === 'CEILING_EXCEEDED' && (this.handle?.state === 'blocked' || this.state === 'blocked')) {
          // Stay blocked; `acceptCeiling` or `stop` decides what happens next.
          return;
        }
        if (err?.code === 'CANCELLED' || this.state === 'cancelled') {
          this.state = 'cancelled';
          this.handle = null;
          return;
        }
        this.fail(err);
      }
    },
    acceptCeiling() {
      const handle = this.handle;
      if (!handle) {return;}
      this.state = 'running';
      this.ceiling = null;
      // The clock is NOT restarted. A reader who answers the ceiling question
      // after a minute's thought has still waited for the whole read, and
      // "Saved … 2 s" over a two-minute download is the one number they would
      // never mean.
      this.settle(handle.acceptCeiling());
    },
    pause() {
      this.handle?.pause?.();
    },
    resume() {
      this.handle?.resume?.();
    },
    async stop() {
      this.state = 'cancelled';
      await this.handle?.cancel?.();
      this.handle = null;
    },
    fail(err) {
      // Dismissing the OS save dialog came through here and surfaced as a
      // yellow "The save was not permitted…". The reader did that on purpose,
      // so it ends the same way pressing Stop does. See `isDismissal`.
      if (isDismissal(err)) {
        this.error = null;
        this.state = 'cancelled';
        this.handle = null;
        return;
      }
      this.error = markRaw(err ?? new Error('unknown'));
      this.state = 'failed';
      this.handle = null;
    },
    reset() {
      this.state = 'idle';
      this.progress = null;
      this.result = null;
      this.error = null;
      this.ceiling = null;
      // A fresh question keeps nothing of the last run. A `paused` left set
      // would word the next run's first frame "Paused.", and a handle left in
      // place would have Pause and Stop drive a run that is already over.
      this.paused = false;
      this.engineState = null;
      this.handle?.cancel?.('download reset');
      this.handle = null;
    },
    close(open) {
      if (open) {return;}
      if (this.running || this.state === 'blocked') {
        this.stop();
      }
      this.$emit('update:modelValue', false);
    },
  },
};
</script>

<style lang="scss" scoped>
.download-scope {
  font-size: 0.9375rem;
  margin-bottom: 0.5rem;
}

.download-filters {
  font-size: 0.8125rem;
  color: var(--pb-ink-2);
  margin-bottom: 0.5rem;
  padding-left: 1.25rem;
}

.download-note {
  font-size: 0.8125rem;
  color: var(--pb-ink-2);
}

.download-unexpressed {
  color: var(--bs-warning-text-emphasis, inherit);
}

.download-selection {
  margin-bottom: 0.5rem;
}

.download-source {
  margin-bottom: 0.75rem;
}

// The picker stays on screen through the run so the footer does not move, so
// it has to look as locked as it is: without this the radios dim and the
// labels beside them do not.
.download-formats:disabled .form-check-label {
  opacity: 0.65;
}

.download-legend {
  font-size: 0.8125rem;
  font-weight: 600;
  color: var(--pb-ink-2);
}

.download-weight,
.download-help {
  font-size: 0.78rem;
  color: var(--pb-ink-3);
}

.download-help {
  display: block;
}

.download-failed {
  color: var(--bs-danger, inherit);
}

.download-progress {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  font-size: 0.875rem;
}

.download-counters {
  color: var(--pb-ink-2);
  font-variant-numeric: tabular-nums;
}

.download-warnings {
  margin-top: 0.375rem;
  padding-left: 1.25rem;
  font-size: 0.78rem;
}

.download-warnings-more {
  color: var(--pb-ink-2);
}

.download-code-title {
  margin-top: 0.5rem;
  font-size: 0.8125rem;
  color: var(--pb-ink-2);
}

.download-code {
  margin: 0;
  padding: 0.5rem;
  overflow-x: auto;
  font-size: 0.75rem;
  background: var(--pb-fill);
  border-radius: 6px;
}
</style>
