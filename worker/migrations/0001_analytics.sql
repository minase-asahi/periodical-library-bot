CREATE TABLE IF NOT EXISTS events (
  event_id TEXT PRIMARY KEY NOT NULL,
  event_name TEXT NOT NULL,
  anonymous_user_id TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  magazine_id TEXT,
  issue_id TEXT,
  file_format TEXT,
  referral_source TEXT,
  update_id INTEGER NOT NULL,
  event_version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS events_time ON events(timestamp);
CREATE INDEX IF NOT EXISTS events_users ON events(anonymous_user_id,timestamp);

CREATE TABLE IF NOT EXISTS daily_totals (
  day TEXT NOT NULL,
  event_name TEXT NOT NULL,
  total INTEGER NOT NULL,
  PRIMARY KEY(day,event_name)
);
CREATE TABLE IF NOT EXISTS analytics_gaps (day INTEGER PRIMARY KEY);
