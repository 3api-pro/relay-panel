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
    out={'target':target,'quota_per_usd':scale,'users':[],'usage':[],'recharges':[],'groups':[],
         'review':{},'requires':['reset_credentials','map_groups','review_billing']}
    for k,v in data.items():
        if k not in ('users','usage','recharges','groups'):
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
            out[kind].append(item)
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
    print(result['target'],{k:len(result[k]) for k in ('users','usage','recharges','groups')},'Manual review required')
