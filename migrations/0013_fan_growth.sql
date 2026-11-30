CREATE TABLE IF NOT EXISTS growth_members (id TEXT PRIMARY KEY, artist_slug TEXT NOT NULL, email TEXT NOT NULL, created_at INTEGER NOT NULL, referred_by TEXT, public_stats INTEGER NOT NULL DEFAULT 0, UNIQUE(artist_slug,email));
CREATE INDEX IF NOT EXISTS growth_members_ref ON growth_members(artist_slug,referred_by);
CREATE TABLE IF NOT EXISTS growth_sessions (digest TEXT PRIMARY KEY, member_id TEXT NOT NULL REFERENCES growth_members(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS growth_sessions_exp ON growth_sessions(expires_at);
