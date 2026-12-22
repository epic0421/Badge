// A preload (`node --import`) that replaces `fetch` with a fake Medal, so the real server can be
// driven end to end by a browser test without touching medal.tv.
//
//   node --import test/helpers/fake-medal.mjs server.js
//
// It answers the things Badge asks Medal for: guest sign-up, the profile page (whose payload carries
// the numeric profileId), the paginated content feed, one clip's record, the redirect that unlocks a
// disguised clip, and the CDN bytes. The clip ids, user id and profile name are made up.

const PAGE_SIZE = 60;
const TOTAL_CLIPS = Number(process.env.FAKE_MEDAL_CLIPS || 140);

const clipRecord = (i) => ({
  contentId: `1aaaaaaaaaaaaa${i}`,
  contentTitle: `Fake clip ${i}`,
  contentUrl: `https://cdn.medal.tv/mediac/fake${i}.mp4?auth=exp=1~hmac=abc`,
  thumbnailUrl: `https://cdn.medal.tv/thumb/fake${i}.png`,
  contentShareUrl: `https://medal.tv/games/fakegame/clips/1aaaaaaaaaaaaa${i}`,
  // Milliseconds, not seconds: `created` arrives as a JS timestamp (or an ISO string), and a
  // seconds-scale value here parses as January 1970 — which every date in the page and every saved
  // filename would then carry, so a real regression in the date handling would look like this fixture.
  created: (1700000000 + i * 60) * 1000,
  requireLogin: false,
  poster: { displayName: "exampleuser", profileId: "100000" },
  category: { categoryId: 1, categoryName: "FakeGame" },
});

const allClips = Array.from({ length: TOTAL_CLIPS }, (_, i) => clipRecord(i));

const json = (value, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let guestCounter = 0;

async function handle(url, options) {
  const href = String(url);
  const path = new URL(href).pathname;

  if (path === "/api/users") return json({ auth: { userId: `guest${(guestCounter += 1)}`, key: `key${guestCounter}` } });

  if (path.startsWith("/u/")) {
    return new Response('<html><body>profileId\\":\\"100000\\"</body></html>', { status: 200, headers: { "content-type": "text/html" } });
  }

  if (path === "/api/content") {
    const offset = Number(new URL(href).searchParams.get("offset") || 0);
    if (offset >= TOTAL_CLIPS) return json([]);
    await sleep(Number(process.env.FAKE_MEDAL_PAGE_DELAY_MS || 0));
    return json(allClips.slice(offset, offset + PAGE_SIZE));
  }

  const single = /^\/api\/content\/([^/]+?)(\/socialVideoUrl)?$/.exec(path);
  if (single) {
    const id = decodeURIComponent(single[1]);
    if (single[2]) return new Response(null, { status: 307, headers: { location: `https://cdn.medal.tv/mediac/${id}.mp4?auth=fresh` } });
    const found = allClips.find((c) => c.contentId === id);
    return found ? json(found) : json({});
  }

  if (new URL(href).hostname === "cdn.medal.tv") {
    return new Response(new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 109, 112, 52, 50, 1, 2, 3, 4]), {
      status: 200,
      headers: { "content-type": "video/mp4", "content-length": "16" },
    });
  }

  return new Response("not stubbed", { status: 404 });
}

const realFetch = globalThis.fetch;
globalThis.fetch = (url, options) => {
  const href = String(url);
  if (href.startsWith("https://medal.tv/") || href.startsWith("https://cdn.medal.tv/")) return handle(url, options);
  return realFetch(url, options);
};
