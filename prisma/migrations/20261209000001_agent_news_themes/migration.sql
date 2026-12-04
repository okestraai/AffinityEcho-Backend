-- The News agent's daily themes, offered to the forum, Nook and feed agents.
CREATE TABLE IF NOT EXISTS agent_news_themes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  theme_date date NOT NULL,
  rank integer NOT NULL,
  title text NOT NULL,
  category text NOT NULL,
  summary text,
  angle text NOT NULL,
  source_count integer NOT NULL DEFAULT 0,
  sources jsonb NOT NULL DEFAULT '[]'::jsonb,
  headlines jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (theme_date, rank)
);
