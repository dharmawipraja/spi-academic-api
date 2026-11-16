-- The previous release never writes a negative total (its checks kept paid between 0 and the total), so it keeps working.
ALTER TABLE "students" ADD CONSTRAINT "students_total_min" CHECK ("students"."total_fee" >= 0);
