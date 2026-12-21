// Picks the plain links a catalog or collection panel shows under its
// description: README, Agent guide, Repository and Issues. A Portolan catalog
// declares them as `describedby`, `agents`, `vcs` and `issues` links. Older
// catalogs name the files only, so a link whose file is README.md or
// AGENTS.md also counts.

export const RESOURCE_KINDS = ['readme', 'agents', 'vcs', 'issues'];

const RELS = {
  readme: ['describedby', 'about'],
  agents: ['agents'],
  vcs: ['vcs'],
  issues: ['issues']
};

const FILES = {
  readme: /^readme(\.[a-z]+)?$/i,
  agents: /^agents(\.[a-z]+)?$/i
};

/**
 * The file a href points at: the last path segment, query and fragment
 * stripped. Also names asset files in ./assetGroups.js.
 *
 * @param {*} href
 * @returns {string}
 */
export function fileName(href) {
  return (typeof href === 'string' ? href : '').split(/[?#]/)[0].split('/').pop();
}

/**
 * @param {Array.<object>} links The links of a STAC entity.
 * @returns {Array.<{kind: string, link: object}>} At most one link per kind, in
 *   RESOURCE_KINDS order.
 */
export function pickResourceLinks(links) {
  const list = Array.isArray(links) ? links.filter(link => link && typeof link.href === 'string') : [];
  const result = [];
  for (const kind of RESOURCE_KINDS) {
    // The relation types are in the order of preference: a `describedby`
    // link wins over an `about` link that comes first in the list.
    let link = null;
    for (const rel of RELS[kind]) {
      link = link || list.find(l => l.rel === rel);
    }
    if (!link && FILES[kind]) {
      link = list.find(l => FILES[kind].test(fileName(l.href)));
    }
    if (link) {
      result.push({ kind, link });
    }
  }
  return result;
}

/**
 * Finds the link a source line points at: the `via` link of the entity.
 *
 * @param {Array.<object>} links
 * @returns {object|null}
 */
export function sourceLink(links) {
  return (Array.isArray(links) ? links : []).find(l => l?.rel === 'via' && typeof l.href === 'string') || null;
}
