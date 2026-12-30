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
