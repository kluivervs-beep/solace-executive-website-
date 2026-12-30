-- Member fixes. Safe to run more than once.

-- Removing an open request cancels it. Until now it was only hidden from the
-- member, so the team kept working on it. One update, so the existing
-- triggers fire once: the team gets "Aanvraag geannuleerd door lid" and the
-- member the normal status mail. Finished requests are only hidden, as before.
-- Same name, argument and return type, so app 1.4.0 keeps working (and there
-- too, removing an open request now cancels it).
create or replace function public.hide_own_request(request_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.requests
     set hidden_by_member = true,
         status = case when status in ('review', 'confirmed') then 'cancelled' else status end
   where id = request_id
     and member_id = auth.uid();
end;
$$;

revoke execute on function public.hide_own_request(uuid) from public, anon;
grant execute on function public.hide_own_request(uuid) to authenticated;

-- One phone, one account. The app removes its token when logging out, but that
-- cannot happen when the session has already expired or the phone is offline.
-- As soon as a token is attached to an account, it leaves every other account.
create or replace function public.claim_push_token()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.profiles set push_token = null
   where push_token = new.push_token and id <> new.id;
  return new;
end;
$$;

revoke execute on function public.claim_push_token() from public, anon, authenticated;

drop trigger if exists claim_push_token_trigger on public.profiles;
create trigger claim_push_token_trigger
  after insert or update of push_token on public.profiles
  for each row
  when (new.push_token is not null)
  execute function public.claim_push_token();
