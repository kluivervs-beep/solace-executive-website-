-- Media build. Safe to run more than once.
--
-- Run this BEFORE deploying the new sync-instagram: the function writes
-- video_url and its post sync fails while the column is missing.
--
-- Additive only. media_url keeps holding a still image for video posts, so the
-- website and app 1.4.0 go on working unchanged. The existing table-level
-- SELECT policy also covers the new column.

alter table public.instagram_posts add column if not exists video_url text;
