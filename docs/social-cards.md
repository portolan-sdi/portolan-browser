# Social Cards

When someone pastes a link to a page of your browser into Slack, Discord, X, LinkedIn or Bluesky, the chat app shows a preview
card: the title of the catalog, collection or item, about 200 characters of its description, and its thumbnail as a large image.
A page without a thumbnail shows a branded fallback card instead.

The tags that produce the card are set in two places, because the apps that unfurl links do not all run JavaScript.

| Kind | Tags set by | Seen by |
| --- | --- | --- |
| Runtime | The browser app, on every page it shows | Anyone who opens the page, and the few crawlers that run JavaScript |
| Prerender | `pnpm run build:social`, once, at build time | Slack, X, Discord, LinkedIn, Facebook and most other unfurlers |

Both write the same tags and come from the same code ([`src/social`](../src/social)), so they agree.

## What goes into the card

| Tag | Source |
| --- | --- |
| `og:title`, `twitter:title` | The `title` of the object, else its `id`. The root catalog falls back to [`catalogTitle`](options.md#catalogtitle). |
| `og:description`, `twitter:description`, `description` | The `description`, as plain text (Markdown removed), cut at a word boundary at about 200 characters. |
| `og:image`, `twitter:image` | The first usable image: an asset with the role `thumbnail`, then one with the role `overview`, then a `preview` link. Relative links are resolved against the object. Formats a chat app cannot show (GeoTIFF, SVG) are skipped. Without one, [`socialImage`](options.md#socialimage). |
| `og:image:alt`, `twitter:image:alt` | The title of the asset, else the title of the object. |
| `og:url` | The page's own address. |
| `og:site_name` | [`catalogTitle`](options.md#catalogtitle). |
| `twitter:card` | Always `summary_large_image`. |

The document title (the browser tab) is the object's title followed by the site name, as before.

## Prerender

```bash
SB_catalogUrl=https://example.com/catalog.json \
SB_historyMode=history \
pnpm run build:social -- --site-url https://browser.example.com
```

This runs `vite build`, then `helpers/social-prerender.js`. The script reads `dist/index.html`, crawls the catalog from
`catalogUrl` through its `child` and `item` links, and for each object writes `dist/<path>/index.html`, where `<path>` is the route
the browser uses for that object (for example `dist/roads/collection.json/index.html`). The root catalog goes into `dist/index.html`
itself. Everything else in the page, including the script that starts the app, is unchanged, so a visitor still gets the full app.
It also follows an API catalog: the collections listed by a `data` link, and the first page of each `items` link.

| Option | Environment variable | Default | Meaning |
| --- | --- | --- | --- |
| `--site-url <origin>` | `SOCIAL_SITE_URL` | none | **Required.** The origin the browser is served from. Link previews need absolute URLs. The [`pathPrefix`](options.md#pathprefix) is added to it. |
| `--max-pages <n>` | `SOCIAL_MAX_PAGES` | 1000 | Stops after this many objects, to keep the build bounded. Objects beyond it only get the site-wide tags. |
| `--concurrency <n>` | `SOCIAL_CONCURRENCY` | 6 | Parallel requests to the catalog. |
| `--dist <dir>` | none | `dist` | The build output. |

An object that cannot be fetched is reported and skipped. The command fails if the root catalog cannot be read.

Your host must serve `dist/<path>/index.html` for `<path>/`, which static hosts, nginx and the [Docker image](docker.md) do by default.
Other paths keep falling back to the root `index.html`, as [history mode](options.md#history) requires.

### Limits

The prerender needs to know the catalog and the page addresses at build time, so it refuses to run, saying why, when:

- **No `catalogUrl` is configured.** The browser then opens whatever catalog the visitor enters, so there is nothing to crawl.
- **`historyMode` is `hash`.** Crawlers drop everything after `#`, so every page would look like `/`. Use [`history`](options.md#history).
- **The build uses `DYNAMIC_CONFIG`**, which is the default of the Docker image. There `catalogUrl` is read when the container starts,
  not at build time, and the built page loads its files relative to its own folder, which breaks in the nested folders the prerender writes.

In these cases unfurlers see only the site-wide tags from `index.html` (the catalog title and the fallback image), while the runtime tags
still work for people and crawlers that run JavaScript. A catalog that changes needs `build:social` run again to refresh its cards.

## Fallback card

[`socialImage`](options.md#socialimage) is a 1200 × 630 pixel PNG, `public/social-card.png` by default. To make your own, either
replace the file, or render one in the same style:

```bash
pnpm exec playwright install chromium
pnpm run social:card -- --headline "Our open maps" --address maps.example.com --out public/social-card.png
```
