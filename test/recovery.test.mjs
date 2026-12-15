import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import { waitForDatabase, failureCode, scheduleJob } from "../dist/recovery.js";

// No Discord login, Roblox HTTP request or real database is used by these tests.
for (const name of [
  "DISCORD_TOKEN", "DISCORD_CLIENT_ID", "GUILD_ID", "VERIFIED_ROLE_ID",
  "ADMIN_ROLE_ID", "PURCHASE_LOG_CHANNEL_ID", "TICKET_CATEGORY_ID", "API_SECRET"
]) process.env[name] = "fixture";
process.env.DATABASE_URL = "postgresql://fixture:fixture@db.invalid/fixture";
process.env.MEMBERSHIP_CHECK_MINUTES = "60";
process.env.PURCHASE_CARD_RETRY_SECONDS = "30";
const { pool } = await import("../dist/db.js");
const { startMembershipScheduler } = await import("../dist/membership.js");
const { startPurchaseCardRetryScheduler } = await import("../dist/purchases.js");

const offline = () => Object.assign(new Error("getaddrinfo EAI_AGAIN db.invalid"), {
  code: "EAI_AGAIN"
});
function clock(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  return async ms => {
    t.mock.timers.tick(ms);
    await nextTurn();
  };
}

test("startup retries transient failures with a 60s ceiling", async t => {
  const advance = clock(t);
  const delays = [2, 4, 8, 16, 32, 60, 60];
  let calls = 0;
  const ctrl = new AbortController();
  t.after(() => ctrl.abort());
  const ready = waitForDatabase(async () => {
    if (++calls <= delays.length) throw offline();
  }, ctrl.signal);
  await nextTurn();
  for (const [i, seconds] of delays.entries()) {
    await advance(seconds * 1000 - 1);
    assert.equal(calls, i + 1);
    await advance(1);
  }
  assert.equal(await ready, true);
  assert.equal(calls, 8);
});

test("auth or permission errors do not enter an endless retry loop", async () => {
  for (const code of ["28P01", "42501"]) {
    let calls = 0;
    await assert.rejects(waitForDatabase(async () => {
      calls++;
      throw Object.assign(new Error("access denied"), { code });
    }, new AbortController().signal), { code });
    assert.equal(calls, 1);
  }
});

test("shutdown cancels pending startup retries", async () => {
  const ctrl = new AbortController();
  const pending = waitForDatabase(async () => { throw offline(); }, ctrl.signal);
  await nextTurn();
  ctrl.abort();
  assert.equal(await pending, false);
});

test("membership handles failures in listLinks and the claim callback, then recovers", async t => {
  const advance = clock(t);
  let reads = 0, claims = 0;
  t.mock.method(pool, "query", async text => {
    assert.match(text, /SELECT \* FROM roblox_links/);
    if (++reads === 1) throw offline();
    return { rows: [] };
  });
  const stop = startMembershipScheduler(async () => {
    if (++claims === 1) throw offline();
  });
  t.after(stop);
  await nextTurn();
  assert.deepEqual([reads,claims],[1,0]);
  await advance(30000);
  assert.deepEqual([reads,claims],[2,1]);
  await advance(60000);
  assert.deepEqual([reads,claims],[3,2]);
  await advance(3600000);
  assert.deepEqual([reads,claims],[4,3]);
  stop();
  await advance(3600000);
  assert.equal(reads,4);
});

test("the card scheduler resumes polling without re-inserting purchases", async t => {
  const advance = clock(t);
  let calls = 0;
  t.mock.method(pool, "query", async text => {
    assert.match(text, /FOR UPDATE SKIP LOCKED/);
    if (++calls < 3) throw offline();
    return { rows: [] };
  });
  const stop = startPurchaseCardRetryScheduler({});
  t.after(stop);
  await nextTurn();
  await advance(30000);
  assert.equal(calls,2);
  await advance(59000);
  assert.equal(calls,2);
  await advance(1000);
  assert.equal(calls,3);
  await advance(30000);
  assert.equal(calls,4);
});

test("stopping an active task cannot schedule a second run", async t => {
  const advance = clock(t);
  let calls = 0, finish;
  const stop = scheduleJob("fixture", async () => {
    calls++;
    await new Promise(resolve => { finish = resolve; });
  }, 5000);
  await advance(60000);
  assert.equal(calls,1);
  stop();
  finish();
  await nextTurn();
  await advance(60000);
  assert.equal(calls,1);
});

test("a lost idle connection is handled and error logs contain a code", () => {
  assert.equal(pool.emit("error", offline()), true);
  assert.equal(failureCode(new AggregateError([offline()])), "EAI_AGAIN");
  assert.equal(failureCode(new Error("Connection terminated due to connection timeout")), "ETIMEDOUT");
  assert.equal(failureCode(new Error("postgresql://fixture:fixture@db.invalid")), "UNKNOWN");
});
