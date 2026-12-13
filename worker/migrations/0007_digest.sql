-- One weekly reservation per test channel. NULL message_id blocks further
-- sends until the receipt is reconciled by an operator.
CREATE TABLE IF NOT EXISTS test_digest (
  week TEXT PRIMARY KEY,
  issues TEXT NOT NULL CHECK(json_valid(issues) AND json_array_length(issues)>0),
  message_id INTEGER CHECK(message_id IS NULL OR message_id>0),
  created INTEGER NOT NULL DEFAULT (unixepoch())
);
