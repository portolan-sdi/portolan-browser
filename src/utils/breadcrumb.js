// The bar holds this many crumbs before the middle folds.
const MAX_CRUMBS = 5;

// The URL of a STAC object, which is the key of a crumb.
const urlOf = stac => stac?.getAbsoluteUrl?.();

// Keeps the first and the last crumbs and folds the middle into one "…"
// entry that lists what it hides, so a deep trail fits in the bar.
export function collapse(trail, maxCrumbs) {
  if (trail.length <= maxCrumbs) {
    return trail;
  }
  const head = trail.slice(0, 1);
  const tail = trail.slice(trail.length - (maxCrumbs - 2));
  const hidden = trail.slice(1, trail.length - (maxCrumbs - 2));
  return [...head, { key: 'collapsed', label: '…', to: null, hidden }, ...tail];
}

// Builds the trail of links in the bar: the registry, the root catalog, the
// catalogs between the root and the page, and the page itself.
//
// `parents` is the store's `parents` list, nearest parent first, as
// `loadParents` fills it. It may still describe the previous page while the
// new one loads. Callers pass `parentUrl`, the absolute URL of the page's own
// parent link. When the nearest parent does not match it, the list is stale
// and only the root is used.
//
// A crumb is `{ key, label, to }`. The last crumb has no `to`.
export function buildCrumbs({
  registry = null,
  root = null,
  parents = null,
  current = null,
  parentUrl = null,
  extra = null,
  getTitle = stac => stac?.title || stac?.id || '',
  toPath = url => url
}) {
  const trail = [];
  if (registry) {
    trail.push({ key: 'registry', label: registry.label, to: registry.to });
  }

  const currentUrl = current ? urlOf(current) : null;
  const rootUrl = root ? urlOf(root) : null;

  let chain = [];
  const usable = Array.isArray(parents) && parents.length > 0
    && (!parentUrl || urlOf(parents[0]) === parentUrl);
  if (usable) {
    chain = parents.slice().reverse();
  }
  else if (root && rootUrl !== currentUrl) {
    chain = [root];
  }
  // The root comes first even when the parent chain stops short of it.
  if (root && rootUrl !== currentUrl && (chain.length === 0 || urlOf(chain[0]) !== rootUrl)) {
    chain.unshift(root);
  }

  const seen = new Set();
  for (const stac of chain) {
    const url = urlOf(stac);
    if (!url || url === currentUrl || seen.has(url)) {
      continue;
    }
    seen.add(url);
    trail.push({ key: url, label: getTitle(stac), to: toPath(url) });
  }

  if (current) {
    trail.push({ key: currentUrl || 'current', label: getTitle(current), to: extra ? toPath(currentUrl) : null });
  }
  if (extra) {
    trail.push({ key: 'extra', label: extra, to: null });
  }
  if (trail.length > 0) {
    trail[trail.length - 1].to = null;
  }

  return collapse(trail, MAX_CRUMBS);
}

