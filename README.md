<div align="center">

```
██████╗  ██████╗  ██████╗██╗  ██╗███████╗██╗   ██╗
██╔══██╗██╔═══██╗██╔════╝██║ ██╔╝██╔════╝██║   ██║
██║  ██║██║   ██║██║     █████╔╝ █████╗  ██║   ██║
██║  ██║██║   ██║██║     ██╔═██╗ ██╔══╝  ██║   ██║
██████╔╝╚██████╔╝╚██████╗██║  ██╗██║     ╚██████╔╝
╚═════╝  ╚═════╝  ╚═════╝╚═╝  ╚═╝╚═╝      ╚═════╝
```

# DockFu

**Docker management without the bloat.**<br>
One container. One API call to redeploy. Your LLM can drive it too.

![License: MIT](https://img.shields.io/badge/license-MIT-blue)
![Node 22](https://img.shields.io/badge/node-22-339933?logo=nodedotjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)
![Docker](https://img.shields.io/badge/runs%20on-Docker-2496ED?logo=docker&logoColor=white)
![MCP](https://img.shields.io/badge/MCP-ready-8A2BE2)
![Self-hosted](https://img.shields.io/badge/self--hosted-home%20lab-orange)

[Install](#install) · [Import from Portainer](#importing-existing-containers-and-leaving-portainer) · [Jenkins / CI](#jenkins--ci) · [REST API](#rest-api) · [MCP](#mcp-server) · [Backups](#backups)

<br>

<img src="docs/screenshot.jpg" alt="DockFu containers view: running containers with health, ports and the stack that manages each" width="900">

</div>

---

A lightweight, self-hosted alternative to Portainer for home labs, built for API-first deployment automation from Jenkins and other CI/CD systems — plus an MCP server so LLMs (Claude, Codex, Ollama-based clients) can manage your containers.

- Containers: list, start/stop/restart/remove, live logs, resource stats, inspect
- **Apps**: DockFu-managed containers with versioned config (env vars, ports, mounts, networks…), one-request redeploy, rebuild from git, **automatic rollback** if the new container fails, manual rollback to any earlier deployment
- **Stacks**: Docker Compose projects with versioned `compose.yaml` + `.env`
- Images, volumes, networks, private registries
- Backup & restore of app/stack config, named volume data and DockFu's own database
- REST API with `X-API-Key` keys (read / write scopes), OpenAPI document at `/api/openapi.json`
- MCP server at `/mcp`
- One container, SQLite, no cloud, no subscriptions. MIT licensed.


## Install

DockFu runs as a container on the host it manages and talks to Docker through the socket.

### 1. Build the image and create a secret key

```bash
git clone https://github.com/scottpreston/dockfu.git && cd dockfu
docker build -t dockfu:latest .
openssl rand -base64 32 > ~/.dockfu-key   # create once and keep it — see below
```

### 2. Choose where DockFu keeps its data

DockFu stores its database, stacks and backups in one data directory. Use either:

- **A named volume** (simplest). Fine unless your stacks use *relative* bind mounts such as `./data:/var/lib/app`.
- **A host folder of your choice.** Mount it at the **same path** inside the container and set `DOCKFU_DATA_DIR` to that path. This is required if your stacks use relative bind mounts. DockFu runs `docker compose` inside its container, so `./data` becomes a path under the data directory, and the host's Docker looks for that same path on the host.

### 3. Run it

**Named volume** with `docker run`:

```bash
docker volume create dockfu-data
docker run -d --name dockfu --restart unless-stopped \
  -p 8080:8080 \
  -e DOCKFU_SECRET_KEY="$(cat ~/.dockfu-key)" \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v dockfu-data:/data \
  dockfu:latest
```

**Host folder** with `docker run` (`/srv/dockfu` is an example; any path works):

```bash
mkdir -p /srv/dockfu
docker run -d --name dockfu --restart unless-stopped \
  -p 8080:8080 \
  -e DOCKFU_SECRET_KEY="$(cat ~/.dockfu-key)" \
  -e DOCKFU_DATA_DIR=/srv/dockfu \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v /srv/dockfu:/srv/dockfu \
  dockfu:latest
```

**Docker Compose (optional):** [`docker-compose.example.yml`](docker-compose.example.yml) uses a host folder at `/opt/dockfu`. Change both the `DOCKFU_DATA_DIR` value and the volume line to your folder, or replace them with a named volume as above. Then:

```bash
cp docker-compose.example.yml docker-compose.yml
echo "DOCKFU_SECRET_KEY=$(cat ~/.dockfu-key)" > .env
docker compose up -d --build
```

### 4. Open the UI

Open `http://<host>:8080` and create the admin user. The form asks for a **setup token**, which DockFu prints in its log at startup until an admin exists:

```bash
docker logs dockfu 2>&1 | grep "setup token"
```

> **Keep `DOCKFU_SECRET_KEY` safe.** It encrypts secret env vars, stack `.env` files and registry passwords. Without it, those values (and backups containing them) cannot be decrypted.

> **Security:** access to the Docker socket is root-equivalent on the host. Expose DockFu only on a trusted network or behind a reverse proxy with TLS (then set `DOCKFU_SECURE_COOKIES=true`, and `DOCKFU_TRUST_PROXY` to the proxy's address so login rate limiting sees real client IPs). A **write** API key can start privileged containers and mount host paths, so treat it like root on the host; hand out **read** keys where that's enough.

### Pushing the image to a registry

To build once and pull the image on other hosts, tag it with your registry's address and push it. Replace `registry.lan:5000` with your registry: a self-hosted one, `docker.io/<user>` for Docker Hub, or `ghcr.io/<user>` for GitHub.

```bash
docker login registry.lan:5000
docker tag dockfu:latest registry.lan:5000/dockfu:latest
docker push registry.lan:5000/dockfu:latest
```

If you build on a machine whose architecture differs from the server's (for example an Apple Silicon Mac and an x86 server), build for the server's platform and push in one step:

```bash
docker buildx build --platform linux/amd64,linux/arm64 \
  -t registry.lan:5000/dockfu:latest --push .
```

On the server, use the registry image instead of `dockfu:latest` in the `docker run` commands above, for example `registry.lan:5000/dockfu:latest`. With Compose, set `image:` to it and remove the `build: .` line.

A self-hosted registry without TLS must be listed under `insecure-registries` in `/etc/docker/daemon.json` on every machine that pushes to it or pulls from it.

### Configuration

| Variable | Default | |
| --- | --- | --- |
| `DOCKFU_SECRET_KEY` | — (required) | 32 bytes, base64 (`openssl rand -base64 32`) |
| `DOCKFU_PORT` | `8080` | |
| `DOCKFU_DATA_DIR` | `/data` | Database, stacks, backups. If it's a host folder, mount it at the **same path** on host and container so relative bind mounts in stacks work (see Install) |
| `DOCKFU_DOCKER_SOCKET` | `/var/run/docker.sock` | |
| `DOCKFU_SECURE_COOKIES` | `false` | `true` when served over HTTPS |
| `DOCKFU_DEPLOY_TIMEOUT_SECONDS` | `120` | Max wait for a new container to become healthy |
| `DOCKFU_STABILIZE_SECONDS` | `5` | Without a healthcheck, the container must stay running this long |
| `DOCKFU_HELPER_IMAGE` | `alpine:3` | Used to copy volume data for backups |
| `DOCKFU_SESSION_DAYS` | `7` | UI session lifetime |
| `DOCKFU_TRUST_PROXY` | unset (trust no proxy) | Set when DockFu is behind a reverse proxy: the proxy's IP/CIDR (comma-separated for several), or `true` to trust every hop. Only then is `X-Forwarded-For` used for the client IP |
| `DOCKFU_LOG_LEVEL` | `info` | |

Database migrations are applied automatically when the DockFu container starts.

## Concepts

- **App** — a single container DockFu owns. Its spec (image, env, ports, mounts, networks, restart policy, healthcheck, optional git build context) is stored with a **revision** on every change. The container name equals the app name. Existing containers can be **adopted** (Containers → container → *Adopt as app*).
- **Redeploy** — pull the image (or build it when the app has a `build` config), then replace the container: the old one is renamed and stopped, the new one is started and must become healthy (or stay running for `DOCKFU_STABILIZE_SECONDS`). If it fails, the new container is removed and the old one is put back. Volumes are referenced, never recreated, so data persists.
- **Rollback** — redeploy an earlier successful deployment using the exact image ID it ran (the previous one by default).
- **Stack** — a Compose project (`docker compose -p <name>`), with revisions and rollback.
- **Deployment** — every deploy/redeploy/rebuild/rollback/stack action, with status, who triggered it, and its log.

## Importing existing containers (and leaving Portainer)

**Import** in the sidebar lists everything running on the host that DockFu doesn't manage yet:

- **Compose projects**, including Portainer stacks. DockFu reads each project's compose file and `.env` through Docker: from Portainer's data volume for Portainer stacks, or from the project folder on the host. If the files are gone, it generates a compose file from the running containers and marks it for review.
- **Standalone containers** (started with `docker run`), which are imported as apps, the same as *Adopt as app*.

Select what you want and click **Import selected**. Importing only saves stacks and apps; it never starts, stops or recreates a container. Each imported stack keeps the original project name, so clicking **Up** later updates the existing containers in place rather than starting duplicates.

On import DockFu rewrites relative bind mounts (`./data`) to the absolute host path they pointed to, so data stays where it is. It warns about anything it can't carry over, such as `env_file`, local build folders, or `${VARIABLES}` that aren't defined in the imported `.env` (for example Portainer stack variables that weren't saved to a file). Fix those in the stack editor before clicking Up.

### Moving off Portainer

1. In DockFu, open **Import**, preview each Portainer stack, then import the stacks and standalone containers you want.
2. Open each imported stack, fix any warnings, and click **Up**. Check that its containers are healthy.
3. Stop Portainer, but don't delete it yet. While its container and volume exist, you can still import from it:
   ```bash
   docker stop portainer
   ```
4. When everything has been running well under DockFu for a while, remove Portainer and its data:
   ```bash
   docker rm portainer
   docker volume rm portainer_data
   ```
   If you ran the Portainer agent, also run `docker rm -f portainer_agent`. Check the actual names with `docker ps -a` and `docker volume ls`.

Portainer's users, registries and settings are not imported. Add registries again under **Registries**.

## Jenkins / CI

Create a **write** API key under *API Keys*, store it in Jenkins as a secret, and call:

```bash
curl --fail-with-body -X POST -H "X-API-Key: $DOCKFU_API_KEY" \
  "http://dockfu.lan:8080/api/apps/myapp/redeploy?wait=true"
```

With `wait=true` the request blocks until the deployment finishes: **200** on success, **422** on failure (the body contains the deployment and its log), so `curl --fail` fails the build. Without `wait`, it returns **202** with the deployment id to poll at `/api/deployments/{id}`.

See [`examples/jenkins/Jenkinsfile`](examples/jenkins/Jenkinsfile) for a full pipeline.

## REST API

Authenticate with `X-API-Key: dfk_…` (or `Authorization: Bearer dfk_…`). **Read** keys can call `GET` endpoints; **write** keys can do everything except manage API keys and restore the DockFu database (admin login only). For read keys, container environment values (`GET /api/containers/{id}`, MCP `inspect_container`) and app build-arg values are returned as `<redacted>`. The full spec is served at `/api/openapi.json`.

| | |
| --- | --- |
| `GET /api/containers` · `GET /api/containers/{id}` | list / inspect |
| `POST /api/containers/{id}/start\|stop\|restart` · `DELETE /api/containers/{id}?force=` | control |
| `GET /api/containers/{id}/logs?tail=&follow=` · `GET /api/containers/{id}/stats` | logs (SSE when `follow=true`) / stats |
| `GET\|PUT /api/containers/{id}/settings` | restart policy, memory/swap and CPU limits, changed live without a restart (`{"restartPolicy": "always", "memoryMb": 512, "cpus": 1.5}`); for an app container also saved to the app |
| `GET /api/apps` · `POST /api/apps` · `GET\|PUT\|DELETE /api/apps/{name}` | apps |
| `PATCH /api/apps/{name}/env` | `{"set": {"KEY": {"value": "v", "secret": true}}, "unset": ["OLD"]}` |
| `POST /api/apps/{name}/deploy\|redeploy\|rebuild?wait=` | deploy |
| `POST /api/apps/{name}/rollback?wait=` | body `{"revision": 3}` optional |
| `POST /api/apps/{name}/start\|stop\|restart` · `POST /api/apps/adopt/{container}` | |
| `GET /api/apps/{name}/revisions` | |
| `GET\|POST /api/stacks` · `GET\|PUT\|DELETE /api/stacks/{name}` · `GET /api/stacks/{name}/env` | stacks |
| `POST /api/stacks/{name}/up\|down\|pull\|restart\|rollback?wait=` | Add `&service=<name>` (repeatable) to `up`, `pull` or `restart` to act on just those services: `up` pulls their images and recreates only their containers, leaving the rest of the stack running |
| `GET /api/deployments` · `GET /api/deployments/{id}` · `GET /api/deployments/{id}/logs?follow=` | history |
| `GET /api/discovery` · `GET /api/discovery/projects/{name}` · `POST /api/discovery/import` | find and import unmanaged compose projects and containers (`{"projects": [...], "containers": [...]}`) |
| `GET /api/images` · `POST /api/images/pull` · `POST /api/images/prune` · `DELETE /api/images/{id}` | |
| `GET\|POST /api/volumes` · `DELETE /api/volumes/{name}` · `GET\|POST /api/networks` · `DELETE /api/networks/{id}` | |
| `GET\|POST /api/registries` · `DELETE /api/registries/{id}` | private registry credentials |
| `GET\|POST /api/backups` · `GET /api/backups/{id}/download` · `POST /api/backups/{id}/restore` · `DELETE /api/backups/{id}` | |
| `GET\|POST /api/apikeys` · `POST /api/apikeys/{id}/regenerate` · `DELETE /api/apikeys/{id}` | admin only; DELETE revokes |
| `GET /api/health` | unauthenticated |

Example app:

```json
POST /api/apps
{
  "name": "whoami",
  "spec": {
    "image": "traefik/whoami",
    "ports": [{ "container": 80, "host": 8081 }],
    "env": [{ "key": "WHOAMI_NAME", "value": "lab" }, { "key": "TOKEN", "value": "s3cret", "secret": true }],
    "mounts": [{ "type": "volume", "source": "whoami-data", "target": "/data" }],
    "healthcheck": { "test": ["CMD-SHELL", "wget -qO- localhost || exit 1"] }
  }
}
```

Secret env values are encrypted at rest and returned as `null`; send `null` back to keep a stored secret unchanged. To build from git, add `"build": {"context": "https://github.com/me/app.git#main"}` — `image` is then the tag the build produces; `rebuild` builds without cache.

## MCP server

`/mcp` speaks MCP over Streamable HTTP and authenticates with an API key. With a read key, only the read-only tools work.

```bash
# Claude Code
claude mcp add --transport http dockfu http://dockfu.lan:8080/mcp --header "X-API-Key: dfk_..."
```

Other clients (Codex, Claude Desktop, Ollama front-ends with remote MCP support) need the URL `http://dockfu.lan:8080/mcp` and the header `X-API-Key: dfk_...`.

Tools: `list_containers`, `inspect_container`, `container_logs`, `container_stats`, `container_action`, `list_apps`, `get_app`, `update_app_env`, `deploy_app`, `redeploy_app`, `rollback_app`, `list_stacks`, `stack_action`, `list_deployments`, `get_deployment`, `list_images`, `pull_image`, `create_backup`, `list_backups`. Destructive operations (removing containers, restoring backups) are deliberately not exposed over MCP.

## Backups

A backup is a directory under `<data dir>/backups/<id>/` with `manifest.json`, `config.json` (app and stack config; secrets stay encrypted), `volumes/<name>.tar` and optionally `dockfu.db`. Download it as `.tar.gz` from the UI or API. To move to a new host, extract it into the new data dir's `backups/` folder (use the same `DOCKFU_SECRET_KEY`).

- Restored apps/stacks get a new revision; they are **not** redeployed automatically.
- Volume restore replaces the volume's contents and refuses while a running container uses the volume.
- A database restore is staged and applied on the next DockFu restart (the old database is kept next to it).

## Development

```bash
npm install
openssl rand -base64 32 > ~/.dockfu-dev-key   # once; reuse it so stored secrets stay readable
export DOCKFU_SECRET_KEY=$(cat ~/.dockfu-dev-key) DOCKFU_DATA_DIR=./.data
npm run dev:server   # API on :8080 (needs a Docker socket)
npm run dev:web      # UI on :5173, proxies /api to :8080
npm test             # server tests (Docker is faked; no daemon needed)
npm run typecheck && npm run lint
```

End-to-end check against a running instance on a test host: `DOCKFU_URL=http://localhost:8080 DOCKFU_USER=admin DOCKFU_PASSWORD=... scripts/smoke-test.sh` (add `DOCKFU_SETUP_TOKEN=...` if no admin exists yet).

## License

MIT
