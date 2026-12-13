-- A link's own title for its preview card (Messages, Slack, email). NULL: the default wording.
ALTER TABLE shares ADD COLUMN preview_title TEXT;
