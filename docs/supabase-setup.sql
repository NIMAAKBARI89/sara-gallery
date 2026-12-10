-- Sara Gallery shared cloud database setup
-- Run this file in Supabase Dashboard > SQL Editor.

create table if not exists public.products (
  id bigint primary key,
  name text not null,
  price numeric(12,0) not null default 0 check (price >= 0),
  category text not null,
  image_url text,
  description text default '',
  updated_at timestamptz not null default now()
);

create table if not exists public.admin_users (
  user_id uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

alter table public.products enable row level security;
alter table public.admin_users enable row level security;

drop policy if exists "Anyone can view products" on public.products;
create policy "Anyone can view products" on public.products
  for select using (true);

drop policy if exists "Admins can insert products" on public.products;
create policy "Admins can insert products" on public.products
  for insert to authenticated
  with check (exists (select 1 from public.admin_users a where a.user_id = auth.uid()));

drop policy if exists "Admins can update products" on public.products;
create policy "Admins can update products" on public.products
  for update to authenticated
  using (exists (select 1 from public.admin_users a where a.user_id = auth.uid()))
  with check (exists (select 1 from public.admin_users a where a.user_id = auth.uid()));

drop policy if exists "Admins can delete products" on public.products;
create policy "Admins can delete products" on public.products
  for delete to authenticated
  using (exists (select 1 from public.admin_users a where a.user_id = auth.uid()));

-- Public image URLs for storefront; only authenticated admins may upload/update/delete.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('product-images', 'product-images', true, 10485760, array['image/jpeg','image/png','image/webp'])
on conflict (id) do update set public = true, file_size_limit = 10485760;

drop policy if exists "Public can view product images" on storage.objects;
create policy "Public can view product images" on storage.objects
  for select using (bucket_id = 'product-images');

drop policy if exists "Admins can upload product images" on storage.objects;
create policy "Admins can upload product images" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'product-images' and exists (select 1 from public.admin_users a where a.user_id = auth.uid()));

drop policy if exists "Admins can update product images" on storage.objects;
create policy "Admins can update product images" on storage.objects
  for update to authenticated
  using (bucket_id = 'product-images' and exists (select 1 from public.admin_users a where a.user_id = auth.uid()))
  with check (bucket_id = 'product-images' and exists (select 1 from public.admin_users a where a.user_id = auth.uid()));

drop policy if exists "Admins can delete product images" on storage.objects;
create policy "Admins can delete product images" on storage.objects
  for delete to authenticated
  using (bucket_id = 'product-images' and exists (select 1 from public.admin_users a where a.user_id = auth.uid()));

-- Seed the initial products once. The first product intentionally has no image yet.
insert into public.products (id,name,price,category,image_url,description) values
(1,'گردنبند کریستال و منجوق',137000,'گردنبند',null,'گردنبند دست‌ساز با کریستال و منجوق.'),
(2,'سرکلیدی توت‌فرنگی کریستالی',50000,'سرکلیدی','assets/1000062804.jpg','سرکلیدی دست‌ساز با مهره‌های کریستالی قرمز.'),
(3,'گوشواره شکوفه صورتی',42000,'گوشواره','assets/1000062805.jpg','گوشواره ظریف با شکوفه‌های مهره‌ای صورتی.'),
(4,'دستبند شکوفه صورتی',85000,'دستبند','assets/1000062806.jpg','دستبند دست‌ساز با گل‌های صورتی و یاسی.'),
(5,'دستبند رویای سبز',99000,'دستبند','assets/1000062807.jpg','دستبند بافت سبز و مهره‌های براق.'),
(6,'چارم، آویز دوربین',185000,'آویز','assets/1000062808.jpg','آویز فانتزی دوربین با جزئیات ظریف.'),
(7,'گردنبند ستاره',75000,'گردنبند','assets/1000062809.jpg','گردنبند ظریف با آویز ستاره‌ای دست‌ساز.'),
(8,'گردنبند شکوفه صورتی',147000,'گردنبند','assets/1000062810.jpg','گردنبند زنجیری با شکوفه‌های صورتی و یاسی.'),
(9,'گردنبند چوبی با آویز سبیل',189000,'گردنبند','assets/1000062811.jpg','گردنبند مهره چوبی با آویز سبیل.'),
(10,'سرکلیدی انار',150000,'سرکلیدی','assets/1000062812.jpg','سرکلیدی انار با مهره‌های کریستالی قرمز.')
on conflict (id) do nothing;

-- Enable realtime updates for storefront tabs (safe to run once).
do $$ begin
  alter publication supabase_realtime add table public.products;
exception when duplicate_object then null;
end $$;
