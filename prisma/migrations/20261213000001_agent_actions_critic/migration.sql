-- The quality critic's read of each agent draft: passed, revised, rejected or unavailable.
ALTER TABLE agent_actions ADD COLUMN IF NOT EXISTS critic_verdict text;
ALTER TABLE agent_actions ADD COLUMN IF NOT EXISTS critic_scores jsonb;
ALTER TABLE agent_actions ADD COLUMN IF NOT EXISTS critic_notes text;
