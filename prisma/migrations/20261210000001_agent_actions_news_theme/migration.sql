-- Which News agent theme a new topic, Nook or post was written around (null when none).
ALTER TABLE agent_actions ADD COLUMN IF NOT EXISTS news_theme text;
CREATE INDEX IF NOT EXISTS agent_actions_news_theme_day ON agent_actions (created_at) WHERE news_theme IS NOT NULL;
