# Styling & Theming <!-- omit in toc -->

STAC Browser supports **build-time** styling only. You can edit Sass variables before running `npm run build`. Full control over every aspect of the theme, including fonts, spacing, breakpoints, and colors.

Both light and dark mode are supported. The dark-mode toggle is shown in the header unless you enforce a specific mode via the [`enforcedColorMode`](./options.md) config option.

All theme files live in the [`src/theme/`](../src/theme/) folder and are Sass files (a CSS preprocessor). The easiest starting point is `variables.scss`, which exposes the most common options.
For a full list of what Bootstrap itself exposes, see:

- [Bootstrap Colors](https://getbootstrap.com/docs/5.3/customize/color/)
- [Bootstrap Options](https://getbootstrap.com/docs/5.3/customize/options/)

The file `page.scss` contains SCSS declarations for the main layout sections of STAC Browser and can be adapted to suit your needs.

For even deeper changes you will need to edit the Vue components directly.

## Table of contents <!-- omit in toc -->

- [Build-time customization](#build-time-customization)
  - [General variables (both modes)](#general-variables-both-modes)
  - [Light mode](#light-mode)
  - [Dark mode (Sass variables)](#dark-mode-sass-variables)
  - [Custom CSS](#custom-css)
  - [Portolan design tokens](#portolan-design-tokens)

---

## Build-time customization

All build-time theme files live in [`src/theme/`](../src/theme/).

| File             | Purpose |
| ---------------- | ------- |
| `variables.scss` | Sass variable overrides — the main theming file |
| `custom.scss`    | Custom CSS/SCSS for your deployment |

Ideally, don't change the `page.scss` and `datepicker.scss` files.
Try to override the styles in `custom.scss` to avoid conflicts when updating STAC Browser.

### General variables (both modes)

The **GENERAL** section of `variables.scss` contains color-neutral settings that apply regardless of the active color mode: spacing, typography, breakpoints, border radius, and STAC Browser-specific variables.

### Light mode

The **LIGHT MODE** section sets colors for light mode.
These Sass variables are resolved at compile time.

Bootstrap derives many secondary values (subtle backgrounds, border colors, text-emphasis variants) automatically from these variables.

For the full list of overridable Bootstrap Sass variables see  
<https://github.com/twbs/bootstrap/blob/v5.3.8/scss/_variables.scss>

### Dark mode (Sass variables)

The **DARK MODE** section in `variables.scss` sets the `-dark`-suffixed Bootstrap Sass variables. These control body background/text and link colors for `[data-bs-theme="dark"]`.

For the full list of available `-dark` variables see  
<https://github.com/twbs/bootstrap/blob/v5.3.8/scss/_variables-dark.scss>

The number of customizations is reduced compared to light mode.
This is a bootstrap limitation.
You can only work around it by overriding the Bootstrap CSS variables using the
`[data-bs-theme="dark"]` CSS selector.

`$primary`, `$secondary` etc. are **shared** between light and dark mode at the Sass level — there are no `$primary-dark` equivalents. Bootstrap automatically derives dark-mode tints and shades from the shared palette.

If you need a completely different palette in dark mode, override Bootstrap's CSS custom properties in `custom.scss`:

```scss
[data-bs-theme="dark"] {
  --bs-primary: #4db8c4;
  --bs-primary-rgb: 77, 184, 196;   // must match the hex value above
  --bs-secondary: #9ba5ad;
  --bs-secondary-rgb: 155, 165, 173;
  // … other colors as needed
}
```

> [!IMPORTANT]  
> Whenever you set `--bs-*`, always update the matching `--bs-*-rgb` as well.
> Bootstrap uses the RGB form for `rgba()` opacity variants internally.
> Use any hex-to-RGB converter, e.g. <https://www.rapidtables.com/convert/color/hex-to-rgb.html>

### Custom CSS

Any change that cannot be expressed as a variable override goes in `custom.scss`.

In Portolan Browser this file holds the Portolan theme: the design tokens below, the bar, the split pages, the map controls and the restyle of the Bootstrap components. Put the changes for a deployment at the end of the file, so the theme rules stay together.

### Portolan design tokens

`custom.scss` declares the design tokens as CSS custom properties on `:root`. The rules of the theme and the new components read them, so a deployment can change one value without a rebuild.

| Token | Default | Use |
| ----- | ------- | --- |
| `--pb-bg` | `#F6F5F1` | Page background |
| `--pb-surface` | `#FBFAF7` | Bar, panels and the table drawer |
| `--pb-raised` | `#FFFFFF` | Cards, menus and the code box |
| `--pb-ink` | `#1B1A17` | Text |
| `--pb-ink-2` | `#5C5A54` | Secondary text |
| `--pb-ink-3` | `#6E6B64` | Tertiary text, such as counts and labels |
| `--pb-line`, `--pb-line-2` | 10% and 17% ink | Hairlines and control borders |
| `--pb-fill`, `--pb-fill-2` | 5% and 8.5% ink | Hover and pressed backgrounds |
| `--pb-accent` | `#4163cc` | Links, the selected state and the one filled button |
| `--pb-accent-pressed` | `#2d4aa8` | Hover and pressed accent |
| `--pb-accent-soft` | 10% accent | Background of a selected row |
| `--pb-map-bg` | `#ECEAE4` | Stage behind the map and the preview |
| `--pb-glass` | 86% surface | Floating cards over the map, with a blur |
| `--pb-shadow-1`, `--pb-shadow-2` | soft shadows | Raised cards, and menus and map cards |
| `--pb-ease` | `cubic-bezier(0.3, 0.7, 0.2, 1)` | Motion |
| `--pb-bar-height` | `52px` | Height of the bar. The split pages fill the screen under it. |
| `--pb-mono` | IBM Plex Mono stack | Column names, URLs and code |

The Sass variables in `variables.scss` set the defaults of the colour tokens (`$body-bg`, `$surface`, `$raised`, `$body-color`, `$body-secondary-color`, `$body-tertiary-color`, `$primary` and `$primary-pressed`). The type is Inter for text and IBM Plex Mono for code. `index.html` loads both from Google Fonts.
