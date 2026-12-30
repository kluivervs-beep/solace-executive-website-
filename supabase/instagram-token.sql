-- The Instagram token sync-instagram keeps refreshing, so it no longer dies
-- after 60 days. Service role only: RLS on with no policies, and no grants.
create table if not exists public.instagram_token (
  id text primary key,
  token text not null,
  seed text not null,
  refreshed_at timestamptz not null default now()
);
alter table public.instagram_token enable row level security;
revoke all on public.instagram_token from anon, authenticated;
