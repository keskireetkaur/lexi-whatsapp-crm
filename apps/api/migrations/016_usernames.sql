-- 016: a short @username per employee, used to tag colleagues in internal notes. Nullable: nobody is forced to have one.
ALTER TABLE users ADD COLUMN IF NOT EXISTS username text;
CREATE UNIQUE INDEX IF NOT EXISTS users_username_unique ON users (lower(username)) WHERE username IS NOT NULL;
-- Give existing employees a starting username from their email ("asha@x.com" -> "asha"), only when it is valid and not shared by two people.
UPDATE users u SET username = c.cand
FROM (
  SELECT id, cand, count(*) OVER (PARTITION BY cand) AS n
  FROM (SELECT id, lower(regexp_replace(split_part(email, '@', 1), '[^a-zA-Z0-9._-]', '', 'g')) AS cand FROM users WHERE username IS NULL) s
  WHERE cand ~ '^[a-z0-9][a-z0-9._-]{2,29}$'
) c
WHERE u.id = c.id AND c.n = 1 AND u.username IS NULL
  AND NOT EXISTS (SELECT 1 FROM users o WHERE lower(o.username) = c.cand);
