-- The status-change trigger must prove itself to request-status-notify. The
-- secret is generated here and never leaves the database (service role only).
create table if not exists public.server_secrets (
  name text primary key,
  value text not null
);
alter table public.server_secrets enable row level security;
revoke all on public.server_secrets from anon, authenticated;
insert into public.server_secrets (name, value)
values ('request_status_webhook', replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''))
on conflict (name) do nothing;

create or replace function public.notify_request_status_change() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status is distinct from old.status then
    perform net.http_post(
      url := 'https://weiihajterqholxppgsl.supabase.co/functions/v1/request-status-notify',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-webhook-secret', (select value from public.server_secrets where name = 'request_status_webhook')
      ),
      body := jsonb_build_object('record', to_jsonb(new), 'old_record', to_jsonb(old))
    );
  end if;
  return new;
end;
$$;
