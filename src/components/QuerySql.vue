<template>
  <div class="query-sql">
    <button
      type="button"
      class="query-sql-toggle"
      :aria-expanded="open ? 'true' : 'false'"
      :aria-controls="bodyId"
      @click="open = !open"
    >
      <BIconChevronDown class="query-sql-chevron" :class="{ shut: !open }" aria-hidden="true" />
      {{ $t('query.sql.title') }}
    </button>
    <div v-if="open" :id="bodyId" class="query-sql-body">
      <pre class="query-sql-text"><code>{{ sql }}</code></pre>
      <CopyButton
        :copyText="sql" size="sm" variant="outline-secondary" class="query-sql-copy"
        :buttonProps="{ title: $t('query.sql.copy'), 'aria-label': $t('query.sql.copy') }"
      >
        {{ $t('query.sql.copy') }}
      </CopyButton>
      <p class="query-sql-note">{{ $t('query.sql.note') }}</p>
      <!-- The column holds metres, and the shape the reader drew is in
           degrees. The statement compares the data's own numbers, so the note
           says where they came from. -->
      <p v-if="reprojected" class="query-sql-note query-sql-reprojected">
        {{ $t('query.sql.reprojected', { crs: reprojected }) }}
      </p>
    </div>
  </div>
</template>

<script>
import BIconChevronDown from '~icons/bi/chevron-down';
import CopyButton from './CopyButton.vue';

/**
 * The statement the preview's query compiles to, read-only, under the table.
 *
 * A reader who wants the same rows in DuckDB or another tool needs the WHERE
 * and the ORDER BY the chips built, and the chips are the only place those
 * exist. The FROM names the file rather than the engine's internal table, so
 * the statement is one a reader can run after replacing nothing.
 */
export default {
  name: 'QuerySql',
  components: {
    BIconChevronDown,
    CopyButton,
  },
  props: {
    sql: {
      type: String,
      required: true
    },
    // The CRS the statement's shapes were reprojected into, or null when the
    // geometry column already holds lon/lat.
    reprojected: {
      type: String,
      default: null
    }
  },
  data() {
    return {
      // Shut by default: the table is the answer, and the SQL is for the
      // reader who asks how it was reached.
      open: false,
    };
  },
  computed: {
    // One page can hold two previews — an item with both a Parquet and an
    // Iceberg asset — so the id of the body is this instance's, or the two
    // toggles would point at the same element.
    bodyId() {
      return `query-sql-body-${this._.uid}`;
    }
  }
};
</script>

<style lang="scss">
@import "../theme/variables.scss";

.query-sql {
  margin: 0.5rem 0.75rem;

  .query-sql-toggle {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    padding: 0;
    font-size: 0.8125rem;
    color: $secondary;
    background: none;
    border: 0;
  }

  .query-sql-chevron {
    transition: transform 0.15s ease;

    &.shut {
      transform: rotate(-90deg);
    }
  }

  .query-sql-body {
    margin-top: 0.375rem;
  }

  .query-sql-text {
    margin: 0;
    padding: 0.5rem;
    overflow-x: auto;
    font-size: 0.75rem;
    background: $light;
    border: 1px solid rgba(0, 0, 0, 0.1);
    border-radius: $border-radius;
  }

  .query-sql-copy {
    margin-top: 0.375rem;
  }

  .query-sql-note {
    margin: 0.375rem 0 0;
    font-size: 0.75rem;
    color: $secondary;
  }
}
</style>
