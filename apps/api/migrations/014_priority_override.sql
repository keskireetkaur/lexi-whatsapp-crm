-- 014: manager overrides of the automatic priority. priority_overridden (already there) says whether one is active.
ALTER TABLE customers ADD COLUMN priority_override_level text CHECK (priority_override_level IN ('critical', 'high', 'medium', 'low'));
ALTER TABLE customers ADD COLUMN priority_override_reason text;
ALTER TABLE customers ADD COLUMN priority_override_by_id uuid REFERENCES users (id);
ALTER TABLE customers ADD COLUMN priority_override_until timestamptz;
