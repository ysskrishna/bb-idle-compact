# BB Marketplace listing

Idle Compact is listed on [BB Marketplace](https://getbb.app/marketplace/bb-idle-compact). The
marketplace publishes itself from this repository: no pull request to
[get-bb/marketplace](https://github.com/get-bb/marketplace#get-listed) is needed.

Install from the listing with `bb plugin install bb-idle-compact`.

## How a release reaches the marketplace

1. Publish a stable version using [tag-based releases](../AGENTS.md#tag-based-releases),
   a `vX.Y.Z` tag with a GitHub release. Keep the repository topic `bb-plugin`.
2. The marketplace crawler reads the newest release, never the default branch:
   `package.json` (`bb`, `bbMarketplace`, `keywords`), `PLUGIN_OVERVIEW.md` and the
   screenshots. Anything that should change on the listing must be in a release.
3. The listing installs with the range `>=<first release>`, so every new release reaches
   users on the next crawl. There is no range to bump and no registry entry to edit,
   including for a minor release such as 0.2.0.
4. After the next crawl, check this plugin's verdict in
   [report.json](https://getbb.app/marketplace/v1/index/v1/report.json). Look for the
   `github:ysskrishna/bb-idle-compact` source with status `listed`, the new version, and no warnings.

## Before releasing

Run `npx --no-install bb plugin publish --check` in the repository. It runs the crawler's
checks locally and flags listing problems. Without a release tag it reports only
`no-release-tag`. Verify a fresh install from the public tag on a compatible BB version.

## Listing metadata

The category is set in `package.json` as `bbMarketplace.category`
(`token-usage-and-limits`). Category IDs come from the registry's `marketplace.base.json`; an unknown key in
`bbMarketplace` is an error. The listing id is `bb-idle-compact`, the package name without a
scope and without a `bb-plugin-` prefix.
