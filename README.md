<div align="center">
  <img src="public/assets/favicon.svg" alt="Badge logo" width="96" height="96" />
</div>

# Badge

Badge is a simple way to download a lot of [Medal.tv](https://medal.tv) clips at once. Paste in a
few clip links (or a whole profile), pick what you want, and download them all as plain `.mp4`
files into a folder — no watermarks, and as fast as Medal's servers will allow.

It runs in [Docker](https://www.docker.com), and there's nothing to install first.

## Quick start

Badge runs from a prebuilt image published to
[`ghcr.io/epic0421/badge`](https://ghcr.io/epic0421/badge) for every release and every commit to
`main`. Nothing is compiled and nothing needs installing, so the only thing Docker has to do is pull
it.

Everything Docker-related lives in the `docker` folder — the Compose files, the `.env` template, and
the two folders the container writes into: `downloads` for your clips and `state` for the server's own
files. Both ship with the repository (each holds a `.gitkeep` and nothing else), and both have to
exist before the container starts — if one is missing, Docker creates it as root while the app runs as
an ordinary user, and the first save fails. Clone the repository to get them, then start the container:

```bash
git clone https://github.com/epic0421/Badge.git
cd Badge/docker
cp .env.example .env
mkdir -p downloads state
docker compose up
```

Nothing is built here — Compose pulls the image above, so the source you just cloned isn't used
until you ask it to build instead.

If the folders end up owned by the wrong user anyway — a `sudo docker compose up` in the past will do
it — the container says so in one line as it starts, and [Deployment](docs/deployment.md) covers the
fix.

Then open <http://localhost:21475> in your browser and start pasting links. The `.env` file is
required and ignored by Git; copy the example and keep its defaults unless you need a different port,
timezone, or host binding. `BIND_ADDRESS` controls the host publish address, while `PORT` is used for
both the container listener and host port.

That's the whole install. If you'd rather run exactly the source in front of you than a published
image, `docker compose -f compose.build.yml up --build` builds it instead — same service, same
lockdown. [Deployment](docs/deployment.md) covers both, plus tags, ports and hostnames.

Downloaded clips are written to the `downloads` folder inside `docker`. Each download batch lands in
its own subfolder named for the moment you fetched it, in your own timezone (like
`2026-12-07_03.08.09`), and inside it each clip is its own `.mp4` file whose modified date is the
date the clip was recorded. What the files are called is up to you — the **Settings** drawer picks the
parts, the order and the date format, and the server stores that choice and does the naming, so a
batch keeps naming files the way you set it even after you close the tab.

What you've queued, what you've saved this session, and what you've typed in the links box are held in
the server's memory — so a page reload or a second tab keeps them, and a server restart empties them.
Nothing about those three is written to disk. The filename template survives a restart in
`docker/state/settings.json`, and Medal guest tokens are persisted separately in
`docker/state/badge-guest.json`.

That's it. The container runs locked-down and starts again automatically when your machine reboots.
If you'd rather not use Docker, Badge also runs on plain [Node.js](https://nodejs.org) (version 26
or newer) with `node server.js` — no dependencies to install.

## What it's good at

- **Whole profiles, not just single clips** — paste one link and grab everything someone's posted.
- **Handles big queues** — even very long profiles, and batches of a thousand clips, without
  hogging your memory.
- **A queue, not a one-shot** — clips you've already saved leave the queue and go on a list, so
  re-fetching a profile skips what's already queued and a clip that failed is still there waiting.
  A clip you've saved does come back onto the queue, beside its row on the list, because asking for
  it again is a thing you're allowed to do.
- **Fast** — large clips download in parallel, so big saves finish quicker.
- **Private** — everything runs on your own machine. The only thing that leaves it is the request
  to Medal.tv itself.

## Documentation

The details live in the `docs` folder:

| Doc | What's in it |
| --- | --- |
| [Using Badge](docs/usage.md) | Adding clips, the queue, filtering, saving |
| [How it works](docs/how-it-works.md) | The story behind the scenes |
| [API reference](docs/api.md) | For talking to Badge programmatically |
| [Configuration](docs/configuration.md) | Settings and tuning |
| [Deployment](docs/deployment.md) | Running it with Docker, ports, and hostnames |
| [Security](docs/security.md) | What the server will and won't do |
| [Development](docs/development.md) | Working on Badge itself |

## Disclaimers

AI assistance was used in developing this project. I guided the process, reviewed the generated
output, and tested everything before it was included. However, I did not personally write most of
the code, and I believe it is important to be transparent about that with anyone who may read, use,
or rely on it. That does not change my responsibility for the final result. The tests are real, the
bugs are real, and I take responsibility for both.

This is an independent, unofficial project. It isn't affiliated with, endorsed by, or maintained by
Medal or Medal.tv, and "Medal" is a trademark of its respective owner. Downloading clips is subject
to Medal's terms of service and the rights of the people who uploaded them — please be considerate
about rate limits, which Badge already works hard to respect.
