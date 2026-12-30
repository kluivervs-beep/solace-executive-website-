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
