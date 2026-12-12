# Using Badge

Everything the page does: adding clips, reading the collection, and saving.

---

## Adding clips

Paste links into the box and press **Fetch clips**. One link per line; the two kinds can be
mixed freely.

| Link | Adds |
| --- | --- |
| `https://medal.tv/clips/<clip-id>/<clip-name>` | that one clip |
| `https://medal.tv/u/<profile-name>` | every public clip on that profile |

A few things the box forgives, because people paste in a hurry:

- **Run-together links** are split apart — `…/clips/1https://medal.tv/clips/2` is two links.
- **Missing schemes** (`medal.tv/clips/…`) and **locale prefixes** (`/en/u/name`) both work.
- **Tracking noise** (`?utm_source=…`, `#fragments`) is stripped, and every spelling of the
  same clip — `/clips/abc`, `/clips/abc/embed`, `/games/x/clips/abc` — counts as one clip.

Re-fetching is cheap and safe. Clips already in the collection are skipped, so re-reading a
profile only adds what's new. The links box is left exactly as you typed it — clearing it is the
**Clear text** button's job, not Fetch's — and it comes back after a reload or in a second tab,
so a refresh doesn't cost you a long paste. Profiles *are* re-read every time, since their clip
lists change.

New clips land on **top** of the collection, so the last thing you fetched is the first thing
you see. Within one Fetch, profiles come first (in the order you listed them) and then pasted
clip links, and each profile's own clips stay newest-first.

A paste of clip links is looked up on the server, one link at a time, and each clip joins the
collection the moment it's known — so a long paste doesn't have to be sat through:

```
Looking up 412 of 932 links…
```

Closing the tab mid-way costs nothing. Reopen and the clips the lookup had already found are on the
grid, the ones it hadn't got to are still being looked up, and the page tells you where it finished.
**Fetch clips** doubles as the cancel control for a lookup this tab started; on one another tab
started, it stops following it and leaves it running.

Be considerate about rate limits when scripting against the server. Badge already works hard to
respect Medal's — see [Guest sessions](how-it-works.md#guest-sessions) and
[Disguised clips](how-it-works.md#disguised-clips) — but hammering it from a script undoes that
work on your behalf.

---

## "Log in to watch" clips

Clips a profile marks as login-only are downloaded too. Medal doesn't actually withhold them:
its API swaps the video for a stand-in of Medal's own branding and flags the record
`requireLogin`, which is why the profile grid says you need an account while opening the clip's
link plays it fine. Badge fetches the real file the way the clip page does — see
[Disguised clips](how-it-works.md#disguised-clips).

Those clips are *not* resolved during the profile read — each one costs a whole clip page.
Instead the read hands every clip over immediately (title, thumbnail, link) and a link walk chases
the rest on the server, counting up as it goes:

```
Getting clip links 412/932
```

The collection is on screen in about two seconds either way, and stays usable while the links land —
you can tick clips, change the filename, or start a download of what's already resolved. Closing the
tab doesn't stop the walk either: it keeps going, writes each url into the saved collection as it
finds it, and the next page you open picks the count up where it left off.

**Fetch clips** doubles as the cancel control for the walk, and what's listed when you stop is
exactly what's ready to save.

Only clips Medal won't hand over at all end up without a link, and those are reported as
`couldn't be read`.

A clip Medal refused says so on its card — `refused, last tried Mar 4, 09:30` — and Badge doesn't ask
it again for a day, because each attempt costs a whole clip page. A refusal isn't always permanent
though (a clip can be re-encoded, a limit lifted), so the wait expires on its own and the clip is
chased again the next day. If you don't want to wait, **ask again** on the card asks now.

Reopening the page onto a walk that's still running says `Link lookup already running…`, so it's
obvious the server is still working rather than the grid having quietly stopped filling in. A walk that
runs into its own limit (2,000 clips, or half an hour) says which, rather than looking like it finished.

---

## File sizes

The `MB / MB` total under **Collection** is *selected / whole collection*, on disk. Medal
reports no file sizes anywhere, so each one has to be probed from the CDN — and only once its
video link is known. Sizes therefore ride along behind the links: as links land they're queued
and probed on the server, and each answer is written into the saved collection as it arrives. The
total starts climbing straight away and settles shortly after the last link does. A `+` next to the
total means some sizes are still on their way.

Like everything else slow, the pass runs on the server's clock, so closing the tab mid-way doesn't
cost the probes already made — reopen and the sizes are there, and the rest are still being measured.

---

## Filtering

Once the collection holds anything, a **Filter by title** box appears above it. It's instant and
local — no requests, and it never changes what's selected or what gets downloaded. A clip stays
visible if its title contains *all* the words you typed, in any order, ignoring case:

```
diamond cave   →   Minecraft Cave With Diamonds
```

Clearing the box (or pressing its ×) brings everything back.

Because filtering is only about what's on screen, **Select all** while filtered acts on the
*visible* clips only — it won't quietly change clips you've filtered away from seeing. It also
leaves out any clip already marked **Downloaded** (see [Saving](#saving)), so a select-all never
re-fetches something you already have. The
`x/y clips` summary and the Save button always describe the whole collection, so a filtered view
can't trick you into downloading less than you meant to.

---

## Paging

Collections are split into pages of 24 clips, so a 1,000-clip profile doesn't build a thousand
cards at once. Only the current page is in the DOM; selection is kept per clip, so paging back
and forth keeps everything exactly where you left it. On narrow screens the numbered buttons
collapse to a compact `Page X of Y` label with Prev/Next.

---

## Filenames

The **Advanced** panel builds the saved file name out of five parts — Game, Uploader, Title,
Date, Time. Drag the tiles to reorder them, click one to leave it out (at least one always
stays on), and pick a date format. The choice is remembered in `localStorage`. The default
produces:

```
Minecraft_username_Best-clip-title-ever_2022-01-17_14.05.33.mp4
```

Letters from any script survive — a Japanese title stays a Japanese title, and `João` keeps its
`ã`. A name is capped at 255 bytes, which is what a filesystem counts rather than what you see, so
a very long title is shortened and the Date and Time parts are never the ones that lose out.

---

## Saving

**Download all** sends the selected clips to the server, which downloads each one into its output
folder as its own `.mp4` file. The whole batch is saved together in a subfolder named for the moment
you fetched it, in your own timezone (like `2026-12-07_03.08.09`), so separate downloads stay
separate on disk. The clips
stream to disk in pieces, so neither the page nor the server ever holds a whole clip in memory — a
batch of a thousand clips costs the same as one.

The page shows live progress as the clips land: how many are done, and which one is downloading
right now. Each file's modified date is set to the date the clip was recorded, not the moment you
downloaded it.

Where the files land depends on how you run Badge:

- **Docker** — the `downloads` folder inside `docker` (bind-mounted into the container as
  `/data/downloads`).
- **Plain Node** — the `downloads` folder inside the project directory.

Set `OUTPUT_DIR` to change it (see [Configuration](configuration.md)).

A clip that fails is reported and skipped, so one dead link no longer takes the whole batch down
with it.

### Already-downloaded clips

Once a clip has landed on disk, its card is marked **Downloaded** and muted, and it's left out of
the next save automatically — re-fetching a profile you've partly downloaded won't quietly pull the
same files again. The mark is the exact file the server wrote, so it survives a reload and follows
the collection to any tab. If you *want* a fresh copy (you edited the filename template, or deleted
the file by hand), untick **Skip downloaded** in the header: the downloaded cards become selectable
again and the save counts them. Ticking it back on returns them to skipped. Nothing is ever refused
server-side — the toggle only decides what the page offers up.

When that leaves *nothing* to download — every clip you've ticked is already on disk — the summary
line says so instead of just reading "0/12 clips" over a disabled button. It only says it when
something is ticked; untick a clip or two and the line goes back to the plain count.

### Retrying failed clips

When a save finishes with failures, a **Retry N failed** button appears beside the status line. It
saves exactly the clips that batch couldn't write — nothing you've since ticked or unticked is
dragged in — so a clip that failed on a hiccup gets another go without re-running the whole batch.

The list is the server's, so it survives a reload and appears in a tab that was never open while the
save ran. Start a download, close the tab, and reopen it after the batch finishes: the button is
there, offering the same clips. It goes when a new save is accepted (that batch supersedes the last
one's failures) or when you clear the collection (the clips it named are gone).

Clips Medal refused outright (a link it won't hand over at all) are left out of the retry and named
in the status line instead, because trying them again is a guaranteed second failure. That's not
permanent in the strong sense: if the link lookup later wins a url for one, it comes back into the
retry. A cancelled save offers no retry: it stopped early, so its unsaved clips may never have been
reached. Neither does a save that never started — if the downloads folder couldn't be written to, the
status line names that instead, because re-running the batch changes nothing until it's fixed.

---

## Status messages

The status line next to **Fetch clips** is where everything the page wants to tell you appears.
The phrases worth knowing:

| Message | Meaning |
| --- | --- |
| `Reading @name… 412 clips so far` | A profile is streaming in. The count climbs as pages land. |
| `Added 167 clips to your collection.` | The headline result of a Fetch. |
| `Nothing new to fetch.` | Every link in the box is already in the collection. |
| `Nothing new to add — those clips are already in your collection.` | The links were fetched, but added nothing. |
| `Paste some Medal links first.` | The box was empty. |
| `3 links couldn't be read` | Medal wouldn't hand those pasted links over. |
| `Getting clip links 412/932` | The server is still chasing video links in the background. |
| `5 clips couldn't be read, and 2 clips didn't get an answer.` | The walk finished: 5 clips Medal won't hand over, 2 it never spoke about (worth another go). |
| `Link lookup already running…` | The page reopened onto a walk another tab started. The server is still working; the grid will keep filling in. |
| `the lookup stopped at its 2,000-clip limit` | A walk covers at most 2,000 clips. Press **Fetch** again for the rest. |
| `the lookup stopped after its 30-minute limit` | Same, on time rather than count. |
| `Stopped following that link fetch — it's still running on the server.` | You cancelled the page's view of a walk another tab started, or one you're rejoining. |
| `Stopped reading @name.` | You cancelled a profile read. |
| `@name has no public clips.` | A real answer, not a failure — the profile is empty. |
| `@name: Medal rate limited us, so some clips are missing` | The profile is bigger than what could be read. |
| `Couldn't read @name — Couldn't reach Medal — please try again.` | Worth retrying. |
| `Stopped — 12 saved, 1 failed before you cancelled.` | You cancelled a save; 12 files did land. |
| `Saved 23 clips to the downloads folder.` | The save finished. |
| `Saved 23 clips to the downloads folder — 1 failed.` | Finished, but 1 clip couldn't be fetched. A **Retry N failed** button offers the retryable ones back. |
| `Saved 23 clips to the downloads folder — 2 failed, 1 of which has no downloadable link.` | 1 clip is worth retrying; the other Medal won't give us at all, so it's left out of the retry. |
| `Tick at least one clip to download.` | Nothing was selected for the save. |
| `Everything ticked is already downloaded. Untick Skip downloaded to download again.` | The clips *are* ticked — the skip is holding every one of them back. The same hint sits in the summary line, which is where you'll actually see it, since the button is disabled in that case. |
| `A download is already running. Wait for it to finish, then save again.` | Another tab (or a batch this page lost) holds the one save slot, so your ticked clips were not fetched. |

The one message that doesn't vanish is the collection's ceiling: `Your collection is over 5,000
clips — the newest 42 weren't saved. Remove some to make room.` It sits under the **Collection**
heading in red rather than in the status line, because the status line is a running commentary and a
warning about lost clips shouldn't disappear because a size probe finished. It goes away on its own
once the grid is back under 5,000.

A save that was already running when the page loaded is picked up again silently — the page asks the
server how it's going, the progress line resumes where it left off, and the grid comes back with it.
The same goes for a profile read, a paste of links being looked up, a link walk and a size pass.
Reloading never stops any of them; they run on the server's clock, and leaving the page only stops
*asking* about them.

So **you can refresh at any time** — the browser won't ask, and the next load finds the same grid
waiting. The grid lives on the server, so a reload keeps it, a second tab opens onto it, and a tab you
open an hour later still has it — even across a server restart, since it's saved to disk.

Nothing the page does any more is worth a "are you sure?" prompt, which is why there isn't one. Every
slow thing — a profile read, a paste of links, a link walk, a size pass, a save — is a job on the
server's clock that writes its results into the stored grid as it goes, so closing the tab mid-way
loses nothing: reopen and the clips are there, the links are filled in, the sizes are counted, and the
work that hadn't finished is still running. The page used to warn you about a metadata and link fetch
that ran inside the tab and really did have to be paid for twice; that fetch is a server job now, so
the prompt went with it.

A second tab opened mid-download shows the same thing: the batch runs on the server, so the tab
follows it and paints the clips it's saving rather than an empty page beside a moving progress bar.
That works however many tabs you have, and **whatever order you opened them in** — a tab that was
already sitting there when you pressed Download in another one is told by the server and joins in.
While a save is running, the grid every tab shows is the batch's own clips (the ones being saved, all
ticked); when it finishes, the grid you had before comes back.

Selection is part of the grid, so ticking a few clips and opening a new tab leaves them ticked, and
**Clear collection** empties it for the whole browser rather than for the tab you pressed it in. It also
stops a link walk, a clip lookup or a size pass that's running: once the clips are gone there's nothing
for them to be useful to, and every clip page, Medal page and CDN probe they still make would be spent
on a card you've just deleted.

Only one save runs at a time, because every save shares one pool of connections to Medal's CDN —
two batches at once don't finish any sooner, they only make each other slower. (It isn't a folder
clash: each batch gets its own dated subfolder.) Pressing **Download** while one is running says so
rather than quietly following the other batch — the clips you just ticked were not fetched.

---

[← README](../README.md) · [How it works →](how-it-works.md)
