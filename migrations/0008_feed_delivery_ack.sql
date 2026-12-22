-- phase: expand
-- Pending feed publications carried by one GET /api/v1/feed/public body when the consumer acknowledges
-- deliveries (X-Feed-Ack: 1). They become rows of fun_feed_publications only after the consumer confirms it
-- received and applied that response at POST /api/v1/feed/public/ack, so an ambiguous disconnect after the
-- producer writes its body can neither record a publication the consumer never saw nor later withdraw it.
-- Only the delivery token, kind and row id are stored (never public text or personal data).
CREATE TABLE IF NOT EXISTS fun_feed_pending_publications (
    token      text NOT NULL,
    kind       text NOT NULL CHECK (kind IN ('quest', 'plan')),
    source_id  text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (token, kind, source_id)
);
CREATE INDEX IF NOT EXISTS fun_feed_pending_publications_created_at
    ON fun_feed_pending_publications (created_at);
