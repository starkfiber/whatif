import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {planHarness,runHarness,verifyHarness,harnessScenarios} from '../src/harness.mjs';
const python=execFileSync('/usr/bin/python3',['-c','import os,sys;print(os.path.realpath(sys.executable))'],{encoding:'utf8'}).trim();
async function fixture(t,code='print("{}")'){
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'whatif-harness-')));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const source=path.join(root,'source');await fs.mkdir(path.join(source,'bastion'),{recursive:true});
 await fs.writeFile(path.join(source,'bastion/__init__.py'),'');await fs.writeFile(path.join(source,'bastion/__main__.py'),code);
 return {root,source,out:path.join(root,'case')};
}
test('harness plan pins source and interpreter without executing; exclusive directories',async t=>{
 const f=await fixture(t,'raise RuntimeError("must not run while planning")');const p=await planHarness({...f,python});
 assert.equal(p.execution,'not-started');assert.equal(p.scenarios,harnessScenarios.length);await assert.rejects(fs.stat(path.join(f.out,'run-start.json')),{code:'ENOENT'});
 await assert.rejects(planHarness({...f,python}),{code:'EEXIST'});
});
test('harness acknowledgement, digest and changed source are refused before execution',async t=>{
 const f=await fixture(t);const p=await planHarness({...f,python});
 await assert.rejects(runHarness(f.out,{ackSource:'wrong',digest:p.digest}),/acknowledgement/);
 await assert.rejects(runHarness(f.out,{ackSource:f.source,digest:'0'.repeat(64)}),/digest/);
 await fs.appendFile(path.join(f.source,'bastion/__main__.py'),'\n# changed');
 await assert.rejects(runHarness(f.out,{ackSource:f.source,digest:p.digest}),/pins changed/);
 await assert.rejects(fs.stat(path.join(f.out,'run-start.json')),{code:'ENOENT'});
});
test('malformed CLI output is failed evidence, never success; used case cannot restart',async t=>{
 const f=await fixture(t,'print("not-json")');const p=await planHarness({...f,python});
 const r=await runHarness(f.out,{ackSource:f.source,digest:p.digest});assert.equal(r.failed,1);assert.equal(r.unknown,6);
 const v=await verifyHarness(f.out);assert(v.integrityVerified);assert(!v.passed);
 await assert.rejects(runHarness(f.out,{ackSource:f.source,digest:p.digest}),{code:'EEXIST'});
 await fs.appendFile(path.join(f.out,'results.json'),' ');await assert.rejects(verifyHarness(f.out),/hash mismatch/);
});
test('harness rejects mutated oracles and output overflow remains bounded verifiable failure',async t=>{
 const f=await fixture(t,'print("x"*100000)');await planHarness({...f,python});
 const file=path.join(f.out,'plan.json'),plan=JSON.parse(await fs.readFile(file));
 plan.scenarios=['claim-success'];await fs.writeFile(file,JSON.stringify(plan));
 await assert.rejects(runHarness(f.out,{ackSource:f.source,digest:'x'}),/oracles/);
 plan.scenarios=harnessScenarios;plan.budgets.maxOutputBytes=1024;await fs.writeFile(file,JSON.stringify(plan,null,2)+'\n');
 const {createHash}=await import('node:crypto');const digest=createHash('sha256').update(await fs.readFile(file)).digest('hex');
 const r=await runHarness(f.out,{ackSource:f.source,digest});assert(r.outputBytes<=1024);assert.equal(r.failed,1);assert.match(r.outcomes[0].error,/output budget/);assert.equal((await verifyHarness(f.out)).passed,false);
});
test('real Bastion campaign covers all fixed local CLI invariants',{skip:!process.env.WHATIF_BASTION_SOURCE},async t=>{
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'whatif-real-harness-')));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const source=await fs.realpath(process.env.WHATIF_BASTION_SOURCE),out=path.join(root,'case');const p=await planHarness({source,python,out});
 const r=await runHarness(out,{ackSource:source,digest:p.digest});assert.equal(r.failed,0,JSON.stringify(r.outcomes));assert.equal(r.passed,7);assert.equal(r.unknown,0);
 assert.equal((await verifyHarness(out)).passed,true);
});
test('fresh verification rechecks observed assertions even when summary and hashes are rewritten',{skip:!process.env.WHATIF_BASTION_SOURCE},async t=>{
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'whatif-oracle-check-')));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const source=await fs.realpath(process.env.WHATIF_BASTION_SOURCE),out=path.join(root,'case');const p=await planHarness({source,python,out});await runHarness(out,{ackSource:source,digest:p.digest});
 const {createHash}=await import('node:crypto'),hash=s=>createHash('sha256').update(s).digest('hex');
 const evidence=JSON.parse(await fs.readFile(path.join(out,'command-evidence.json'))),results=JSON.parse(await fs.readFile(path.join(out,'results.json')));
 const changed=JSON.parse(evidence[2].stdout);changed.receipt.outputs.sum=999;evidence[2].stdout=JSON.stringify(changed);evidence[2].stdoutBase64=Buffer.from(evidence[2].stdout).toString('base64');results.trace[2].stdoutSha256=hash(evidence[2].stdout);results.outputBytes=evidence.reduce((n,s)=>n+Buffer.from(s.stdoutBase64,'base64').length+Buffer.from(s.stderrBase64,'base64').length,0);
 for(const [name,value]of [['command-evidence.json',evidence],['results.json',results]])await fs.writeFile(path.join(out,name),JSON.stringify(value,null,2)+'\n');
 const index=JSON.parse(await fs.readFile(path.join(out,'evidence-index.json')));
 for(const name of Object.keys(index.files))index.files[name]=hash(await fs.readFile(path.join(out,name)));
 await fs.writeFile(path.join(out,'evidence-index.json'),JSON.stringify(index,null,2)+'\n');
 await assert.rejects(verifyHarness(out),/Retained scenario oracle failed/);
});

test('retained invalid UTF-8 output keeps exact raw byte accounting and a failed outcome',async t=>{
 const f=await fixture(t,"import os;os.write(1,b'\\xff\\xfe')");const p=await planHarness({...f,python});
 const r=await runHarness(f.out,{ackSource:f.source,digest:p.digest});assert.equal(r.outputBytes,2);assert.equal(r.failed,1);
 const evidence=JSON.parse(await fs.readFile(path.join(f.out,'command-evidence.json')));assert.equal(evidence[0].stdoutBase64,'//4=');
 assert.equal((await verifyHarness(f.out)).passed,false);
});
test('fresh verifier binds complete real protocol, resource counters and failed stop ordering',{skip:!process.env.WHATIF_BASTION_SOURCE},async t=>{
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'whatif-protocol-check-')));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const source=await fs.realpath(process.env.WHATIF_BASTION_SOURCE),out=path.join(root,'case');const p=await planHarness({source,python,out});
 assert.equal((await runHarness(out,{ackSource:source,digest:p.digest})).passed,7);
 const {createHash}=await import('node:crypto'),hash=s=>createHash('sha256').update(s).digest('hex');
 const originalEvidence=await fs.readFile(path.join(out,'command-evidence.json'),'utf8'),originalResults=await fs.readFile(path.join(out,'results.json'),'utf8');
 const refresh=(e,r)=>{r.commands=e.length;r.trace=e.map((s,i)=>({evidence:i,command:s.args[0]+(s.args[1]?' '+s.args[1]:''),exitCode:s.exitCode,stdoutSha256:hash(s.stdout),stderrSha256:hash(s.stderr),error:s.error}));};
 const cases=[
  ['wrong approved run',(e,r)=>{e[1].args[1]='different_run';refresh(e,r);},/command binding/],
  ['wrong workspace',e=>{e[1].workspace='unapproved-refused';},/command binding/],
  ['extra arguments',e=>{e[2].args.push('--ignored');},/command binding/],
  ['wrong workflow source',(e,r)=>{e[0].args[1]='unreviewed.json';refresh(e,r);},/command binding/],
  ['wrong digest',e=>{e[2].args[2]='0'.repeat(64);},/command binding/],
  ['wrong progress cursor',e=>{e[6].args[2]='foreign';},/command binding/],
  ['ambiguous foreign workspace',e=>{e[15].workspace='other';},/command binding/],
  ['wrong report identity',e=>{e[19].args[2]='different_task';},/command binding/],
  ['wrong mission identity',e=>{e[22].args[2]='different_mission';},/command binding/],
  ['extra successful command',(e,r)=>{e.push(structuredClone(e.at(-1)));refresh(e,r);r.outputBytes+=Buffer.from(e.at(-1).stdoutBase64,'base64').length+Buffer.from(e.at(-1).stderrBase64,'base64').length;},/extra command evidence/],
  ['missing successful command',(e,r)=>{const last=e.pop();refresh(e,r);r.outputBytes-=Buffer.from(last.stdoutBase64,'base64').length+Buffer.from(last.stderrBase64,'base64').length;},/incomplete or extra/],
  ['false output byte count',(e,r)=>{r.outputBytes--;},/output byte count/],
  ['negative byte count',(e,r)=>{r.outputBytes=-1;},/nonnegative counter/],
  ['fractional command count',(e,r)=>{r.commands=1.5;},/nonnegative counter/],
  ['negative coverage',(e,r)=>{r.executed=-1;},/nonnegative counter/],
  ['malformed outcomes',(e,r)=>{r.outcomes=null;},/coverage range/],
  ['success after failed outcome',(e,r)=>{r.outcomes[0].status='failed';r.outcomes[0].error='stop';r.passed--;r.failed++;},/stop ordering/],
  ['mismatched trace error',(e,r)=>{r.trace[0].error='hidden timeout';},/trace mismatch/],
  ['mismatched trace command',(e,r)=>{r.trace[0].command='publish';},/trace mismatch/],
  ['successful scenario with command error',(e,r)=>{e[2].error='timeout';refresh(e,r);},/execution error/],
  ['null command evidence',e=>{e[0]=null;},/Malformed command evidence/],
  ['noncanonical raw bytes',e=>{e[0].stdoutBase64+='\n';},/Raw command bytes mismatch/],
  ['missing raw bytes',e=>{delete e[0].stdoutBase64;},/Raw command bytes missing/]
 ];
 for(const [name,mutate,pattern]of cases)await t.test(name,async()=>{
  const evidence=JSON.parse(originalEvidence),results=JSON.parse(originalResults);mutate(evidence,results);
  for(const [name,value]of [['command-evidence.json',evidence],['results.json',results]])await fs.writeFile(path.join(out,name),JSON.stringify(value,null,2)+'\n');
  const index=JSON.parse(await fs.readFile(path.join(out,'evidence-index.json')));for(const name of Object.keys(index.files))index.files[name]=hash(await fs.readFile(path.join(out,name)));
  await fs.writeFile(path.join(out,'evidence-index.json'),JSON.stringify(index,null,2)+'\n');
  await assert.rejects(verifyHarness(out),pattern);
 });
});
