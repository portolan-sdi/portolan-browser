// Reads who made, processed and hosts a dataset from STAC `providers`, for the
// by-line under a page title and the provider sentence of a collection.

function hasRole(provider, role) {
  return Array.isArray(provider?.roles) && provider.roles.includes(role);
}

function named(provider) {
  return provider && typeof provider.name === 'string' && provider.name.trim().length > 0;
}

/**
 * @param {Array.<object>} providers STAC providers.
 * @returns {{producers: Array.<object>, processors: Array.<object>, hosts: Array.<object>}}
 */
export function providerRoles(providers) {
  const list = (Array.isArray(providers) ? providers : []).filter(named);
  return {
    producers: list.filter(p => hasRole(p, 'producer') || hasRole(p, 'licensor') && !list.some(q => hasRole(q, 'producer'))),
    processors: list.filter(p => hasRole(p, 'processor')),
    hosts: list.filter(p => hasRole(p, 'host'))
  };
}

/**
 * The parts of a by-line: the first producer, the number of other producers
 * and the first host, from the entity's providers. A registry entry fills in
 * what the providers leave out.
 *
 * @param {Array.<object>} providers
 * @param {object|null} registryEntry
 * @returns {{producer: string|null, others: number, host: string|null, official: boolean}}
 */
export function byLineParts(providers, registryEntry = null) {
  const { producers, hosts } = providerRoles(providers);
  let producer = producers[0]?.name || null;
  let others = Math.max(producers.length - 1, 0);
  let host = hosts[0]?.name || null;
  if (registryEntry) {
    if (!producer && registryEntry.producers?.length > 0) {
      producer = registryEntry.producers[0].name;
      others = registryEntry.producers.length - 1;
    }
    if (!host && registryEntry.host) {
      host = registryEntry.host.name;
    }
  }
  if (host === producer) {
    host = null;
  }
  return { producer, others, host, official: registryEntry?.kind === 'official' };
}

/**
 * The by-line text: "City of Philadelphia, hosted on Source Cooperative,
 * updated 12 Dec 2026", or "Official catalog from X, updated …".
 *
 * @param {Function} t The vue-i18n translate function.
 * @param {{producer: string|null, others: number, host: string|null, official: boolean}} parts
 * @param {string|null} date A formatted date, or null.
 * @param {boolean} withHost False leaves the host out.
 * @returns {string}
 */
export function byLineText(t, parts, date = null, withHost = true) {
  const { producer, others, host, official } = parts;
  let who = '';
  if (producer) {
    who = others > 0 ? t('index.byLine.andMore', { producer, count: others }, others) : producer;
    if (official) {
      who = t('index.byLine.official', { producer: who });
    }
    else if (host && withHost) {
      who = t('index.byLine.hosted', { producer: who, host });
    }
  }
  if (who && date) {
    return t('panel.byLine.updated', { who, date });
  }
  if (date) {
    return t('panel.byLine.updatedOnly', { date });
  }
  return who;
}

/**
 * Formats a date as "24 Nov 2026" in the given locale.
 *
 * @param {string|null} value An ISO 8601 date or date-time.
 * @param {string} locale
 * @param {boolean} withTime Adds the time in UTC.
 * @returns {string|null} Null when the value does not parse.
 */
export function formatDay(value, locale, withTime = false) {
  if (!value) {
    return null;
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  const options = { day: 'numeric', month: 'short', year: 'numeric' };
  if (withTime) {
    Object.assign(options, { hour: '2-digit', minute: '2-digit', timeZone: 'UTC', timeZoneName: 'short' });
  }
  else {
    // A date without a time is midnight UTC: show that day everywhere.
    options.timeZone = 'UTC';
  }
  return date.toLocaleDateString(locale, options);
}

/**
 * A collection's version, as the panel shows it.
 *
 * A version that is a date is formatted as one, because some publishers release
 * by the day. Anything else is the publisher's own string. `Date` reads "1.19"
 * as the nineteenth of January and fills the year in, so a FEMA collection at
 * version 1.19 read "Current version Jan 19, 2001".
 *
 * @param {string|number|null} value The declared version.
 * @param {string} locale
 * @returns {string} The version to show. Empty for no version.
 */
export function formatVersion(value, locale) {
  if (value === null || value === undefined) {
    return '';
  }
  const text = String(value).trim();
  // An ISO 8601 date or date-time, which is the one spelling a version may be
  // read as a day. A number with a dot in it is a version number.
  if (!/^\d{4}-\d{2}(-\d{2})?([T ]|$)/.test(text)) {
    return text;
  }
  return formatDay(text, locale) || text;
}
