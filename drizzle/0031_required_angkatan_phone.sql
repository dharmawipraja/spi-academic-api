-- Angkatan and No HP are required (the owner, 2026-11-15), here as in the form and the API. Fails on a row that breaks
-- them, before the new API starts; deploy/README.md (The required Angkatan and No HP release) has the check to run first.
ALTER TABLE "student_profiles" ALTER COLUMN "angkatan" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_phone_format" CHECK ("users"."phone" ~ '^([+]62|0)[0-9]{8,13}$');--> statement-breakpoint
-- A student's account has a No HP; a staff account may not. The rule spans users and students, so a check can't hold it.
CREATE FUNCTION students_phone_required() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM students s JOIN users u ON u.id = s.user_id
    WHERE u.phone IS NULL AND (CASE WHEN TG_TABLE_NAME = 'students' THEN s.id = NEW.id ELSE u.id = NEW.id END)
  ) THEN
    RAISE EXCEPTION 'No HP mahasiswa wajib diisi' USING ERRCODE = 'check_violation', CONSTRAINT = 'students_phone_required';
  END IF;
  RETURN NULL;
END $$;--> statement-breakpoint
CREATE TRIGGER students_phone_required AFTER INSERT OR UPDATE OF user_id ON students FOR EACH ROW EXECUTE FUNCTION students_phone_required();--> statement-breakpoint
CREATE TRIGGER users_phone_required AFTER UPDATE OF phone ON users FOR EACH ROW EXECUTE FUNCTION students_phone_required();
