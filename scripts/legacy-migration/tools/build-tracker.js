const q=require('./pgq.js');
const fs=require('fs');
const path=require('node:path');
const XLSX=require(path.join(q.BACKEND,'node_modules','xlsx'));
(async()=>{
 const base=q.REPORTS+'/';
 const latest=(re)=>fs.readdirSync(q.REPORTS).filter(f=>re.test(f)).sort().pop();
 const src=XLSX.readFile(base+latest(/^members-interest-check-.*\.xlsx$/));
 let all=[];for(const n of ['A Correct already','B Fix exactly','C Check','D E Cannot test'])all=all.concat(XLSX.utils.sheet_to_json(src.Sheets[n]));
 const gb=(fs.readFileSync(base+'group-b-members.txt','utf8').split(/\r?\n/).filter(Boolean));
 const logs=await q(`SELECT mbno::numeric::text m, flags FROM legacy_replay_batch_log WHERE mbno::numeric = ANY($1::numeric[])`,[gb]);
 const gbFlags=new Map(logs.map(l=>[l.m,(l.flags||[]).filter(f=>/INTEREST_/.test(f))]));
 const extra=(fs.existsSync(base+'group-b-members.txt.phase2b.log')?fs.readFileSync(base+'group-b-members.txt.phase2b.log','utf8'):'').split(/\r?\n/).filter(x=>/^\[\d+\] INTEREST_/.test(x));
 for(const x of extra){const m=x.slice(1,x.indexOf(']'));if(!gbFlags.has(m))gbFlags.set(m,[x.slice(x.indexOf(']')+2)]);}
 const today=new Date().toISOString().slice(0,10);
 const cj=new Map(JSON.parse(fs.readFileSync(base+'c-groupC.json','utf8')).map(o=>[String(o['Member no']),o]));
 const rows=all.map(r=>{
  const m=String(r['Member no']);const cls=r.Class;const grp=cls.split('.')[0].trim();
  let status='Not re-migrated yet',result='',flagApp='',manual='',notes='',grp2;
  if(grp==='A'){result='Correct already: loans\' interest equals the interest paid';manual='N';flagApp='';}
  else if(grp==='D'){result='Interest known, cannot be tested (nothing paid in 12 months)';manual='Spot check';flagApp='INTEREST_UNVERIFIED (info)';}
  else if(grp==='E'){result='Interest unknown: society to give the original terms';manual='Y';flagApp='INTEREST_UNKNOWN';}
  else if(grp==='C'){result='Loan interest differs from the interest paid';manual='Y';flagApp='INTEREST_MISMATCH';}
  let proposed='',action='';
  if(grp==='C'&&cj.has(m)){const o=cj.get(m);const k=o.cat.split('.')[0];action=o.action;
   const map={C1:['Formula of the open loans equals the interest paid; stored schedule interest is wrong','N',''],C2:['Explained: paid interest includes loans closed since; schedule is right','N',''],C3:['Payroll demanded the loan interest but collected a different amount','Y','INTEREST_PAYROLL_DIFFERS'],C4a:['One open loan: payroll interest equals interest paid, schedule interest differs','Fix after your OK','INTEREST_MISMATCH'],C4b:['Several open loans share the payroll interest (split by formula)','Fix after your OK','INTEREST_NEEDS_SPLIT'],C4c:['Paid interest more than the open loans can carry: part belongs to loans no longer open','Y','INTEREST_MISMATCH'],C5:['Within 5%: rounding or timing','N',''],C6:['Not explained','Y','INTEREST_MISMATCH'],C0:['No repeated interest payment found','Y','INTEREST_UNKNOWN']};
   const t=map[k]||map.C6;result=t[0];manual=t[1];flagApp=t[2];
   proposed=k==='C1'?o.formulaOpen:(k==='C4a'||k==='C4b')?o.paid:'';
   notes='Paid '+o.paid+' ('+o.paidDate+'); payroll demand that month '+o.demandThatMonth+'; formula of open loans '+o.formulaOpen+(o.formulaClosed?'; formula of loans closed since '+o.formulaClosed:'');}
  if(gbFlags.has(m)){
    const fl=gbFlags.get(m);status=`Phase 1 + Phase 2 re-run ${today}`;
    if(fl.some(f=>/INTEREST_TIED/.test(f))){grp2='B1';result='VERIFIED: interest tied to the interest paid and applied';manual='N';flagApp='';notes=fl.join(' | ');}
    else {result='NOT APPLIED: interest could not be tied safely';manual='Y';flagApp='INTEREST_NOT_APPLIED';notes=fl.join(' | ');}
  }
  return {'Member no':m,'Member name':r['Member name'],'Active in old system':r['Active in old system'],'Open loans':r['Open loans'],'Group (before)':grp,'Group meaning':(grp==='C'&&cj.has(m))?cj.get(m).cat:cls,'Loan interest known per month':r['Known loan interest per month'],'Interest paid per month (old ledger)':r['Interest paid per month (old ledger)'],'Loans with unknown interest':r['Loans with unknown interest'],'Working':r['Working'],'Migration status':status,'Interest result':result,'Manual check needed':manual,'Flag to show in the app later':flagApp,'Proposed total monthly interest of the open loans':proposed,'Proposed action':action,'Notes / flags from Phase 2':notes,'Your check (Y / correct figure)':''};
 });
 
 const cnt={},cntRes={};for(const r of rows){cnt[r['Group meaning']]=(cnt[r['Group meaning']]||0)+1;cntRes[r['Interest result']]=(cntRes[r['Interest result']]||0)+1;}
 const sum=[['Tracker for the migration of open-loan members (end goal: every member migrated perfectly, or flagged)'],['Updated',today],[''],['Result','Members']];
 for(const[k,v]of Object.entries(cntRes).sort())sum.push([k,v]);sum.push(['Total members with an open loan',rows.length],[''],['Migrated so far: group B (11 members) Phase 1 + Phase 2 on '+today+'. Not yet re-migrated: all other members (run after the society confirms groups C and E).'],['Members that cannot be migrated perfectly are listed on the sheet "Manual check" first, then flagged in the application later (column "Flag to show in the app later").']);
 const log=[['Date','What was done','Jira'],
  [today,'Read-only check of all 2,273 members with an open loan: interest of loans vs interest paid in the old ledger (groups A to E)','ES-1064'],
  [today,'Phase 2: added tieScheduleInterestToPaid (apply the interest only when it ties to the interest paid and is plausible; otherwise flag INTEREST_* and leave unchanged)','ES-1064'],
  [today,'Phase 2: Day-End guard lifted for the replay process only (days 2019 to Aug 2026 counted as closed, every repayment refused)','ES-699 / ES-1064'],
  [today,'Group B (11 members): Phase 1 + Phase 2 re-run. Result: 2 verified and applied (610032718, 610032830), 9 flagged for manual check','ES-1064'],
  [today,'Closure quotes checked read-only: loan 20400 interest 40,694 and loan 18840 interest 67,606 (were 0)','ES-1064'],
  [today,'Group C (285 members) classified read-only: C1 29 formula right; C4a 118 one open loan, payroll interest equals paid; C4b 47 split; C4c 61 manual; C6 22 and C3 5 manual; C2 1 and C5 2 explained','ES-1064']];
 const wb=XLSX.utils.book_new();
 const s1=XLSX.utils.aoa_to_sheet(sum);s1['!cols']=[{wch:100},{wch:14}];XLSX.utils.book_append_sheet(wb,s1,'Summary');
 const cols=[10,24,9,7,8,70,12,12,18,60,28,55,16,28,16,50,90,24].map(w=>({wch:w}));
 const manual=rows.filter(r=>r['Manual check needed']==='Y');
 const sm=XLSX.utils.json_to_sheet(manual);sm['!cols']=cols;XLSX.utils.book_append_sheet(wb,sm,'Manual check');
 const gbRows=rows.filter(r=>gbFlags.has(r['Member no']));
 const sg=XLSX.utils.json_to_sheet(gbRows);sg['!cols']=cols;XLSX.utils.book_append_sheet(wb,sg,'Group B result');
 const sa=XLSX.utils.json_to_sheet(rows);sa['!cols']=cols;XLSX.utils.book_append_sheet(wb,sa,'All members');
 const sl=XLSX.utils.aoa_to_sheet(log);sl['!cols']=[{wch:12},{wch:140},{wch:18}];XLSX.utils.book_append_sheet(wb,sl,'Change log');
 XLSX.writeFile(wb,base+'migration-tracker-'+today+'.xlsx');
 console.log(JSON.stringify(cntRes,null,1),rows.length,manual.length,gbRows.length);
})().catch(e=>console.error('ERR',e.message));
