-- Team build: proposals that need the owner's approval, approval-mail status,
-- and reminders that repeat until someone picks a request or chat up.
-- Safe to run more than once. Run it BEFORE deploying daily-nudges and
-- approve-access-request.

------------------------------------------------------------------------------
-- 1. AI nudges are proposals now. Nothing reaches a member until approval.
------------------------------------------------------------------------------
create table if not exists public.nudge_proposals (
  id uuid primary key default gen_random_uuid(),
  member_id uuid not null references public.profiles(id) on delete cascade,
  nudge_type text not null default 'general',
  title text not null,
  body text not null,
  lang text,
  status text not null default 'pending' check (status in ('pending', 'sent', 'rejected', 'expired')),
  created_at timestamptz not null default now(),
  decided_at timestamptz
);
create index if not exists nudge_proposals_member on public.nudge_proposals (member_id, created_at desc);
alter table public.nudge_proposals enable row level security;
revoke all on public.nudge_proposals from anon, authenticated;
grant select on public.nudge_proposals to authenticated;
drop policy if exists "admins read nudge proposals" on public.nudge_proposals;
create policy "admins read nudge proposals" on public.nudge_proposals for select using (public.is_admin());

-- The only way to send or discard a proposal. Returns what happened:
-- sent, rejected, gone (already handled), opted_out, no_device.
create or replace function public.decide_nudge(
  proposal_id uuid, approve boolean, new_title text default null, new_body text default null
) returns text
language plpgsql security definer set search_path = public as $$
declare
  p public.nudge_proposals;
  token text;
  prefs jsonb;
  final_title text;
  final_body text;
begin
  if not public.is_admin() then
    raise exception 'Not allowed';
  end if;
  select * into p from public.nudge_proposals where id = proposal_id and status = 'pending' for update;
  if not found then
    return 'gone';
  end if;
  if not approve then
    update public.nudge_proposals set status = 'rejected', decided_at = now() where id = p.id;
    return 'rejected';
  end if;

  select push_token, notification_prefs into token, prefs from public.profiles where id = p.member_id;
  if coalesce((prefs ->> 'muteOptional')::boolean, false) or not coalesce((prefs ->> 'offers')::boolean, true) then
    update public.nudge_proposals set status = 'expired', decided_at = now() where id = p.id;
    return 'opted_out';
  end if;
  if token is null then
    update public.nudge_proposals set status = 'expired', decided_at = now() where id = p.id;
    return 'no_device';
  end if;

  final_title := coalesce(nullif(btrim(new_title), ''), p.title);
  final_body := coalesce(nullif(btrim(new_body), ''), p.body);
  update public.nudge_proposals
    set status = 'sent', title = final_title, body = final_body, decided_at = now()
    where id = p.id;
  insert into public.member_nudges (member_id, nudge_type, message)
  values (p.member_id, p.nudge_type, final_title || ': ' || final_body);
  perform net.http_post(
    url := 'https://weiihajterqholxppgsl.supabase.co/functions/v1/send-push',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'apikey', 'sb_publishable_RpQkAm1CWbmYtswpnye6zA_DBpJ7vTr',
      'Authorization', 'Bearer sb_publishable_RpQkAm1CWbmYtswpnye6zA_DBpJ7vTr'
    ),
    body := jsonb_build_object('push_token', token, 'title', final_title, 'body', final_body,
                               'data', jsonb_build_object('type', 'nudge'))
  );
  return 'sent';
end;
$$;
revoke execute on function public.decide_nudge(uuid, boolean, text, text) from public, anon;
grant execute on function public.decide_nudge(uuid, boolean, text, text) to authenticated;

------------------------------------------------------------------------------
-- 2. Approval mail: remember whether it went out, so it can be sent again.
------------------------------------------------------------------------------
alter table public.access_requests add column if not exists approval_mail_sent_at timestamptz;
alter table public.access_requests add column if not exists approval_mail_error text;

------------------------------------------------------------------------------
-- 3. What is waiting for a person on the team. One definition, used by the
--    reminders below and by the work list in the app.
------------------------------------------------------------------------------
-- "Picked up": the team tapped that they are on it. Stops the reminders.
create table if not exists public.team_pickups (
  item_key text primary key,
  picked_up_at timestamptz not null default now(),
  picked_up_by uuid
);
alter table public.team_pickups enable row level security;
revoke all on public.team_pickups from anon, authenticated;

create or replace function public.team_waiting_items()
returns table (
  item_key text, kind text, item_id uuid, member_name text,
  summary text, since timestamptz, priority boolean
)
language sql stable security definer set search_path = public as $$
  -- A request stays waiting while it is in review, until someone marks it
  -- picked up or a person on the team writes to that member. An AI chat reply
  -- changes nothing here.
  select 'request.' || r.id, 'request', r.id, coalesce(nullif(p.full_name, ''), 'Een lid'),
         r.service, r.created_at, coalesce(r.is_urgent, false) or p.points_lifetime >= 2500
  from public.requests r
  join public.profiles p on p.id = r.member_id
  where r.status = 'review'
    and not exists (select 1 from public.team_pickups t where t.item_key = 'request.' || r.id)
    and not exists (select 1 from public.concierge_messages s
                    where s.member_id = r.member_id and s.role = 'staff' and s.created_at > r.created_at)
  union all
  -- A chat waits when a member's message got no reply at all, or when a person
  -- on the team was talking with them (last 48 hours) and only the AI answered
  -- since.
  select 'chat.' || c.member_id, 'chat', c.member_id, c.name, u.summary, u.since, c.priority
  from (
    select p.id as member_id, coalesce(nullif(p.full_name, ''), 'Een lid') as name,
           p.points_lifetime >= 2500 as priority,
           (select max(m.created_at) from public.concierge_messages m
             where m.member_id = p.id and m.role = 'staff') as staff_at,
           (select t.picked_up_at from public.team_pickups t where t.item_key = 'chat.' || p.id) as picked_at
    from public.profiles p
    where p.is_admin is not true
  ) c
  cross join lateral (
    select min(m.created_at) as since,
           left((array_agg(m.content order by m.created_at desc))[1], 140) as summary
    from public.concierge_messages m
    where m.member_id = c.member_id and m.role = 'user'
      and m.created_at > now() - interval '7 days'
      and m.created_at > coalesce(greatest(c.staff_at, c.picked_at), '-infinity'::timestamptz)
      and (
        not exists (select 1 from public.concierge_messages a
                    where a.member_id = c.member_id and a.role <> 'user' and a.created_at > m.created_at)
        or m.created_at < c.staff_at + interval '48 hours'
      )
  ) u
  where u.since is not null
$$;
revoke execute on function public.team_waiting_items() from public, anon, authenticated;

-- The same list for the team app.
create or replace function public.team_waiting()
returns table (
  item_key text, kind text, item_id uuid, member_name text,
  summary text, since timestamptz, priority boolean
)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_admin() then
    raise exception 'Not allowed';
  end if;
  return query select * from public.team_waiting_items();
end;
$$;
revoke execute on function public.team_waiting() from public, anon;
grant execute on function public.team_waiting() to authenticated;

create or replace function public.team_pick_up(key text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then
    raise exception 'Not allowed';
  end if;
  if key is null or key !~ '^(request|chat)\.[0-9a-f-]{36}$' then
    raise exception 'Unknown item';
  end if;
  insert into public.team_pickups (item_key, picked_up_at, picked_up_by)
  values (key, now(), auth.uid())
  on conflict (item_key) do update set picked_up_at = now(), picked_up_by = auth.uid();
end;
$$;
revoke execute on function public.team_pick_up(text) from public, anon;
grant execute on function public.team_pick_up(text) to authenticated;

------------------------------------------------------------------------------
-- 4. Reminders for every member, repeating until someone picks it up.
--    Priority (2500+ points or urgent): after 45 and 60 minutes, then every
--    2 hours. Everyone else: after 1 hour, then every 4 hours. Older than two
--    days: once a day. Quiet from 22:00 to 08:00 Amsterdam time. Several items
--    due at once become one notification.
--    Replaces the version in sla-reminders.sql; the cron job stays the same.
------------------------------------------------------------------------------
create or replace function public.send_sla_reminders() returns void
language plpgsql security definer set search_path = public as $$
declare
  item record;
  admin_row record;
  claimed int := 0;
  names text[] := '{}';
  any_priority boolean := false;
  only_item record;
  waited text;
  push_title text;
  push_body text;
  push_data jsonb;
begin
  if extract(hour from now() at time zone 'Europe/Amsterdam') not between 8 and 21 then
    return;
  end if;

  for item in
    select w.*, coalesce(h.sent, 0) as sent
    from public.team_waiting_items() w
    left join lateral (
      select count(*)::int as sent, max(a.sent_at) as last_at
      from public.sla_alerts_sent a
      where a.item_key = w.item_key and a.since = w.since
    ) h on true
    where now() - w.since >= case when w.priority then interval '45 minutes' else interval '60 minutes' end
      and (
        h.sent = 0
        or (w.priority and h.sent = 1 and now() - w.since >= interval '60 minutes'
            and now() - w.since < interval '2 days')
        or now() - h.last_at >= case
             when now() - w.since >= interval '2 days' then interval '24 hours'
             when w.priority then interval '2 hours'
             else interval '4 hours'
           end - interval '1 minute'
      )
    order by w.priority desc, w.since
  loop
    insert into public.sla_alerts_sent (item_key, since, step)
    values (item.item_key, item.since, item.sent + 1) on conflict do nothing;
    if not found then continue; end if;
    claimed := claimed + 1;
    names := names || item.member_name;
    any_priority := any_priority or item.priority;
    only_item := item;
  end loop;

  if claimed = 0 then
    return;
  end if;

  if claimed = 1 then
    waited := case
      when now() - only_item.since < interval '2 hours'
        then floor(extract(epoch from now() - only_item.since) / 60)::int || ' minuten'
      when now() - only_item.since < interval '2 days'
        then floor(extract(epoch from now() - only_item.since) / 3600)::int || ' uur'
      else floor(extract(epoch from now() - only_item.since) / 86400)::int || ' dagen'
    end;
    push_title := case when any_priority then 'Prioriteit: ' else '' end
      || case when only_item.kind = 'request' then 'aanvraag niet opgepakt' else 'chat wacht op jou' end;
    push_title := upper(left(push_title, 1)) || substr(push_title, 2);
    push_body := case
      when only_item.kind = 'request'
        then only_item.member_name || ': ' || left(only_item.summary, 90) || '. Wacht al ' || waited || '.'
      else only_item.member_name || ' wacht al ' || waited || ' op een antwoord van jou.'
    end;
    push_data := jsonb_build_object('type', 'sla', 'kind', only_item.kind, 'id', only_item.item_id);
  else
    push_title := case when any_priority then 'Prioriteit: ' else '' end || claimed || ' wachten op jou';
    push_body := array_to_string(names[1:4], ', ') || case when claimed > 4 then ' en meer' else '' end || '.';
    push_data := jsonb_build_object('type', 'sla', 'kind', 'list');
  end if;

  for admin_row in select push_token from public.profiles where is_admin and push_token is not null loop
    perform net.http_post(
      url := 'https://weiihajterqholxppgsl.supabase.co/functions/v1/send-push',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'apikey', 'sb_publishable_RpQkAm1CWbmYtswpnye6zA_DBpJ7vTr',
        'Authorization', 'Bearer sb_publishable_RpQkAm1CWbmYtswpnye6zA_DBpJ7vTr'
      ),
      body := jsonb_build_object('push_token', admin_row.push_token, 'title', push_title,
                                 'body', push_body, 'data', push_data)
    );
  end loop;
end;
$$;
revoke execute on function public.send_sla_reminders() from public, anon, authenticated;

-- The morning report counts the same things as the work list.
create or replace function public.office_morning_report() returns void
language plpgsql security definer set search_path = public as $$
declare
  open_requests int := (select count(*) from requests where status = 'review');
  new_access int := (select count(*) from access_requests where status = 'pending');
  waiting_chats int := (select count(*) from team_waiting_items() w where w.kind = 'chat');
  proposals int := (select count(*) from nudge_proposals where status = 'pending');
  broken text := (select string_agg(message, ' ') from office_problems());
begin
  perform office_notify('Goedemorgen, je overzicht',
    format('Open aanvragen: %s. Nieuwe toegang: %s. Wachten op antwoord: %s. Voorstellen: %s. %s',
           open_requests, new_access, waiting_chats, proposals, coalesce(broken, 'Alles werkt.')));
end;
$$;
revoke execute on function public.office_morning_report() from public, anon, authenticated;
