ALTER TABLE test_digest ADD COLUMN link_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS digest_link_key ON test_digest(link_key);
