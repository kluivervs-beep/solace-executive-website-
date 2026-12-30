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
