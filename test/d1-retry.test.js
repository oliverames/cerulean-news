// Tests for mail/d1-retry.js: D1 overload errors are retried with back-off,
// everything else is thrown at once, and a lasting overload is rethrown.
import assert from "node:assert/strict";
import test from "node:test";
import { isD1Overload, withD1Retry } from "../mail/d1-retry.js";

// The error D1 threw in CERULEAN-NEWS-3, with its chained cause.
const accountOverload = () =>
  new Error("D1_ERROR: Your account is generating too much load on D1 DBs. Please back off and try again later.", {
    cause: new Error("Your account is generating too much load on D1 DBs. Please back off and try again later."),
  });

// A fake D1 whose calls fail with the queued errors before succeeding.
function fakeD1(failures = []) {
  const calls = [];
  const next = (result) => {
    const failure = failures.shift();
    if (failure) {
      throw failure;
    }
    return result;
  };
  const statement = (sql, params = []) => ({
    sql,
    params,
    bind: (...bound) => statement(sql, bound),
    first: async () => (calls.push(["first", sql, params]), next({ ok: 1 })),
    all: async () => (calls.push(["all", sql, params]), next({ results: [{ ok: 1 }] })),
    run: async () => (calls.push(["run", sql, params]), next({ success: true })),
    raw: async () => (calls.push(["raw", sql, params]), next([[1]])),
  });
  return {
    calls,
    prepare: (sql) => statement(sql),
    batch: async (statements) => (calls.push(["batch", statements]), next(statements.map(() => ({ success: true })))),
  };
}

function wrap(db, options = {}) {
  const sleeps = [];
  const retries = [];
  const wrapped = withD1Retry(db, {
    sleep: async (ms) => sleeps.push(ms),
    random: () => 0.5,
    onRetry: (info) => retries.push(info),
    ...options,
  });
  return { wrapped, sleeps, retries };
}

test("isD1Overload matches D1's load errors and nothing else", () => {
  assert.equal(isD1Overload(accountOverload()), true);
  assert.equal(isD1Overload(new Error("D1_ERROR: D1 DB is overloaded. Too many requests queued.")), true);
  assert.equal(isD1Overload(new Error("wrapper", { cause: new Error("D1 DB is overloaded. Requests queued for too long.") })), true);
  assert.equal(isD1Overload(new Error("D1_ERROR: UNIQUE constraint failed: subscribers.email")), false);
  assert.equal(isD1Overload(new Error("D1_ERROR: Network connection lost.")), false);
  assert.equal(isD1Overload(undefined), false);
});

test("an overloaded query is retried with growing back-off and then succeeds", async () => {
  const db = fakeD1([accountOverload(), accountOverload()]);
  const { wrapped, sleeps, retries } = wrap(db);
  const row = await wrapped.prepare("SELECT 1 AS ok WHERE ? = ?").bind(1, 1).first();
  assert.deepEqual(row, { ok: 1 });
  assert.equal(db.calls.length, 3);
  assert.deepEqual(db.calls[2], ["first", "SELECT 1 AS ok WHERE ? = ?", [1, 1]]);
  assert.deepEqual(sleeps, [188, 375]);
  assert.deepEqual(retries.map((r) => r.attempt), [1, 2]);
});

test("an overload that outlasts the attempts is rethrown", async () => {
  const db = fakeD1([accountOverload(), accountOverload(), accountOverload(), accountOverload(), accountOverload()]);
  const { wrapped, sleeps } = wrap(db);
  await assert.rejects(wrapped.prepare("UPDATE sends SET status = ?").bind("sent").run(), /too much load on D1/);
  assert.equal(db.calls.length, 4);
  assert.equal(sleeps.length, 3);
});

test("other errors are thrown at once, without a retry", async () => {
  const db = fakeD1([new Error("D1_ERROR: UNIQUE constraint failed: subscribers.email")]);
  const { wrapped, sleeps } = wrap(db);
  await assert.rejects(wrapped.prepare("INSERT INTO subscribers (email) VALUES (?)").bind("a@b.co").run(), /UNIQUE/);
  assert.equal(db.calls.length, 1);
  assert.deepEqual(sleeps, []);
});

test("batch retries and hands D1 its own statements", async () => {
  const db = fakeD1([accountOverload()]);
  const { wrapped } = wrap(db);
  const results = await wrapped.batch([
    wrapped.prepare("DELETE FROM jobs WHERE updated_at < ?").bind(1),
    wrapped.prepare("DELETE FROM sends WHERE created_at < ?").bind(2),
  ]);
  assert.equal(results.length, 2);
  const [, statements] = db.calls.at(-1);
  assert.deepEqual(
    statements.map((s) => [s.sql, s.params]),
    [
      ["DELETE FROM jobs WHERE updated_at < ?", [1]],
      ["DELETE FROM sends WHERE created_at < ?", [2]],
    ],
  );
  assert.equal(typeof statements[0].first, "function");
});

test("a missing binding stays missing", () => {
  assert.equal(withD1Retry(undefined), undefined);
});
