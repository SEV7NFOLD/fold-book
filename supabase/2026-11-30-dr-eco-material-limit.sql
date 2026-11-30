-- This migration raises private uploaded-material text beyond the old 12,000-character limit.
-- Run once in Supabase, then redeploy FoldBook.
alter table public.student_materials drop constraint if exists student_materials_extracted_text_check;
alter table public.student_materials alter column extracted_text set data type text;
alter table public.student_materials add constraint student_materials_extracted_text_check
  check (char_length(extracted_text) <= 60000);

notify pgrst, 'reload schema';
