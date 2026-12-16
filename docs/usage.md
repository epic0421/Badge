# Using Badge

Everything the page does: filling the queue, saving it, and what happens to a clip once it's
written.

---

## The session

The queue, the **Done this session** list and the links box's text all live in the server's memory —
not in your browser, and not on disk. That's worth knowing up front, because it decides what survives
what:

| | Kept? |
| --- | --- |
| Reloading the page | Yes |
| Opening a second tab, or a second browser, on the same server | Yes |
| Closing every tab | Yes |
| Restarting the server | **No — all three are emptied** |

A page reload keeps the queue because the server is holding it, not the page. A restart empties it
because nothing was ever written down, and that's deliberate: a queue is a few minutes of work whose
cost of losing is re-pasting a link, and the alternative is a file in your data folder that outlives
the machine's downloads folder.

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

Re-fetching is cheap and safe. Clips already in the queue are skipped, so re-reading a profile only
adds what's new. A clip you've already downloaded is different: fetching it again puts a fresh copy on
the queue and leaves its row on **Done this session**, so the clip sits in both places at once — a
paste that overlaps a finished batch does exactly what you asked for rather than quietly dropping the
clips you already have. Fetch never removes a line from the links box — it tidies what's there: it
trims the blank space around the whole paste (so a paste copied out of a chat log doesn't leave empty
rows behind) and takes the tracking noise off each Medal link, so the box ends up showing the same
clean link the queue holds. The tidying happens when you press Fetch, never as you type, so a caret
never moves mid-edit.
Emptying the box is the **Clear text** button's job. Either way the box comes back after a reload or
in a second tab, so a refresh doesn't cost you a long paste. Profiles *are* re-read every time, since
their clip lists change.

New clips land on **top** of the queue, so the last thing you fetched is the first thing
you see. Within one Fetch, each profile you listed gets one unbroken block, and the **last**
profile in the box is the block on page 1 — the ones above it in the box follow below, each
newest-first. A second profile never interleaves into another's. Pasted clip links keep the
order you pasted them in.

A paste of clip links is looked up on the server, one link at a time, and each clip joins the
queue the moment it's known — so a long paste doesn't have to be sat through:

```
Looking up clip links 412 of 932 · running on the server, safe to close this tab
```

Closing the tab mid-way costs nothing. Reopen and the clips the lookup had already found are on the
queue, the ones it hadn't got to are still being looked up, and the page tells you where it finished.
**Cancel fetch** in the action bar stops it, from whichever tab you press it in — the fetch is one
shared job, so there's no "is this mine to stop?" about it.

Be considerate about rate limits when scripting against the server. Badge already works hard to
respect Medal's — see [Guest sessions](how-it-works.md#guest-sessions) and
[Disguised clips](how-it-works.md#disguised-clips) — but hammering it from a script undoes that
work on your behalf.

### The links box

What you type in the box is remembered on the server as you type it (a short pause after each
keystroke, and once more as the page closes), so a reload, a second tab or a second browser pointed at
the same server finds the same text. **Clear text** empties it there too; **Fetch clips** never does,
so you can re-fetch a paste after a filter or a partial download.

Two tabs typing at once is last-write-wins — the server holds one string and can't tell one tab from
another. A tab you're actually typing in is never painted over, so the surprise is limited to the tab
you *weren't* in, and its text is what the other one ends up showing. Past about a million bytes of
text the server refuses the write and says so; a paste that big is better fetched in batches.

---

## "Log in to watch" clips

Clips a profile marks as login-only are downloaded too. Medal doesn't actually withhold them:
its API swaps the video for a stand-in of Medal's own branding and flags the record
`requireLogin`, which is why the profile grid says you need an account while opening the clip's
link plays it fine. Badge fetches the real file the way the clip page does — see
[Disguised clips](how-it-works.md#disguised-clips).

Those clips are *not* resolved during the profile read — each one costs a whole clip page.
Instead the read hands every clip over immediately (title, thumbnail, link) and the same fetch chases
the rest on the server, counting up as it goes:

```
Looking up clip links 412 of 932 · running on the server, safe to close this tab
```

The queue is on screen in about two seconds either way, and stays usable while the links land —
you can tick clips, change the filename, or start a download of what's already resolved. Closing the
tab doesn't stop the chase either: it keeps going, writes each url into the queue as it
finds it, and the next page you open picks the count up where it left off.

**Cancel fetch** in the action bar stops it, and what's listed when you stop is exactly what's ready to
save.

Only clips Medal won't hand over at all end up without a link, and those are reported as
`couldn't be read`.

A clip Medal refused says so on its row — `refused, last tried Mar 4, 09:30` — and Badge doesn't ask
it again for a day, because each attempt costs a whole clip page. A refusal isn't always permanent
though (a clip can be re-encoded, a limit lifted), so the wait expires on its own and the clip is
chased again the next day. If you don't want to wait, **Ask again** on the row asks now.

Reopening the page onto a fetch that's still chasing links says `Looking up clip links…`, so it's
obvious the server is still working rather than the queue having quietly stopped filling in. A fetch that
runs into its own limit (2,000 links, or half an hour) says which, rather than looking like it finished.

---

## File sizes

The `x clips · about 4.0 GB` line in the action bar is the whole queue, on disk.
Medal reports no file sizes anywhere, so each one has to be probed from the CDN — and only once its
video link is known. Sizes therefore ride along behind the links: as links land they're queued
and probed on the server, and each answer is written into the queue as it arrives. The
total starts climbing straight away and settles shortly after the last link does. A `+` next to the
total means some sizes are still on their way.

Like everything else slow, the pass runs on the server's clock, so closing the tab mid-way doesn't
cost the probes already made — reopen and the sizes are there, and the rest are still being measured.

---

## Filtering

Once the queue holds anything, a **Filter by title** box appears above it. It's instant and
local — no requests, and it never changes what's selected or what gets downloaded. A clip stays
visible if its title contains *all* the words you typed, in any order, ignoring case:

```
diamond cave   →   Minecraft Cave With Diamonds
```

Clearing the box (or pressing its ×) brings everything back.

Because filtering is only about what's on screen, it never changes what's selected or what a press
would take. The **Select all** box at the head of the list covers the whole queue rather than the
visible rows — which is what its label says — so a filtered view can't trick you into downloading less
than you meant to. When the two numbers disagree, the status line says so.

The filter is the page's, not the server's: it's not part of the queue, and a second tab doesn't
inherit it.

---

## Filtering by state

Beside the title box are five chips — **All**, **Queued**, **Downloading**, **Failed** and **Waiting
for link** — each with a live count. They narrow the list the same way the title box does: nothing is
unticked, nothing is removed, and a **Download** press still takes what it would have taken. Only one
chip is active at a time, and it combines with the title box rather than replacing it.

The chips are the page's too, so a second tab opens back on **All**.

---

## Paging

Both lists are split into pages of 12 rows, so a 1,000-clip profile doesn't build a thousand
rows at once. Only the current page is in the DOM; selection is kept per clip, so paging back
and forth keeps everything exactly where you left it.

The queue and **Done this session** have their own pagers and their own page number, and neither
one moves the other — you can read page 3 of what you've saved without losing your place in the
queue. Each pager says what it's showing (`Showing 13 to 24 of 37`) and hides itself when
everything fits.

---

## Filenames

The **Settings** drawer builds the saved file name out of five parts — Game, Uploader, Title,
Date, Time. Open it from the **Settings** button in the page header, or from the template line
under the action bar. Drag the tiles to reorder them, click one to leave it out (at least one always
stays on), and pick a date format. **Reset** puts all of it back to the defaults. The drawer is a
real dialog: it covers the page, keeps the keyboard inside it, and closes on Escape or on the
backdrop. The choice is stored on the server, not in the browser: reload, open a second tab, or restart the server and
the same template is there, and any tab that's open updates itself when another tab changes it.
The default produces:

```
Minecraft_username_Best-clip-title-ever_2022-01-17_14.05.33.mp4
```

Letters from any script survive — a Japanese title stays a Japanese title, and `João` keeps its
`ã`. A name is capped at 255 bytes, which is what a filesystem counts rather than what you see, so
a very long title is shortened and the Date and Time parts are never the ones that lose out.

---

## Saving

**Download** sends the clips you've ticked to the server, which downloads each one into its output
folder as its own `.mp4` file. The button always counts them — **Download 40 clips** when the whole
queue is ticked, **Download 3 clips** when three of them are — so it always says what a press would
take. Ticking
is how you download only part of a queue; leaving everything ticked (the default) is the whole thing.
Because a filter or a state chip can hide clips a press would still take, the status line says so when
the two numbers disagree: *Download will take all 1,204 clips in the queue, not just the 12 you can
see.*

**Clear queue**, **Download**, **Cancel fetch** and the save's progress bar live in the action bar at
the top of the page, with the `40 clips · about 4.0 GB · 3 failed` summary and the status line beside
them. **Clear queue** sits to the left of **Download** rather than behind a menu — it's the one
queue-wide action besides the save itself, so it's worth the space. The bar stays stuck to the top of
the window while you scroll the queue, so on a
thousand-clip queue you never have to scroll back up to start a save or check the total. The button that
says **Download 12 clips** turns into **Cancel download** while a batch runs; **Select all** is the box
at the head of the list.

The names are built on the server, from the template it has stored and the timezone your browser
reported when the batch started — so closing the tab mid-save doesn't change what the remaining
files are called.

The whole batch is saved together in a subfolder named for the moment you fetched it, in your own
timezone (like `2026-12-07_03.08.09`), so separate downloads stay separate on disk. The clips stream
to disk in pieces, so neither the page nor the server ever holds a whole clip in memory — a batch of
a thousand clips costs the same as one.

The page shows live progress as the clips land: how many are done, and which one is downloading
right now. Each file's modified date is set to the date the clip was recorded, in your timezone,
not the moment you downloaded it.

Where the files land depends on how you run Badge:

- **Docker** — the `downloads` folder inside `docker` (bind-mounted into the container as
  `/data/downloads`).
- **Plain Node** — the `downloads` folder inside the project directory.

Set `OUTPUT_DIR` to change it (see [Configuration](configuration.md)).

### What a save does to the queue

A clip leaves the queue the moment its file lands, and appears under **Done this session**. That's
the server's move, not the page's — a batch runs on the server's clock and can finish with every tab
closed, so the page is never the one that gets to say a clip has been saved.

**Done this session** is its own panel below the queue, and it is on the page whether or not anything
has been saved yet — an empty one just says so. It is collapsed by default and lists what this server
has written since it started. Each row names the file that was actually written (which is the one
fact nothing else can recover —
the template may have changed since, and a batch de-dups name collisions with `_2` suffixes only the
writer saw), and has two actions:

- **Download again** copies the clip back onto the queue, so the next **Download** press takes it. That's
  what you want after editing the filename template, or after deleting the file by hand. It leaves the
  row where it is — the row is the record of a save that already happened, and asking for another copy
  doesn't undo it.
- **Remove** (the × on the row) takes that one row off the list. The file stays on disk; this only
  forgets the record.

Each time you save a clip it earns its own row, so downloading the same clip twice leaves two rows —
two files, two names, two histories — and **Remove** on one row never touches the others. **Download
again** copies the clip onto the queue and leaves every row it has. Re-pasting a saved clip's link, or
re-reading the profile that produced it, does the same. Half-download a profile and read it again and the clips
you already have come back on the queue: that's deliberate, because a clip you've downloaded is a clip
you may want again (a second copy, a different file name, the file back after deleting it), and a paste
that quietly dropped the ones you already had would leave you guessing which ones it skipped.

**Clear done list** sits at the right end of the line above the list, and empties it in one press —
no confirmation, because nothing it can undo is hard to get back: the files stay on disk, and pasting
the profile again re-queues the clips. It's the way out of a record that has grown large, since
the 5,000-card ceiling counts the queue and the done list together, and a list that only shrinks one
row at a time eventually refuses every new add. It's disabled while a batch is running, because a
save is still moving clips into the record at that moment.

### Failed clips

A clip that fails is reported and skipped, so one dead link no longer takes the whole batch down with
it — and it stays in the queue, marked **Failed**, with the server's reason on its row. The summary
line counts them (`40 clips · about 4.0 GB · 3 failed`) because the failed ones may be on
another page of the queue, and the **Failed** chip shows the same count and lists only them.

While that chip is active, a bar above the rows offers two bulk actions: **Retry N failed** starts a
save of just the failures, whatever else is ticked, and **Remove all failed** takes them off the queue
in one request.

**There's no per-clip retry button, because there's nothing separate to retry: pressing Download again
takes the failed clips with whatever else is waiting.** Untick everything else first if you only want those.

A cancelled batch is the one case where a clip in the queue was never tried at all — it stopped early,
so the clips at the back may not have been reached. They aren't marked, and pressing Download again
simply works through them.

---

## Status messages

The status line in the action bar is where everything the page wants to tell you appears. It's the
only live region outside the settings drawer, so a screen reader hears one sentence per change rather
than a chorus, and it stays with you while you scroll because the bar is stuck to the top.

Anything that has to outlive the next sentence doesn't go there at all — it goes in the red banner
under the header. A write that didn't land, or settings that had to be put back, is still true a
minute later, and shouldn't be erased because a size probe finished. The banner clears itself when the
problem goes away; its dismiss button is for when you've read it.

The phrases worth knowing:

| Message | Meaning |
| --- | --- |
| `Reading Medal links… 412 clips so far` | A profile is streaming in. The count climbs as pages land. |
| `Added 167 clips to your queue.` | The headline result of a Fetch. |
| `Nothing new to fetch.` | The box held nothing readable, though the queue already has clips in it. |
| `Nothing new to add — those clips are already in your queue.` | The links were fetched, but added nothing. |
| `Paste some Medal links first.` | The box held nothing readable and the queue is empty. |
| `3 links couldn't be read` | Medal wouldn't hand those pasted links over. |
| `Looking up clip links 412 of 932 · running on the server, safe to close this tab` | The server is still chasing video links. It's the bar's caption, not the status line, so a size probe can't overwrite it. |
| `Checking file sizes 30 of 118 · running on the server, safe to close this tab` | Same, for the sizes that ride along behind the links. |
| `Medal wouldn't give a link for 5 clips` | The fetch finished: 5 clips it paid a page for and still has no url for. |
| `the fetch stopped at its 2,000-link limit` | A fetch covers at most 2,000 links. Press **Fetch** again for the rest. |
| `the fetch stopped after its 30-minute limit` | Same, on time rather than count. |
| `Stopped following that fetch — it's still running on the server.` | The page gave up asking about a fetch it couldn't reach. The fetch itself is fine. |
| `Stopped after 118 clips.` | You pressed **Cancel fetch**; 118 clips had landed. |
| `@name has no public clips.` | A real answer, not a failure — the profile is empty. |
| `@name: Medal rate limited us, so some clips are missing` | The profile is bigger than what could be read. |
| `Couldn't read @name — Couldn't reach Medal — please try again.` | Worth retrying. |
| `Stopped — 12 saved, 1 failed before you cancelled.` | You cancelled a save; 12 files did land. |
| `Saved 23 clips to the downloads folder.` | The save finished. Every one of those clips is now under **Done this session**. |
| `Saved 23 clips to the downloads folder — 1 failed, and is still in the queue.` | Finished, but 1 clip couldn't be written. It's on the queue marked **Failed**, so pressing **Download** again takes it. |
| `Tick at least one clip to download.` | The queue has clips and none of them are ticked. |
| `Nothing is queued. Fetch a profile or paste some links first.` | There was nothing to download at all. |
| `A download is already running. Wait for it to finish, then save again.` | Another tab (or a batch this page lost) holds the one save slot, so your ticked clips were not fetched. |
| `That's too much text to remember (1,204,312 bytes, over a limit of 1,000,000). Fetch it in smaller batches.` | The links box holds more than the server will keep. The box still shows your text; it just won't come back after a reload. |
| `Can't reach the server — your links box won't come back after a reload.` | The text is still in the box, and the next write may still land it. |

The one message that doesn't vanish is the ceiling: `Your queue is over 5,000
clips — the newest 42 weren't saved. Remove some to make room.` It sits in the red banner under the
header rather than in the status line, because the status line is a running commentary and a
warning about lost clips shouldn't disappear because a size probe finished. It goes away on its own
once the queue and the done list together are back under 5,000.

When a save finishes with nothing left ticked, a card appears above the list saying what got saved
(`23 clips saved · 1 failed · 1.2 GB in total`) and where it went, with **Retry N failed** when the
queue still holds failures. It's a state rather than a celebration, so it
uses the same surface as every other panel; it disappears the moment there's something for a
**Download** press to act on, and the × at its right end stands it down when you just want it off the
screen — it comes back the next time there's nothing ticked and something saved.

A save that was already running when the page loaded is picked up again silently — the page asks the
server how it's going, the progress line resumes where it left off, and the queue comes back with it.
The same goes for a fetch — the profile read, the link lookups and the size probes are all one job now.
Reloading never stops any of them; they run on the server's clock, and leaving the page only stops
*asking* about them.

So **you can refresh at any time** — the browser won't ask, and the next load finds the same queue
waiting. The queue lives in the server's memory, so a reload keeps it, a second tab opens onto it, and
a tab you open an hour later still has it. A *server restart* does not — see [The session](#the-session).

Nothing the page does any more is worth a "are you sure?" prompt, which is why there isn't one. Every
slow thing — a fetch, a save — is a job on the server's clock that writes its results into the queue as
it goes, so closing the tab mid-way loses nothing: reopen and the clips are there, the links are filled in, the sizes are counted, and the
work that hadn't finished is still running. The page used to warn you about a metadata and link fetch
that ran inside the tab and really did have to be paid for twice; that fetch is a server job now, so
the prompt went with it.

A second tab opened mid-download shows the same thing: the batch runs on the server, so the tab
follows it and paints the clips it's saving rather than an empty page beside a moving progress bar.
That works however many tabs you have, and **whatever order you opened them in** — a tab that was
already sitting there when you pressed Download in another one is told by the server and joins in.
While a save is running, the queue every tab shows is the batch's own clips (the ones being saved, all
ticked); when it finishes, the queue you had before comes back, with the saved clips moved to the done
list.

Selection is part of the queue, so ticking a few clips and opening a new tab leaves them ticked, and
**Clear queue** empties it for every tab rather than for the one you pressed it in. It empties the
queue and leaves **Done this session** alone — that's what **Clear done list** is for — and stops a
fetch that's running: once the clips are gone there's nothing for them to be useful to, and every clip
page, Medal page and CDN probe it still makes would be spent on a card you've just deleted. The fetch is
cancelled and its half-read pages emptied, so a tab still watching one can't quietly put the cleared
clips back. The files stay on disk; this forgets the queue, not the downloads. The links box is left
alone — that's **Clear text**.

Only one save runs at a time, because every save shares one pool of connections to Medal's CDN —
two batches at once don't finish any sooner, they only make each other slower. (It isn't a folder
clash: each batch gets its own dated subfolder.) Pressing **Download** while one is running says so
rather than quietly following the other batch — the clips you just ticked were not fetched.

---

[← README](../README.md) · [How it works →](how-it-works.md)
