-- Target PostgreSQL schema for when you outgrow the JSON file store (src/store.js).
-- Mirrors the store's data model: privacy-preserving, aggregate counters only.
CREATE TABLE links (
    code        VARCHAR(32) PRIMARY KEY,
    url         TEXT        NOT NULL CHECK (char_length(url) <= 2048),
    key_hash    CHAR(64)    NOT NULL,
    max_clicks  INTEGER     CHECK (max_clicks BETWEEN 1 AND 1000000),
    clicks      INTEGER     NOT NULL DEFAULT 0,
    expires_at  TIMESTAMPTZ,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_links_expires ON links (expires_at) WHERE expires_at IS NOT NULL;

-- One row per link/day/dimension/value: no IPs, no user agents, no per-visitor rows.
CREATE TABLE click_stats (
    code      VARCHAR(32) NOT NULL REFERENCES links(code) ON DELETE CASCADE,
    day       DATE        NOT NULL,
    dimension TEXT        NOT NULL CHECK (dimension IN ('browser','device','referrer')),
    value     TEXT        NOT NULL,
    clicks    INTEGER     NOT NULL DEFAULT 0,
    PRIMARY KEY (code, day, dimension, value)
);

