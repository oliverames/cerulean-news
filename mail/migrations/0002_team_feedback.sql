CREATE TABLE team_members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  blocked INTEGER NOT NULL DEFAULT 0 CHECK (blocked IN (0, 1)),
  session_epoch INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_signin_at INTEGER
);

CREATE TABLE signin_links (
  nonce TEXT PRIMARY KEY,
  used_at INTEGER NOT NULL
);

CREATE TABLE feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id INTEGER NOT NULL REFERENCES team_members (id) ON DELETE CASCADE,
  item_id TEXT NOT NULL CHECK (length(item_id) = 64),
  vote TEXT NOT NULL CHECK (vote IN ('keep', 'drop', 'sentiment')),
  label TEXT CHECK (label IS NULL OR label IN (
    'positive', 'neutral to positive', 'neutral', 'neutral to negative', 'negative'
  )),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (member_id, item_id),
  CHECK ((vote = 'sentiment') = (label IS NOT NULL))
);

CREATE INDEX idx_feedback_updated_at ON feedback (updated_at);
