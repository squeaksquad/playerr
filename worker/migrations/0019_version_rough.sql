-- A rough: shown as "Rough" instead of a number; numbered versions after it count from v1.
ALTER TABLE versions ADD COLUMN rough INTEGER NOT NULL DEFAULT 0;
