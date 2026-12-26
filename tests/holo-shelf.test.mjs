import test from "node:test";
import assert from "node:assert/strict";

import { ShelfState, SHELF_BAYS, shelfBayAtY } from "../static/scene/holo-shelf.js";

test("shelf starts dormant with six open bays", () => {
  const shelf = new ShelfState();
  assert.equal(shelf.revealed, false);
  assert.equal(shelf.capacity, SHELF_BAYS);
  assert.equal(shelf.openCount, SHELF_BAYS);
  assert.equal(shelf.full, false);
  assert.equal(shelf.firstOpen(), 0);
});

test("parking a part fills a bay and retrieval empties it", () => {
  const shelf = new ShelfState();
  const parked = shelf.park({ partId: "core", name: "Arc Core" }, 2);
  assert.equal(parked.bay, 2);
  assert.equal(shelf.has(2), true);
  assert.equal(shelf.openCount, 5);
  assert.equal(shelf.retrieve(2).partId, "core");
  assert.equal(shelf.has(2), false);
});

test("park uses the first free bay and refuses an occupied bay", () => {
  const shelf = new ShelfState();
  shelf.park({ partId: "a" });
  shelf.park({ partId: "b" });
  assert.equal(shelf.has(0), true);
  assert.equal(shelf.has(1), true);
  assert.equal(shelf.park({ partId: "c" }, 0), null);
  assert.equal(shelf.retrieve(0).partId, "a");
  assert.equal(shelf.retrieve(0), null);
});

test("a full shelf rejects further parking", () => {
  const shelf = new ShelfState(2);
  shelf.park({ partId: "a" }, 0);
  shelf.park({ partId: "b" }, 1);
  assert.equal(shelf.full, true);
  assert.equal(shelf.firstOpen(), -1);
  assert.equal(shelf.park({ partId: "c" }), null);
});

test("swap and clear preserve expected bay metadata", () => {
  const shelf = new ShelfState();
  shelf.park({ partId: "a" }, 1);
  const old = shelf.swap(1, { partId: "b" });
  assert.equal(old.partId, "a");
  assert.equal(shelf.bayAt(1).partId, "b");
  assert.equal(shelf.bayAt(1).bay, 1);
  shelf.clear();
  assert.equal(shelf.openCount, 6);
});

test("screen y maps into the six bay rows", () => {
  assert.equal(shelfBayAtY(0, 1000), -1);
  assert.equal(shelfBayAtY(120, 1000), 0);
  assert.equal(shelfBayAtY(500, 1000), 3);
  assert.equal(shelfBayAtY(875, 1000), 5);
  assert.equal(shelfBayAtY(900, 1000), -1);
});
