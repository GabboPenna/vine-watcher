# Changelog

All notable changes to Vine Watcher are documented here.

This project uses semantic versioning.

## Unreleased

- Replace the crowded Telegram keyboard with a short overview and separate status, product, alert, scanning and settings panels in English and Italian.
- Browse products by view and compare the latest stored decision with the current filters. Preview and confirm setting changes from buttons, including older keyboards.

## [0.10.0] - 2026-12-31

### Added

- Continuous scans save Telegram alerts in SQLite. A background sender retries failed sends, respects Telegram cooldowns and skips products that are no longer available.
- Check pending alerts and the age of the oldest one in Telegram with `/status`, or monitor the queue through `/health` and `/metrics`.

### Changed

- Regular and idle scans now accept intervals down to 5 seconds, and active scans down to 3 seconds. Defaults are unchanged.
- Chromium waits for a quiet cycle before routine restarts during fast scans, up to five minutes. High memory pressure can still trigger an immediate restart.
- The memory guard uses cgroup v2 data for a dedicated Linux service and falls back to process-tree RSS elsewhere.
- Scan statistics count delivered alerts, not just queued ones. New alerts take priority over pending value edits.

### Upgrading

Keep your existing SQLite database and configuration. The watcher creates the queue on startup. One-shot runs still send synchronously, and dry runs do not send pending alerts.

## [0.9.0] - 2026-12-30

### Added

- Hybrid scanning for all configured sections. Unchanged listings can reuse verified browser data while scoring, inventory and notifications continue on each cycle.
- Scanner mode and render/reuse counters in the health API and Prometheus metrics.
- Local Chromium tests and a [guide to scanning, upgrades and rollback](docs/SCANNER.md).

### Changed

- Fresh example configurations and the Debian installer select hybrid mode. Existing configurations without `SCANNER_MODE` keep browser mode.
- Regular and adaptive idle scan intervals now accept a minimum of eight seconds.
- Updated HTML parsing dependencies. Use Node.js 20.19+ or 22.12+ on those release lines.

### Fixed

- Start the Docker service from the application directory, and limit build and installer inputs to the application files.
- Keep the input prompt newline out of the Telegram token written by the Debian installer.

## [0.8.1] - 2026-10-28

### Changed

- Indexed case-insensitive ASIN and variant-ASIN fallback lookups and reused prepared lookup statements, preserving identity precedence, legacy matching, and fresh persisted-state reads.
- Existing databases receive the new indexes automatically at startup; no configuration changes are required.

### Added

- Added storage regression tests for fallback query plans, legacy identities, migration/reopen, and notification/inventory changes between lookups.
- Added a synthetic storage benchmark for comparing lookup and persistence performance against an earlier storage implementation.

### Fixed

- Made the same-title search regression test deterministic when products share a timestamp and score.

## [0.8.0] - 2026-09-22

### Changed

- Moved estimated-value lookups and Telegram caption edits into a background worker so slow detail requests no longer hold up new-product scans or alerts.
- Prioritized new product notifications over queued caption edits, with a shared notification budget, outbound pacing, and a persisted-state check before sending.
- Enabled two concurrent section scans and reusable Chromium tabs in `/fast on` and the `drop` profile; `/fast off` restores serial scans and fresh tabs.
- Changed scan intervals to run from the start of one cycle to the next, subtracting work time without overlapping cycles. Error backoff still waits its full duration after a failed cycle.

### Added

- Persisted pending value edits and retry deadlines across restarts, including values recovered while a Telegram send is still in progress.
- Added background-worker health metrics and regression coverage for notification latency, deduplication, value-only alerts, inventory consistency, shutdown, and scheduling.

## [0.7.0] - 2026-07-15

### Added

- Added strong persisted product identities based on ASIN, Vine recommendation ID, or canonical URL.
- Added a durable estimated-value retry queue with exponential backoff and persisted Telegram message handles for deferred edits.
- Added transient section navigation retries, active-scan cancellation, trusted empty-inventory validation, and HTTP 429/5xx handling.
- Added Telegram request timeouts and bounded retry support, including Telegram `retry_after` handling.
- Added failed-cycle persistence, failure metrics, last-success freshness health checks, and background SQLite maintenance.
- Added portable file discovery for validation outside Git checkouts and release metadata validation.
- Added Docker health checks, resource limits, image SBOM/provenance publishing, and hardened systemd settings.

### Changed

- Distinct ASINs with identical titles no longer collapse into one database row.
- Vine detail API responses are explicitly disposed after reading to release Playwright response bodies.
- Browser memory recycling now requires configured absolute pressure or meaningful growth above the measured Chromium baseline.
- Browser recycling happens after the scan delay, immediately before the next cycle, and no longer runs once per cooldown on a high baseline.
- SQLite maintenance no longer blocks the watcher event loop or run immediately after every service restart.
- Debian installation now uses `npm ci`, validates the installed copy, safely stops an existing service, and renders custom install paths/users into systemd.
- Scanner scheduling and Telegram control profiles were split into focused modules.
- Docker images now use a build stage so compiler tooling is not retained in the runtime image.

### Fixed

- Fixed post-notification value enrichment losing `vine_recommendation_id` at the SQLite boundary.
- Fixed value-only matches being permanently skipped when the first lookup failed or exceeded the per-cycle budget.
- Fixed parallel scans continuing in the background after a session-attention failure.
- Fixed a successful photo notification being duplicated as text if its optional details message failed.
- Added cross-cycle spacing for Vine detail value lookups so an upgrade backlog cannot create a burst of detail requests.

## [0.6.4] - 2026-07-09

### Added

- Added `TRANSIENT_SCAN_MAX_FAILURES` and `TRANSIENT_SCAN_BACKOFF_SECONDS` to suppress Telegram critical alerts for short-lived Amazon navigation failures.

### Changed

- Full-cycle transient navigation failures such as `page.goto` timeouts and `net::ERR_FAILED` now back off and retry before sending a Telegram critical alert.

## [0.6.3] - 2026-07-09

### Changed

- Transient failures in one Vine section, such as Amazon navigation timeouts or `net::ERR_FAILED`, no longer abort the whole scan cycle when another configured section can still be scanned.
- Partial scan cycles now mark products missing only for sections that were scanned successfully, avoiding false disappear/reappear movement after a single section timeout.

## [0.6.2] - 2026-07-01

### Added

- Added `present`, `gone`, and `reappeared` product modes to Telegram `/latest` and `/replay`.
- Added `/replay present 20` as a quick way to resend products currently visible on Vine when they were already marked as notified in the local database.

## [0.6.1] - 2026-07-01

### Changed

- Product notifications that already match score or notify-all rules are now sent immediately and updated afterward if the Vine detail value lookup finds a tax value.

## [0.6.0] - 2026-07-01

### Added

- Product notifications now use an inline Telegram button for the Vine section instead of printing the full URL.
- Estimated value alerts can now use the read-only Vine detail `taxValue` field when the card does not expose a value.

### Changed

- Telegram product notifications now group keywords, brands, bonuses, triggers, score, and value into a shorter product-card layout.

## [0.5.4] - 2026-07-01

### Changed

- Telegram product notifications now render field labels in bold for better readability.

## [0.5.3] - 2026-07-01

### Changed

- Telegram product notifications now always show the visible Vine value/price field, or say when it is not visible on the Vine card.
- Product notification text is more compact while keeping score, signals, section, reasons, triggers, Vine section link, and ASIN.
- Long photo notifications now keep a short caption and send the full compact details as a follow-up message instead of losing detail to Telegram's caption limit.

## [0.5.2] - 2026-06-25

### Added

- Added `SECTION_HARD_TIMEOUT_SECONDS`, a section-level watchdog that closes stuck Chromium pages when a Vine section scan exceeds its hard deadline.

### Changed

- Scanner page closing now uses a bounded close helper so cleanup cannot hang indefinitely on stuck Chromium pages.

## [0.5.1] - 2026-06-25

### Added

- Added `SCANNER_TURBO_ONLY_DURING_ADAPTIVE_ACTIVE` to use parallel section scanning and reusable section pages only during adaptive active windows.

### Changed

- Idle adaptive cycles can now run with the lighter serial scanner while active drop windows still use the fast parallel scanner.

## [0.5.0] - 2026-06-25

### Added

- Added parallel Vine section scanning with `SECTION_SCAN_CONCURRENCY`.
- Added reusable Chromium section pages with `REUSE_SECTION_PAGES`.
- Added runtime overrides for section scan concurrency and reusable section pages.
- Added tests for parallel section processing and reusable scanner pages.

### Changed

- The cycle processor can now notify products from the first completed section without waiting for slower sections.
- Telegram `/config` now shows section concurrency and reusable page mode.

## [0.4.1] - 2026-06-23

### Added

- Added Telegram Control support for adaptive scan scheduling with `/adaptive on|off` and `/adaptive idleAfter idleSeconds activeCycles activeSeconds activeJitter`.
- Added inline Telegram menu buttons for adaptive scheduler on, off, and a practical smart preset.
- Added adaptive scheduler details to Telegram status, config, help, and README/configuration docs.

## [0.4.0] - 2026-06-23

### Added

- Added current inventory tracking for present, disappeared, and reappeared products.
- Added per-product diagnostic snapshots with notification triggers, blockers, first score, latest decision, and safe runtime config.
- Added external scoring rules through `SCORING_RULES_PATH` and `SCORING_RULES_JSON`, with JSON and simple YAML list support.
- Added adaptive scan scheduling with active/idle intervals.
- Added layout-health warnings when complete scan cycles keep finding too few products.
- Added `npm run dry-run:once` to run a real scan without sending Telegram product notifications.
- Added a local read-only health API with `/health`, `/metrics`, `/last-cycle`, and `/latest-products`.
- Added SQLite retention and vacuum maintenance settings.
- Added scanner fixture coverage for product normalization.

### Changed

- Polished Telegram Control diagnostic messages with clearer sections, scan-friendly product rows, and friendlier emoji labels.
- Updated Docker publishing to publish multi-arch release images for `linux/amd64` and `linux/arm64`.
- Bumped package version to `0.4.0`.

## [0.3.0] - 2026-06-23

### Changed

- Added `thread` and `wireless` to the default positive smart-home scoring keywords.
- Expanded default scoring for smart-home, Home Assistant, energy monitoring, network/camera gear, household appliances, and useful appliance accessories, including Italian and English terms.
- Products are now processed and notified immediately after each section scan, instead of waiting for all sections to finish.
- Bumped package version to `0.3.0`.

### Added

- Added `NOTIFY_ALL_PRODUCTS=true` to notify every unnotified product regardless of score filters.
- Added `NOTIFY_ALL_PRODUCTS_WINDOW=HH:MM-HH:MM` to schedule notify-all mode during a local daily time window.
- Added optional Telegram Control with `/help`, `/status`, `/config`, runtime filters, speed profiles, panic mode, and Italian/English command help.
- Added a Telegram native command menu and `/menu` inline button control panel for common runtime actions.
- Added a Telegram Control 24/7 notify-all action that enables notify-all mode and clears the scheduled notify-all window.
- Added `/dashboard`, `/latest`, `/why`, `/replay`, and `/profile` Telegram Control commands.
- Added scan-cycle history in SQLite for easier diagnostics.
- Added optional process-tree memory recycling with `BROWSER_MEMORY_RECYCLE_MB`.
- Made Telegram Control responses friendlier, clearer, and easier to scan with human-readable labels and lightweight emoji.
- Added scheduled Chromium context recycling with `BROWSER_RESTART_INTERVAL_MINUTES` to reduce long-running browser memory growth.

## [0.2.0] - 2026-06-17

### Changed

- Renamed the package identity from `vine-watcher-telegram` to `vine-watcher`.
- Unified Docker and systemd watcher startup through `scripts/run-service.sh`.
- Made Docker watcher runtime use headed Chromium inside Xvfb by default, matching the Debian service.
- Slimmed the README and moved detailed documentation into `docs/`.
- Reduced duplication between `.env.example` and `compose.env.example`.
- Added contributing, security, issue template, and Dependabot metadata.

## [0.1.4] - 2026-06-17

### Changed

- Ran the Debian systemd watcher in headed Chromium inside a virtual Xvfb display.
- Added `scripts/run-service.sh`.
- Updated Debian installer requirements for Xvfb runtime.

## [0.1.3] - 2026-06-17

### Changed

- Made session attention non-blocking with grace-window and backoff behavior.
- Reduced noisy npm install warnings in automated paths.

## [0.1.2] - 2026-06-17

### Added

- Released Docker image publishing through GitHub Actions.

## [0.1.1] - 2026-06-17

### Added

- Docker Compose stack and Docker Hub publishing workflow.

## [0.1.0] - 2026-06-17

### Added

- Initial Vine watcher with Playwright, SQLite, Telegram notifications, scoring, systemd service, and Debian installer.
