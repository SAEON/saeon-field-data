ALTER TABLE users ADD COLUMN IF NOT EXISTS is_admin BOOLEAN NOT NULL DEFAULT false;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_admin_role_check') THEN
    ALTER TABLE users ADD CONSTRAINT users_admin_role_check CHECK (NOT is_admin OR role = 'data_manager');
  END IF;
END $$;
