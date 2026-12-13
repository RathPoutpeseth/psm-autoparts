-- OIL REWARDS (points-wallet version)
-- Run this once in Supabase: Project > SQL Editor > New query > paste > Run.
-- (Run it AFTER the customer portal and promo code files you already ran.)
-- It is safe to run again, and safe if you already ran the earlier version.
--
-- How it works:
--   * Every PAID order line of an oil part adds liters to the customer:
--       bottles x the part's "bottle size in liters". Parts with no bottle
--       size are not oil and never count.
--   * Counting starts on 2026-12-11 (table reward_settings). Older orders never count.
--   * Oil sold at the month-end Reconcile also counts, even if the order is not
--       Paid yet (the Reconcile screen records it in oil_reconcile_sales).
--   * Liters never expire. A customer's BALANCE =
--       all paid oil liters ever bought  -  liters already used by claims.
--   * The owner creates reward tiers (name, liters needed, gift).
--   * When a customer claims a tier, that tier's liters are taken off their
--     balance (the extra carries over). A claim waits for staff ("pending"),
--     then staff hand the gift over ("given") or decline it ("declined",
--     which gives the liters back).
--   * At the end of a year the owner can auto-award: each customer gets a claim
--     for the highest tier their balance reaches.

-- 1. Bottle size (in liters) on inventory parts. Empty = not oil. Examples: 0.5, 1, 4
alter table inventory
  add column if not exists bottle_liters numeric
  check (bottle_liters is null or bottle_liters > 0);

-- 2. Reward tiers (the owner creates and edits them)
create table if not exists reward_tiers (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  min_liters numeric not null check (min_liters > 0),
  gift text not null default '',
  active boolean not null default true,
  created_at timestamptz default now()
);
alter table reward_tiers enable row level security;

drop policy if exists "staff view reward tiers" on reward_tiers;
create policy "staff view reward tiers" on reward_tiers for select
  using (public.current_role() in ('owner','manager'));

drop policy if exists "owner manage reward tiers" on reward_tiers;
create policy "owner manage reward tiers" on reward_tiers for all
  using (public.current_role() = 'owner')
  with check (public.current_role() = 'owner');

-- 3. Claims: one row each time a customer (or staff) uses liters for a gift
create table if not exists reward_claims (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references customers(id) on delete cascade,
  tier_id uuid references reward_tiers(id) on delete set null,
  tier_name text not null,
  gift text,
  liters_spent numeric not null check (liters_spent > 0),
  status text not null default 'pending' check (status in ('pending','given','declined')),
  source text not null default 'customer' check (source in ('customer','staff','year-end')),
  requested_at timestamptz not null default now(),
  resolved_at timestamptz,
  resolved_by text
);
alter table reward_claims enable row level security;

-- Staff (owner/manager) see every claim; a customer sees only their own.
drop policy if exists "view reward claims" on reward_claims;
create policy "view reward claims" on reward_claims for select
  using (
    public.current_role() in ('owner','manager')
    or customer_id = public.my_customer_id()
  );

-- Only the owner/manager can delete a claim (this is "undo": the liters go back
-- to the customer). Nobody inserts or updates rows directly: it all goes through
-- the functions below, which check the balance first.
drop policy if exists "managers undo reward claims" on reward_claims;
create policy "managers undo reward claims" on reward_claims for delete
  using (public.current_role() in ('owner','manager'));

-- 3b. Oil sold during the month-end Reconcile. Reconcile lowers the quantity on the
--     order (to what is still with the customer), so the bottles that were sold are
--     recorded here. Each row = bottles sold at one reconcile, with their liters.
create table if not exists oil_reconcile_sales (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references customers(id) on delete cascade,
  order_id uuid references orders(id) on delete set null,
  part_id uuid references inventory(id) on delete set null,
  bottles numeric not null check (bottles > 0),
  liters numeric not null check (liters > 0),
  created_at timestamptz not null default now()
);
alter table oil_reconcile_sales enable row level security;

-- Staff can add rows (they reconcile at the customer's place) and see them.
-- A customer login can never read or write this table directly.
drop policy if exists "staff view oil reconcile sales" on oil_reconcile_sales;
create policy "staff view oil reconcile sales" on oil_reconcile_sales for select
  using (public.is_staff() and public.my_customer_id() is null);

drop policy if exists "staff add oil reconcile sales" on oil_reconcile_sales;
create policy "staff add oil reconcile sales" on oil_reconcile_sales for insert
  with check (public.is_staff() and public.my_customer_id() is null);

drop policy if exists "managers remove oil reconcile sales" on oil_reconcile_sales;
create policy "managers remove oil reconcile sales" on oil_reconcile_sales for delete
  using (public.current_role() in ('owner','manager') and public.my_customer_id() is null);

-- 3c. The day counting starts. Orders dated before this day (and reconcile sales
--     before it) never count, so the program starts fresh from today.
create table if not exists reward_settings (
  id int primary key default 1 check (id = 1),
  start_date date not null
);
alter table reward_settings enable row level security;  -- only the functions below read it
insert into reward_settings (id, start_date) values (1, date '2026-12-11')
  on conflict (id) do nothing;

-- 4. Internal helper: one customer's available balance in liters.
--    Not callable from the app (the functions below call it after their checks).
create or replace function public._oil_balance_of(p_customer uuid)
returns numeric
language sql security definer stable set search_path = public as $$
  select coalesce((
           select sum(oi.qty * i.bottle_liters)
           from orders o
           join order_items oi on oi.order_id = o.id
           join inventory i on i.id = oi.part_id
           where o.customer_id = p_customer and o.status = 'Paid' and i.bottle_liters is not null
             and o.order_date >= (select start_date from reward_settings where id = 1)
         ), 0)
       + coalesce((select sum(s.liters) from oil_reconcile_sales s where s.customer_id = p_customer
         and s.created_at >= (select start_date from reward_settings where id = 1)), 0)
       - coalesce((
           select sum(c.liters_spent) from reward_claims c
           where c.customer_id = p_customer and c.status in ('pending','given')
         ), 0);
$$;
revoke all on function public._oil_balance_of(uuid) from public, anon, authenticated;

-- 5. Balances. Staff see every customer; a customer-linked login ALWAYS sees only
--    its own row, even if an old staff record was left behind on it.
create or replace function public.oil_balances()
returns table(customer_id uuid, earned numeric, spent numeric, balance numeric, bottles bigint)
language sql security definer stable set search_path = public as $$
  with bought as (
    -- bottles still on PAID orders
    select o.customer_id, oi.qty * i.bottle_liters as liters, oi.qty as bottles
    from orders o
    join order_items oi on oi.order_id = o.id
    join inventory i on i.id = oi.part_id
    where i.bottle_liters is not null and o.status = 'Paid' and o.customer_id is not null
      and o.order_date >= (select start_date from reward_settings where id = 1)
    union all
    -- bottles sold during a month-end reconcile
    select s.customer_id, s.liters, s.bottles
    from oil_reconcile_sales s
    where s.created_at >= (select start_date from reward_settings where id = 1)
  ), earned as (
    select b.customer_id, sum(b.liters) as liters, sum(b.bottles) as bottles
    from bought b
    group by b.customer_id
  ), used as (
    select c.customer_id, sum(c.liters_spent) as liters
    from reward_claims c where c.status in ('pending','given')
    group by c.customer_id
  )
  select e.customer_id,
         e.liters::numeric,
         coalesce(u.liters, 0)::numeric,
         (e.liters - coalesce(u.liters, 0))::numeric,
         e.bottles::bigint
  from earned e
  left join used u on u.customer_id = e.customer_id
  where (public.is_staff() and public.my_customer_id() is null)
     or e.customer_id = public.my_customer_id();
$$;
revoke all on function public.oil_balances() from public, anon;
grant execute on function public.oil_balances() to authenticated;

-- 6. The active reward tiers, as a customer should see them.
create or replace function public.public_reward_tiers()
returns table(id uuid, name text, min_liters numeric, gift text)
language sql security definer stable set search_path = public as $$
  select t.id, t.name, t.min_liters, t.gift
  from reward_tiers t where t.active order by t.min_liters;
$$;
revoke all on function public.public_reward_tiers() from public, anon;
grant execute on function public.public_reward_tiers() to authenticated;

-- 7. A customer taps "Claim". Liters are taken off straight away (so the same
--    liters can't be claimed twice) and staff are asked to hand over the gift.
create or replace function public.claim_reward(p_tier_id uuid)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  cid uuid := public.my_customer_id();
  t record;
  new_id uuid;
begin
  if cid is null then
    raise exception 'This login is not linked to a customer account.';
  end if;
  perform 1 from customers where id = cid for update;  -- stops two taps at once
  select * into t from reward_tiers where id = p_tier_id and active;
  if t is null then
    raise exception 'That reward is not available.';
  end if;
  if public._oil_balance_of(cid) < t.min_liters then
    raise exception 'Not enough oil liters yet for this reward.';
  end if;
  insert into reward_claims (customer_id, tier_id, tier_name, gift, liters_spent, status, source)
  values (cid, t.id, t.name, t.gift, t.min_liters, 'pending', 'customer')
  returning id into new_id;
  return new_id;
end;
$$;
revoke all on function public.claim_reward(uuid) from public, anon;
grant execute on function public.claim_reward(uuid) to authenticated;

-- 8. Staff give a gift straight away (the customer asked in person).
create or replace function public.staff_give_reward(p_customer uuid, p_tier uuid)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  t record;
  new_id uuid;
begin
  if not (public.current_role() in ('owner','manager') and public.my_customer_id() is null) then
    raise exception 'Only the owner or a manager can do this.';
  end if;
  perform 1 from customers where id = p_customer for update;
  select * into t from reward_tiers where id = p_tier and active;
  if t is null then
    raise exception 'That reward is not available.';
  end if;
  if public._oil_balance_of(p_customer) < t.min_liters then
    raise exception 'This customer does not have enough oil liters for that reward.';
  end if;
  insert into reward_claims (customer_id, tier_id, tier_name, gift, liters_spent, status, source, resolved_at, resolved_by)
  values (p_customer, t.id, t.name, t.gift, t.min_liters, 'given', 'staff', now(),
          (select email from profiles where id = auth.uid()))
  returning id into new_id;
  return new_id;
end;
$$;
revoke all on function public.staff_give_reward(uuid, uuid) from public, anon;
grant execute on function public.staff_give_reward(uuid, uuid) to authenticated;

-- 9. Staff answer a waiting claim: 'given' (gift handed over) or 'declined'
--    (the liters go back to the customer).
create or replace function public.resolve_reward_claim(p_claim uuid, p_status text)
returns void
language plpgsql security definer set search_path = public as $$
begin
  if not (public.current_role() in ('owner','manager') and public.my_customer_id() is null) then
    raise exception 'Only the owner or a manager can do this.';
  end if;
  if p_status not in ('given','declined') then
    raise exception 'Status must be given or declined.';
  end if;
  update reward_claims
     set status = p_status, resolved_at = now(),
         resolved_by = (select email from profiles where id = auth.uid())
   where id = p_claim and status = 'pending';
  if not found then
    raise exception 'That claim is no longer waiting.';
  end if;
end;
$$;
revoke all on function public.resolve_reward_claim(uuid, text) from public, anon;
grant execute on function public.resolve_reward_claim(uuid, text) to authenticated;

-- 10. Year-end auto-award (owner only): every customer whose balance reaches a
--     tier gets one claim for the HIGHEST tier they reach. The liters are taken
--     off and staff hand the gifts over from the Rewards page.
create or replace function public.award_year_end()
returns table(award_customer_id uuid, award_tier text)
language plpgsql security definer set search_path = public as $$
declare
  r record;
  t record;
begin
  if not (public.current_role() = 'owner' and public.my_customer_id() is null) then
    raise exception 'Only the owner can do this.';
  end if;
  for r in select b.customer_id as cid, b.balance as bal from public.oil_balances() b loop
    select * into t from reward_tiers
      where active and min_liters <= r.bal
      order by min_liters desc limit 1;
    if t is not null then
      insert into reward_claims (customer_id, tier_id, tier_name, gift, liters_spent, status, source)
      values (r.cid, t.id, t.name, t.gift, t.min_liters, 'pending', 'year-end');
      award_customer_id := r.cid;
      award_tier := t.name;
      return next;
    end if;
  end loop;
end;
$$;
revoke all on function public.award_year_end() from public, anon;
grant execute on function public.award_year_end() to authenticated;
