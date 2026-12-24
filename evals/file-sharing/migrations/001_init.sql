CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE
);

CREATE TABLE files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id INTEGER NOT NULL REFERENCES users(id),
    name TEXT NOT NULL,
    path TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at REAL NOT NULL,
    deleted_at REAL
);

CREATE TABLE shares (
    token TEXT PRIMARY KEY,
    file_id INTEGER NOT NULL REFERENCES files(id),
    expires_at REAL NOT NULL,
    max_downloads INTEGER,
    downloads INTEGER NOT NULL DEFAULT 0
);
