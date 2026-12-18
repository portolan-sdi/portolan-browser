<template>
  <nav class="share">
    <StacActions v-if="data" :data="data" variant="icon" bare />
    <b-dropdown
      v-if="canManage" variant="link" no-caret toggle-class="icon-btn"
      placement="bottom-end"
      :title="$t('source.manage')"
    >
      <template #button-content>
        <b-icon-gear /><span class="button-label">{{ $t('source.manage') }}</span>
      </template>
      <b-dropdown-item v-if="canAddCollections" :to="browserPaths.addCollection">
        <b-icon-folder-plus /> {{ $t('manage.addCollection') }}
      </b-dropdown-item>
      <b-dropdown-item v-if="canAddItems" :to="browserPaths.addItem">
        <b-icon-file-plus /> {{ $t('manage.addItem') }}
      </b-dropdown-item>
      <b-dropdown-item
        v-if="externalCreateLink" :href="externalCreateLink.getAbsoluteUrl()"
        target="_blank" rel="noopener noreferrer"
      >
        <b-icon-file-plus /> {{ externalCreateLink.title || $t('manage.create') }}
      </b-dropdown-item>
      <b-dropdown-item v-if="canEdit" :to="browserPaths.edit">
        <b-icon-pencil /> {{ $t('manage.edit') }}
      </b-dropdown-item>
      <b-dropdown-item
        v-if="externalEditLink" :href="externalEditLink.getAbsoluteUrl()"
        target="_blank" rel="noopener noreferrer"
      >
        <b-icon-pencil /> {{ externalEditLink.title || $t('manage.edit') }}
      </b-dropdown-item>
      <b-dropdown-item v-if="canDelete" @click="confirmDelete = true">
        <b-icon-trash /> {{ $t('manage.delete') }}
      </b-dropdown-item>
    </b-dropdown>
    <b-button
      variant="icon" id="popover-share-btn"
      :title="$t('source.share.withOthers')" tag="a" tabindex="0"
    >
      <b-icon-box-arrow-up /><span class="button-label">{{ $t('source.share.title') }}</span>
    </b-button>

    <!-- The source details open from the More menu. The id is kept from the
         popover this modal replaces, so hooks and tests that look for it still work. -->
    <b-modal
      v-if="url" id="popover-link" :model-value="sourceOpen" :title="$t('source.title')"
      no-footer size="lg" teleport-to="#stac-browser"
      @update:model-value="$emit('update:sourceOpen', $event)"
    >
      <template v-if="data">
        <b-row v-if="stacId" class="stac-id">
          <b-col cols="4">{{ $t('source.id') }}</b-col>
          <b-col>
            <code>{{ stacId }}</code>
            <CopyButton :copyText="stacId" size="sm" variant="primary" class="ms-2" />
          </b-col>
        </b-row>
        <b-row v-if="stacVersion" class="stac-version">
          <b-col cols="4">{{ $t('source.stacVersion') }}</b-col>
          <b-col>{{ stacVersion }}</b-col>
        </b-row>
        <b-row v-if="!allowSelectCatalog" class="stac-external">
          <b-col cols="4">{{ $t('source.externalData') }}</b-col>
          <b-col>{{ $t(`checkbox.${isExternalContext}`) }}</b-col>
        </b-row>
        <b-row class="stac-valid">
          <b-col cols="4">{{ $t('source.valid') }}</b-col>
          <b-col>
            <Validation v-if="sourceOpen" :data="data" />
          </b-col>
        </b-row>
        <hr>
      </template>
      <Url id="url" :url="url" :label="$t('source.locatedAt')" />
    </b-modal>
    <b-popover
      id="popover-share" class="popover-large" target="popover-share-btn"
      placement="bottom" :title="$t('source.share.title')" teleport-to="#stac-browser" strategy="fixed"
      click focus :boundary-padding="10"
    >
      <Url id="browserUrl" :url="browserUrl()" :label="$t('source.share.sharePageWithOthers')" :open="false" />
      <template v-if="enableSocialSharing">
        <hr>
        <SocialSharing :text="sharingMessage" :title="title" :url="browserUrl()" />
      </template>
    </b-popover>
    <ConfirmModal
      v-model="confirmDelete" :title="$t('manage.confirmDeleteTitle')"
      :confirmLabel="$t('manage.delete')" :busy="deleting" @confirm="deleteThis"
    >
      <p>{{ $t('manage.confirmDeleteMessage') }}</p>
      <p>{{ $t('manage.noUndo') }}</p>
    </ConfirmModal>
  </nav>
</template>

<script>
import { mapGetters, mapState } from 'vuex';
import { defineAsyncComponent } from 'vue';
import { BDropdown, BDropdownItem } from 'bootstrap-vue-next';

import Url from './Url.vue';
import CopyButton from './CopyButton.vue';
import SocialSharing from './SocialSharing.vue';
import { getErrorMessage } from '../store/utils.js';

export default {
  name: "StacSource",
  components: {
    BDropdown,
    BDropdownItem,
    Url,
    CopyButton,
    SocialSharing,
    BModal: defineAsyncComponent(() => import('bootstrap-vue-next').then(m => m.BModal)),
    BPopover: defineAsyncComponent(() => import('bootstrap-vue-next').then(m => m.BPopover)),
    ConfirmModal: defineAsyncComponent(() => import('./ConfirmModal.vue')),
    StacActions: defineAsyncComponent(() => import('./StacActions.vue')),
    Validation: defineAsyncComponent(() => import('./Validation.vue'))
  },
  props: {
    title: {
      type: String,
      required: true
    },
    // Whether the source details are open. The More menu in the bar opens them.
    sourceOpen: {
      type: Boolean,
      default: false
    }
  },
  emits: ['update:sourceOpen'],
  data() {
    return {
      deleting: false,
      confirmDelete: false
    };
  },
  computed: {
    ...mapState(['allowSelectCatalog', 'data', 'socialSharing', 'url']),
    ...mapGetters(['isExternalContext', 'toBrowserPath', 'collectionLink', 'parentLink', 'rootLink']),
    ...mapGetters('manager', ['browserPaths', 'canEdit', 'canDelete', 'canManage', 'canAddCollections', 'canAddItems', 'externalCreateLink', 'externalEditLink']),
    stacVersion() {
      return this.data?.stac_version;
    },
    stacId() {
      return this.data?.id;
    },
    enableSocialSharing() {
      return Array.isArray(this.socialSharing) && this.socialSharing.length > 0;
    },
    sharingMessage() {
      const url = window.location.toString();
      return this.$t('source.share.message', {title: this.title, url: url});
    },
  },
  methods: {
    browserUrl() {
      return window.location.toString();
    },
    async deleteThis() {
      this.deleting = true;
      const link = {
        href: this.url,
        method: 'DELETE'
      };
      try {
        await this.$store.dispatch('request', { link });
        // Remove the deleted entity from the cache
        this.$store.commit('clear', this.url);
        const redirect = this.collectionLink || this.parentLink || this.rootLink;
        let path = '/';
        if (redirect) {
          const redirectUrl = redirect.getAbsoluteUrl();
          // Remove the parent entity from the cache so that its
          // children are loaded again without the deleted entity
          this.$store.commit('clear', redirectUrl);
          path = this.toBrowserPath(redirectUrl);
        }
        this.$router.push(path);
      } catch (error) {
        const message = getErrorMessage(error, true);
        this.$store.commit('showGlobalError', { error, message });
      } finally {
        this.deleting = false;
        this.confirmDelete = false;
      }
    }
  }
};
</script>

<style lang="scss" scoped>
.share {
  display: flex;
  align-items: center;
  gap: 2px;
}
</style>

<style lang="scss">
#popover-link .stac-id .btn-sm,
#popover-link .stac-valid .btn-sm {
    padding-top: 0.1rem;
    padding-bottom: 0.1rem;
    font-size: 0.7rem;
}

#popover-link .row + .row {
    margin-top: 0.25rem;
}
</style>
