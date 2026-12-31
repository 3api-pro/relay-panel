"""Convert private JSON exports (users, usage, recharges, groups) to reviewable target records. No live writes."""
import argparse
from decimal import Decimal, Inexact, localcontext
import json
import os
from pathlib import Path
import re
from migrate import require


def number(v):
    require(re.fullmatch(r'-?\d{1,16}(?:\.\d{1,12})?',str(v)), 'Invalid amount')
    return Decimal(str(v))


def integer(v):
    n=number(v)
    require(n==int(n) and 0<=n<2**63,'Invalid integer or precision loss')
    return int(n)


def convert(data,source,scale=500000):
    forward=source=='newapi'
    require(source in ('newapi','sub2api') and integer(scale)>0,'Invalid conversion')
    target='sub2api' if forward else 'newapi'
    out={'target':target,'quota_per_usd':scale,'users':[],'usage':[],'recharges':[],'groups':[],'channels':[],'tokens':[],'plans':[],'subscriptions':[],'bills':[],
         'review':{},'requires':['reset_credentials','map_groups','review_billing']}
    for k,v in data.items():
        if k not in ('users','usage','recharges','groups','channels','tokens','plans','subscriptions','bills'):
            out['review'][k]=len(v) if isinstance(v,list) else 1
    ids=set()
    emails=set()
    usernames=set()

    def ref(row,kind):
        uid=integer(row['id'])
        key=f'{source}:{kind}:{uid}'
        require(uid and key not in ids,'Missing or duplicate ID')
        ids.add(key)
        return key

    def money(v,key):
        if forward:
            with localcontext() as ctx:
                ctx.traps[Inexact]=True
                result=(Decimal(integer(v))/scale).quantize(Decimal('0.00000001'))
                return {key:format(result,'f')}
        return {'quota':integer(number(v)*scale)}

    for u in data['users']:
        require(u.get('role') in ((1,'user') if forward else ('user',)) and not isinstance(u.get('role'),bool),
                'Only ordinary user exports are supported')
        require(not number(u.get('frozen_balance',0)) and not u.get('deleted_at') and not u.get('subscriptions'),
                'Resolve frozen, deleted and subscription records separately')
        key=ref(u,'users')
        email=u['email'].strip().lower()
        name=u.get('username') or 'u'+str(u['id'])
        require(re.fullmatch(r'[^@\s]+@[^@\s]+\.[^@\s]+',email) and email not in emails,'Invalid or duplicate email')
        require(re.fullmatch('[a-zA-Z0-9_.-]{1,20}',name) and name.lower() not in usernames,'Invalid or duplicate username')
        emails.add(email)
        usernames.add(name.lower())
        status=({1:'active',2:'disabled'} if forward else {'active':1,'disabled':2})[u['status']]
        record={'source_ref':key,'email':email,'username':name,'status':status,'role':'user' if forward else 1,
                **money(u['quota' if forward else 'balance'],'balance')}
        if forward and u.get('group'):record['source_group']=str(u['group'])
        out['users'].append(record)
    for g in data.get('groups',[]):
        out['groups'].append({'source_ref':ref(g,'groups'),'name':g['name']})
    def link(row,field,kind):
        key=f'{source}:{kind}:{integer(row[field])}'
        require(key in ids,'Unmapped '+kind)
        return key

    def attach(row,item):
        for field,kind in [('channel_id' if forward else 'account_id','channels'),
                           ('token_id' if forward else 'api_key_id','tokens'),
                           ('plan_id','plans'),('subscription_id','subscriptions'),('group_id','groups')]:
            if row.get(field):
                reference=link(row,field,kind)
                require(reference not in owners or owners[reference]==item.get('user_ref'),'Customer mismatch')
                item[kind+'_ref']=reference
        return item

    owners={}
    platforms={1:'openai',14:'anthropic',24:'gemini'}
    for row in data.get('channels',[]):
        protocol=platforms.get(integer(row['type'])) if forward else row['platform']
        require(protocol in platforms.values(),'Channel protocol requires review')
        record={'source_ref':ref(row,'channels'),'name':row['name'],'enabled':False,'credential':'replace'}
        if forward:record.update(platform=protocol,type='apikey')
        else:record.update(type={v:k for k,v in platforms.items()}[protocol])
        out['channels'].append(record)
    for row in data.get('plans',[]):
        item={'source_ref':ref(row,'plans'),'name':row['name'],'price':str(number(row['price'])),
              'currency':row['currency'],'days':integer(row['days'])}
        out['plans'].append(attach(row,item))
    for kind in ('subscriptions','tokens','bills'):
        for row in data.get(kind,[]):
            if kind=='tokens' and 'id' not in row:
                out['review']['tokens']=out['review'].get('tokens',0)+1
                continue
            key=ref(row,kind)
            item={'source_ref':key,'user_ref':link(row,'user_id','users')}
            owners[key]=item['user_ref']
            if kind=='tokens':
                item.update(name=row['name'],enabled=False,credential='reissue')
            elif kind=='subscriptions':
                item.update(plan_ref=link(row,'plan_id','plans'),start=row['start'],end=row['end'],status=row['status'])
            else:
                item.update(currency=row['currency'],amount=str(number(row['amount'])),created_at=row['created_at'],status=row['status'])
            out[kind].append(attach(row,item))
    for kind in ('usage','recharges'):
        for row in data.get(kind,[]):
            user=source+':users:'+str(integer(row['user_id']))
            require(user in ids,'Unmapped customer')
            charge='actual_cost' if kind=='usage' else 'amount'
            item={'source_ref':ref(row,kind),'user_ref':user,'created_at':row['created_at'],
                  **money(row['quota' if forward else charge],charge)}
            if kind=='usage':
                for a,b in [('model_name','model'),('prompt_tokens','input_tokens'),('completion_tokens','output_tokens')]:
                    src,dst=(a,b) if forward else (b,a)
                    item[dst]=row[src] if a=='model_name' else integer(row[src])
            else:
                item['status']=row['status']
            out[kind].append(attach(row,item))
    return out


if __name__=='__main__':
    os.umask(0o077)
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('source',choices=['newapi','sub2api'])
    p.add_argument('input',type=Path)
    p.add_argument('output',type=Path)
    p.add_argument('--quota-per-usd',type=int,default=500000)
    a=p.parse_args()
    result=convert(json.loads(a.input.read_text(),parse_float=str),a.source,a.quota_per_usd)
    with a.output.open('x') as stream:
        json.dump(result,stream,ensure_ascii=False)
    print(result['target'],{k:len(result[k]) for k in ('users','usage','recharges','groups','tokens','plans','subscriptions','bills','channels')},'Manual review required')
