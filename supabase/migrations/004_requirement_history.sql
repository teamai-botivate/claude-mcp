-- 004: original vs amended (corrigendum) history of every effective requirement.
-- One row per CURRENTLY EFFECTIVE requirement, with the full chain of earlier
-- versions it replaced (oldest first), so the amendment can be shown side by side.

create or replace view public.v_requirement_history as
with recursive chain as (
  select r.id as effective_id, r.id as version_id, r.supersedes_id, 0 as depth
  from public.tender_requirements r
  where r.is_effective
  union all
  select ch.effective_id, p.id, p.supersedes_id, ch.depth + 1
  from chain ch
  join public.tender_requirements p on p.id = ch.supersedes_id
  where ch.depth < 20            -- guards against a bad supersedes loop
),
prev as (
  select
    ch.effective_id,
    count(*)                                            as versions_replaced,
    (array_agg(v.requirement_text order by ch.depth desc))[1] as original_text,
    (array_agg(v.value_inr        order by ch.depth desc))[1] as original_value_inr,
    (array_agg(v.value_json       order by ch.depth desc))[1] as original_value_json,
    (array_agg(v.page_number      order by ch.depth desc))[1] as original_page,
    (array_agg(v.quote            order by ch.depth desc))[1] as original_quote,
    (array_agg(v.quote_verified   order by ch.depth desc))[1] as original_quote_verified,
    jsonb_agg(
      jsonb_build_object(
        'version_id',       v.id,
        'source',           v.source,
        'corrigendum',      c.number,
        'requirement_text', v.requirement_text,
        'value_inr',        v.value_inr,
        'value_json',       v.value_json,
        'page_number',      v.page_number,
        'quote',            v.quote,
        'quote_verified',   v.quote_verified
      ) order by ch.depth desc
    )                                                   as earlier_versions
  from chain ch
  join public.tender_requirements v on v.id = ch.version_id
  left join public.corrigenda c on c.id = v.corrigendum_id
  where ch.depth > 0
  group by ch.effective_id
)
select
  cur.tender_id,
  cur.kind,
  cur.package_code,
  cur.label,
  cur.id                       as effective_id,
  (p.effective_id is not null) as is_amended,
  c.number                     as amended_by,
  p.original_text,
  p.original_value_inr,
  p.original_value_json,
  p.original_page,
  p.original_quote,
  p.original_quote_verified,
  cur.requirement_text         as effective_text,
  cur.value_inr                as effective_value_inr,
  cur.value_json               as effective_value_json,
  cur.source                   as effective_source,
  cur.page_number              as effective_page,
  cur.quote                    as effective_quote,
  cur.quote_verified           as effective_quote_verified,
  coalesce(p.versions_replaced, 0) as versions_replaced,
  p.earlier_versions
from public.tender_requirements cur
left join public.corrigenda c on c.id = cur.corrigendum_id
left join prev p on p.effective_id = cur.id
where cur.is_effective;

alter view public.v_requirement_history set (security_invoker = true);
