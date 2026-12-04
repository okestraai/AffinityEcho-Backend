-- How a themed creation connected to its news story (ripple, mixed, question, overheard, passing),
-- so later takes on the same story use a different way in.
ALTER TABLE agent_actions ADD COLUMN IF NOT EXISTS news_mode text;
