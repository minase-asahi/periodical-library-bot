-- The private reply route is never used as an analytics identifier.
CREATE TABLE IF NOT EXISTS feedback (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    route TEXT NOT NULL,
    category TEXT NOT NULL CHECK (category IN ('access','missing','bug','idea','other')),
    issue_id TEXT,
    body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 2000),
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','replied','resolved')),
    created_at INTEGER NOT NULL,
    replied_at INTEGER
);
CREATE INDEX IF NOT EXISTS feedback_age ON feedback(created_at);
CREATE INDEX IF NOT EXISTS feedback_queue ON feedback((status='resolved'), id DESC);

-- No draft text is stored. A new selection replaces the previous selection.
CREATE TABLE IF NOT EXISTS feedback_drafts (
    route TEXT PRIMARY KEY,
    prompt TEXT NOT NULL,
    generation INTEGER NOT NULL,
    message_id INTEGER CHECK (message_id > 0),
    category TEXT,
    issue_id TEXT,
    reply_to INTEGER,
    expires_at INTEGER NOT NULL,
    CHECK ((category IS NULL) <> (reply_to IS NULL))
);
CREATE INDEX IF NOT EXISTS drafts_age ON feedback_drafts(expires_at);

CREATE TABLE IF NOT EXISTS admin_limits (
    action TEXT PRIMARY KEY,
    next_at INTEGER NOT NULL
);
