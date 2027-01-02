-- Bind publication, subscription and local direction ('primary' or 'standby').
-- The isolated test ledger is not a billing table.
with pub as (
  select p.pubname, t.schemaname, t.tablename, c.oid,
    c.relreplident='f' or
    (c.relreplident='d' and exists(select from pg_index where indrelid=c.oid and indisprimary and indisvalid)) or
    (c.relreplident='i' and exists(select from pg_index where indrelid=c.oid and indisreplident and indisvalid)) as identified,
    json_build_array(t.schemaname,t.tablename,t.attnames)::text as signature
  from pg_publication p join pg_publication_tables t using(pubname)
  join pg_namespace n on n.nspname=t.schemaname
  join pg_class c on c.relnamespace=n.oid and c.relname=t.tablename
  where p.pubname=$1 and t.rowfilter is null and p.pubinsert and p.pubupdate and p.pubdelete and p.pubtruncate
), incoming as (
  select * from pg_subscription where subname=$2 and subslotname=$2 and subpublications=array[$2]::text[]
   and subdbid=(select oid from pg_database where datname=current_database())
), covered as (
  select srrelid,srsubstate from pg_subscription_rel where srsubid=(select oid from incoming)
)
select json_build_object(
 'database',current_database(),'system',(select system_identifier::text from pg_control_system()),
 'at',floor(extract(epoch from clock_timestamp())*1000)::bigint,'level',current_setting('wal_level'),
 'appWriters',(select count(*) from pg_roles r where r.rolcanlogin and r.rolname<>current_user and
    has_database_privilege(r.oid,current_database(),'CONNECT') and
    (r.rolsuper or exists(select from pub where has_table_privilege(r.oid,pub.oid,'INSERT,UPDATE,DELETE,TRUNCATE')))),
 'publication',(select pubname from pub limit 1),'subscription',s.subname,'origin',s.suborigin,
 'slot',l.slot_name,'active',l.active,'enabled',s.subenabled,
 'healthy',l.wal_status in ('reserved','extended') and exists(
    select from pg_stat_subscription where subid=s.oid and relid is null and pid is not null
       and last_msg_receipt_time between now()-interval '90 seconds' and clock_timestamp()+interval '5 seconds'),
 'errors',stats.apply_error_count+stats.sync_error_count,
 'ready',(select count(*) from covered join pub on pub.oid=srrelid where srsubstate='r'),
 'total',(select count(*) from covered),'published',(select count(*) from pub),
 'identities',(select count(*) from pub where identified),
 'lag',pg_wal_lsn_diff(pg_current_wal_lsn(),l.confirmed_flush_lsn)::text,
 'manifest',(select encode(sha256(convert_to(string_agg(signature,E'\n' order by signature collate "C"),'UTF8')),'hex') from pub),
 'sent',(select nonce from relay_probe.receipts where direction=$3),
 'received',(select nonce from relay_probe.receipts where direction=case $3 when 'primary' then 'standby' else 'primary' end)
) as evidence
from incoming s join pg_stat_subscription_stats stats on stats.subid=s.oid
join pg_replication_slots l on l.slot_name=$1 and l.database=current_database() and l.plugin='pgoutput';
