-- 006_template_setting.sql
-- Template messages (used to start or restart a chat) are charged by Meta, so they start switched OFF.
INSERT INTO app_settings (key, value) VALUES ('templates_enabled', 'false'::jsonb)
ON CONFLICT (key) DO NOTHING;
