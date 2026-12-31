# Troubleshooting

## Service Status

```bash
systemctl status vine-watcher.service
journalctl -u vine-watcher.service -f
```

Expected healthy logs:

```text
Section "Recommended for you" scanned: N product candidates
Section "Additional items" scanned: N product candidates
Cycle complete: scanned=N new=N gone=N notified=N max_score=N elapsed=... outcome=... queued=N
```

## Hybrid Mode Is Not Reusing Listings

Check the startup line for `Scanner mode: hybrid`. An existing configuration without `SCANNER_MODE` uses `browser`. Restart systemd or recreate the Compose container after editing the active configuration.

Compare `scanner.reused` and `scanner.rendered` in `/health` after several continuous cycles. The first cycle after a browser restart, changing pages and ambiguous HTML all require rendering. One-shot runs do not share snapshots. If data appears stale, [switch to browser mode](SCANNER.md#switching-back) and compare the same section without removing the database or profile.

## Telegram Works, But No Notifications Arrive

Check `/status` in Telegram or `outbox.pending` and `outbox.oldestSeconds` in the local health API. A cycle with `queued_notifications` has handed alerts to the sender, not confirmed delivery. Look for `Telegram retry in` or `Telegram notification sent` in the journal. Keep the SQLite database across restarts. A product that has disappeared before dispatch is skipped.

Check what the watcher is seeing:

```bash
cd /opt/vine-watcher-telegram
sudo -u vinewatcher -H npm run stats
```

If `max_score` is below `MIN_SCORE_TO_NOTIFY` and `max_estimated_value_eur` is empty or below `MIN_VALUE_TO_NOTIFY_EUR`, silence is expected.

## Amazon Login Required

Run manual login:

```bash
sudo /opt/vine-watcher-telegram/scripts/server-login.sh start
```

Complete login in noVNC, then:

```bash
sudo /opt/vine-watcher-telegram/scripts/server-login.sh finish
sudo systemctl restart vine-watcher.service
```

If logs show repeated false `/ap/signin` redirects while you are still logged in, prefer the Xvfb/headed service mode:

```text
Environment=HEADLESS=false
Environment=VINE_WATCHER_XVFB=true
```

## Service Is Slow

Look for long navigation timeouts:

```bash
journalctl -u vine-watcher.service --since "10 minutes ago" --no-pager
```

Occasional `page.goto: Timeout ...` or `net::ERR_FAILED` errors are usually transient Amazon/network hiccups. Each section is retried according to `SECTION_NAVIGATION_RETRIES`; Vine Watcher then keeps scanning the other configured sections and records either the partial or failed cycle in SQLite. Telegram is notified only after `TRANSIENT_SCAN_MAX_FAILURES` consecutive transient scan failures. Amazon login/CAPTCHA is still treated as a real attention condition.

For a temporary aggressive window:

```bash
PANIC_SCAN_INTERVAL_SECONDS=5
PANIC_SCAN_JITTER_SECONDS=1
PAGE_TIMEOUT_SECONDS=25
PRODUCT_READY_TIMEOUT_SECONDS=3
PAGE_SETTLE_SECONDS=0.3
SECTION_DELAY_SECONDS=0
```

Use these carefully. Very aggressive scans may increase Amazon friction.

If Chromium gets stuck and memory/load grows, disable parallel scanning first and use a hard section watchdog:

```bash
SECTION_SCAN_CONCURRENCY=1
REUSE_SECTION_PAGES=false
SECTION_HARD_TIMEOUT_SECONDS=30
BROWSER_MEMORY_RECYCLE_MB=900
BROWSER_MEMORY_RECYCLE_MIN_GROWTH_MB=256
```

Check the `Memory guard:` startup line or `memory.source`, `memory.usedMb`, `memory.baselineMb`, `memory.highSamples` and `memory.effectiveThresholdMb` in `/health`. The process-tree RSS gauge may be higher than the guard value because shared pages appear in several processes.

`Deferring Chromium recycle during fast scans` is expected during activity. Look for `Deferred Chromium recycle cancelled` if memory dropped, or `resuming` when the recycle proceeds. A `memory recycle emergency` skips the wait. Check `memory.emergencyMb` for the threshold in use.

If a value is temporarily unavailable, do not reset the database. The durable lookup queue retries it automatically; `/why <product>` shows the latest local decision and value state.

## Too Many Notifications

Raise thresholds:

```bash
MIN_SCORE_TO_NOTIFY=25
MAX_NOTIFICATIONS_PER_CYCLE=3
```

Then restart:

```bash
sudo systemctl restart vine-watcher.service
```

## Need Seen Product Data

```bash
cd /opt/vine-watcher-telegram
sudo -u vinewatcher -H npm run stats
sudo -u vinewatcher -H npm run export:csv
```

## Docker Logs

```bash
docker compose logs -f watcher
```

Manual login:

```bash
docker compose stop watcher
docker compose --profile login up login
# In a second terminal:
docker compose --profile login exec login touch /tmp/vine-watcher-login/done
# Wait for the login container to exit.
docker compose up -d watcher
```
