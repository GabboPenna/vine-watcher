# Hybrid scanner

Vine Watcher still checks every enabled section on schedule. Hybrid mode saves the work of rendering an unchanged listing. It does not remove Chromium, make the interval shorter or open a second connection to check the same page.

## What happens on a scan

```mermaid
flowchart TD
  A[Open section in Chromium] --> B{Response usable?}
  B -->|Login, challenge or HTTP error| C[Stop this read and report the problem]
  B -->|Cannot inspect| D[Render the same response]
  B -->|HTML| E{Same verified listing within its time limit?}
  E -->|No| D
  E -->|Yes| F[Copy the previous browser result]
  D --> G{Valid inventory?}
  G -->|No| C
  G -->|Yes| H[Check card identities and titles before saving a snapshot]
  H --> I[Apply current scoring and notification settings]
  F --> I
  I --> J[Update SQLite and send eligible alerts]
```

The first visit always uses the browser. A worker reads the HTML for the main document and checks the product grid, including card order, recommendation IDs, labels, links, images and prices. A snapshot is saved only when the rendered cards agree with the static identities and titles. Products and prices sent to the scorer come from Chromium, not the HTML parser.

- A change, missing field, ambiguous grid, worker timeout or unsupported browser inspection falls back to rendering. An unavailable parser is not an empty inventory.
- A populated snapshot expires after **10 minutes**. An explicit empty message must also be confirmed in Chromium and expires after **60 seconds**. Reuse never extends either deadline.
- Snapshots are scoped to a section and URL and live only in memory. Restarting Chromium clears them. Tab reuse and parallel scans are independent settings.
- A change introduced only by JavaScript outside the listing HTML may not be visible until the next render. Use `browser` if you need a fresh DOM every cycle.
- A snapshot is not a notification decision. The watcher still evaluates current settings, tracks inventory and checks whether the product was already notified. Existing value lookups and message edits continue as before.

## Upgrading from 0.8.x

Keep the existing database, Chromium profile and `.env`. Stop the watcher before backing them up. No database conversion or new login is required if the session is still valid.

1. Follow the [Docker](DOCKER.md#upgrading) or [Debian](INSTALL_DEBIAN.md#upgrading) upgrade steps.
2. Set `SCANNER_MODE=hybrid` in the active `.env` and restart or recreate the watcher. Without this setting an existing installation continues to use `browser`. The new example and guided installer select `hybrid`.
3. Check startup logs for `Scanner mode: hybrid`. Leave the watcher running for several cycles. Repeated one-shot runs always start with an empty cache.

## Checking the result

With the [health server](../README.md#diagnostics-and-health) enabled, inspect `/health`. Example after three passes through two unchanged sections:

```json
{ "scanner": { "mode": "hybrid", "rendered": 2, "reused": 4 } }
```

`/metrics` exposes `vine_watcher_sections_rendered_total` and `vine_watcher_sections_reused_total`. Both count successful section reads, not products or whole cycles. They reset when the service restarts. A low reuse count can be normal when the catalog changes often.

To compare modes, keep the same sections and interval. Compare cycle durations and CPU over comparable periods, including times when products actually change. The scanner still makes a navigation request for each section and may use more CPU on constantly changing pages.

## Switching back

Set `SCANNER_MODE=browser`. Run `sudo systemctl restart vine-watcher.service` on Debian or `docker compose up -d --force-recreate watcher` with Compose. No database, profile or volume cleanup is needed.
