-- One latest /start response status, without identity or message content.
CREATE TABLE IF NOT EXISTS greeting_status(
  id INTEGER PRIMARY KEY CHECK (id=1),
  outcome TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
