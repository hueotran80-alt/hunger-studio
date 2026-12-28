-- Pre-migration state. Keep existing orders and a profile without an Auth row.
insert into auth.users(id) values ('10000000-0000-0000-0000-000000000001');
insert into public.cloud_users(id,email) values
  ('10000000-0000-0000-0000-000000000001','billing@example.invalid');
insert into public.cloud_payments(id,user_id,provider,plan_id,code,amount_vnd,credits,meta) values
  ('21000000-0000-0000-0000-000000000001','10000000-0000-0000-0000-000000000001',
   'sepay','starter','WBSOLD00001',69000,300,'{"email":"billing@example.invalid","other":{"payer":"Alice"}}'),
  ('21000000-0000-0000-0000-000000000002','10000000-0000-0000-0000-000000000001',
   'lemonsqueezy','starter','WBSOLD00002',69000,300,'{"email":"billing@example.invalid"}');
