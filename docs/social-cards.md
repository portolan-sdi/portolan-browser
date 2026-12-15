# Social cards

When someone pastes a link to a page of your browser into Slack, Discord, X, LinkedIn, or Bluesky, the chat app shows a preview
card. The card has the title of the catalog, collection, or item, and about 200 characters of its description. It also has the
thumbnail as a large image. A page without a thumbnail shows a branded fallback card instead.

The browser app and a build step both write the tags that produce the card, because the apps that unfurl links do not all run JavaScript.

| Kind | Tags set by | Seen by |
| --- | --- | --- |
| Runtime | The browser app, on every page it shows | Anyone who opens the page, and the few crawlers that run JavaScript |
| Prerender | `pnpm run build:social`, once, at build time | Slack, X, Discord, LinkedIn, Facebook, and most other unfurlers |

Both write the same tags and come from the same code ([`src/social`](../src/social)), so they agree.

## What goes into the card

| Tag | Source |
| --- | --- |
| `og:title`, `twitter:title` | The `title` of the object, else its `id`. The root catalog falls back to [`catalogTitle`](options.md#catalogtitle). |
| `og:description`, `twitter:description`, `description` | The `description`, as plain text (Markdown removed), cut at a word boundary at about 200 characters. |
| `og:image`, `twitter:image` | The first usable image from an asset with the role `thumbnail`, an asset with the role `overview`, or a `preview` link, in that order. The browser resolves relative links against the object and skips formats a chat app cannot show (GeoTIFF, SVG). With no usable image, [`socialImage`](options.md#socialimage). |
| `og:image:alt`, `twitter:image:alt` | The title of the asset when it describes the image. The title of the object replaces a missing title and a generic one such as "Thumbnail". It also replaces a title that repeats the asset key or role. |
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

This runs `vite build`, then `helpers/social-prerender.js`. The script reads `dist/index.html` and crawls the catalog from
`catalogUrl` through its `child` and `item` links. For each object it writes `dist/<path>/index.html`, where `<path>` is the route
the browser uses for that object, such as `dist/roads/collection.json/index.html`. The root catalog goes into `dist/index.html`
itself. Everything else in the page, including the script that starts the app, stays as built. A visitor still gets the full app.
The script also follows an API catalog: the collections that a `data` link lists, and the first page of each `items` link.
The script visits catalogs and collections before items, so a large collection cannot use up the page limit before its siblings are reached.

| Option | Environment variable | Default | Meaning |
| --- | --- | --- | --- |
| `--site-url <origin>` | `SOCIAL_SITE_URL` | none | **Required.** The origin that serves the browser. Link previews need absolute URLs. The script appends the [`pathPrefix`](options.md#pathprefix) to it. |
| `--max-pages <n>` | `SOCIAL_MAX_PAGES` | 1000 | Stops after this many objects, to keep the build bounded. Objects beyond it only get the site-wide tags, and the script reports how many were left. |
| `--concurrency <n>` | `SOCIAL_CONCURRENCY` | 6 | Parallel requests to the catalog. |
| `--dist <dir>` | none | `dist` | The build output. |

The script reports an object it cannot fetch and skips it. The command fails when it cannot read the root catalog.

Your host must answer a request for `<path>/` with `dist/<path>/index.html`. Static hosts, nginx, and the [Docker image](docker.md) do this by default.
Other paths keep falling back to the root `index.html`, as [history mode](options.md#history) requires.

### Limits

The prerender needs to know the catalog and the page addresses at build time, so it refuses to run, saying why, when:

- **You configure no `catalogUrl`.** The browser then opens whatever catalog the visitor enters, so there is nothing to crawl.
- **`historyMode` is `hash`.** Crawlers drop everything after `#`, so every page would look like `/`. Use [`history`](options.md#history).
- **The build uses `DYNAMIC_CONFIG`**, which is the default of the Docker image. There the container reads `catalogUrl` at start,
  not at build time. The built page also loads its files relative to its own folder, which breaks in the nested folders the prerender writes.

In these cases unfurlers see only the site-wide tags from `index.html`: the catalog title and the fallback image. The runtime tags
still work for people and crawlers that run JavaScript. After the catalog changes, run `build:social` again to refresh its cards.

## Fallback card

[`socialImage`](options.md#socialimage) is a 1200 × 630 pixel image in Portable Network Graphics (PNG) format, and defaults to `public/social-card.png`.
To make your own, replace the file or render one in the same style:

```bash
pnpm exec playwright install chromium
pnpm run social:card -- --headline "Our open maps" --address maps.example.com --out public/social-card.png
```
