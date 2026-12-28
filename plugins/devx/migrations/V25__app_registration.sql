-- The app path an administrator registered with trex. Only apps whose current
-- path matches are registered again at boot.
ALTER TABLE devx.apps ADD COLUMN IF NOT EXISTS registered_path VARCHAR(1000);

-- Apps owned by administrators stay registered across the upgrade.
DO $$
BEGIN
  IF to_regclass('trexdb."user"') IS NOT NULL THEN
    UPDATE devx.apps a SET registered_path = a.path
      FROM trexdb."user" u
     WHERE u.id = a.user_id::text AND u.role = 'admin'
       AND a.path != '' AND a.registered_path IS NULL;
  END IF;
END $$;
