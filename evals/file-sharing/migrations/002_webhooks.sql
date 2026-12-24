ALTER TABLE shares ADD COLUMN notify_url TEXT;

CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    share_token TEXT NOT NULL,
    file_id INTEGER NOT NULL,
    url TEXT NOT NULL,
    delivered_at REAL
);

CREATE INDEX idx_files_owner ON files(owner_id);
