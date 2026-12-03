import { readdirSync, readFileSync } from 'node:fs';

const folder = new URL('../data/profiles/', import.meta.url);
const profiles = new Map();
for (const file of readdirSync(folder).filter(name => /^[a-z][a-z0-9-]*\.json$/.test(name))) {
  const profile = JSON.parse(readFileSync(new URL(file, folder), 'utf8'));
  for (const key of ['name', 'task', 'field', 'example', 'rule', 'within', 'over', 'ask']) {
    if (typeof profile[key] !== 'string' || !profile[key].trim()) throw Error(file + ' 필수 항목 오류: ' + key);
  }
  if (!Number.isSafeInteger(profile.minimum) || profile.minimum < 0 ||
      !Number.isSafeInteger(profile.threshold) || profile.threshold < profile.minimum ||
      !Array.isArray(profile.units) || !profile.units.length || !profile.units.every(s => /^[가-힣]+$/.test(s)) ||
      !Array.isArray(profile.intent) || !profile.intent.length || !profile.intent.every(s => typeof s === 'string' && s.trim())) throw Error(file + ' 판정 기준 오류');
  profiles.set(file.slice(0, -5), profile);
}
export function listProfiles() {
  return Array.from(profiles, ([id, p]) => ({id, name:p.name, task:p.task, example:p.example, rule:p.rule}));
}
export function skillReply(id, utterance) {
  const p = profiles.get(id);
  if (!p) return null;
  const text = utterance.normalize('NFKC').trim();
  const head = p.name + ' · ' + p.task;
  const units = [...p.units].sort((a, b) => b.length - a.length).join('|');
  const numbers = [...text.matchAll(new RegExp('([+-]?[0-9][0-9.,]*)\\s*(' + units + ')', 'g'))];
  let result;
  let nextCard;
  if (!p.intent.some(term => text.includes(term))) result = '이 채널에서 시험할 수 있는 문의 예시입니다.\n' + p.example;
  else if (numbers.length !== 1 || /[~～–]|\d\s*[-~]\s*\d|이상|이하|미만|초과|에서\s*\d/.test(text) ||
      !/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(numbers[0][1])) result = p.ask + ' 값 하나로 입력해 주세요.';
  else {
    const value = Number(numbers[0][1].replaceAll(',', ''));
    if (!Number.isSafeInteger(value) || value < p.minimum) result = p.ask;
    else {
      result = p.field + ' ' + value.toLocaleString('ko-KR') + numbers[0][2] + '\n' +
      (value > p.threshold ? p.over : p.within) + '\n\n적용 기준 · ' + p.rule;
      if (p.handoff === 'syntheticConnectorQuote' && value <= 1000000) {
        const url = new URL('/', process.env.QUOTE_OPS_PUBLIC_ORIGIN || 'http://127.0.0.1:4173');
        url.searchParams.set('skillQty', String(value));
        url.hash = 'customRequestedQtyInput';
        nextCard = {textCard:{title:'가상 A커넥터 견적 연습', description:'입력 수량을 견적 화면으로 가져옵니다. 거래처와 품목을 확인하고 희망 납기를 입력하세요.',
          buttons:[{action:'webLink', label:'견적 이어서 작성', webLinkUrl:url.href}]}};
      }
    }
  }
  const outputs = [{simpleText:{text:head + '\n\n' + result}}];
  if (p.handoff === 'syntheticConnectorQuote') {
    const address = new URL('/workspace#document-intake', process.env.QUOTE_OPS_PUBLIC_ORIGIN || 'http://127.0.0.1:4173');
    const upload = {action:'webLink', label:'거래문서 접수', webLinkUrl:address.href};
    if (nextCard) nextCard.textCard.buttons.push(upload);
    else nextCard = {textCard:{title:'거래문서 접수', description:'담당자 로그인 후 가상 엑셀·한글·PDF 파일을 선택해 주세요.', buttons:[upload]}};
  }
  if (nextCard) outputs.push(nextCard);
  return {version:'2.0', template:{outputs,
    quickReplies:[{action:'message', label:'가상 문의 예시', messageText:p.example}]}};
}
