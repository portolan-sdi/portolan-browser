import { STAC } from 'stac-js';
import { zarrDisplayReadiness } from '../../utils/displayReadiness.js';

/**
 * The readiness chip a child listing shows beside a collection's name.
 *
 * The chip is a by-product of metadata the listing already holds: children in
 * these lists are often shallow links whose document has not loaded, or
 * collections that carry no cube metadata at all, and either way the chip
 * simply does not show. Nothing here fetches anything — `zarrDisplayReadiness`
 * is synchronous and reads the child's own JSON.
 *
 * Two of its five states get a chip. `codec` renders now (PR 1 decodes GRIB
 * through gribberish), so it gets none, and `grid` and `unknown` say nothing a
 * reader scanning a list can act on.
 *
 * The host component must supply a `data` computed: the loaded child document,
 * or something that is not a STAC object while it is still a link.
 *
 * A listing that groups its children by this same classification (Catalogs.vue)
 * has already called `zarrDisplayReadiness` once per child to decide which
 * group a row or tile falls in. The `readiness` prop lets it thread that
 * result down, so the chip reuses it instead of classifying the child a
 * second time. A host that does no such grouping leaves the prop unset, and
 * the chip falls back to computing it here, exactly as before.
 */
export default {
  props: {
    readiness: { type: Object, default: null }
  },
  computed: {
    readinessChip() {
      if (!(this.data instanceof STAC)) {
        return null;
      }
      const { state } = this.readiness || zarrDisplayReadiness(this.data);
      if (state === 'ready') {
        return this.$t('readiness.mapReady');
      }
      if (state === 'heavy') {
        return this.$t('readiness.timeSeries');
      }
      return null;
    }
  }
};
