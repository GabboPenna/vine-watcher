# Docker Compose

Docker Compose is the portable way to run Vine Watcher with a persistent data volume.

The stack has two services:

- `watcher`: continuous Vine watcher
- `login`: temporary noVNC browser used only for manual Amazon login

## Configure

From a checkout of the repository, create the application config once. Fill in [Telegram credentials](CONFIGURATION.md#telegram) and check the Vine URL. The example uses [hybrid scanning](SCANNER.md).

```bash
cp .env.example .env
nano .env
```

Docker Compose wrapper settings are optional. Use them only when you want to override image name, noVNC binding, or env-file path:

```bash
cp compose.env.example .compose.env
docker compose --env-file .compose.env config --quiet
```

Application settings stay in `.env`; `.compose.env` only controls Compose-level behavior. If using the optional file, include `--env-file .compose.env` on each Compose command below.

## Build and Run From Source

```bash
export VINE_WATCHER_IMAGE=vine-watcher:local
docker compose --profile login build
```

## Use the Published Image

```bash
docker compose --profile login pull
```

To pin a release:

```bash
export VINE_WATCHER_IMAGE=gabrielepennacchia/vine-watcher:0.10.0
docker compose --profile login pull
```

## Manual Amazon Login

Stop the watcher:

```bash
docker compose stop watcher
```

Start the temporary noVNC login container:

```bash
docker compose --profile login up login
```

Open the printed noVNC URL and complete Amazon login manually. The default binding is on the Docker host's loopback interface. For a remote Docker host, use `ssh -L 6080:127.0.0.1:6080 user@host` and open the printed localhost URL on your computer.

When Vine is visible and stable, run this in a second terminal:

```bash
docker compose --profile login exec login touch /tmp/vine-watcher-login/done
```

Wait for the login container to exit. Preview one scan, then start the watcher. No host Node.js installation is needed.

```bash
docker compose run --rm --no-deps watcher xvfb-run -a npm run dry-run:once
docker compose up -d watcher
docker compose logs -f watcher
```

## Upgrading

Use the same Compose project and named volume. Stop the service and back up the volume and `.env` first. Do not run `down -v`. Update your checkout, then set `SCANNER_MODE=hybrid` in the active `.env` to opt in.

```bash
docker compose stop watcher
docker compose --profile login pull
docker compose up -d --force-recreate watcher
docker compose logs -f watcher
```

For a local build, replace the pull with the build command above. If you have pinned the image, change the tag before pulling. [Verify reuse or switch back](SCANNER.md#checking-the-result).

## Data

Docker uses a named volume:

```text
vine-watcher_vine-data
```

It stores:

- SQLite database
- persistent Chromium profile

## Health API

The Compose file maps the watcher's health API to the host loopback address:

```text
127.0.0.1:8765 -> watcher:8765
```

Compose enables the health server inside the container and attaches a native container healthcheck. Configure its port, freshness window, and optional token in `.env`:

```bash
HEALTH_SERVER_PORT=8765
HEALTH_SERVER_TOKEN=change-me
HEALTH_STALE_AFTER_SECONDS=300
```

Then test from the Docker host:

```bash
curl -H "Authorization: Bearer change-me" http://127.0.0.1:8765/health
```

To bind a different host IP or port, set `HEALTH_BIND` and `HEALTH_SERVER_PORT` before starting Compose. Keep the default `HEALTH_BIND=127.0.0.1` unless you intentionally want to expose diagnostics outside the host.

The default Compose limits are `2g` memory and 256 processes for both watcher and login helper. Override `VINE_WATCHER_MEMORY_LIMIT`, `VINE_WATCHER_LOGIN_MEMORY_LIMIT`, or `VINE_WATCHER_PIDS_LIMIT` in `.compose.env` for smaller or larger hosts.

## Useful Commands

```bash
npm run docker:build
npm run docker:up
npm run docker:logs
npm run docker:login
npm run docker:login:finish
```

## Image Publishing

The Docker workflow validates image changes on pull requests and publishes `linux/amd64` and `linux/arm64` images to Docker Hub when a semver tag such as `v0.10.0` is pushed. The publish job uses a native ARM64 runner so Playwright installs ARM64 Chromium without emulation. Main-branch CI runs separately.

To republish an existing Git tag, run the **Docker** workflow manually and enter the tag in `release_tag`. The workflow checks out the tagged source and updates its normal Docker Hub tags, including `latest` for a stable release.

Required GitHub repository secrets:

- `DOCKERHUB_USERNAME`
- `DOCKERHUB_TOKEN`

Optional repository variable:

- `DOCKERHUB_REPOSITORY`, for example `gabrielepennacchia/vine-watcher`

Release tags publish:

- `0.10.0`
- `0.10`
- `0`
- `latest`
- `sha-<commit>`
