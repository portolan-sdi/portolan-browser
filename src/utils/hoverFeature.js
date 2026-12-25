// Picks what the hover card on the map shows for one feature: a title, when
// the feature has a name-like attribute, and the first few other attributes.
// Geometry, ids and nested values are left out.

const MAX_ROWS = 4;
const MAX_VALUE = 48;
// Attributes a person rarely wants to read first.
const SKIP = /^(?:geom|geometry|bbox|.*_bbox|ogc_fid|fid|shape_.*|__.*)$/i;
// Columns that hold a key rather than a measure. The lowercase names are
// spelled out: a case-blind `id$` also matches words such as valid and grid,
// whose numbers a reader wants grouped.
const ID_LIKE = /(?:^|_)(?:id|code|year|fid|gid|uid|oid|objectid)$/i;
// The camel-case spelling of the same names, where the capital marks the
// suffix. Case-sensitive, for the same reason.
const ID_CAMEL = /[a-z]Id$/;
const TITLE_KEYS = ['name', 'title', 'label', 'NAME', 'Name'];

function isIdLike(key) {
  return ID_LIKE.test(key) || ID_CAMEL.test(key);
}

// `properties` may be null: GeoJSON allows it (RFC 7946) and MapLibre passes
// it through, so the guard is here rather than at each call site.
export function summarizeFeature(properties, locale = undefined) {
  const props = properties || {};
  const entries = Object.entries(props)
    .filter(([key, value]) => !SKIP.test(key) && value !== null && value !== undefined && value !== '' && typeof value !== 'object');
  const titleKey = TITLE_KEYS.find(key => typeof props[key] === 'string' && props[key].length > 0);
  const rows = entries
    .filter(([key]) => key !== titleKey)
    .slice(0, MAX_ROWS)
    .map(([key, value]) => {
      // An id or a code reads as typed. Other numbers get the locale's grouping.
      const grouped = typeof value === 'number' && !isIdLike(key);
      let text = grouped ? value.toLocaleString(locale) : String(value);
      if (text.length > MAX_VALUE) {
        text = `${text.slice(0, MAX_VALUE - 1)}…`;
      }
      return { key, value: text };
    });
  if (!titleKey && rows.length === 0) {
    return null;
  }
  return { title: titleKey ? props[titleKey] : null, rows };
}
