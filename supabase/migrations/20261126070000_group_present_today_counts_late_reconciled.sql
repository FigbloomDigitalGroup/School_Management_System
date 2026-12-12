-- Reconciled refresh_organization_tenant_summary(p_tenant_id uuid) moved out of 20261110160000 into a forward-only migration
-- so 20261110160000_group_present_today_counts_late.sql stays identical to main.
-- Preserves FIG-1514 afternoon attendance (present_today_pm) and percentage mode ('day' vs 'session') while counting
-- both 'present' and 'late' marks (FIG-1408).

create or replace function refresh_organization_tenant_summary(p_tenant_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from tenants where id = p_tenant_id) then
    delete from organization_tenant_summary where tenant_id = p_tenant_id;
    return;
  end if;

  insert into organization_tenant_summary (
    tenant_id, organization_id, name, institution_type, higher_ed_subtype, delivery_mode, status,
    active_students, present_today, present_today_pm, fees_billed_cents, fees_collected_cents, updated_at
  )
  select
    t.id, t.organization_id, t.name, t.institution_type, t.higher_ed_subtype, t.delivery_mode, t.status,
    (select count(*) from students s where s.tenant_id = t.id and s.active),
    case when attendance_percentage_mode(t.id) = 'day' then
      (select count(*) from (
         select a.student_id from attendance a where a.tenant_id = t.id and a.taken_on = current_date and a.mark in ('present', 'late')
         union
         select p.student_id from attendance_afternoon p where p.tenant_id = t.id and p.taken_on = current_date and p.mark in ('present', 'late')) x)
    else
      (select count(*) from attendance a where a.tenant_id = t.id and a.taken_on = current_date and a.mark in ('present', 'late'))
    end,
    (select count(*) from attendance_afternoon p where p.tenant_id = t.id and p.taken_on = current_date and p.mark in ('present', 'late')),
    (select coalesce(sum(fi.total_cents), 0) from fee_invoices fi where fi.tenant_id = t.id),
    (select coalesce(sum(fi.paid_cents), 0) from fee_invoices fi where fi.tenant_id = t.id),
    now()
  from tenants t
  where t.id = p_tenant_id
  on conflict (tenant_id) do update set
    organization_id = excluded.organization_id,
    name = excluded.name,
    institution_type = excluded.institution_type,
    higher_ed_subtype = excluded.higher_ed_subtype,
    delivery_mode = excluded.delivery_mode,
    status = excluded.status,
    active_students = excluded.active_students,
    present_today = excluded.present_today,
    present_today_pm = excluded.present_today_pm,
    fees_billed_cents = excluded.fees_billed_cents,
    fees_collected_cents = excluded.fees_collected_cents,
    updated_at = now();
end $$;
