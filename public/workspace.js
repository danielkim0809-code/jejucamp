'use strict';
const $ = id => document.getElementById(id);
const el = (tag, text, cls) => {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (cls) node.className = cls;
  return node;
};
const won = n => n == null ? '미확인' : Number(n).toLocaleString('ko-KR') + '원';
const pathId = encodeURIComponent;
const labels = {RFQ:'견적 문의',PURCHASE_ORDER:'발주서 검토',PARTNERSHIP:'협업 제안',PARTNERSHIP_PROPOSAL:'협업 제안',HOLD_CLARIFICATION_REQUIRED:'확인 필요'};
let data, user, tab = 'docs', selected = '', selectionVersion = 0, modalAction, writing = false;
async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : {method:'POST', headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const json = await res.json();
  if (!res.ok) throw Error(json.error || (json.reasons || []).join(' · ') || '요청에 실패했습니다 (' + res.status + ')');
  return json;
}
function notify(text) {
  $('message').textContent = text; $('message').hidden = false;
  clearTimeout(notify.timer); notify.timer = setTimeout(() => { $('message').hidden = true; }, 4800);
}
function entries() {
  if (!data) return [];
  if (tab === 'runs') return (data.agentRuns?.runs || []).map(r => ({id:r.runId,title:r.scenarioLabelKo || r.scenarioId,desc:r.statusLabelKo || r.status,avatar:'AI',color:'blue'}));
  if (tab === 'inbox') return (data.testInbox?.receipts || []).map(r => ({id:r.receiptNumber,title:r.itemName + ' · ' + r.requestedQty + '개',desc:r.receiptNumber,avatar:'수신',color:'green'}));
  return (data.documentIntake?.records || []).map(r => ({id:r.intakeReceiptNumber,title:labels[r.taskCategory] || r.taskLabelKo || '거래문서',desc:r.intakeReceiptNumber,avatar:r.majorWritesHeld?'검토':r.taskCategory==='RFQ'?'견적':'문서',color:r.majorWritesHeld?'peach':r.taskCategory==='RFQ'?'green':'',file:r.fileName || ''}));
}
function renderList() {
  const query=$('search').value.trim().toLowerCase();
  const list=$('list'); list.replaceChildren();
  for (const e of entries().filter(e=>[e.title,e.id,e.desc,e.file].join(' ').toLowerCase().includes(query))) {
    const btn=el('button',null,'entry'+(selected===e.id?' selected':''));
    btn.setAttribute('aria-current',String(selected===e.id));
    const copy=el('span'); copy.append(el('b',e.title),el('small',e.desc));
    btn.append(el('span',e.avatar,'avatar '+e.color),copy); btn.onclick=()=>openItem(e.id); list.append(btn);
  }
  if (!list.childElementCount) list.append(el('p',query?'검색 결과가 없습니다.':'표시할 기록이 없습니다.','empty'));
}
async function overview() {
  const [o,a]=await Promise.all([api('/api/overview'),api('/api/auth/me')]); data=o;user=a.user;
  $('account').textContent=user ? user.displayName+' · 로그아웃':'담당자 로그인';
}
function tabs() {
  for(const b of document.querySelectorAll('[data-tab]')) b.setAttribute('aria-pressed',String(tab===b.dataset.tab));
  $('search').value='';
}
function bubble(author,text,{mine=false,headline='',file=''}={}) {
  const box=el('article',null,'msg'+(mine?' mine':''));
  box.append(el('div',author,'author'));const b=el('div',null,'bubble');
  if(file){const f=el('div',null,'file');f.append(el('i',file),el('strong',headline));b.append(f);}
  else if(headline) b.append(el('strong',headline));
  if(text)b.append(document.createTextNode(text)); box.append(b);$('thread').append(box);
}
function fact(label,value){
  const f=el('div',null,'fact');f.append(el('span',label),el('b',value??'미확인'));$('info').append(f);
}
function amount(n){const a=el('div',null,'amount');a.append(el('small','세전 견적 금액'),el('strong',won(n)));$('info').append(a);}
function action(label,fn,hint){
  $('actions').replaceChildren(el('span',hint || ''));
  if(label){const b=el('button',label,'yellow');b.onclick=async()=>{try{await fn();}catch(e){notify(e.message);}};$('actions').append(b);}
}
function dialog(title,fields,button,fn) {
  $('dialog-title').textContent=title;$('fields').replaceChildren(...fields);$('error').textContent='';$('submit').textContent=button;modalAction=fn;$('dialog').showModal();
}
function field(label,input){const l=el('label',label,'field');l.append(input);return l;}
function confirmField(text){const l=el('label',null,'confirm'),c=el('input');c.type='checkbox';c.required=true;l.append(c,document.createTextNode(' '+text));return l;}
function select(options){const s=el('select');for(const [value,text] of options){const o=el('option',text);o.value=value;s.append(o);}return s;}
function login(afterLogin){
  const role=select([['OPERATOR','견적 담당자'],['CEO','대표 결재자']]);const code=el('input');code.type='password';code.required=true;code.autocomplete='off';
  dialog('담당자 로그인',[field('역할',role),field('인증 코드',code)],'로그인',async()=>{
    await api('/api/auth/login',{role:role.value,accessCode:code.value});code.value='';await overview();await openItem(selected);
    if(afterLogin===intake)return intake;
  });
}
function intake(){
  if(!user){login(intake);return;}
  const samples=select([['','파일 직접 선택'],...(data.documentIntake?.sampleCatalog||[]).map(s=>[s.sampleId,s.titleKo])]);
  const file=el('input');file.type='file';file.accept='.xlsx,.pdf,.hwpx,.hwp';
  samples.onchange=()=>{if(samples.value)file.value='';};file.onchange=()=>{if(file.files.length)samples.value='';};
  dialog('거래문서 접수',[field('가상 문서 샘플',samples),field('또는 파일 업로드 · 최대 1MB',file),confirmField('시연용 가상 문서임을 확인합니다.')],'접수하고 분류하기',async()=>{
    const payload={syntheticDataConfirmed:true};
    if(file.files.length){const f=file.files[0];if(f.size>1048576)throw Error('1MB 이하 문서를 선택해 주세요.');
      payload.fileName=f.name;payload.fileBase64=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result.split(',')[1]);reader.onerror=()=>reject(Error('파일을 읽을 수 없습니다.'));reader.readAsDataURL(f);});
    }else if(samples.value)payload.sampleId=samples.value;else throw Error('파일 또는 가상 문서 샘플을 선택해 주세요.');
    const out=await api('/api/documents/intake',payload);tab='docs';tabs();await overview();await openItem(out.intakeReceiptNumber);
    notify(out.idempotentReplay?'기존 접수 건을 다시 열었습니다.':'문서를 접수했습니다.');
  });
}
function approval(detail,ceo=false) {
  const requiresCeo=detail.approvalPolicy?.requiresCeoApproval;
  const label=ceo?'대표 승인':requiresCeo?'대표에게 상신':'견적 승인';
  const msg='세전 '+won(detail.draft.pricing.totalSupplyAmountPreTaxKrw)+' · 초안 v'+detail.draftVersion;
  dialog(label,[el('p',msg),confirmField('요청 수량과 금액을 검토했습니다.')],label,async()=>{
    const body={expectedDraftVersion:detail.draftVersion,expectedDraftSha256:detail.draftSha256,explicitHumanConfirm:true,ttlSeconds:1800};
    if(ceo)body.decision='APPROVED';else body.approvalNote='업무 대화에서 견적 검토';
    await api('/api/drafts/'+pathId(detail.draftId)+(ceo?'/ceo-decision':'/approve'),body);await openItem(selected);
  });
}
function publish(detail) {
  dialog('테스트 수신함 발행',[el('p','승인된 세전 '+won(detail.draft.pricing.totalSupplyAmountPreTaxKrw)+' 견적을 발행합니다.')],'발행하기',async()=>{
    const result=await api('/api/drafts/'+pathId(detail.draftId)+'/publish-test-inbox',{expectedDraftVersion:detail.draftVersion,expectedDraftSha256:detail.draftSha256});
    await overview();await openItem(selected);notify((result.newlyCreated?'발행 완료 · ':'기존 접수 · ')+result.receiptNumber);
  });
}
function quoteActions(d){
  const receipt=d.publishedReceipts?.[0]?.receiptNumber || data.drafts?.find(row=>row.draftId===d.draftId)?.latestReceiptNumber || data.testInbox?.receipts?.find(row=>row.draftId===d.draftId && row.approvedDraftVersion===d.draftVersion)?.receiptNumber;
  if(receipt){bubble('테스트 수신함',receipt,{headline:'견적 수신 완료'});action('수신 견적 열기',()=>{tab='inbox';tabs();return openItem(receipt);},'승인한 원본을 다시 조회할 수 있습니다.');return;}
  if(!d.validation?.valid || /REJECT/.test(d.workflowStatus)){action(null,null,'검산 또는 결재 결과를 확인해 주세요.');return;}
  const pendingCeo=d.workflowStatus==='PENDING_CEO_APPROVAL';
  if(pendingCeo)bubble(d.latestApproval?.approverName || '담당자','대표에게 견적을 상신했습니다.',{mine:true});
  if(d.activeApprovalValid){
    const approver=d.approvalPolicy?.requiresCeoApproval?d.latestCeoDecision?.ceoUserName:d.latestApproval?.approverName;
    bubble(approver || '결재자','견적을 승인했습니다.',{mine:true});
  }
  if(!user){action('담당자 로그인',login,'견적 검토 및 발행에는 로그인이 필요합니다.');return;}
  if(d.activeApprovalValid){action('수신함에 발행',()=>publish(d),'승인 완료 · 테스트 수신함');return;}
  if(pendingCeo){
    action(user.role==='CEO'?'대표 승인':null,()=>approval(d,true),'대표 결재 대기');return;
  }
  action(user.role==='OPERATOR'?(d.approvalPolicy?.requiresCeoApproval?'대표에게 상신':'견적 검토·승인'):null,()=>approval(d),'담당자 검토 대기');
}
function showDoc(view) {
  const r=view.record,d=view.linkedDraft,docKind=labels[r.taskCategory]||r.taskLabelKo||'거래문서';
  $('title').textContent=docKind;$('subtitle').textContent=r.intakeReceiptNumber;
  const format=r.format?.formatCode || '문서';
  const ev=r.evidenceRefs || r.locationCoordinatesOnly || [];
  bubble('문서 접수','',{file:format.split('_')[0],headline:r.fileName||docKind});
  if(r.majorWritesHeld){bubble('접수 담당','후속 업무 생성을 보류했습니다.',{headline:'담당자 확인 필요'});for(const q of r.clarificationQuestions||[])bubble('확인 요청',q);action('다른 문서 접수',intake,'확인 필요 · 견적 생성 보류');}
  else if(d){const draft=d.draft,q=draft.quantityBreakdown,pr=draft.pricing;
    bubble('접수 담당',(draft.customer.customerName||draft.customer.customerLabel)+' · '+draft.item.itemName+' '+q.requestedQty+'개\n희망 납기 '+draft.dateDistinction.requestedCustomerDeliveryDate);
    bubble('수급 검토','가용 재고에서 '+q.currentAvailableAllocatedQty+'개 배정 · 입고 예정분에서 '+q.scheduledInboundAllocatedQty+'개 배정'+(q.unbackedShortageQty?' · 미확보 '+q.unbackedShortageQty+'개':'')+'\n고객 납품 확정일 '+(draft.dateDistinction.confirmedCustomerDeliveryDate||'미정'));
    bubble('견적 검산','개당 '+won(pr.unitPricePreTaxKrw)+' × '+q.requestedQty+'개',{headline:'세전 '+won(pr.totalSupplyAmountPreTaxKrw)});
    amount(pr.totalSupplyAmountPreTaxKrw);fact('수량',q.requestedQty+'개');fact('품목',draft.item.itemName);fact('계약 버전',draft.contractEvidence?.version);quoteActions(d);
  } else if(view.linkedPoReview){const po=view.linkedPoReview;bubble('발주 검토',po.referenceQuoteNumber||'참조 견적 없음',{headline:'참조 견적 대조 · 차이 '+po.differenceCount+'건'});for(const diff of po.differences||[])bubble(diff.fieldLabelKo||diff.labelKo||'조건 대조',diff.noteKo||diff.field);action(null,null,'담당자 수주 검토 대기');}
  else{bubble('업무 분류',r.taskLabelKo,{headline:docKind});action(null,null,'검토 내역은 업무 상세에서 확인할 수 있습니다.');}
  $('info').append(el('h3','접수 기록'));fact('업무',docKind);fact('처리 방식',r.liveModelUsed?'저장된 Gemini 실행':'서버 규칙 판정');
  if(ev.length){$('info').append(el('h3','원문 근거 위치'));for(const e of ev.slice(0,5))$('info').append(el('div',e.locationLabel,'location'));}
  const a=el('a','접수 원본 상세 ↗');a.href='/?docReceipt='+pathId(r.intakeReceiptNumber);$('info').append(a);
}
function showRun(r){
  $('title').textContent='에이전트 실행 기록';$('subtitle').textContent=r.scenarioLabelKo||r.scenarioId;
  bubble('거래처 문의',r.inquiryText||r.scenarioLabelKo);
  for(const m of r.mcpCalls || [])bubble(m.callerLabelKo||'담당 에이전트',m.resultSummaryKo,{headline:m.toolLabelKo});
  fact('상태',r.statusLabelKo||r.status);fact('도구 호출',(r.mcpCalls||[]).length+'회');
  for(const role of r.participatingRoles||[])fact(role.roleLabelKo,({completed:'완료',active:'실행 중',skipped:'생략'})[role.status]||'대기');
  action(null,null,'저장된 실행 기록 · 추가 모델 호출 없음');
}
function showReceipt(r){
  $('title').textContent='수신 견적';$('subtitle').textContent=r.receiptNumber;
  const total=r.pricing?.totalSupplyAmountPreTaxKrw;bubble('테스트 수신함',r.receiptNumber,{headline:'견적 수신 완료'});
  bubble('수신 견적',r.renderedCustomerMessage||('세전 '+won(total)));amount(total);fact('승인자',r.approvalBinding?.approverName);fact('수신 일시',new Date(r.receivedAt).toLocaleString('ko-KR',{timeZone:'Asia/Seoul'}));action(null,null,'테스트 수신함에서 조회한 승인 원본');
}
async function openItem(id){
  const version=++selectionVersion;selected=id||'';renderList();$('thread').replaceChildren();$('info').replaceChildren();action(null,null,'');
  if(!id){$('title').textContent='견적 운영팀';$('subtitle').textContent='업무 대화';$('thread').append(el('p','표시할 기록이 없습니다.','empty'));if(tab==='docs')action('문서 접수',intake,'가상 거래문서로 시작하세요.');return;}
  $('title').textContent='기록 조회 중';$('subtitle').textContent=id;
  const url={docs:'/api/documents/',runs:'/api/agent-runs/',inbox:'/api/test-inbox/receipts/'}[tab];
  try{const result=await api(url+pathId(id));if(version!==selectionVersion)return;
    const tag=el('div',null,'day');tag.append(el('span',({docs:'거래문서 처리 내역',runs:'저장된 Gemini 실행',inbox:'테스트 수신 기록'})[tab]));$('thread').append(tag);
    if(tab==='docs')showDoc(result);else if(tab==='runs')showRun(result.run);else showReceipt(result.receipt);
    $('thread').scrollTop=0;
  }catch(e){if(version===selectionVersion){$('title').textContent='조회 실패';action('다시 조회',()=>openItem(id),e.message);}}
}
$('close').onclick=()=>$('dialog').close();
$('form').onsubmit=async e=>{e.preventDefault();if(writing)return;writing=true;$('submit').disabled=true;$('close').disabled=true;
  try{const next=await modalAction();$('dialog').close();if(typeof next==='function')next();}catch(err){$('error').textContent=err.message;}finally{writing=false;$('submit').disabled=false;$('close').disabled=false;}
};
$('dialog').addEventListener('cancel',e=>{if(writing)e.preventDefault();});
$('new').onclick=intake;$('search').oninput=renderList;
$('account').onclick=()=>{if(!user)return login();dialog('로그아웃',[el('p',user.displayName+'의 담당자 세션을 종료합니다.')],'로그아웃',async()=>{await api('/api/auth/logout',{});await overview();await openItem(selected);});};
document.querySelectorAll('[data-tab]').forEach(b=>b.onclick=()=>{tab=b.dataset.tab;tabs();openItem(entries()[0]?.id);});
async function start(){
  try{
    await overview();
    if(location.hash==='#document-intake'){intake();return;}
    const records=data.documentIntake?.records||[];
    await openItem((records.find(r=>r.taskCategory==='RFQ')||records[0])?.intakeReceiptNumber);
  }catch(e){action('다시 연결',start,e.message);}
}
start();
