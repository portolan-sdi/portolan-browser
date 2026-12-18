// Picks what the hover card on the map shows for one feature: a title, when
// the feature has a name-like attribute, and the first few other attributes.
// Geometry, ids and nested values are left out.

const MAX_ROWS = 4;
const MAX_VALUE = 48;
// Attributes a person rarely wants to read first.
const SKIP = /^(?:geom|geometry|bbox|.*_bbox|ogc_fid|fid|shape_.*|__.*)$/i;
const ID_LIKE = /(?:^|_)(?:id|code|year)$|id$/i;
const TITLE_KEYS = ['name', 'title', 'label', 'NAME', 'Name'];

export function summarizeFeature(properties = {}) {
  const entries = Object.entries(properties)
    .filter(([key, value]) => !SKIP.test(key) && value !== null && value !== undefined && value !== '' && typeof value !== 'object');
  const titleKey = TITLE_KEYS.find(key => typeof properties[key] === 'string' && properties[key].length > 0);
  const rows = entries
    .filter(([key]) => key !== titleKey)
    .slice(0, MAX_ROWS)
    .map(([key, value]) => {
      // An id or a code reads as typed. Other numbers get the locale's grouping.
      const grouped = typeof value === 'number' && !ID_LIKE.test(key);
      let text = grouped ? value.toLocaleString() : String(value);
      if (text.length > MAX_VALUE) {
        text = `${text.slice(0, MAX_VALUE - 1)}…`;
      }
      return { key, value: text };
    });
  if (!titleKey && rows.length === 0) {
    return null;
  }
  return { title: titleKey ? properties[titleKey] : null, rows };
}
