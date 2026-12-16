<div align="center">
  <img src="public/assets/favicon.svg" alt="Badge logo" width="96" height="96" />
</div>

# Badge

Badge downloads a lot of [Medal.tv](https://medal.tv) clips at once. Paste in clip links (or a whole
profile), pick what you want, and get plain `.mp4` files in a folder — no watermarks, and as fast as
Medal's servers allow.

It runs in [Docker](https://www.docker.com), and there's nothing to install first.

## Quick start

Badge runs from a prebuilt image published to
[`ghcr.io/epic0421/badge`](https://ghcr.io/epic0421/badge) for every release and every commit to
`main`. Nothing is compiled, so the only thing Docker has to do is pull it.

Everything Docker-related lives in the `docker` folder — the Compose files, the `.env` template, and
the folder your clips land in. Clone the repository to get them, then start the container:

```bash
git clone https://github.com/epic0421/Badge.git
cd Badge/docker
cp .env.example .env
docker compose up
```

Compose pulls the image above, so the source you just cloned isn't used unless you ask it to build
instead. Then open <http://localhost:21475> in your browser and start pasting links. The `.env` file
is required, and every value in it can be left at its default.

That's the whole install. To run exactly the source in front of you rather than a published image,
`docker compose -f compose.build.yml up --build` — same service, same lockdown.
[Deployment](docs/deployment.md) covers both, plus tags, ports and hostnames.

## Where things go

Clips are written to the `downloads` folder inside `docker`. Each batch lands in its own subfolder
named for the moment you fetched it, in your own timezone (like `2026-12-07_03.08.09`), and each clip
is its own `.mp4` inside it, with a modified date set to when the clip was recorded. What the files
are called is up to you: the **Settings** drawer picks the parts, the order and the date format, and
the server does the naming — so a batch keeps naming files the way you set it, even after you close
the tab.

Your queue, your saved list and the links you've typed are held in the server's memory, so a page
reload or a second tab keeps them, and a server restart empties them. The filename template is the
one thing written to disk: it survives a restart in `docker/state/settings.json`.

The container runs locked-down and restarts when your machine does. If you'd rather not use Docker,
Badge also runs on plain [Node.js](https://nodejs.org) 26 or newer with `node server.js` — no
dependencies to install.

## What it's good at

- **Whole profiles, not just single clips** — paste one link and grab everything someone's posted.
- **Big queues** — very long profiles and batches of a thousand clips, without hogging your memory.
- **A queue, not a one-shot** — saved clips leave the queue and go on a list, so re-fetching a
  profile skips what's already queued, and a clip that failed is still there waiting. A clip you've
  saved does come back onto the queue, beside its row on the list, because asking for it again is a
  thing you're allowed to do.
- **Fast** — large clips download in parallel, so big saves finish quicker.
- **Private** — everything runs on your own machine. The only thing that leaves it is the request to
  Medal.tv itself.

## Documentation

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
output, and tested everything before including it, but I did not personally write most of the code —
and I think that's worth saying to anyone who reads, uses, or relies on this. It doesn't change my
responsibility for the result: the tests are real, the bugs are real, and both are mine.

This is an independent, unofficial project. It isn't affiliated with, endorsed by, or maintained by
Medal or Medal.tv, and "Medal" is a trademark of its respective owner. Downloading clips is subject
to Medal's terms of service and the rights of the people who uploaded them — please be considerate
about rate limits, which Badge already works hard to respect.
