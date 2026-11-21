// Retries D1 calls that Cloudflare rejected for load, with exponential
// back-off and jitter.
//
// D1 answers a spike with "Your account is generating too much load on D1
// DBs. Please back off and try again later." or "D1 DB is overloaded. ...".
// Both refuse the query before it runs, so retrying is safe for writes too.
// Every other error (SQL errors, constraint violations, a lost connection
// that may have committed) is thrown at once, and an overload that outlasts
// the retries is rethrown so Sentry still sees it.
//
// makeContext wraps env.DB with this, so worker.js and team.js keep calling
// the usual prepare/bind/first/all/run/raw/batch surface.

const OVERLOAD = /too much load on D1|D1 DB is overloaded/i;

export function isD1Overload(error) {
  for (let e = error, depth = 0; e && depth < 5; e = e.cause, depth += 1) {
    if (OVERLOAD.test(String(e.message ?? e))) {
      return true;
    }
  }
  return false;
}

const UNWRAP = Symbol("d1Statement");

export function withD1Retry(
  db,
  {
    attempts = 4,
    baseDelayMs = 250,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    random = Math.random,
    onRetry = () => {},
  } = {},
) {
  if (!db) {
    return db;
  }

  async function retry(operation) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await operation();
      } catch (error) {
        if (attempt >= attempts || !isD1Overload(error)) {
          throw error;
        }
        // Equal jitter: half the doubled delay is fixed, half is random, so
        // concurrent callers spread out but every retry still waits.
        const cap = baseDelayMs * 2 ** (attempt - 1);
        const delayMs = Math.round(cap / 2 + random() * (cap / 2));
        onRetry({ attempt, delayMs, error });
        await sleep(delayMs);
      }
    }
  }

  const wrapStatement = (statement) => ({
    [UNWRAP]: statement,
    bind: (...params) => wrapStatement(statement.bind(...params)),
    first: (...args) => retry(() => statement.first(...args)),
    all: (...args) => retry(() => statement.all(...args)),
    run: (...args) => retry(() => statement.run(...args)),
    raw: (...args) => retry(() => statement.raw(...args)),
  });

  return {
    prepare: (sql) => wrapStatement(db.prepare(sql)),
    batch: (statements) => retry(() => db.batch(statements.map((s) => s?.[UNWRAP] ?? s))),
    exec: (sql) => retry(() => db.exec(sql)),
  };
}
