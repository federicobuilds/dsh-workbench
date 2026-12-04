"""Local, synthetic-only quality comparison. Held-out labels never tune thresholds."""
import os,sys,json,hashlib,time,itertools,concurrent.futures
from pathlib import Path
from types import SimpleNamespace
import urllib.request
ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'vendor/judge'))
import original_judge as original
import advisory_decisions as candidate
# Baseline is frozen before modifying the two advisory operations, supplied explicitly.
import importlib.util
spec=importlib.util.spec_from_file_location('baseline',sys.argv[1]);baseline=importlib.util.module_from_spec(spec);spec.loader.exec_module(baseline)
cases=json.loads((ROOT/'calibration/clef-cases.json').read_text());out=Path(sys.argv[2]);out.mkdir(parents=True,exist_ok=True)
cache=out/'responses.jsonl';rows=[json.loads(line) for line in cache.read_text().splitlines()] if cache.exists() else [];existing={r['key']:r for r in rows}
keyfile=Path.home()/'.config/kilo/harness/judge/local-key';key=keyfile.read_text().strip()
def ask(state,questions):
 body={'model':'clef-flash','state':state,'questions':{k:q.model_dump() for k,q in questions.items()}}
 cachekey=hashlib.sha256(json.dumps(body,sort_keys=True).encode()).hexdigest()
 if cachekey in existing:return {k:SimpleNamespace(**v) for k,v in existing[cachekey]['answers'].items()}
 started=time.monotonic()
 request=urllib.request.Request('http://127.0.0.1:8043/v1/systemone',data=json.dumps(body).encode(),headers={'Authorization':'Bearer '+key,'Content-Type':'application/json'})
 with urllib.request.urlopen(request,timeout=70) as response:value=json.load(response)
 row={'key':cachekey,'answers':value['answers'],'elapsedMs':round((time.monotonic()-started)*1000),'model':value.get('model'),'usage':value.get('usage')}
 # Only the coordinator writes results to disk.
 pending.append(row)
 return {k:SimpleNamespace(**v) for k,v in row['answers'].items()}
# Sequential request scheduling keeps the local service responsive to real chats.
pending=[];baseline.ask=ask
results=[]
for i,case in enumerate(cases):
 state=case['state'];operation=case['operation']
 if operation=='task-organization':
  old={'objective':state['objective'],'recent':[x['text'] for x in state['conversation'] if x['role']=='user'][-3:],'draft':state['draft'],'candidates':state['candidates']}
  before=baseline.task_organization(json.dumps(old),None)
  answers=ask(state,candidate.task_questions(state,original.Noul,original.Choice));after=candidate.task_result(answers,state)
 else:
  old={'evidence':('\n'.join(x['text'] for x in state['conversation'] if x['role']=='user')+'\n'+state['evidence'][-1800:])[-3600:],'memoryTopics':[x['path'] for x in state['knownMemory']]}
  before=baseline.memory_reminder(json.dumps(old),None)
  answers=ask(state,candidate.memory_questions(state,original.Noul,original.Choice));after=candidate.memory_result(answers,state)
 result={'id':case['id'],'split':case['split'],'operation':operation,'expected':case['expected'],'before':before,'after':after,'state':state};results.append(result)
 with cache.open('a') as file:
  for row in pending:file.write(json.dumps(row)+'\n');existing[row['key']]=row
 pending.clear();(out/'scores.json').write_text(json.dumps(results,indent=2)+'\n');print(f"{i+1}/{len(cases)} {case['id']} baseline={before['decision']} candidate={after['decision']}",flush=True)
# Tune only the calibration partition using conservative weighted error, then freeze.
def task_cost(policy):
 total=0
 for r in results:
  if r['split']!='calibration' or r['operation']!='task-organization':continue
  ans={k:SimpleNamespace(noul=v) for k,v in r['after']['p'].items()};decision=candidate.task_result(ans,r['state'],{'task':policy})['decision'];want=r['expected']
  total += 0 if decision==want else (0.6 if decision=='UNSURE' else 3)
 return total
base=candidate.POLICY['task'];options=[]
for ry,rn,iy,ino,cy in itertools.product([.5,.6,.7],[.2,.3,.4],[.45,.55,.65,.75,.85],[.2,.3,.4],[.65,.75,.85]):
 policy={**base,'related_yes':ry,'related_no':rn,'independent_yes':iy,'independent_no':ino,'candidate_yes':cy}
 options.append((task_cost(policy),sum(abs(policy[k]-base[k]) for k in policy),policy))
taskpolicy=min(options,key=lambda x:(x[0],x[1]))[2]
def memory_cost(threshold):
 cost=0
 for r in results:
  if r['split']!='calibration' or r['operation']!='memory-reminder':continue
  selected={int(k.split('_')[1]) for k,v in r['after']['p'].items() if v is not None and v>=threshold};want=set(r['expected']);cost+=3*len(selected-want)+len(want-selected)
 return cost
threshold=min([.5,.55,.6,.65,.7,.75,.8,.85,.9],key=lambda x:(memory_cost(x),abs(x-.65)))
policy={'version':2,'status':'calibrated-synthetic','task':taskpolicy,'memory':{'retain_yes':threshold},'calibrationCases':16,'heldOutCases':16,'method':'Calibration labels only; 3x cost for incorrect recommendations versus missed suggestions. Prefer original thresholds on ties. Confidence is not accuracy.'}
(ROOT/'vendor/judge/advisory-policy.json').write_text(json.dumps(policy,indent=2)+'\n')
for r in results:
 answers={k:SimpleNamespace(noul=v) for k,v in r['after']['p'].items()}
 r['after']=(candidate.task_result if r['operation']=='task-organization' else candidate.memory_result)(answers,r['state'],policy)
def metrics(part,operation,version):
 subset=[r for r in results if r['split']==part and r['operation']==operation];correct=wrong=abstain=tp=fp=fn=0
 for r in subset:
  result=r[version]
  if operation=='task-organization':
   correct+=result['decision']==r['expected'];abstain+=result['decision']=='UNSURE';wrong+=result['decision'] not in ['UNSURE',r['expected']]
  else:
   actual=({i['index'] for i in result.get('items',[])} if version=='after' else (set(range(len(r['state']['items']))) if result['decision'] not in ['none','UNSURE'] else set()))
   expected=set(r['expected']);correct+=actual==expected;tp+=len(actual&expected);fp+=len(actual-expected);fn+=len(expected-actual)
 return {'cases':len(subset),'exactCorrect':correct,'wrongRecommendations':wrong,'abstentions':abstain,'truePositiveItems':tp,'falsePositiveItems':fp,'missedItems':fn}
summary={'policy':policy,'metrics':{part:{op:{v:metrics(part,op,v) for v in ['before','after']} for op in ['task-organization','memory-reminder']} for part in ['calibration','heldout']},'datasetSha256':hashlib.sha256((ROOT/'calibration/clef-cases.json').read_bytes()).hexdigest(),'limitations':'Synthetic labelled cases; held-out is separate from threshold selection, not a guarantee of future performance. Only local configured Clef inference.'}
summary['qualityGatePassed'] = all(summary['metrics']['heldout'][op]['after']['exactCorrect'] > summary['metrics']['heldout'][op]['before']['exactCorrect'] for op in ['task-organization','memory-reminder']) and summary['metrics']['heldout']['memory-reminder']['after']['falsePositiveItems'] == 0 and summary['metrics']['heldout']['task-organization']['after']['wrongRecommendations'] <= summary['metrics']['heldout']['task-organization']['before']['wrongRecommendations']
(out/'scores.json').write_text(json.dumps(results,indent=2)+'\n');(out/'summary.json').write_text(json.dumps(summary,indent=2)+'\n');print(json.dumps(summary,indent=2),flush=True)
