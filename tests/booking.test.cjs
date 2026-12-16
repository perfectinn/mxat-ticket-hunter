const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const src = readFileSync(join(__dirname, '..', 'mxat-ticket-hunter.user.js'), 'utf8');
const start = src.indexOf('  function getTickets(');
const end = src.indexOf('  function storeSelection(', start);
const reserve = new Function(src.slice(start, end) + '\nreturn reserve;')();

function fixture() {
  const group = ['1', '2'].map(number => ({
    id: 'seat-' + number, level: 'Партер', levelId: 'A', row: '4', number, price: 2500,
  }));
  const selection = { id: '101', stamp: '2027-01-14T19:00', group };
  const seats = group.map(item => ({ ...item, isAvailable: true, seatTypeId: 'adult' }));
  const hallModule = {
    state: {
      session: { id: 101, time: selection.stamp + ':00' },
      maxTicketsCount: 2,
      levels: [{ id: 'A', name: 'Партер', rows: [{ number: '4', seats }] }],
    },
    getSeatTicketVariants({ seatId, levelId }) {
      const ticket = { seatId, levelId, ticketTypeId: 'adult', price: 2500 };
      return { ticketTypes: { adult: { isDefault: true, tickets: [ticket] } } };
    },
  };
  const calls = [];
  const cartModule = {
    state: { id: 'cart', sessionId: 101 },
    async addTickets(tickets) {
      calls.push(tickets);
      this.state.tickets = tickets;
    },
  };
  return { service: { cartModule, hallModule }, selection, seats, calls };
}

test('one request for all confirmed seats', async () => {
  const { service, selection, calls } = fixture();
  assert.equal(await reserve(service, selection), 2);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].map(t => t.seatId), ['seat-1', 'seat-2']);
});

for (const [label, change] of Object.entries({
  'occupied seat': f => { f.seats[0].isAvailable = false; },
  'different session': f => { f.service.cartModule.state.sessionId = 55; },
  'changed price': f => { f.selection.group[1].price = 1800; },
  'existing tickets': f => { f.service.cartModule.state.tickets = [{}]; },
  'ticket limit': f => { f.service.hallModule.state.maxTicketsCount = 1; },
})) {
  test(label + ' prevents cart changes', async () => {
    const f = fixture();
    change(f);
    await assert.rejects(reserve(f.service, f.selection));
    assert.equal(f.calls.length, 0);
  });
}

test('partial response is never reported as success', async () => {
  const { service, selection } = fixture();
  service.cartModule.addTickets = async tickets => { service.cartModule.state.tickets = tickets.slice(0, 1); };
  await assert.rejects(reserve(service, selection), /не подтверждён/);
});

async function simulateBooking(change = () => {}) {
  const {service, selection} = fixture();
  Object.assign(selection, {automatic: true, checkout: true, expires: Date.now() + 90000});
  const cart = service.cartModule;
  // The initial cart must be empty. Only the server response supplies a total.
  const response = {totalPrice: 5000};
  cart.addTickets = async tickets => Object.assign(cart.state, {tickets}, response);
  let advances = 0;
  const flow = {
    cartModule: cart, isSessionPage: true, isCheckoutPage: false, canNext: true,
    notificationsModule: {}, personalizationService: {personalizationModule: {}},
    surveyModule: {}, productsModule: {},
    async next() { advances++; this.isCheckoutPage = true; },
  };
  change({flow, selection, response});
  const view = {isConnected: true, __vue__: {sessionService: service, cartService: flow}};
  const document = {querySelector: () => view, createElement: () => ({setAttribute() {}, style: {}})};
  const helper = {append(button, message) { this.message = message; }};
  const mount = new Function('document', 'window', 'unsafeWindow', 'GM_getValue', 'GM_deleteValue',
    src.slice(start, src.indexOf('  // При прямом открытии', end)) + '\nreturn mountBooking;'
  )(document, {}, {document}, () => selection, () => {});
  mount(helper, 'a'.repeat(36), selection.id);
  await new Promise(resolve => setImmediate(resolve));
  return {advances, message: helper.message.textContent, open: helper.open};
}

test('confirmed group advances once and collapses the helper', async () => {
  const result = await simulateBooking();
  assert.equal(result.advances, 1);
  assert.equal(result.open, false);
});
for (const [label, change] of Object.entries({
  'opt-out': ({selection}) => { delete selection.checkout; },
  'extra fee': ({response}) => { response.totalPrice++; },
  'payment already open': ({flow}) => { flow.isCheckoutPage = true; },
  'disabled button': ({flow}) => { flow.canNext = false; },
  'visible terms': ({flow}) => { flow.notificationsModule.visible = true; },
  'viewer form': ({flow}) => { flow.personalizationService.personalizationModule.visible = true; },
  'partial cart': ({response}) => { response.tickets = []; },
})) {
  test(label + ' prevents checkout', async () => {
    const result = await simulateBooking(change);
    assert.equal(result.advances, 0);
    assert.equal(result.open, true);
  });
}
