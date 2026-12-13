CREATE TABLE IF NOT EXISTS document_cache (
  ref TEXT PRIMARY KEY,
  file_id TEXT NOT NULL,
  saved_at INTEGER NOT NULL DEFAULT (unixepoch())
);
