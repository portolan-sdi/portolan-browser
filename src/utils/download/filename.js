// What the saved file is called.
//
// The name is the only part of a download the reader keeps, so it has to say
// which collection the rows came from and whether they are all of it. A file
// called `download.geojson` in a folder of six of them is a file nobody can
// tell apart a week later.
//
// Nothing here is i18n'd. A filename travels: it is read by other people's
// tools, pasted into scripts, and sorted in a file manager, so it stays
// ASCII-safe and lowercase whatever the interface language is.

/** The three things a download can be, for the suffix that says which. */
export const PART_WHOLE = 'whole';
export const PART_SUBSET = 'subset';

// Everything a file manager, a shell and a zip entry name all agree on.
// Unicode is folded rather than escaped: a collection called "Beschränkte
// Gebäude" becomes `beschrankte-gebaude`, which is still recognisable, where
// percent-escapes would not be.
function slug(text) {
  return String(text ?? '')
    .normalize('NFKD')
    // Combining marks, once NFKD has separated them from their letters.
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    // Long enough to stay recognisable, short enough to leave room for the
    // suffix and the extension inside the 255-byte limit every filesystem has.
    .slice(0, 80);
}

/**
 * The name to suggest for a download.
 *
 * @param options.title The collection's or asset's own title, or its id.
 * @param options.extension The format's extension, as the plugin declares it
 *   (`geojson`, `gpkg`, `shp.zip` — more than one dot is allowed here; a save
 *   picker's own `accept` entry is not, so a caller that builds one has to cut
 *   the name back to its last dot itself).
 * @param options.part PART_WHOLE or PART_SUBSET, or null for no suffix.
 * @returns A filename with no path in it.
 *
 * A subset is suffixed and the whole dataset is not, which is the way round
 * that matters: an unqualified name is the whole thing, and a reader who finds
 * `-subset` in the name knows some rows are missing without opening it.
 */
export function downloadFilename({ title, extension, part = null } = {}) {
  const base = slug(title) || 'data';
  const suffix = part === PART_SUBSET ? '-subset' : '';
  const ext = String(extension || 'bin').replace(/^\.+/, '');
  return `${base}${suffix}.${ext}`;
}
