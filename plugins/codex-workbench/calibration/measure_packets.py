"""Paired uncached HTTP measurements of actual old/new adapter packets."""
import sys,json,time,statistics,urllib.request
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1];sys.path.insert(0,str(ROOT/'vendor/judge'))
import original_judge as sdk
import advisory_decisions as decisions
packets=json.loads(Path(sys.argv[1]).read_text());out=Path(sys.argv[2]);key=(Path.home()/'.config/kilo/harness/judge/local-key').read_text().strip();rows=[]
for operation,profile in [('memory','rich'),('memory','compact'),('memory','compact'),('memory','rich'),('task','rich'),('task','compact')]:
 state=packets[operation][profile];questions=getattr(decisions,operation+'_questions')(state,sdk.Noul,sdk.Choice);body={'model':'clef-flash','state':state,'questions':{k:q.model_dump() for k,q in questions.items()}};wire=json.dumps(body).encode()
 start=time.monotonic();request=urllib.request.Request('http://127.0.0.1:8043/v1/systemone',data=wire,headers={'Authorization':'Bearer '+key,'Content-Type':'application/json'})
 with urllib.request.urlopen(request,timeout=75) as response:value=json.load(response)
 from types import SimpleNamespace
 answers={k:SimpleNamespace(**v) for k,v in value['answers'].items()};result=getattr(decisions,operation+'_result')(answers,state)
 row={'operation':operation,'profile':profile,'stateChars':len(json.dumps(state)),'requestBytes':len(wire),'elapsedMs':round((time.monotonic()-start)*1000),'result':result,'usage':value.get('usage')};rows.append(row);print(operation,profile,row['elapsedMs'],result['decision'],len(result.get('items',[])),flush=True);out.write_text(json.dumps({'runs':rows},indent=2)+'\n')
summary={op:{profile:{'medianElapsedMs':statistics.median(r['elapsedMs'] for r in rows if r['operation']==op and r['profile']==profile),'stateChars':next(r['stateChars'] for r in rows if r['operation']==op and r['profile']==profile),'requestBytes':next(r['requestBytes'] for r in rows if r['operation']==op and r['profile']==profile)} for profile in ['rich','compact']} for op in ['task','memory']}
quality={}
for op in ['task','memory']:
 compared={}
 for profile in ['rich','compact']:
  state=packets[op][profile];result=next(r['result'] for r in rows if r['operation']==op and r['profile']==profile)
  if op=='task':compared[profile]={'correct':result['decision']=='stay','decision':result['decision']}
  else:
   expected={i for i,x in enumerate(state['items']) if x['role']=='assistant'};actual={x['index'] for x in result['items']};compared[profile]={'truePositiveItems':len(actual&expected),'falsePositiveItems':len(actual-expected),'missedItems':len(expected-actual),'expectedItems':len(expected)}
 quality[op]=compared
report={'runs':rows,'summary':summary,'quality':quality,'method':'Same local service, no client response cache; balanced ABBA memory order, one task pair. Synthetic actual adapter-produced packets, not full chat transcripts. Small timing sample, not a general latency guarantee.'};out.write_text(json.dumps(report,indent=2)+'\n');print(json.dumps({'summary':summary,'quality':quality},indent=2),flush=True)
