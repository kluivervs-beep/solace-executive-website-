-- Chat, taste memory and moments. Safe to run more than once.
-- The key below is the public (publishable) key that the website and app
-- already ship with; send-push checks the token belongs to a real profile.

-- ---------------------------------------------------------------------------
-- 1. Team push for new member chat messages (text and photo).
--    At most one alert per member per 10 minutes; a first photo gets its own
--    alert; a team reply resets the window so the next answer alerts again.
-- ---------------------------------------------------------------------------
create table if not exists public.concierge_team_alerts (
  member_id uuid primary key references public.profiles(id) on delete cascade,
  last_alert_at timestamptz not null default now(),
  last_photo_alert_at timestamptz
);
alter table public.concierge_team_alerts enable row level security;
revoke all on public.concierge_team_alerts from anon, authenticated;

create or replace function public.notify_concierge_message() returns trigger
language plpgsql security definer set search_path = public, net as $$
declare
  admin_row record;
  member_name text;
  is_photo boolean;
begin
  -- A failed alert must never stop the message itself from being saved.
  begin
    if new.role = 'staff' then
      delete from public.concierge_team_alerts where member_id = new.member_id;
      return new;
    end if;
    if new.role <> 'user' then
      return new;
    end if;

    is_photo := new.image_url is not null;
    insert into public.concierge_team_alerts as a (member_id, last_alert_at, last_photo_alert_at)
    values (new.member_id, now(), case when is_photo then now() end)
    on conflict (member_id) do update
      set last_alert_at = now(),
          last_photo_alert_at = case when is_photo then now() else a.last_photo_alert_at end
      where a.last_alert_at < now() - interval '10 minutes'
         or (is_photo and (a.last_photo_alert_at is null or a.last_photo_alert_at < now() - interval '10 minutes'));
    if not found then
      return new;
    end if;

    select coalesce(nullif(trim(full_name), ''), 'Een lid') into member_name
      from public.profiles where id = new.member_id;

    for admin_row in
      select push_token from public.profiles
      where is_admin and push_token is not null and id <> new.member_id
    loop
      perform net.http_post(
        url := 'https://weiihajterqholxppgsl.supabase.co/functions/v1/send-push',
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'apikey', 'sb_publishable_RpQkAm1CWbmYtswpnye6zA_DBpJ7vTr',
          'Authorization', 'Bearer sb_publishable_RpQkAm1CWbmYtswpnye6zA_DBpJ7vTr'
        ),
        body := jsonb_build_object(
          'push_token', admin_row.push_token,
          'title', case when is_photo then 'Nieuwe foto in de chat' else 'Nieuw bericht in de chat' end,
          'body', case when is_photo then coalesce(member_name, 'Een lid') || ' stuurde een foto'
                       else coalesce(member_name, 'Een lid') || ': ' || left(new.content, 120) end,
          'data', jsonb_build_object('type', 'concierge', 'memberId', new.member_id)
        )
      );
    end loop;
  exception when others then
    raise warning 'notify_concierge_message: %', sqlerrm;
  end;
  return new;
end;
$$;
revoke execute on function public.notify_concierge_message() from public, anon, authenticated;

drop trigger if exists notify_concierge_message_trigger on public.concierge_messages;
create trigger notify_concierge_message_trigger
  after insert on public.concierge_messages
  for each row execute function public.notify_concierge_message();

-- ---------------------------------------------------------------------------
-- 5. Moments and gifts: a birthday or anniversary (name, day, month, no year),
--    with a reminder to the member two weeks before.
-- ---------------------------------------------------------------------------
create table if not exists public.member_moments (
  id uuid primary key default gen_random_uuid(),
  member_id uuid not null default auth.uid() references public.profiles(id) on delete cascade,
  kind text not null default 'birthday' check (kind in ('birthday', 'anniversary', 'other')),
  name text not null check (char_length(trim(name)) between 1 and 60),
  month int not null check (month between 1 and 12),
  day int not null check (day between 1 and 31),
  last_reminded date,
  created_at timestamptz not null default now(),
  check (day <= case when month = 2 then 29 when month in (4, 6, 9, 11) then 30 else 31 end)
);
create index if not exists member_moments_member_idx on public.member_moments (member_id);
alter table public.member_moments enable row level security;
revoke all on public.member_moments from anon;
grant select, insert, update, delete on public.member_moments to authenticated;

drop policy if exists "members read own moments" on public.member_moments;
create policy "members read own moments" on public.member_moments
  for select to authenticated using (auth.uid() = member_id);
drop policy if exists "members add own moments" on public.member_moments;
create policy "members add own moments" on public.member_moments
  for insert to authenticated with check (auth.uid() = member_id);
drop policy if exists "members change own moments" on public.member_moments;
create policy "members change own moments" on public.member_moments
  for update to authenticated using (auth.uid() = member_id) with check (auth.uid() = member_id);
drop policy if exists "members delete own moments" on public.member_moments;
create policy "members delete own moments" on public.member_moments
  for delete to authenticated using (auth.uid() = member_id);

-- Runs daily. Only members who added a moment are ever touched; each
-- occurrence is reminded once. 29 February falls on the 28th in other years.
create or replace function public.send_moment_reminders() returns void
language plpgsql security definer set search_path = public, net as $$
declare
  item record;
  today date := (now() at time zone 'Europe/Amsterdam')::date;
  nl boolean;
  days int;
  label text;
  date_text text;
  nl_months text[] := array['januari','februari','maart','april','mei','juni','juli','augustus','september','oktober','november','december'];
begin
  for item in
    with occurrences as (
      select m.id, m.kind, m.name, m.last_reminded, p.push_token, p.preferred_lang,
             make_date(y.year, m.month, 1)
               + (least(m.day, extract(day from make_date(y.year, m.month, 1) + interval '1 month' - interval '1 day')::int) - 1) as on_date
      from public.member_moments m
      join public.profiles p on p.id = m.member_id
      cross join (values (extract(year from today)::int), (extract(year from today)::int + 1)) y(year)
      where p.push_token is not null
        and coalesce(p.is_frozen, false) = false
        and coalesce(p.notification_prefs ->> 'moments', 'true') <> 'false'
        and coalesce(p.notification_prefs ->> 'muteOptional', 'false') <> 'true'
    )
    select * from occurrences
    where on_date - today between 0 and 14
      and last_reminded is distinct from on_date
  loop
    begin
      update public.member_moments set last_reminded = item.on_date
        where id = item.id and last_reminded is distinct from item.on_date;
      if not found then
        continue;
      end if;

      nl := item.preferred_lang is distinct from 'en';
      days := item.on_date - today;
      date_text := extract(day from item.on_date)::int || ' ' ||
        case when nl then nl_months[extract(month from item.on_date)::int]
             else trim(to_char(item.on_date, 'FMMonth')) end;
      label := case item.kind
        when 'birthday' then case when nl then 'Verjaardag' else 'Birthday' end
        when 'anniversary' then case when nl then 'Jubileum' else 'Anniversary' end
        else 'Moment' end;

      perform net.http_post(
        url := 'https://weiihajterqholxppgsl.supabase.co/functions/v1/send-push',
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'apikey', 'sb_publishable_RpQkAm1CWbmYtswpnye6zA_DBpJ7vTr',
          'Authorization', 'Bearer sb_publishable_RpQkAm1CWbmYtswpnye6zA_DBpJ7vTr'
        ),
        body := jsonb_build_object(
          'push_token', item.push_token,
          'title', label || ': ' || item.name,
          'body', case
              when days = 0 then case when nl then 'Vandaag.' else 'Today.' end
              when days = 1 then case when nl then 'Morgen, op ' || date_text || '.' else 'Tomorrow, ' || date_text || '.' end
              else case when nl then 'Over ' || days || ' dagen, op ' || date_text || '.' else 'In ' || days || ' days, on ' || date_text || '.' end
            end || case when nl then ' Zal het team een cadeau zoeken?' else ' Shall the team find a gift?' end,
          'data', jsonb_build_object('type', 'moment', 'momentId', item.id)
        )
      );
    exception when others then
      raise warning 'send_moment_reminders %: %', item.id, sqlerrm;
    end;
  end loop;
end;
$$;
revoke execute on function public.send_moment_reminders() from public, anon, authenticated;

select cron.schedule('moment-reminders', '0 9 * * *', 'select public.send_moment_reminders()');
