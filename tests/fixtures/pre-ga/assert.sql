do $$
declare
  u uuid := '10000000-0000-0000-0000-000000000001';
  r jsonb;
begin
  assert to_regprocedure('cloud_mark_payment_paid(text,text,integer,text)') is null, 'SEC10_OLD_RPC';
  assert not has_function_privilege('anon','cloud_mark_payment_paid(text,text,integer,text,text,text)','execute')
    and not has_function_privilege('authenticated','cloud_refund_payment(text,text,text)','execute')
    and has_function_privilege('service_role','cloud_mark_payment_paid(text,text,integer,text,text,text)','execute')
    and has_table_privilege('service_role','cloud_storage_cleanup','select')
    and has_table_privilege('service_role','cloud_storage_cleanup','delete')
    and not has_table_privilege('anon','cloud_storage_cleanup','select')
    and not has_table_privilege('authenticated','cloud_storage_cleanup','select')
    and (select relrowsecurity from pg_class where oid = 'cloud_storage_cleanup'::regclass), 'SEC10_PRIVILEGES';
  assert (select count(*)=2 from cloud_payments where user_id = u), 'SEC10_ORDERS_PRESERVED';
  -- A legacy LS order has no trusted price in its native currency.
  r := cloud_mark_payment_paid('WBSOLD00002','legacy',69000,'lemonsqueezy','USD','42');
  assert r->>'reason'='invalid_payment', 'SEC10_NO_PRICE';
  insert into cloud_payments(id,user_id,provider,plan_id,code,amount_vnd,credits,currency,minimum_amount,variant_id) values
    (gen_random_uuid(),u,'lemonsqueezy','starter','WBSUSD00001',69000,300,'USD',349,'42'),
    (gen_random_uuid(),u,'lemonsqueezy','starter','WBSUSD00002',69000,300,'USD',349,'42'),
    (gen_random_uuid(),u,'lemonsqueezy','starter','WBSUSD00003',69000,300,'USD',349,'42');
  r := cloud_mark_payment_paid('WBSUSD00001','ord1',null,'lemonsqueezy','USD','42');
  assert r->>'reason'='invalid_payment' and cloud_balance(u)=0, 'SEC10_SQL_NULL';
  r := cloud_mark_payment_paid('WBSUSD00001','ord1',349,'lemonsqueezy',null,'42');
  assert r->>'reason'='invalid_payment' and cloud_balance(u)=0, 'SEC10_SQL_CURRENCY';
  r := cloud_mark_payment_paid('WBSUSD00001','ord1',349,'lemonsqueezy','USD','43');
  assert r->>'reason'='invalid_payment' and cloud_balance(u)=0, 'SEC10_SQL_VARIANT';
  r := cloud_mark_payment_paid('WBSUSD00001','ord1',348,'lemonsqueezy','USD','42');
  assert r->>'reason'='underpaid' and cloud_balance(u)=0, 'SEC10_SQL_UNDERPAY';
  r := cloud_mark_payment_paid('WBSUSD00001','ord1',349,'lemonsqueezy','USD','42');
  assert r->>'reason'='credited' and cloud_balance(u)=300, 'SEC10_SQL_USD';
  r := cloud_mark_payment_paid('WBSUSD00001','ord1',349,'lemonsqueezy','USD','42');
  assert r->>'reason'='already_paid' and cloud_balance(u)=300, 'SEC10_IDEMPOTENCY';
  r := cloud_mark_payment_paid('WBSUSD00002','ord1',349,'lemonsqueezy','USD','42');
  assert r->>'reason'='duplicate_external_id' and cloud_balance(u)=300, 'SEC10_DUPLICATE';
  r := cloud_refund_payment('WBSUSD00001','another','lemonsqueezy');
  assert r->>'reason'='external_id_mismatch' and cloud_balance(u)=300, 'SEC10_REFUND_MATCH';
  r := cloud_refund_payment('', 'ord1', 'lemonsqueezy');
  assert r->>'reason'='refunded' and cloud_balance(u)=0, 'SEC10_REFUND';
  r := cloud_refund_payment('', 'ord2', 'lemonsqueezy');
  assert r->>'reason'='recorded_external_refund', 'SEC10_TOMBSTONE';
  r := cloud_mark_payment_paid('WBSUSD00002','ord2',349,'lemonsqueezy','USD','42');
  assert r->>'reason'='already_refunded' and cloud_balance(u)=0, 'SEC10_EARLY_REFUND';
  r := cloud_mark_payment_paid('WBSOLD00001','bank',68999,'sepay','VND','');
  assert r->>'reason'='underpaid' and cloud_balance(u)=0, 'SEC10_VND_UNDERPAY';
  r := cloud_mark_payment_paid('WBSOLD00001','bank',69000,'sepay','VND','');
  assert r->>'reason'='credited' and cloud_balance(u)=300, 'SEC10_VND';
  insert into cloud_projects(id,user_id,name,data,size_bytes) values (gen_random_uuid(),u,'Example','{}',123);
  insert into cloud_assets(id,user_id,name,size_bytes,storage_path,thumb_path)
    values (gen_random_uuid(),u,'Example',100,u||'/sample.glb','user_uploads/'||u||'/thumb.png');
  assert (cloud_stats(u)->>'projects')::int=1, 'SEC10_STATS_SETUP';
  -- Auth only has permissions on auth.users, not the application's financial tables.
  set local role fixture_auth;
  delete from auth.users where id=u;
  reset role;
  assert not exists(select from cloud_users where id=u) and not exists(select from cloud_projects where user_id=u)
    and not exists(select from cloud_assets where user_id=u) and not exists(select from cloud_ledger where user_id=u),
    'SEC10_PROFILE';
  assert (select count(*)=5 from cloud_payments where user_id is null), 'SEC10_RETAIN';
  assert not exists(select from cloud_payments where meta <> '{"anonymized":true}'::jsonb), 'SEC10_SCRUB';
  assert exists(select from cloud_payments where code='WBSOLD00001' and paid_amount=69000 and currency='VND' and external_id='bank'),
    'SEC10_RECEIPT';
  assert exists(select from cloud_storage_cleanup where user_id=u and cardinality(paths)=2
    and paths @> array[u||'/sample.glb','user_uploads/'||u||'/thumb.png']), 'SEC10_MANIFEST';
  begin
    r := cloud_mark_payment_paid('WBSUSD00003','late',349,'lemonsqueezy','USD','42');
  exception when not_null_violation then
    raise exception 'SEC10_LATE_CREDIT %', sqlerrm;
  end;
  assert r->>'reason'='user_deleted' and r->>'credits'='0', 'SEC10_LATE_CREDIT';
  r := cloud_refund_payment('', 'bank', 'sepay');
  assert r->>'reason'='refunded' and r->>'credits'='0' and not exists(select from cloud_ledger), 'SEC10_LATE_REFUND';
  assert cloud_stats(null)='{"projects":0,"assets":0,"used_bytes":0}'::jsonb and cloud_balance(null)=0, 'SEC10_NULL_STATS';
  begin
    insert into cloud_users(id,email) values(u,'stale@example.invalid');
    raise exception 'SEC10_STALE_SESSION';
  exception when foreign_key_violation then null;
  end;
end;
$$;
