// Keep trade numbers and account identities inside the database clients.
// A missing or conflicting match must never authorize a new credit.
export async function checkCredits(source, target) {
  const {rows}=await source.query(`select t.trade_no, t.money::numeric::text money,
    lower(trim(u.email)) email, count(*) over(partition by t.trade_no) copies
    from top_ups t join users u on t.user_id=u.id
    where u.role=1 and u.deleted_at is null and t.status='success'`);
  const result={paid:rows.length,existing:0,missing:0,conflict:0};
  for(const p of rows) {
    if(!p.trade_no?.trim() || !p.email?.includes('@') || String(p.copies)!=='1'){
      result.conflict++;
      continue;
    }
    const {rows:matches}=await target.query(`select o.status='COMPLETED' and
      o.pay_amount=$1::numeric and lower(trim(u.email))=$2 and
      u.deleted_at is null and u.role='user' and o.refund_amount=0 as consistent
      from payment_orders o join users u on u.id=o.user_id
      where o.out_trade_no=$3 or o.payment_trade_no=$3 limit 2`,[p.money,p.email,p.trade_no]);
    if(!matches.length) result.missing++;
    else if(matches.length===1 && matches[0].consistent===true) result.existing++;
    else result.conflict++;
  }
  return result;
}
