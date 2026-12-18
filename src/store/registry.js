import axios from 'axios';
import { hasText, isObject } from 'stac-js/src/utils.js';
import { catalogKey, parseRegistryExport, registryGenerated } from '../utils/registry';

// Long enough for a cold CDN fetch, short enough that a hung registry does not
// hold the page hostage.
export const REGISTRY_TIMEOUT_MS = 15000;

// The Portolan registry export, fetched once per visit. The registry page,
// the Jump field in the bar and the by-line of a catalog all read it.
export default {
  namespaced: true,
  state: () => ({
    entries: [],
    generated: null,
    // null = not requested, 'loading', 'loaded' or 'error'
    status: null
  }),
  getters: {
    loading: state => state.status === 'loading',
    failed: state => state.status === 'error',
    // The registry entry of a catalog URL, or null. Spellings of one catalog
    // (with or without catalog.json, a trailing slash) match.
    entryForUrl: state => (url) => {
      const key = catalogKey(url);
      if (!key) {
        return null;
      }
      return state.entries.find(entry => catalogKey(entry.url) === key) || null;
    }
  },
  mutations: {
    loading(state) {
      state.status = 'loading';
    },
    loaded(state, { entries, generated }) {
      state.entries = entries;
      state.generated = generated;
      state.status = 'loaded';
    },
    failed(state) {
      state.status = 'error';
    }
  },
  actions: {
    async load(cx, { force = false } = {}) {
      const url = cx.rootState.registryUrl;
      if (!hasText(url)) {
        return;
      }
      if (!force && ['loading', 'loaded'].includes(cx.state.status)) {
        return;
      }
      cx.commit('loading');
      try {
        // The registry is a third-party host, so a hang must not leave the page
        // waiting on it forever with nothing said.
        const response = await axios.get(url, { timeout: REGISTRY_TIMEOUT_MS });
        // A registry that legitimately lists nothing is not a failure. Only a
        // response that is not a registry document at all is. An error page
        // served with a 200 lands here rather than in the catch.
        if (!isObject(response.data) || !Array.isArray(response.data.links)) {
          throw new Error('The response is not a Portolan registry export');
        }
        cx.commit('loaded', {
          entries: parseRegistryExport(response.data),
          generated: registryGenerated(response.data)
        });
      } catch (error) {
        console.error('Failed to load the Portolan registry:', error);
        cx.commit('failed');
      }
    }
  }
};
