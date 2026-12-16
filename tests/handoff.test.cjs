const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const src = readFileSync(join(__dirname, '..', 'mxat-ticket-hunter.user.js'), 'utf8');
test('userscript parses', () => assert.doesNotThrow(() => new Function(src)));
const start = src.indexOf('  function widgetUrl(');
const end = src.indexOf('  async function review(', start);
assert.ok(start >= 0 && end > start);
const session = { id: '137620756', stamp: '2027-01-14T19:00' };
const selected = { event: session, group: [{ id: 'seat', price: 2500 }] };

function run(current, options = {}) {
  const calls = [];
  if (current?.button) current.button.click = () => calls.push(['open']);
  const execute = new Function(
    'document', 'location', 'readSchedule', 'converted', 'appKey', 'count',
    'field', 'status', 'hint', 'setRunning', 'describe', 'minimize', 'offer',
    'let opened; const storeSelection = () => "test-token";\n' + src.slice(start, end) + '\nreturn {result: openWidget(offer), opened};'
  );
  const { result, opened } = execute(
    {}, {origin:'https://mxat.ru', assign:url=>calls.push(['assign',url])},
    () => new Map([[session.id, current]]), new Map(),
    options.key === undefined ? 'example-widget-key' : options.key, {value:'1'},
    () => ({checked:false}), value=>calls.push(['status',value]),
    value=>calls.push(['hint',value]), value=>calls.push(['running',value]),
    () => 'Ряд 4, место 5', value=>calls.push(['min',value]), selected);
  return {calls,result,opened};
}
test('current sale hands selection to widget and stops polling', () => {
  const r = run({...session, selling:true, button:{isConnected:true, disabled:false}});
  assert.equal(r.result, true);
  assert.equal(r.opened.id, session.id);
  assert.equal(r.opened.token, 'test-token');
  assert.deepEqual(r.calls.filter(x=>['open','assign','running','min'].includes(x[0])),
    [['running',false],['min',true],['open']]);
});
for (const [label, current] of [
  ['waitlist', {...session,selling:false,button:{isConnected:true}}],
  ['stale date', {...session,stamp:'other',selling:true,button:{isConnected:true}}],
  ['missing button', undefined],
  ['disabled button', {...session,selling:true,button:{isConnected:true,disabled:true}}]
]) {
  test(label + ' uses official session URL and never clicks the card', () => {
    const r = run(current);
    assert.deepEqual(r.calls.map(x=>x[0]), ['running','assign']);
    const url = new URL(r.calls[1][1]);
    assert.equal(url.origin,'https://www.afisha.ru');
    assert.equal(url.hash, '#mxat=test-token');
    assert.match(url.pathname, /^\/w\/session\/137620756\/example-widget-key\//);
    assert.equal(url.searchParams.get('embedType'),'modal');
    assert.equal(r.opened, undefined);
  });
}
test('missing widget key does not stop monitoring or navigate', () => {
  const r = run(undefined,{key:''});
  assert.equal(r.result,false);
  assert.deepEqual(r.calls.map(x=>x[0]),['status']);
});
