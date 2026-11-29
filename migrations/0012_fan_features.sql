CREATE TABLE IF NOT EXISTS fan_visits (campaign_id TEXT NOT NULL, visitor TEXT NOT NULL, source TEXT NOT NULL, medium TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(campaign_id,visitor));

CREATE TABLE IF NOT EXISTS fan_attribution (reservation_id TEXT PRIMARY KEY REFERENCES reservations(id) ON DELETE CASCADE, source TEXT NOT NULL, medium TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS fan_messages (reservation_id TEXT PRIMARY KEY REFERENCES reservations(id) ON DELETE CASCADE, campaign_id TEXT NOT NULL, nickname TEXT NOT NULL, message TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')), created_at INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS fan_posts (id TEXT PRIMARY KEY, campaign_id TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, published INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS fan_content (campaign_id TEXT PRIMARY KEY, audio_title TEXT NOT NULL DEFAULT '', audio_url TEXT NOT NULL DEFAULT '', audio_approved INTEGER NOT NULL DEFAULT 0, poll_id TEXT NOT NULL DEFAULT '', question TEXT NOT NULL DEFAULT '', options TEXT NOT NULL DEFAULT '[]', poll_open INTEGER NOT NULL DEFAULT 0);

CREATE TABLE IF NOT EXISTS fan_votes (poll_id TEXT NOT NULL, voter TEXT NOT NULL, choice INTEGER NOT NULL, PRIMARY KEY(poll_id,voter));

CREATE TABLE IF NOT EXISTS fan_challenges (id TEXT PRIMARY KEY, campaign_id TEXT NOT NULL, email TEXT NOT NULL, purpose TEXT NOT NULL, digest TEXT NOT NULL, expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, UNIQUE(campaign_id,email,purpose));

CREATE TABLE IF NOT EXISTS fan_subscriptions (id TEXT PRIMARY KEY, scope TEXT NOT NULL, target TEXT NOT NULL, email TEXT NOT NULL, created_at INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1, UNIQUE(scope,target,email));

CREATE TABLE IF NOT EXISTS fan_notices (subscription_id TEXT NOT NULL, event TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(subscription_id,event));

CREATE INDEX IF NOT EXISTS fan_subscriptions_target ON fan_subscriptions(scope,target,active);

CREATE INDEX IF NOT EXISTS fan_posts_campaign ON fan_posts(campaign_id,published,created_at);

CREATE INDEX IF NOT EXISTS fan_visits_campaign ON fan_visits(campaign_id,source,medium);
