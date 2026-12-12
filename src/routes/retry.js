// GET /retry -> the clips the last finished batch failed to write, which the "Retry N failed" button offers back.
//
//   {"clips":[…],"permanent":0,"job":"…"}   there is an offer
//   {"clips":[],"permanent":0,"job":""}     there isn't (no batch has finished, or it saved everything)
//
// The list lives here rather than on the page because it's a fact about the *batch*, and a batch runs
// on the server's clock: it can finish with every tab closed, and a page that reloaded an hour later
// still wants to be told which clips it owes another go for. A page-side list died with the tab, so
// the button — and the only record of what failed — vanished on a reload.
//
// It's derived from the grid on every call, not stored, because "worth retrying" changes underneath
// it: a clip Medal refused during the batch is a guaranteed second failure, but if the link walk has
// since won a url for it, it's worth asking again. `permanent` is how many are left out for that
// reason, so the page can name them in its status line instead of offering a retry that can't work.
//
// The offer is in memory, like the job registry it comes from. A restarted server has no last batch to
// speak of, and answering "nothing to retry" is honest rather than a lie about a batch it never saw.
//
// There is no way to drop the offer from here, and that's deliberate: a new batch supersedes it, and
// clearing the collection clears it (see the DELETE branch in ./collection.js). Both are things the
// server is already told about, so a third way to say the same thing would only be a way to get them
// out of step.

import { sendJson } from "../http/helpers.js";
import { retryOffer } from "../jobs/download-jobs.js";

/**
 * Handles `GET /retry`.
 *
 * `job` names the batch the offer came from, so a page (or a person reading a network log) can tell
 * whose failures these are rather than being handed a list with no provenance.
 */
export async function handleRetryStatus(request, response) {
  const { clips, permanent, job } = retryOffer();
  sendJson(response, { clips, permanent, job });
}
