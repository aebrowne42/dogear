# Dogear in Docker

Everything for running the app in a container is in this folder. Nothing here is used when the app runs directly
(`npm start`, or as a systemd service): the two ways of running it don't touch each other, and a machine can stay on one
while another uses the other.

| File | What it is |
|---|---|
| `Dockerfile` | the image: Node 22, the app's own files, fonts for drawing PDF pages. Runs as an unprivileged user. |
| `compose.yaml` | how to run it: port, data folder, settings, a locked-down container (read-only, no capabilities). |
| `.env.example` | the settings, with what each one does. Copied to `.env`, which is yours and is never committed. |

## Run it

You need Docker with Compose (Docker Desktop on Windows or macOS; Docker Engine with the compose plugin on Linux), and
a copy of this repository.

    cd docker
    cp .env.example .env
    mkdir -p data                     # Linux: made by you, so the container may write to it (see "Permissions")
    docker compose up -d --build

Open <http://localhost:3000> and sign in as `admin` with the password `admin`; it asks for a new password straight
away. Do that before the machine is reachable by anyone else.

    docker compose logs -f app                            # the server's log
    docker compose exec app node scripts/users.mjs list   # accounts from the command line (add, reset, disable…)
    docker compose stop                                   # stop; "up -d" starts it again
    docker compose down                                   # remove the container (the data folder stays)

It starts again by itself after a reboot (`restart: unless-stopped`) as long as Docker itself starts at boot.

There is no published image: it is built on your machine, x86 or ARM (a Mac, a Raspberry Pi 4 or newer with a 64-bit system). The
first build downloads Node and the packages (a few hundred MB) and takes a few minutes.

## Your documents

Everything the app stores is in **`docker/data`**: documents and their originals, accounts, sessions, encrypted API
keys, your own document types, the search index, the watched inbox. Back that folder up; nothing else needs it.
`DATA_PATH` in `.env` puts it somewhere else (another disk, a NAS share).

**Starting empty** needs nothing: the folder fills as you use the app.

**Bringing a library from a machine that runs the app directly** (its `data/` folder):

1. Stop the app there, so nothing is half-written (stop the service, or `npm start`).
2. Copy its whole `data` folder to `docker/data` on the new machine, **including `secret.key`**: without that file the
   saved API keys can't be decrypted and every account has to enter its key again. (`sudo tar -czf library.tar.gz -C
   /path/to/dogear data` on the old machine and `tar -xzf library.tar.gz -C docker` on the new one keeps it in one
   piece.) The folder holds personal documents and password hashes: move it over something you trust.
3. Make it the container's: `sudo chown -R 1000:1000 docker/data` (Linux; see "Permissions").
4. `docker compose up -d`. Accounts and passwords are the ones from the old machine.

The same copy in the other direction moves a library out of Docker again. Don't run two copies of the app on one data
folder at the same time.

## AI

The container holds no model, and there is nothing to set here: each account chooses its provider under **Settings › AI provider**
after signing in. `localhost` inside the container is the container itself, so for a server on the same machine use
`host.docker.internal` as the host name.

## Reaching it from elsewhere

By default only the machine itself can open it (`BIND=127.0.0.1`).

- **Your own network:** `BIND=0.0.0.0` in `.env`, then `http://<the machine's address>:3000`. This is plain http: fine
  at home, not for the internet.
- **The internet:** leave `BIND` alone and put an HTTPS tunnel or reverse proxy in front (Caddy, nginx…), pointing at `http://127.0.0.1:3000`, and set `COOKIE_SECURE=1` and `TRUST_PROXY=1`. To serve it under a path
  (`https://example.com/library`) with a proxy that passes the path on unchanged, also set `BASE_PATH=/library`.
  There is no two-factor sign-in yet: use long passwords.

## The watched folder

Files put into `docker/data/inbox/<username>/` are read into that account's library, a subfolder becoming a tag. To use
a folder somewhere else (a scanner's share, a synced folder), uncomment the second line under `volumes:` in
`compose.yaml`, point its left side at that folder, and set `INBOX_DIR=/inbox` in `.env`. The files have to be readable
and movable by the container's user (the app moves them to `_done` once they are queued).

## Updating

In the `docker` folder:

    docker compose stop
    cp -a data data-backup            # optional but wise; on Windows: Copy-Item data data-backup -Recurse
    git pull
    docker compose up -d --build

Your `.env` and `data` are not touched, and a new version reads what an older one saved. The backup holds personal documents:
delete it once the new version works. `docker image prune` afterwards removes the old image.

## What is different in a container

- **`LOCAL_ONLY_USERS` does not work here**, and must not be set: it lets an account sign in only from the machine
  itself, and inside a container every request arrives from Docker's network, so those accounts could never sign in.
- The server always listens on port 3000 inside; `HOST_PORT` changes the port on the machine.
- The container's own files can't be changed while it runs (`read_only`), it has no Linux capabilities, and it runs as
  an ordinary user. Everything it writes is in the data folder (and `/tmp`, in memory).
- The command-line tools in the image are `scripts/users.mjs` (accounts) and `scripts/reverify.mjs` (re-check stored
  documents after an update: `docker compose exec app node scripts/reverify.mjs`, add `--write` to apply).

## Permissions (Linux)

The server runs as user 1000 inside the container and has to own the data folder. If the log says it can't write, or
the folder was made by Docker or by `sudo`:

    sudo chown -R 1000:1000 data

To run as another user instead (a NAS where your files belong to, say, 1026:100), set `APP_UID` and `APP_GID` in `.env`
and give that user the folder. Docker Desktop on Windows and macOS takes care of this by itself.

## If something is off

- `docker compose ps` shows the container as *unhealthy* or restarting: `docker compose logs app` says why (most often
  the data folder's owner, above).
- The top bar says the AI model is not answering: the address under Settings › AI provider isn't reachable from inside the
  container (see *AI* above).
- Port 3000 is taken: `HOST_PORT=3001` in `.env`.
- `accessing specified distro mount service ... no such file or directory` on `up`: Docker Desktop on Windows, driven
  from inside a WSL distro that doesn't have Docker's integration switched on, can't mount a WSL folder. Turn it on
  (Docker Desktop › Settings › Resources › WSL integration), or run the commands from PowerShell with the folder on
  the Windows side.
