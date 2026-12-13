CREATE TABLE IF NOT EXISTS test_channel (
  id INTEGER PRIMARY KEY CHECK(id=1),
  chat_id INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('bound','sending','sent','pinned')),
  message_id INTEGER,
  created INTEGER NOT NULL DEFAULT (unixepoch())
);
