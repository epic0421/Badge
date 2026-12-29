import { test } from "node:test";
import assert from "node:assert/strict";

import { updateViewUrl } from "../../public/js/ui/view-url.js";

test("view URL updates preserve independent pages and unrelated parameters", () => {
  const location = { href: "https://example.test/?page=2&state=waiting&donePage=3&filter=Clip&foo=bar" };
  const history = {
    replaceState: (_state, _title, url) => {
      location.href = new URL(url, location.href).href;
    },
  };

  updateViewUrl({ page: 1 }, { location, history });
  let url = new URL(location.href);
  assert.equal(url.searchParams.get("page"), "2");
  assert.equal(url.searchParams.get("state"), "waiting");
  assert.equal(url.searchParams.get("donePage"), "3");
  assert.equal(url.searchParams.get("filter"), "Clip");
  assert.equal(url.searchParams.get("foo"), "bar");

  updateViewUrl({ donePage: 0 }, { location, history });
  url = new URL(location.href);
  assert.equal(url.searchParams.has("donePage"), false);
  assert.equal(url.searchParams.get("page"), "2");
  assert.equal(url.searchParams.get("state"), "waiting");
  assert.equal(url.searchParams.get("foo"), "bar");

  updateViewUrl({ stateFilter: "all", filter: "" }, { location, history });
  url = new URL(location.href);
  assert.equal(url.searchParams.has("state"), false);
  assert.equal(url.searchParams.has("filter"), false);
  assert.equal(url.searchParams.get("page"), "2");
  assert.equal(url.searchParams.get("foo"), "bar");
});
