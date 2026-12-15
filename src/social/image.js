// Picks the image a link preview shows.
//
// Unfurlers fetch the image themselves, so only formats they all render are
// accepted: no GeoTIFF, no SVG (X and Facebook refuse it).

const PREVIEW_ROLES = ['thumbnail', 'overview'];
const IMAGE_TYPES = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif', 'image/apng', 'image/avif'];
const IMAGE_EXTENSIONS = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'apng', 'avif'];

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function extensionOf(href) {
  const path = href.split(/[?#]/, 1)[0];
  const match = path.match(/\.([a-z0-9]+)$/i);
  return match ? match[1].toLowerCase() : null;
}

/**
 * Whether an unfurler can show the file behind an asset or link.
 * The media type decides when given, the file extension otherwise.
 * A URL with neither (e.g. a rendering endpoint) is given the benefit of the doubt.
 */
export function isWebImage(item) {
  if (typeof item.type === 'string' && item.type.trim()) {
    return IMAGE_TYPES.includes(item.type.split(';')[0].trim().toLowerCase());
  }
  const extension = extensionOf(item.href);
  return extension === null || IMAGE_EXTENSIONS.includes(extension);
}

function hasRole(asset, key, role) {
  return key === role || (Array.isArray(asset.roles) && asset.roles.includes(role));
}

function assetCandidates(data, role) {
  const assets = isObject(data.assets) ? Object.entries(data.assets) : [];
  return assets
    .filter(([, asset]) => isObject(asset) && typeof asset.href === 'string' && asset.href)
    .filter(([key, asset]) => hasRole(asset, key, role))
    .map(([key, asset]) => ({ ...asset, key }));
}

function previewLinks(data) {
  const links = Array.isArray(data.links) ? data.links : [];
  return links.filter(link => isObject(link) && link.rel === 'preview' && typeof link.href === 'string' && link.href);
}

/**
 * The best preview image of a STAC object.
 * Assets with the role "thumbnail" win, then "overview" assets, then
 * `preview` links.
 *
 * @param {Object} data - A STAC Catalog, Collection or Item as plain JSON
 * @returns {{href: string, title: (string|undefined), key: (string|undefined), roles: (Array|undefined)}|null} The href may be relative to the object
 */
export function pickImage(data) {
  if (!isObject(data)) {
    return null;
  }
  const groups = [
    ...PREVIEW_ROLES.map(role => assetCandidates(data, role)),
    previewLinks(data)
  ];
  for (const group of groups) {
    const found = group.find(isWebImage);
    if (found) {
      return { href: found.href, title: typeof found.title === 'string' ? found.title : undefined, key: found.key, roles: found.roles };
    }
  }
  return null;
}
