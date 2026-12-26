-- The API no longer sends lulus_via. The release before still reads it, and after a rollback would show no wisuda for a
-- student whose value is empty, so every new row keeps getting the only value there is
ALTER TABLE "wisuda_records" ALTER COLUMN "lulus_via" SET DEFAULT 'luluskan';