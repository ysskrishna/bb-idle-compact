# Changelog

## [Unreleased]

### Fixed

- CLAUDE.md now imports AGENTS.md, so Claude Code loads the repository rules.

## [0.1.5] - 2026-12-22

### Added

- Add Context7 and DeepWiki documentation badges to the README.

### Changed

- CI installs an exact Codex CLI version (0.177.4) instead of `latest`, which can resolve during a publish before the platform binary package exists and break the scratch BB.

### Fixed

- Measure returns that arrive while compaction stats are being logged, and leave return usage unknown when the tool-event page is full.
- Avoid recreating state for threads that are forgotten while compaction is being recorded.

## [0.1.4] - 2026-12-13

### Fixed

- Deleting an idle thread now cancels its pending compaction before expiry. The timer used to fire anyway and log a `HTTP 404 Thread not found` warning.
- A compaction before expiry that comes due while the provider is rate limited now waits for the limit to reset, or is skipped with a log line when the reset comes after the cache expires. It used to start a turn that failed at once ([#24](https://github.com/ysskrishna/bb-idle-compact/issues/24)).
- A compaction that failed and then finished on BB's own retry is now recorded in the log and stats. The thread used to keep its pre-compaction status.
- The log now records the first request after a return to a compacted thread, split into uncached input, cache reads and cache writes, and "tokens not re-read" uses it when known. It used to store the whole return turn with cache reads and writes added together, which logged millions of cached tokens after a turn of tool calls ([#23](https://github.com/ysskrishna/bb-idle-compact/issues/23)). Entries logged before this keep loading and count as before.
- A message sent after a failed compaction is recorded as a return again. Every turn after the failure used to count as BB's retry, so the "Compacted" state stayed until the next compaction finished.
- Archiving a thread while a compaction before expiry waits out a rate limit no longer leaves its timer behind, and archiving forgets a failed compaction that BB's retry could still finish.

### Changed

- Claude Code threads now compact from 30% of the model's window by default, up from the global 20%. On a 1M-token window that is 300K instead of 200K; on 200K windows the 100K floor still decides. Settings you already saved keep their value: set **Per provider > Claude Code threshold** to 30% to match. The default will be revisited when return usage is measured ([#23](https://github.com/ysskrishna/bb-idle-compact/issues/23)).
- Compaction before expiry also respects shelves from any other enabled plugin that publishes a discoverable `listLifecycle` with the Thread Inbox row shape, not only Thread Inbox and BB Sidebar. Those two are still checked when BB cannot list published methods.

## [0.1.3] - 2026-12-05

### Fixed

- Skip compaction before expiry for threads settled, parked, or snoozed in BB Sidebar and their descendants, as for Thread Inbox.

### Changed

- The marketplace listing guide now describes self-publishing from releases; the registry pull request and range-bump steps were removed.
- `package.json` sets the listing category and screenshots from the release instead of the legacy registry entry.
- The README now installs from GitHub with a version range so `bb plugin update` takes new releases and keeps settings; an exact tag is pinned.

## [0.1.2]

### Fixed

- Stopped compacting threads before expiry that are settled, parked, or snoozed in Thread Inbox, or that sit inside such a thread. The compaction turn brought the thread back to Active and raised a notification. Their pill no longer says "Auto-compacts", and Compact before sending still applies on return. Without Thread Inbox nothing changes.

### Changed

- The scratch e2e seed tolerates any provider notification that BB does not map (`provider/unhandled`), so a newer Codex CLI cannot fail the smoke test. Agent output, turns and provider errors still fail it.
- CI installs the latest Codex CLI for the scratch e2e and BB compat runs instead of a pinned version, and the e2e error text no longer names a version.

## [0.1.1]

### Added

- A "BB compat" workflow that runs the type check and scratch smoke test daily against the latest stable BB and reports a failure in a `bb-compat` issue.

### Fixed

- Made the scratch e2e smoke pass on GitHub's Linux runners: the fixture thread is now spawned scheduled, so it never starts a Codex turn, the Codex version in the e2e error text now matches the workflow pin (0.169.0), and the e2e workflow runs on pull requests that touch it.

### Changed

- `engines.bb` is now open-ended (`>=0.50.1`), so BB releases after 0.50 no longer block installs and updates. The daily BB compat run against the latest stable BB reports a release that breaks the plugin.
- Moved the GitHub release install into a collapsed "Install a specific release from GitHub" section in the README.
- Added the live BB Marketplace badge and installation command, and updated the listing documentation.

## [0.1.0]

### Added

- Compact qualifying Claude Code and Codex threads a few minutes before their prompt cache expires, while compaction still reads cached tokens.
- Hold a message sent after the cache expired until compaction finishes, then send it.
- Composer pills: "Auto-compacts in Nm" while the cache is warm, "Compact" in red once it expired, "Compacting" while it runs, and "Compacted" with the before and after size until the next message.
- A settings page with both automatic switches, a percentage threshold with a 100K-token floor, per-provider thresholds, the Codex cache lifetime, and the margin before expiry.
- Learn Codex's cache lifetime from cache hits after idle gaps, starting at 30 minutes.
- A 90-day compaction log and 30-day stats: compactions, tokens not re-read, and compactions before expiry versus on return.
- Defer Claude Code threads to BB's own offer on return when the `compactExpiredCache` experiment is on.
