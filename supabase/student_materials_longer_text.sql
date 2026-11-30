-- Lets a saved student material keep far more of a long PDF (40,000 characters instead of 12,000).
-- Apply once in the FoldBook Supabase project (SQL Editor). It is safe to apply before or after
-- deploying: until it is applied, api/student/materials.js falls back to the old 12,000-character
-- limit instead of failing the upload.
alter table public.student_materials
  drop constraint if exists student_materials_extracted_text_check;

alter table public.student_materials
  add constraint student_materials_extracted_text_check
  check (char_length(extracted_text) <= 40000);
