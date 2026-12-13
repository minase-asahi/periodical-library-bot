CREATE TABLE IF NOT EXISTS week_plan (
  week TEXT PRIMARY KEY,
  ids TEXT NOT NULL CHECK(json_valid(ids) AND json_array_length(ids) BETWEEN 1 AND 20)
);
