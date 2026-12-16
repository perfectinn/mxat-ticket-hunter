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
