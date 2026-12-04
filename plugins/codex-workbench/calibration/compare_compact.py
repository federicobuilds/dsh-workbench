"""Fixed thresholds, fresh validation labels, same local service. No threshold tuning."""
import sys,json,hashlib,time,urllib.request,statistics
from pathlib import Path
from types import SimpleNamespace
ROOT=Path(__file__).resolve().parents[1];sys.path.insert(0,str(ROOT/'vendor/judge'))
import original_judge as sdk
import advisory_decisions as compact
import rich_questions as rich
cases=json.loads((ROOT/'calibration/compact-cases.json').read_text());packets=json.loads(Path(sys.argv[1]).read_text());out=Path(sys.argv[2]);out.mkdir(parents=True,exist_ok=True)
cache={}
for path in [out.parent/'clef-calibration-2026-11-26/responses.jsonl',out/'responses.jsonl']:
 if path.exists():
  for line in path.read_text().splitlines():
   row=json.loads(line);cache[row['key']]=row
key=(Path.home()/'.config/kilo/harness/judge/local-key').read_text().strip();policyHash=hashlib.sha256((ROOT/'vendor/judge/advisory-policy.json').read_bytes()).hexdigest()
def ask(state,questions):
 body={'model':'clef-flash','state':state,'questions':{k:q.model_dump() for k,q in questions.items()}};encoded=json.dumps(body,sort_keys=True);sha=hashlib.sha256(encoded.encode()).hexdigest();hit=sha in cache
 if not hit:
  start=time.monotonic();request=urllib.request.Request('http://127.0.0.1:8043/v1/systemone',data=json.dumps(body).encode(),headers={'Authorization':'Bearer '+key,'Content-Type':'application/json'})
  with urllib.request.urlopen(request,timeout=70) as response:value=json.load(response)
  row={'key':sha,'answers':value['answers'],'elapsedMs':round((time.monotonic()-start)*1000),'model':value.get('model'),'usage':value.get('usage')};cache[sha]=row
  with (out/'responses.jsonl').open('a') as file:file.write(json.dumps(row)+'\n')
 row=cache[sha];return {k:SimpleNamespace(**v) for k,v in row['answers'].items()},{'requestChars':len(encoded),'stateChars':len(json.dumps(state)),'elapsedMs':row['elapsedMs'],'cacheHit':hit}
results=[]
for case,packet in zip(cases,packets):
 row={k:case[k] for k in ['id','partition','operation','expected']}
 for label,module,state in [('rich',rich,case['state']),('compact',compact,packet['state'])]:
  operation='task' if case['operation']=='task-organization' else 'memory'
  if label=='compact' and operation=='memory':
   selected=[];costs=[];p={}
   for index,one in enumerate(packet['decisionPackets']):
    answers,cost=ask(one,module.memory_questions(one,sdk.Noul,sdk.Choice));oneResult=module.memory_result(answers,one);costs.append(cost);p['retain_'+str(index)]=oneResult['p']['retain_0']
    if oneResult['items']:selected.append({'index':index,'probability':oneResult['p']['retain_0']})
   result={'decision':'finding' if selected else 'none','schemaVersion':2,'items':selected,'p':p}
   cost={'requestChars':sum(c['requestChars'] for c in costs),'maxRequestChars':max(c['requestChars'] for c in costs),'stateChars':max(c['stateChars'] for c in costs),'elapsedMs':sum(c['elapsedMs'] for c in costs),'cacheHit':all(c['cacheHit'] for c in costs),'calls':len(costs)}
  else:
   answers,cost=ask(state,getattr(module,operation+'_questions')(state,sdk.Noul,sdk.Choice));result=getattr(module,operation+'_result')(answers,state)
  row[label]={'result':result,**cost}
 results.append(row);(out/'scores.json').write_text(json.dumps(results,indent=2)+'\n');print(case['id'],row['rich']['result']['decision'],'->',row['compact']['result']['decision'],flush=True)
def metrics(partition,operation,label):
 rows=[r for r in results if r['partition']==partition and r['operation']==operation];correct=fp=wrong=tp=miss=0
 for r in rows:
  value=r[label]['result']
  if operation=='task-organization':correct+=value['decision']==r['expected'];wrong+=value['decision'] not in ['UNSURE',r['expected']]
  else:
   chosen={x['index'] for x in value['items']};expected=set(r['expected']);correct+=chosen==expected;fp+=len(chosen-expected);tp+=len(chosen&expected);miss+=len(expected-chosen)
 return {'cases':len(rows),'exactCorrect':correct,'wrongTaskSuggestions':wrong,'falsePositiveItems':fp,'truePositiveItems':tp,'missedItems':miss,'medianRequestChars':statistics.median(r[label]['requestChars'] for r in rows),'medianElapsedMs':statistics.median(r[label]['elapsedMs'] for r in rows)}
metricsBy={part:{op:{label:metrics(part,op,label) for label in ['rich','compact']} for op in ['task-organization','memory-reminder']} for part in ['existing-regression','fresh-validation']}
gate=all(group['compact']['exactCorrect']>=group['rich']['exactCorrect'] and group['compact']['wrongTaskSuggestions']<=group['rich']['wrongTaskSuggestions'] and group['compact']['falsePositiveItems']<=group['rich']['falsePositiveItems'] for groups in metricsBy.values() for group in groups.values())
summary={'metrics':metricsBy,'qualityGatePassed':gate,'thresholdsChanged':False,'policySha256':policyHash,'casesSha256':hashlib.sha256((ROOT/'calibration/compact-cases.json').read_bytes()).hexdigest(),'limitations':'Small synthetic corpus. Existing cases are regression checks, not unseen data. Eight new validation cases were frozen before the first comparison; later candidate comparisons are regression checks, not additional unseen evaluation. Cached latencies from previous runs are descriptive, not controlled latency comparisons.'}
(out/'summary.json').write_text(json.dumps(summary,indent=2)+'\n');print(json.dumps(summary,indent=2),flush=True)
if not gate:sys.exit(2)
