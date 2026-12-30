-- Personal shopper: proposals with photo, price and approval, the fixed route
-- per request, the authenticity file and requests the team makes from a
-- WhatsApp message. Safe to run more than once. Adds tables, policies, two
-- private storage buckets and two functions; nothing app 1.4.0 uses changes.
-- Needs public.is_admin() and pg_net (both already in the project).

-- 1. Proposals ---------------------------------------------------------------

-- What the member may see once it has been sent. price is the total price to
-- the member. Purchase price and supplier live in proposal_costs.
create table if not exists public.request_proposals (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null references public.requests(id) on delete cascade,
  member_id uuid not null references public.profiles(id) on delete cascade,
  position int not null default 1,
  title text not null,
  size text,
  price numeric(12,2) not null check (price > 0),
  photo_path text,
  sent_at timestamptz,
  choice text check (choice in ('accepted', 'declined', 'search_more')),
  chosen_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists request_proposals_request_idx on public.request_proposals (request_id);
alter table public.request_proposals enable row level security;
revoke all on public.request_proposals from anon;
grant select, insert, update, delete on public.request_proposals to authenticated;

drop policy if exists "admins manage proposals" on public.request_proposals;
create policy "admins manage proposals" on public.request_proposals
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

drop policy if exists "members see sent proposals" on public.request_proposals;
create policy "members see sent proposals" on public.request_proposals
  for select to authenticated using (member_id = auth.uid() and sent_at is not null);

-- The member id always follows the request, and what a member has been shown
-- cannot be changed afterwards (withdraw it and send a new one instead).
create or replace function public.guard_request_proposal() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    select member_id into new.member_id from requests where id = new.request_id;
  elsif old.sent_at is not null and (
    new.title is distinct from old.title or new.size is distinct from old.size
    or new.price is distinct from old.price or new.photo_path is distinct from old.photo_path
    or new.request_id is distinct from old.request_id or new.member_id is distinct from old.member_id
  ) then
    raise exception 'a sent proposal cannot be changed';
  end if;
  return new;
end;
$$;
drop trigger if exists guard_request_proposal_trigger on public.request_proposals;
create trigger guard_request_proposal_trigger before insert or update on public.request_proposals
  for each row execute function public.guard_request_proposal();

-- Admins only: never readable by members.
create table if not exists public.proposal_costs (
  proposal_id uuid primary key references public.request_proposals(id) on delete cascade,
  purchase_price numeric(12,2) check (purchase_price >= 0),
  supplier text
);
alter table public.proposal_costs enable row level security;
revoke all on public.proposal_costs from anon;
grant select, insert, update, delete on public.proposal_costs to authenticated;
drop policy if exists "admins manage proposal costs" on public.proposal_costs;
create policy "admins manage proposal costs" on public.proposal_costs
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- 2. The route per request ---------------------------------------------------

-- What the team has ticked off. requests.status keeps its four values.
create table if not exists public.request_progress (
  request_id uuid primary key references public.requests(id) on delete cascade,
  replied_at timestamptz,
  priced_at timestamptz,
  approved_at timestamptz,
  paid_at timestamptz,
  delivered_at timestamptz,
  authenticity_override_reason text,
  authenticity_override_at timestamptz
);
alter table public.request_progress enable row level security;
revoke all on public.request_progress from anon;
grant select, insert, update, delete on public.request_progress to authenticated;
drop policy if exists "admins manage request progress" on public.request_progress;
create policy "admins manage request progress" on public.request_progress
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- Sending is the only moment the member hears about proposals.
create or replace function public.send_proposals(p_request uuid) returns integer
language plpgsql security definer set search_path = public, net as $$
declare
  req record;
  member record;
  sent int;
begin
  if not public.is_admin() then raise exception 'not allowed'; end if;

  select id, member_id, status into req from requests where id = p_request for update;
  if not found then raise exception 'request not found'; end if;
  if req.status in ('done', 'cancelled') then raise exception 'request is closed'; end if;

  update request_proposals set sent_at = now() where request_id = p_request and sent_at is null;
  get diagnostics sent = row_count;
  if sent = 0 then return 0; end if;

  update requests set seen_by_member = false, updated_at = now() where id = p_request;
  insert into request_progress (request_id, replied_at) values (p_request, now())
  on conflict (request_id) do update set replied_at = coalesce(request_progress.replied_at, now());

  select push_token, preferred_lang into member from profiles where id = req.member_id;
  if member.push_token is not null then
    perform net.http_post(
      url := 'https://weiihajterqholxppgsl.supabase.co/functions/v1/send-push',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'apikey', 'sb_publishable_RpQkAm1CWbmYtswpnye6zA_DBpJ7vTr',
        'Authorization', 'Bearer sb_publishable_RpQkAm1CWbmYtswpnye6zA_DBpJ7vTr'
      ),
      body := jsonb_build_object(
        'push_token', member.push_token,
        'title', 'Solace Team',
        'body', case when member.preferred_lang = 'en'
          then 'We found something for you. Take a look and let us know.'
          else 'We hebben iets voor je gevonden. Kijk even en laat het ons weten.' end,
        'data', jsonb_build_object('type', 'booking', 'requestId', p_request)
      )
    );
  end if;
  return sent;
end;
$$;
revoke execute on function public.send_proposals(uuid) from public, anon;
grant execute on function public.send_proposals(uuid) to authenticated;

-- The member's answer: a proposal id means "I want this one", none means
-- "keep looking". Members have no write access to the table itself.
create or replace function public.respond_to_proposals(p_request uuid, p_proposal uuid default null) returns void
language plpgsql security definer set search_path = public, net as $$
declare
  req record;
  picked text;
  member_name text;
  admin_row record;
  changed int;
begin
  select id, member_id, status, service into req
  from requests where id = p_request and member_id = auth.uid() for update;
  if not found then raise exception 'request not found'; end if;
  if req.status in ('done', 'cancelled') then raise exception 'request is closed'; end if;

  if p_proposal is not null then
    update request_proposals set choice = 'accepted', chosen_at = now()
    where id = p_proposal and request_id = p_request and sent_at is not null and choice is null
    returning title into picked;
    if not found then raise exception 'proposal is no longer open'; end if;
    update request_proposals set choice = 'declined', chosen_at = now()
    where request_id = p_request and sent_at is not null and choice is null;
  else
    update request_proposals set choice = 'search_more', chosen_at = now()
    where request_id = p_request and sent_at is not null and choice is null;
    get diagnostics changed = row_count;
    if changed = 0 then raise exception 'proposal is no longer open'; end if;
  end if;

  update requests set updated_at = now() where id = p_request;

  select full_name into member_name from profiles where id = req.member_id;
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
        'title', case when p_proposal is not null then 'Akkoord op voorstel' else 'Lid wil verder zoeken' end,
        'body', coalesce(member_name, 'Lid') || ': ' || coalesce(picked, req.service),
        'data', jsonb_build_object('type', 'booking', 'requestId', p_request)
      )
    );
  end loop;
end;
$$;
revoke execute on function public.respond_to_proposals(uuid, uuid) from public, anon;
grant execute on function public.respond_to_proposals(uuid, uuid) to authenticated;

-- Proposal photos: private. The team manages them; a member can only read the
-- photo of a proposal that was sent to them.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('proposal-photos', 'proposal-photos', false, 10485760, array['image/jpeg', 'image/png', 'image/webp', 'image/heic'])
on conflict (id) do nothing;

drop policy if exists "admins manage proposal photos" on storage.objects;
create policy "admins manage proposal photos" on storage.objects
  for all to authenticated
  using (bucket_id = 'proposal-photos' and public.is_admin())
  with check (bucket_id = 'proposal-photos' and public.is_admin());

drop policy if exists "members read their sent proposal photos" on storage.objects;
create policy "members read their sent proposal photos" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'proposal-photos'
    and exists (
      select 1 from public.request_proposals p
      where p.photo_path = storage.objects.name and p.member_id = auth.uid() and p.sent_at is not null
    )
  );

-- 3. The authenticity file ---------------------------------------------------

-- One per delivered item, team only. It is proof, so it stays when a request
-- or a member is removed.
create table if not exists public.authenticity_files (
  id uuid primary key default gen_random_uuid(),
  request_id uuid references public.requests(id) on delete set null,
  member_id uuid references public.profiles(id) on delete set null,
  item_title text not null,
  receipt_path text,
  bought_where text,
  checks text[] not null default '{}',
  notes text,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now()
);
create index if not exists authenticity_files_request_idx on public.authenticity_files (request_id);
alter table public.authenticity_files enable row level security;
revoke all on public.authenticity_files from anon;
grant select, insert, update, delete on public.authenticity_files to authenticated;
drop policy if exists "admins manage authenticity files" on public.authenticity_files;
create policy "admins manage authenticity files" on public.authenticity_files
  for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- Receipts: private, team only.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('authenticity-receipts', 'authenticity-receipts', false, 10485760, array['image/jpeg', 'image/png', 'image/webp', 'image/heic'])
on conflict (id) do nothing;

drop policy if exists "admins manage receipts" on storage.objects;
create policy "admins manage receipts" on storage.objects
  for all to authenticated
  using (bucket_id = 'authenticity-receipts' and public.is_admin())
  with check (bucket_id = 'authenticity-receipts' and public.is_admin());

-- 4. Requests the team makes itself (from a WhatsApp message) ----------------

-- So far only the server could create requests. The team may now do so from the
-- app, for any member. Members still cannot insert.
drop policy if exists "admins can insert requests" on public.requests;
create policy "admins can insert requests" on public.requests
  for insert to authenticated with check (public.is_admin());
