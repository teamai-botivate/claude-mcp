-- 002: fixes found by the Supabase advisor / review after 001

-- 1. pin the search_path of the trigger function (advisor: function_search_path_mutable)
create or replace function public.set_updated_at() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end $$;

-- 2. updated_at triggers that 001 forgot
drop trigger if exists company_profile_updated_at on public.company_profile;
create trigger company_profile_updated_at before update on public.company_profile
  for each row execute function public.set_updated_at();

drop trigger if exists work_orders_updated_at on public.work_orders;
create trigger work_orders_updated_at before update on public.work_orders
  for each row execute function public.set_updated_at();
