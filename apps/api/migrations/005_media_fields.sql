-- 005_media_fields.sql
-- Remember what kind of file a media message holds, so the dashboard can show it properly.
ALTER TABLE messages ADD COLUMN media_mime_type text;
ALTER TABLE messages ADD COLUMN media_filename  text;
