-- send_sla_reminders() is replaced by bouw-team.sql. Do not run this file
-- again after that one: it would bring the old rules back.
-- Waiting-time reminders for the team, sent by the server. The status is read
-- at the moment of sending, so a cancelled or answered item stays silent.
-- (The app used to plan these on the phone and could not withdraw them.)
-- Run this together with the app update that stops the phone-side reminders.
create table if not exists public.sla_alerts_sent (
  item_key text not null,
  since timestamptz not null,
  step int not null,
  sent_at timestamptz not null default now(),
  primary key (item_key, since, step)
);
alter table public.sla_alerts_sent enable row level security;
revoke all on public.sla_alerts_sent from anon, authenticated;

create or replace function public.send_sla_reminders() returns void
language plpgsql security definer set search_path = public as $$
declare
  item record;
  admin_row record;
begin
  for item in
  with waiting as (
    select 'request.' || r.id as item_key, 'request' as kind, r.id::text as item_id,
           coalesce(p.full_name, '-') as name, r.created_at as since
    from requests r join profiles p on p.id = r.member_id
    where r.status = 'review' and p.points_lifetime >= 2500
    union all
    select 'chat.' || p.id, 'chat', p.id::text, coalesce(p.full_name, '-'), m.created_at
    from profiles p
    join lateral (select role, created_at from concierge_messages
                  where member_id = p.id order by created_at desc limit 1) m on true
    where p.points_lifetime >= 2500 and p.is_admin is not true and m.role = 'user'
      and m.created_at > now() - interval '48 hours'
  )
  select w.*, s.step from waiting w cross join (values (45), (60)) s(step)
  where now() >= w.since + make_interval(mins => s.step)
    and now() < w.since + make_interval(mins => s.step + 15)
  loop
    insert into sla_alerts_sent (item_key, since, step)
    values (item.item_key, item.since, item.step) on conflict do nothing;
    if not found then continue; end if;
    for admin_row in select push_token from profiles where is_admin and push_token is not null loop
      perform net.http_post(
        url := 'https://weiihajterqholxppgsl.supabase.co/functions/v1/send-push',
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'apikey', 'sb_publishable_RpQkAm1CWbmYtswpnye6zA_DBpJ7vTr',
          'Authorization', 'Bearer sb_publishable_RpQkAm1CWbmYtswpnye6zA_DBpJ7vTr'
        ),
        body := jsonb_build_object(
          'push_token', admin_row.push_token,
          'title', case when item.step = 45 then 'Prioriteit: reactie nodig' else 'Prioriteit: te laat' end,
          'body', case
            when item.step = 45 and item.kind = 'request' then 'De aanvraag van ' || item.name || ' wacht al 45 minuten. Nog 15 minuten.'
            when item.step = 45 then item.name || ' wacht al 45 minuten op een antwoord in de chat. Nog 15 minuten.'
            when item.kind = 'request' then 'De aanvraag van ' || item.name || ' wacht langer dan een uur.'
            else item.name || ' wacht langer dan een uur op een antwoord in de chat.'
          end,
          'data', jsonb_build_object('type', 'sla', 'kind', item.kind, 'id', item.item_id)
        )
      );
    end loop;
  end loop;
end;
$$;
revoke execute on function public.send_sla_reminders() from public, anon, authenticated;

select cron.schedule('sla-reminders', '*/5 * * * *', 'select public.send_sla_reminders()');
