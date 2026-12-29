# Using Badge

## Session state

The queue, done list, and links-box draft live in server memory:

| Event | Queue, done list, and draft |
| --- | --- |
| Reload the page | Preserved |
| Open another tab or browser on the same server | Preserved |
| Close every tab | Preserved |
| Restart the server | Cleared |

Files already written to the downloads folder are not deleted by a server restart or by clearing the
queue or done list.

## Add clips

Paste one Medal clip or profile link per line and press **Add to queue**. The server accepts profile
links, clip links, missing schemes, locale prefixes, and common tracking parameters. Run-together
links are split, and different spellings of one clip are deduplicated.

Fetching tidies the box without changing it while you type. New clips appear at the top of the queue;
profile blocks stay together and pasted clip links retain their order. Re-fetching skips clips already
queued, while a previously saved clip can be queued again beside its done-list row.

**Cancel fetch** stops the shared server job. Clips already written remain queued. Refreshing the page
does not restart an explicitly cancelled fetch, and a later automatic sweep will not resurrect it.

## Queue and selection

Tick clips to choose a download, or use **Select all**. The queue and done-list pages, the queue's
title filter, and its state filter are kept in the URL and restored when you refresh. They only change
what is visible; they do not change the selection. Both lists have independent pagination.

**Download** saves the selected clips. If a pending queue write cannot be saved, Download stops and
asks you to retry rather than starting over a stale queue. Failed clips remain in the queue and can be
retried individually or as a group. **Remove all failed** removes those queue rows in one operation.

## Downloads and the done list

The server writes each clip into a dated batch folder using the server's configured timezone and the
stored filename template. A clip moves from the queue to **Done this session** when its file lands.

**Download again** copies a saved clip back onto the queue without deleting its done-list row.
**Clear queue** empties only the queue. **Clear done list** empties the record but leaves files on disk.

## Draft and filename settings

The links box is saved on the server as you type, with a debounce and a final keepalive write when the
page leaves. **Clear text** empties it immediately. The draft limit is 1,000,000 UTF-8 bytes.

The Settings drawer stores filename parts, their order, and the date format on the server. Settings
are written atomically; a failed write restores the previous settings and shows an error. The preview
uses the same filename rules as the server.

## Status and errors

The status line reports job progress and one-off results. Persistent problems, such as failed queue
writes or a full queue, appear in the error banner. A failed clip stays queued so it can be retried.
When a profile crawl stops partway through, clips already discovered stay queued and the result names
the reason the remaining pages could not be read.
