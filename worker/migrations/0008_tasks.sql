CREATE TABLE IF NOT EXISTS task_status (
  task TEXT PRIMARY KEY CHECK(task IN ('scan','weekly')),
  checked INTEGER NOT NULL,
  result TEXT NOT NULL
);
