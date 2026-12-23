-- Some requirement rows are conditions about HOW proof must look (format, language,
-- issuer type), not a figure we can pass or fail. They must not hold the overall
-- eligibility status at "Under Review". Claude marks them is_criterion = false.
alter table public.tender_requirements
  add column if not exists is_criterion boolean not null default true;

comment on column public.tender_requirements.is_criterion is
  'false = format/condition rule with no pass-fail figure; ignored by v_eligibility_summary';

create or replace view public.v_eligibility_summary as
select
  r.tender_id,
  r.kind,
  count(*)                                             as requirements,
  count(*) filter (where e.status = 'Fail')            as failed,
  count(*) filter (where e.status in ('Under Review') or e.id is null or e.status = 'Pending') as unresolved,
  count(*) filter (where e.status = 'Pass')            as passed,
  case
    when count(*) filter (where e.status = 'Fail') > 0 then 'Fail'
    when count(*) filter (where e.id is null or e.status in ('Under Review','Pending')) > 0 then 'Under Review'
    else 'Pass'
  end                                                  as status
from public.tender_requirements r
left join public.eligibility_results e on e.requirement_id = r.id
where r.is_effective
  and r.is_criterion
  and r.kind in ('turnover','experience','net_worth','technical')
group by r.tender_id, r.kind;

alter view public.v_eligibility_summary set (security_invoker = true);
