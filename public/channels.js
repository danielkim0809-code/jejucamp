'use strict';
const byId = id => document.getElementById(id);
let profiles = [], sequence = 0;
const profile = () => profiles.find(p => p.id === byId('profile').value);
const endpoint = () => '/kakao/skill/' + encodeURIComponent(profile().id);
function bubble(text, mine = false) {
  const node = document.createElement('article');
  node.textContent = text;
  if (mine) node.className = 'mine';
  byId('thread').append(node);
  byId('thread').scrollTop = byId('thread').scrollHeight;
}
function choose() {
  sequence++;
  const p = profile();
  byId('thread').replaceChildren();
  byId('rule').textContent = p.rule;
  byId('name').textContent = p.name + ' · ' + p.task;
  byId('file').textContent = 'data/profiles/' + p.id + '.json';
  byId('endpoint').textContent = location.origin + endpoint();
  byId('utterance').value = p.example;
  byId('go').disabled = false;
  bubble('가상 문의를 보내면 ' + p.name + '의 기준으로 다음 업무를 안내합니다.');
}
byId('profile').onchange = choose;
byId('send').onsubmit = async e => {
  e.preventDefault();
  const turn = ++sequence;
  const value = byId('utterance').value.trim();
  if (!value) return;
  bubble(value, true);
  byId('go').disabled = true;
  try {
    const res = await fetch(endpoint(), {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({userRequest:{utterance:value}})});
    if (!res.ok) throw Error('스킬 서버 응답 오류 (' + res.status + ')');
    const json = await res.json();
    if (turn === sequence) {
      bubble(json.template.outputs[0].simpleText.text);
      const card = json.template.outputs[1]?.textCard;
      for (const button of card?.buttons || []) {
        const link = document.createElement('a');
        const url = new URL(button.webLinkUrl);
        link.href = url.pathname + url.search + url.hash;
        link.textContent = button.label;
        byId('thread').lastElementChild.append(document.createElement('br'), link);
      }
    }
  } catch (err) { if (turn === sequence) bubble(err.message); }
  finally { if (turn === sequence) byId('go').disabled = false; }
};
byId('copy').onclick = async () => {
  if (!profile()) return;
  try { await navigator.clipboard.writeText(location.origin + endpoint()); byId('copy').textContent='복사 완료'; }
  catch { byId('copy').textContent='위 URL을 선택해 복사하세요'; }
};
async function loadProfiles() {
  const response = await fetch('/api/industry-profiles');
  if (!response.ok) throw Error('업종 설정을 읽을 수 없습니다.');
  profiles = (await response.json()).profiles;
  for (const p of profiles) byId('profile').add(new Option(p.name, p.id));
  byId('profile').value = 'manufacturing';
  byId('profile').disabled = false;
  choose();
}
loadProfiles().catch(e => bubble(e.message));
const dimensions = [['cases','월 처리 건수',100],['before','수작업 분/건',12],['after','도입 후 분/건',5],['wage','시간당 인건비(원)',20000],['cost','월 운영비(원)',50000]];
const krw = n => Math.round(n).toLocaleString('ko-KR') + '원';
function compute() {
  const values = dimensions.map(([id]) => byId('n-'+id));
  if (values.some(input => !input.validity.valid || !Number.isFinite(input.valueAsNumber))) {
    byId('estimate').textContent='모든 항목에 0 이상의 숫자를 입력해 주세요.'; return;
  }
  const [n,b,a,w,c] = values.map(input => input.valueAsNumber);
  const manual = n*b*w/60, assisted = n*a*w/60+c;
  byId('estimate').textContent = '수작업 ' + krw(manual) + ' → 도입 후 ' + krw(assisted) + ' · 월 ' + krw(Math.abs(manual-assisted)) + (manual>=assisted?' 절감 예상':' 증가 예상');
}
for (const [id,label,initial] of dimensions) {
  const wrap=document.createElement('label'), input=document.createElement('input');
  wrap.textContent=label;input.type='number';input.min='0';input.step=id==='before'||id==='after'?'any':'1';input.required=true;input.id='n-'+id;input.value=initial;
  input.oninput=compute;wrap.append(input);byId('inputs').append(wrap);
}
compute();
