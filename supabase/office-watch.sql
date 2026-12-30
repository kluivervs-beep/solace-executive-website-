-- office_morning_report() is replaced by bouw-team.sql. After running this
-- file again, run bouw-team.sql once more.
-- The office's first two colleagues, both server side: the watchdog (hourly,
-- warns once a day per problem) and the morning report (08:00 Amsterdam).
create table if not exists public.office_alerts (
  key text not null,
  day date not null,
  message text not null,
  created_at timestamptz not null default now(),
  primary key (key, day)
);
alter table public.office_alerts enable row level security;
revoke all on public.office_alerts from anon, authenticated;

create or replace function public.office_notify(title text, body text) returns void
language plpgsql security definer set search_path = public as $$
declare
  admin_row record;
begin
  for admin_row in select push_token from profiles where is_admin and push_token is not null loop
    perform net.http_post(
      url := 'https://weiihajterqholxppgsl.supabase.co/functions/v1/send-push',
      headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'apikey', 'sb_publishable_RpQkAm1CWbmYtswpnye6zA_DBpJ7vTr',
          'Authorization', 'Bearer sb_publishable_RpQkAm1CWbmYtswpnye6zA_DBpJ7vTr'
        ),
      body := jsonb_build_object('push_token', admin_row.push_token, 'title', title, 'body', body,
                                 'data', jsonb_build_object('type', 'office'))
    );
  end loop;
end;
$$;

create or replace function public.office_problems() returns table(key text, message text)
language sql stable security definer set search_path = public as $$
  select 'instagram', 'Instagram haalt al meer dan 3 uur niets op.'
  where not exists (select 1 from instagram_profile where updated_at > now() - interval '3 hours')
  union all
  select 'calls', 'Meldingen, mails of koppelingen mislukt in het laatste uur: ' || count(*) || '.'
  from net._http_response
  where created > now() - interval '65 minutes'
    and coalesce(content, '') not ilike '%access token%'
    and (status_code >= 300 or error_msg is not null
         or content ilike '%"ok":false%' or content ilike '%DeviceNotRegistered%')
  having count(*) > 0
$$;

create or replace function public.office_watch() returns void
language plpgsql security definer set search_path = public as $$
declare
  problem record;
begin
  for problem in select * from office_problems() loop
    insert into office_alerts (key, day, message)
    values (problem.key, (now() at time zone 'Europe/Amsterdam')::date, problem.message)
    on conflict do nothing;
    if found then
      perform office_notify('Bewaker: iets werkt niet', problem.message);
    end if;
  end loop;
end;
$$;

create or replace function public.office_morning_report() returns void
language plpgsql security definer set search_path = public as $$
declare
  open_requests int := (select count(*) from requests where status = 'review');
  new_access int := (select count(*) from access_requests where status = 'pending');
  waiting_chats int := (
    select count(*) from profiles p
    join lateral (select role, created_at from concierge_messages
                  where member_id = p.id order by created_at desc limit 1) m on true
    where p.is_admin is not true and m.role = 'user' and m.created_at > now() - interval '48 hours');
  broken text := (select string_agg(message, ' ') from office_problems());
begin
  perform office_notify('Goedemorgen, je overzicht',
    format('Open aanvragen: %s. Nieuwe toegang: %s. Wachten op antwoord: %s. %s',
           open_requests, new_access, waiting_chats, coalesce(broken, 'Alles werkt.')));
end;
$$;

revoke execute on function public.office_notify(text, text) from public, anon, authenticated;
revoke execute on function public.office_problems() from public, anon, authenticated;
revoke execute on function public.office_watch() from public, anon, authenticated;
revoke execute on function public.office_morning_report() from public, anon, authenticated;

select cron.schedule('office-watch', '10 * * * *', 'select public.office_watch()');
select cron.schedule('office-morning-report', '0 * * * *',
  $job$select public.office_morning_report() where extract(hour from now() at time zone 'Europe/Amsterdam') = 8$job$);
