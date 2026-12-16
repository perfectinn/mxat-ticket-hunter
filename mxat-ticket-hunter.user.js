// ==UserScript==
// @name         Ловец билетов · МХТ имени Чехова
// @namespace    perfectinn.mxat
// @version      1.3.0
// @description  Находит места МХТ и добавляет выбранную группу в корзину «Афиши». Оплата вручную.
// @homepageURL  https://github.com/perfectinn/mxat-ticket-hunter
// @downloadURL  https://raw.githubusercontent.com/perfectinn/mxat-ticket-hunter/main/mxat-ticket-hunter.user.js
// @updateURL    https://raw.githubusercontent.com/perfectinn/mxat-ticket-hunter/main/mxat-ticket-hunter.user.js
// @grant        unsafeWindow
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @author       perfectinn
// @match        https://mxat.ru/afisha/*
// @match        https://www.mxat.ru/afisha/*
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @grant        GM_notification
// @connect      mapi.afisha.ru
// @match        https://www.afisha.ru/w/session/*
// @license      MIT
// ==/UserScript==

(() => {
  'use strict';
  function getTickets(hall, selection) {
    const state = hall.state;
    const { group, stamp, id } = selection;
    if (String(state.session?.id) !== id || state.session.time?.slice(0, 16) !== stamp) {
      throw new Error('Дата или сеанс изменились.');
    }
    if (!group.length || group.length > 10 || group.length > state.maxTicketsCount ||
        new Set(group.map(seat => seat.id)).size !== group.length) {
      throw new Error('Проверьте количество билетов.');
    }
    const tickets = [];
    for (const wanted of group) {
      const level = state.levels.find(item => item.name === wanted.level &&
        String(item.id) === wanted.levelId);
      const row = level?.rows?.find(item => String(item.number) === wanted.row);
      const seat = row?.seats?.find(item => String(item.id) === wanted.id &&
        String(item.number) === wanted.number);
      if (!seat?.isAvailable || (seat.seatStatus && seat.seatStatus !== 'available') ||
          seat.group || level.isGeneralAdmission) {
        throw new Error('Место недоступно или требует ручного выбора.');
      }
      const variants = hall.getSeatTicketVariants({
        levelId: level.id, row: row.number, seatTypeId: seat.seatTypeId, seatId: seat.id,
      });
      const type = Object.values(variants.ticketTypes).find(item => item.isDefault);
      const ticket = type?.tickets?.[0];
      if (!ticket || type.selected || type.tickets.length !== 1 || String(ticket.seatId) !== wanted.id ||
          Number(ticket.price) + Number(ticket.ticketTypeFee || 0) !== wanted.price ||
          type.isOnePlusOneQuirk || type.additionalGoodsPrice) {
        throw new Error('Изменилась цена или требуется выбор тарифа.');
      }
      if (ticket.maxAllowedTicketsCount != null &&
          tickets.filter(item => item.ticketTypeId === ticket.ticketTypeId).length >= ticket.maxAllowedTicketsCount) {
        throw new Error('Превышен лимит билетов по тарифу.');
      }
      tickets.push(ticket);
    }
    return tickets;
  }

  async function reserve(service, selection) {
    const cart = service.cartModule;
    if (!cart.state.id || String(cart.state.sessionId) !== selection.id || cart.pending ||
        cart.state.tickets?.length || Number(cart.state.totalPrice) > 0) {
      throw new Error('Корзина занята или относится к другому сеансу.');
    }
    const tickets = getTickets(service.hallModule, selection);
    // Виджет отправляет весь состав корзины одним запросом. Повтор при сбое
    // опасен для уже добавленных мест, поэтому проверяем ответ один раз.
    await cart.addTickets(tickets);
    const actual = cart.state.tickets || [];
    const exact = actual.length === tickets.length && tickets.every(expected =>
      actual.some(item => !item.pending && String(item.seatId) === String(expected.seatId) &&
        String(item.levelId) === String(expected.levelId) &&
        String(item.ticketTypeId) === String(expected.ticketTypeId) &&
        Number(item.price) === Number(expected.price)));
    if (!exact || String(cart.state.sessionId) !== selection.id) {
      throw new Error('Состав корзины не подтверждён.');
    }
    return actual.length;
  }

  async function advanceCheckout(flow, cart, selection) {
    if (selection.checkout !== true) return false;
    const total = selection.group.reduce((sum, seat) => sum + seat.price, 0);
    // Только первый шаг со схемы. Повторный next может отправить анкету.
    if (!flow?.isSessionPage || flow.isCheckoutPage || !flow.canNext ||
        flow.cartModule !== cart || cart.pending || cart.hasProducts ||
        String(cart.state.sessionId) !== selection.id || selection.expires <= Date.now() ||
        !(total > 0) || Number(cart.state.totalPrice) !== total ||
        flow.notificationsModule.visible || flow.personalizationService.personalizationModule.visible ||
        flow.surveyModule.visible || flow.productsModule.visible) return false;
    await flow.next();
    return true;
  }

  function storeSelection(offer, id, automatic) {
    const token = crypto.randomUUID();
    GM_setValue('mxat.selection.' + token, {
      id, group: offer.group, stamp: offer.event.stamp, automatic, checkout: field('checkout').checked,
      summary: describe(offer.event, offer.group),
      expires: Date.now() + 90000,
    });
    setTimeout(() => GM_deleteValue('mxat.selection.' + token), 91000);
    return token;
  }

  function mountBooking(helper, token, session) {
    if (!token || !/^[a-f0-9-]{36}$/.test(token)) return;
    const key = 'mxat.selection.' + token;
    const selection = GM_getValue(key);
    if (!selection || selection.id !== session) return;
    GM_deleteValue(key);
    if (selection.expires < Date.now()) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Забронировать выбранные места';
    button.style.cssText = 'background:#78213e;color:white;border:0;border-radius:8px;padding:9px;margin:6px 0;cursor:pointer';
    const message = document.createElement('div');
    message.setAttribute('role', 'status');
    if (window === window.top) {
      const summary = document.createElement('div');
      summary.style.whiteSpace = 'pre-line';
      summary.textContent = selection.summary;
      helper.append(summary);
    }
    helper.append(button, message);
    helper.open = true;
    let attempted = false;
    async function book() {
      if (attempted) return;
      attempted = true;
      button.hidden = true;
      message.textContent = 'Сверяю места и цену…';
      try {
        for (let attempt = 0; attempt < 100; attempt++) {
          const view = unsafeWindow.document.querySelector('.viewSession');
          const service = view?.__vue__?.sessionService;
          if (service?.hallModule?.state?.levels?.length && service.cartModule?.state?.id &&
              !service.cartModule.pending) {
            if (selection.expires < Date.now()) throw new Error('Предложение устарело.');
            const n = await reserve(service, selection);
            const confirmed = 'В корзине билетов: ' + n + '. ';
            message.textContent = confirmed + 'Проверьте заказ и завершите оформление.';
            if (selection.checkout) {
              message.textContent = confirmed + 'Перехожу к оформлению…';
              try {
                const flow = view.isConnected && view.__vue__?.cartService;
                const advanced = await advanceCheckout(flow, service.cartModule, selection);
                message.textContent = confirmed + (advanced
                  ? 'Проверьте данные и сумму перед оплатой.'
                  : 'Проверьте сумму и продолжите вручную.');
                if (advanced) helper.open = false;
              } catch {
                message.textContent = confirmed + 'Не удалось подтвердить переход. Проверьте заказ вручную.';
              }
            }
            return;
          }
          await new Promise(resolve => setTimeout(resolve, 200));
        }
        throw new Error('Схема ещё не готова.');
      } catch (error) {
        message.textContent = (error?.message || 'Виджет не подтвердил добавление.') +
          ' Проверьте корзину и продолжите вручную.';
      }
    }
    button.onclick = event => { if (event.isTrusted) book(); };
    if (selection.automatic) book();
  }

  // При прямом открытии схемы передаём одноразовую ссылку на выбранные места.
  if (window === window.top && location.origin === 'https://www.afisha.ru') {
    const session = location.pathname.match(/^\/w\/session\/(\d+)\//)?.[1];
    const token = new URLSearchParams(location.hash.slice(1)).get('mxat');
    if (!session || !token) return;
    const helper = document.createElement('details');
    helper.style.cssText = 'position:fixed;bottom:80px;left:12px;z-index:2147483647;background:#fffaf3;color:#572139;border-radius:12px;padding:12px;max-width:290px;font:14px system-ui';
    helper.innerHTML = '<summary>Места от ловца</summary>';
    mountBooking(helper, token, session);
    if (helper.querySelector('button')) document.body.append(helper);
    return;
  }
  if (window !== window.top) {
    if (location.origin !== 'https://www.afisha.ru') return;
    const source = document.referrer || location.ancestorOrigins?.[0];
    if (!source) return;
    const parentOrigin = new URL(source).origin;
    if (!['https://mxat.ru', 'https://www.mxat.ru'].includes(parentOrigin)) return;
    const session = location.pathname.match(/^\/w\/session\/(\d+)\//)?.[1];
    if (!session) return;
    let helper;
    let fillButton;
    window.addEventListener('message', event => {
      if (event.origin !== parentOrigin || event.source !== parent || event.data?.session !== session) return;
      if (event.data.type === 'mxat:summary' && !helper) {
        helper = document.createElement('details');
        Object.assign(helper.style, {
          position: 'fixed', bottom: '70px', left: '12px', zIndex: '2147483647',
          background: '#fffaf3', color: '#572139', borderRadius: '12px', padding: '9px 13px',
          maxWidth: 'min(320px, 85vw)', maxHeight: '42vh', overflow: 'auto',
          font: '13px/1.5 system-ui', boxShadow: '0 4px 20px #0002',
        });
        const title = document.createElement('summary');
        title.textContent = 'Места от ловца';
        title.style.cursor = 'pointer';
        const text = document.createElement('div');
        text.style.whiteSpace = 'pre-line';
        text.textContent = event.data.text;
        helper.append(title, text);
        if (event.data.canFill) {
          fillButton = document.createElement('button');
          fillButton.type = 'button';
          fillButton.textContent = 'Заполнить данные зрителей';
          fillButton.style.cssText = 'background:#78213e;color:white;border:0;border-radius:8px;padding:8px;margin-top:8px;cursor:pointer';
          fillButton.onclick = click => {
            if (click.isTrusted) parent.postMessage({ type: 'mxat:fill', session }, parentOrigin);
          };
          helper.append(fillButton);
        }
        document.body.append(helper);
        mountBooking(helper, event.data.token, session);
      }
      if (event.data.type !== 'mxat:profiles' || !fillButton) return;
      const people = event.data.people;
      const names = {
        full: ['фио','фио зрителя','фамилия имя отчество','fullname'],
        first: ['имя','firstname','given-name'],
        last: ['фамилия','lastname','family-name'],
        middle: ['отчество','middlename','patronymic'],
        doc: ['серия и номер документа','серия и номер паспорта','серия и номер'],
      };
      const fields = new Map();
      for (const input of document.querySelectorAll('input')) {
        if (!input.getClientRects().length || input.disabled || input.readOnly ||
            !['text','tel'].includes(input.type)) continue;
        const labels = [input.placeholder, input.name, input.labels?.[0]?.textContent, input.ariaLabel]
          .filter(Boolean).map(label => label.toLowerCase().replace(/[*:]/g, '').trim());
        const key = Object.keys(names).find(key => names[key].some(name => labels.includes(name)));
        if (!key) continue;
        if (!fields.has(key)) fields.set(key, []);
        fields.get(key).push(input);
      }
      if ((!fields.has('full') && !(fields.has('first') && fields.has('last'))) ||
          [...fields.values()].some(list => list.length !== people.length)) {
        fillButton.textContent = 'Проверьте форму и повторите';
        return;
      }
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      for (const [key, list] of fields) {
        list.forEach((input, i) => {
          if (input.value || !people[i][key]) return;
          setter.call(input, people[i][key]);
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
        });
      }
      fillButton.textContent = 'Проверьте заполненные поля';
    });
    parent.postMessage({ type: 'mxat:ready', session }, parentOrigin);
    return;
  }
  if (!location.hostname.endsWith('mxat.ru')) return;

  const storageKey = 'mxat.ticketHunter.v1';
  const originTitle = document.title;
  const months = 'янв фев мар апр май июн июл авг сен окт ноя дек'.split(' ');
  const clean = node => (node?.textContent || '').replace(/\s+/g, ' ').trim();
  const money = n => n.toLocaleString('ru-RU') + ' ₽';
  const clock = () => new Date().toLocaleTimeString('ru-RU');
  const appKey = document.querySelector('script[widget-key][src*="afisha.ru"]')?.getAttribute('widget-key');
  const converted = new Map();

  function readSchedule(doc) {
    const sessions = new Map();
    const monthOptions = [...doc.querySelectorAll('option[value]')].map(o => o.value)
      .filter(value => /^\d{2}-\d{4}$/.test(value));
    for (const day of doc.querySelectorAll('#playbillListContainer > div')) {
      const heading = day.querySelector('[data-app-bar-floating-support] h2');
      const date = clean(heading?.lastElementChild).toLowerCase().match(/(\d{1,2})\s+([а-яё]{3})/);
      if (!date) continue;
      const month = String(months.indexOf(date[2]) + 1).padStart(2, '0');
      const year = monthOptions.find(value => value.startsWith(month + '-'))?.slice(3);
      if (!year) continue;
      const iso = year + '-' + month + '-' + date[1].padStart(2, '0');
      for (const card of day.querySelectorAll('article')) {
        const name = clean(card.querySelector('h2 a'));
        const ticket = card.querySelector('[data-tickets]');
        const button = ticket?.querySelector('button[onclick*="sessionId"]');
        const id = button?.getAttribute('onclick').match(/sessionId:\s*(\d+)/)?.[1];
        const info = [...card.querySelectorAll('.typescale-label-small')].map(clean)
          .find(text => /\d{1,2}:\d{2}/.test(text)) || '';
        const time = info.match(/\d{1,2}:\d{2}/)?.[0].padStart(5, '0');
        if (!id || !time || !name) continue;
        const stamp = iso + 'T' + time;
        const start = Date.parse(stamp + ':00+03:00');
        if (!(start > Date.now())) continue;
        const stage = info.split(time)[0].replace(/[∙·\s]+$/, '');
        sessions.set(id, {
          id, name, stamp, start, stage,
          label: date[1] + ' ' + date[2] + ' · ' + time + ' · ' + stage,
          sale: Number(ticket.dataset.saleStartTimestamp || 0) * 1000,
          selling: /купить билет/i.test(clean(button)),
          button: doc === document ? button : null,
        });
      }
    }
    return sessions;
  }

  function seatOffers(hall, count, limit, split) {
    const prices = new Set();
    const free = [];
    const groups = [];
    const seen = new Set();
    for (const level of hall.levels || []) {
      const types = new Map();
      for (const type of level.seatTypes || []) {
        const price = Number(type.price) + Number(type.fee || 0);
        if (!Number.isFinite(price) || price <= 0) continue;
        prices.add(price);
        types.set(String(type.id), price);
      }
      for (const row of level.rows || []) {
        const seats = [];
        for (const seat of row.seats || []) {
          const price = types.get(String(seat.seatTypeId));
          const id = String(seat.id);
          if (seat.isAvailable !== true || (seat.seatStatus && seat.seatStatus !== 'available') ||
              !price || price > limit || seat.id == null || seen.has(id)) continue;
          seen.add(id);
          seats.push({ id, price, levelId: String(level.id), level: level.name, row: String(row.number), number: String(seat.number) });
        }
        seats.sort((a, b) => Number(a.number) - Number(b.number));
        free.push(...seats);
        for (let i = 0; i + count <= seats.length; i++) {
          const group = seats.slice(i, i + count);
          if (count === 1 || (!level.isGeneralAdmission && row.number != null &&
              group.every((seat, j) => /^\d+$/.test(seat.number) && Number(seat.number) === Number(group[0].number) + j))) {
            groups.push(group);
          }
        }
      }
    }
    const total = group => group.reduce((sum, seat) => sum + seat.price, 0);
    const restricted = group => group.some(seat => /ограниченн|плохая видимость/i.test(seat.level));
    groups.sort((a, b) => Number(restricted(a)) - Number(restricted(b)) || total(a) - total(b));
    if (split && count > 1 && free.length >= count) {
      free.sort((a, b) => a.price - b.price);
      groups.push(free.slice(0, count));
    }
    if (hall.maxTicketsCount != null && Number(hall.maxTicketsCount) < count) groups.length = 0;
    return { prices: [...prices], groups, free: free.length };
  }

  const host = document.createElement('div');
  host.id = 'mxat-hunter';
  if (document.getElementById(host.id)) return;
  document.body.append(host);
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
    <style>
      :host{position:fixed;right:16px;bottom:16px;z-index:2147483640;color-scheme:light}
      *{box-sizing:border-box}
      [hidden]{display:none!important}
      section{width:min(360px,calc(100vw - 32px));max-height:calc(100dvh - 32px);overflow:auto;
        border-radius:19px;background:#fffbf5;color:#30242b;box-shadow:0 12px 50px #240a2440,0 1px 5px #30122926;
        font:14px/1.4 system-ui,sans-serif;text-align:left}
      header{background:linear-gradient(112deg,#41152b,#872946);padding:14px 16px;color:#fff4ea;
        display:flex;align-items:center;justify-content:space-between;position:sticky;top:0;gap:12px}
      strong{font:600 23px/1.2 Georgia,serif;cursor:move;touch-action:none;user-select:none;flex:1}
      strong small{display:block;color:#ffdaa3;font:650 10px/1.6 system-ui;letter-spacing:1.6px}
      main{display:grid;gap:12px;padding:16px}
      label,summary{font:600 12px/1.5 system-ui;color:#645059}
      select,input,button{font:500 14px system-ui;color:inherit;border:1px solid #e6d5ca;background:white;border-radius:10px;padding:9px}
      select,input[type=number],input[type=text]{display:block;width:100%;margin-top:4px;color:#33232a}
      input[type=checkbox]{accent-color:#7a2241;vertical-align:middle;width:17px;height:17px;margin:0 6px 0 0}
      button,summary,select{cursor:pointer}
      button{color:#79213e;background:#f4e9e4;font-weight:600;border:0}
      button:hover{filter:brightness(.95)}
      button:disabled{opacity:.55}
      #toggle{background:#ffffff20;color:white;width:34px;height:34px;padding:0;font-size:20px}
      .mini{width:auto}.mini header{padding:5px}
      .row{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
      #run,#open{color:white;background:#7a2241}
      #status,#found{padding:11px 12px;background:#f5eee6;border-radius:11px;white-space:pre-line;font-size:13px}
      #found{white-space:normal;background:#f3e5e9;font-weight:550;overflow-wrap:anywhere}
      #next{font-size:12px;padding:4px 0;background:none;margin-top:5px}
      #offer{white-space:pre-line}#found .row{margin-top:10px}
      #prices,#hint{color:#715861;font-size:12px;overflow-wrap:anywhere}
      #prices:empty,#hint:empty{display:none}
      details label{display:block;margin-top:8px}
    </style>
    <section>
      <header><strong><small>ЛОВЕЦ БИЛЕТОВ</small>МХТ имени Чехова</strong>
        <button id="toggle" aria-label="Свернуть" aria-expanded="true">−</button></header>
      <main>
        <div id="found" hidden><div id="offer" role="alert"></div>
          <button id="next" hidden>Следующее предложение</button>
          <div class="row"><button id="open">Открыть схему</button><button id="skip">Пропустить</button></div>
        </div>
        <label>Спектакль<select id="show"></select></label>
        <label>Дата и сцена<select id="date"></select></label>
        <div class="row">
          <label>Лимит за билет, ₽<input type="number" min="1" id="price" list="live" placeholder="Без лимита"><datalist id="live"></datalist></label>
          <label>Места<select id="count"></select></label>
        </div>
        <div id="prices"></div>
        <label><input id="split" type="checkbox">Разрешить места врозь</label>
        <label><input id="auto" type="checkbox">Сразу открывать схему, когда найдены места</label>
        <label><input id="reserve" type="checkbox">Автобронь на выбранный сеанс</label>
        <label><input id="checkout" type="checkbox">Перейти к оплате после брони</label>
        <label><input id="notify" type="checkbox">Уведомления на рабочем столе</label>
        <details><summary>Быстрое оформление</summary>
          <label><input id="fill" type="checkbox">Подготовить данные зрителей</label>
          <div id="people" hidden><small>До перезагрузки вкладки. Для передачи в «Афишу» нажмите «Заполнить данные зрителей» в подсказке виджета.</small></div>
        </details>
        <div id="status" role="status"></div>
        <div class="row"><button id="run">Запустить</button><button id="sound">Проверить звук</button></div>
        <div id="hint"></div>
      </main>
    </section>`;
  const field = id => root.getElementById(id);
  const show = field('show');
  const date = field('date');
  const price = field('price');
  const count = field('count');
  const split = field('split');
  const status = text => { field('status').textContent = text; };
  const hint = text => { field('hint').textContent = text; };
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(storageKey)) || {}; } catch {}
  let schedule = readSchedule(document);
  let running = false;
  let revision = 0;
  let timer;
  let activeRequest;
  let refreshAt = location.search || !schedule.size ? 0 : Date.now() + 45000;
  let pauseUntil = 0;
  let audio;
  const offers = new Map();
  const skipped = new Map();
  const prices = new Map();
  const checked = new Map();
  const controls = [show, date, price, count, split, field('notify'), field('auto')];

  const viewers = Array.from({ length: 10 }, (_, index) => {
    const row = document.createElement('label');
    row.textContent = 'Зритель ' + (index + 1);
    const full = document.createElement('input');
    const doc = document.createElement('input');
    full.placeholder = 'Фамилия Имя Отчество';
    doc.placeholder = 'Серия и номер документа';
    for (const input of [full, doc]) {
      input.type = 'text';
      input.autocomplete = 'off';
      input.setAttribute('aria-label', row.textContent + ' · ' + input.placeholder);
      row.append(input);
    }
    field('people').append(row);
    return { row, full, doc };
  });

  function viewerData() {
    return viewers.slice(0, Number(count.value)).map(viewer => {
      const full = viewer.full.value.trim();
      const [last, first, ...middle] = full.split(/\s+/);
      return { full, first, last, middle: middle.join(' '), doc: viewer.doc.value.trim() };
    });
  }

  let opened;
  window.addEventListener('message', event => {
    if (!opened || event.origin !== 'https://www.afisha.ru' || event.data?.session !== opened.id) return;
    const frame = [...document.querySelectorAll('iframe')].find(item => item.contentWindow === event.source);
    if (!frame || !frame.src.startsWith('https://www.afisha.ru/w/session/' + opened.id + '/' + appKey + '/')) return;
    if (event.data.type === 'mxat:ready') {
      opened.source = event.source;
      event.source.postMessage({
        type: 'mxat:summary', session: opened.id, text: opened.text,
        canFill: opened.canFill, token: opened.token,
      }, event.origin);
    }
    if (event.data.type === 'mxat:fill' && opened.source === event.source && opened.canFill &&
        field('fill').checked && count.value === opened.count) {
      event.source.postMessage({
        type: 'mxat:profiles', session: opened.id, people: viewerData(),
      }, event.origin);
    }
  });

  field('fill').onchange = () => { field('people').hidden = !field('fill').checked; };

  function save() {
    const values = { running };
    for (const el of controls) values[el.id] = el.type === 'checkbox' ? el.checked : el.value;
    try { localStorage.setItem(storageKey, JSON.stringify(values)); } catch {}
  }

  function setOptions(select, options, value) {
    if (value && !options.has(value)) options.set(value, 'В ожидании · ' + value);
    select.replaceChildren(...[...options].map(([key, text]) => new Option(text, key)));
    select.value = value || '';
  }

  function updateDates(value) {
    const options = new Map([['', 'Все даты и сцены']]);
    for (const event of schedule.values()) {
      if (!show.value || show.value === event.name) {
        options.set(event.id, event.label + (show.value ? '' : ' · ' + event.name));
      }
    }
    setOptions(date, options, value);
  }

  function updateShows(title, id) {
    const titles = [...new Set([...schedule.values()].map(item => item.name))].sort((a,b) => a.localeCompare(b,'ru'));
    setOptions(show, new Map([['', 'Все спектакли'], ...titles.map(name => [name, name])]), title);
    updateDates(id);
  }

  function labelCount() {
    viewers.forEach(({ row }, i) => { row.hidden = i >= Number(count.value); });
    split.disabled = count.value === '1';
    for (const option of count.options) {
      const n = Number(option.value);
      option.textContent = n === 1 ? '1 билет' : n + (!split.checked ? ' рядом' : n < 5 ? ' билета' : ' билетов');
    }
  }

  for (let i = 1; i <= 10; i++) count.add(new Option(String(i), String(i)));
  count.value = saved.count || '2';
  price.value = saved.price || '';
  split.checked = saved.split === true;
  field('notify').checked = saved.notify === true;
  field('auto').checked = saved.auto !== false;
  labelCount();
  updateShows(saved.show, saved.date);

  function clamp() {
    if (!host.style.left) return;
    const rect = host.getBoundingClientRect();
    host.style.left = Math.max(0, Math.min(rect.left, innerWidth - rect.width)) + 'px';
    host.style.top = Math.max(0, Math.min(rect.top, innerHeight - rect.height)) + 'px';
  }

  function minimize(mini) {
    root.querySelector('section').classList.toggle('mini', mini);
    root.querySelector('main').hidden = mini;
    root.querySelector('strong').hidden = mini;
    field('toggle').textContent = mini ? 'М' : '−';
    field('toggle').setAttribute('aria-expanded', String(!mini));
    field('toggle').setAttribute('aria-label', mini ? 'Развернуть' : 'Свернуть');
    clamp();
  }
  field('toggle').onclick = () => minimize(!root.querySelector('main').hidden);
  const handle = root.querySelector('strong');
  handle.onpointerdown = event => {
    if (event.button !== 0) return;
    const rect = host.getBoundingClientRect();
    const dx = event.clientX - rect.left;
    const dy = event.clientY - rect.top;
    handle.setPointerCapture(event.pointerId);
    handle.onpointermove = move => {
      Object.assign(host.style, { left: move.clientX - dx + 'px', top: move.clientY - dy + 'px', right: 'auto', bottom: 'auto' });
      clamp();
    };
    handle.onlostpointercapture = () => { handle.onpointermove = null; };
  };
  window.addEventListener('resize', clamp);
  new ResizeObserver(clamp).observe(host);

  async function enableSound() {
    audio ??= new AudioContext();
    if (audio.state !== 'running') await audio.resume();
  }

  function ring() {
    if (audio?.state !== 'running') return;
    [659, 831, 1047].forEach((frequency, index) => {
      const t = audio.currentTime + index * 0.15;
      const wave = audio.createOscillator();
      const volume = audio.createGain();
      wave.frequency.value = frequency;
      volume.gain.setValueAtTime(0.001, t);
      volume.gain.exponentialRampToValueAtTime(0.2, t + 0.02);
      volume.gain.exponentialRampToValueAtTime(0.001, t + 0.32);
      wave.connect(volume).connect(audio.destination);
      wave.start(t);
      wave.stop(t + 0.33);
    });
  }

  field('sound').onclick = () => enableSound().then(ring).catch(() => hint('Проверьте разрешение на звук.'));
  document.addEventListener('click', () => enableSound().catch(() => {}), { once: true, capture: true });

  // Только чтение опубликованных схем. Заказ оформляется в штатном виджете.
  function readAPI(path) {
    return new Promise((resolve, reject) => {
      if (!appKey) return reject(new Error('На странице не найден виджет «Афиши».'));
      activeRequest = GM_xmlhttpRequest({
        method: 'GET',
        url: 'https://mapi.afisha.ru/api/v21/' + path,
        headers: { 'X-Application-Key': appKey, Accept: 'application/json' },
        anonymous: true,
        timeout: 12000,
        onerror: () => reject(new Error('Нет связи с «Афишей».')),
        onabort: () => reject(new Error('Проверка отменена.')),
        ontimeout: () => reject(new Error('«Афиша» долго не отвечает.')),
        onload(response) {
          const code = response.status;
          if ([401,403,429].includes(code)) {
            const retry = Number(response.responseHeaders?.match(/^retry-after:\s*(\d+)/im)?.[1]);
            pauseUntil = Date.now() + Math.max(120, retry || 0) * 1000;
            reject(new Error('«Афиша» ограничила доступ (HTTP ' + code + ').'));
            return;
          }
          let data;
          try { data = JSON.parse(response.responseText); }
          catch { reject(new Error('Сайт вернул неожиданный ответ.')); return; }
          if (data?.error?.codeDescription === 'noPlacesAvailable') return resolve(null);
          if (code < 200 || code >= 300 || data?.error) {
            reject(new Error('Ошибка «Афиши» · HTTP ' + code));
            return;
          }
          resolve(data);
        },
      });
    });
  }

  async function check(event, token) {
    // Старые номера Listim переводятся в номер сеанса виджета.
    if (event.id.length < 9 && !converted.has(event.id)) {
      const result = await readAPI('convert/session/' + event.id);
      if (!result?.sessionId || !/^\d+$/.test(String(result.sessionId))) throw new Error('Не удалось определить сеанс.');
      converted.set(event.id, String(result.sessionId));
    }
    if (token !== revision) return;
    const id = converted.get(event.id) || event.id;
    const hall = await readAPI('hall/' + id);
    if (token !== revision) return;
    if (!hall || hall.session?.hasAvailablePlaces === false) return { prices: [], groups: [], free: 0 };
    if (String(hall.session?.id) !== id || hall.session?.time?.slice(0, 16) !== event.stamp) {
      throw new Error('Время сеанса изменилось. Проверяю афишу заново.');
    }
    if (!Array.isArray(hall.levels)) throw new Error('Схема зала недоступна.');
    return seatOffers(hall, Number(count.value), Number(price.value) || Infinity, split.checked);
  }

  function matching() {
    return [...schedule.values()].filter(item => item.start > Date.now() &&
      (!show.value || item.name === show.value) && (!date.value || date.value === item.id));
  }

  async function refresh(token) {
    const response = await fetch('/afisha/', { cache: 'no-store', signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error('Ошибка загрузки афиши · HTTP ' + response.status);
    const html = await response.text();
    if (token !== revision) return;
    const template = document.createElement('template');
    template.innerHTML = html;
    const next = readSchedule(template.content);
    if (!next.size) throw new Error('Не удалось обновить афишу.');
    for (const [id, item] of next) {
      const old = schedule.get(id);

      if (!old || (item.selling && !old.selling)) checked.set(id, -1);
      if (item.stamp !== old?.stamp || item.name !== old?.name) {
        offers.delete(id);
        skipped.delete(id);
        prices.delete(id);
      }
    }
    schedule = next;
    for (const map of [checked, offers, prices, skipped]) {
      for (const id of map.keys()) if (!schedule.has(id)) map.delete(id);
    }
    updateShows(show.value, date.value);
    refreshAt = Date.now() + 45000;
    render();
  }

  function signature(group) {
    return JSON.stringify(group.map(seat => [seat.id, seat.level, seat.row, seat.number, seat.price]));
  }

  function describe(event, group) {
    const rows = new Map();
    for (const seat of group) {
      const label = seat.level + ' · ряд ' + seat.row;
      if (!rows.has(label)) rows.set(label, []);
      rows.get(label).push(seat.number);
    }
    const lines = [...rows].map(([label, numbers]) => label + (numbers.length === 1 ? ' · место ' : ' · места ') + numbers.join(', '));
    const total = group.reduce((sum, seat) => sum + seat.price, 0);
    return [event.name, event.label, ...lines, 'Итого по схеме · ' + money(total)].join('\n');
  }

  function render() {
    const first = offers.values().next().value;
    field('found').hidden = !first;
    field('next').hidden = offers.size < 2;
    field('next').textContent = 'Ещё предложений · ' + (offers.size - 1) + ' →';
    field('offer').textContent = first ? describe(first.event, first.group) : '';
    document.title = first ? '🎟 ' + first.event.name + ' · МХТ' : originTitle;
    const list = [...new Set([...prices.values()].flat())].sort((a,b) => a-b);
    field('live').replaceChildren(...list.map(p => new Option(money(p), String(p))));
    field('prices').textContent = list.length ? 'Цены схемы, ₽ · ' + list.map(p => p.toLocaleString('ru-RU')).join(' / ') : '';
  }

  function record(event, result) {
    const id = event.id;
    prices.set(id, result.prices);
    const ignored = skipped.get(id) || new Set();
    const keys = new Set(result.groups.map(signature));
    for (const key of ignored) if (!keys.has(key)) ignored.delete(key);
    const previous = offers.get(id);
    const group = result.groups.find(group => signature(group) === previous?.key) ||
      result.groups.find(group => !ignored.has(signature(group)));
    if (!group) offers.delete(id);
    else offers.set(id, { event, group, key: signature(group) });
    render();
    if (!group || previous?.key === signature(group)) return;
    if (offers.size === 1 || show.value) {
      minimize(false);
      root.querySelector('section').scrollTop = 0;
      ring();
    }
    if ((offers.size === 1 || show.value) && field('notify').checked && typeof GM_notification === 'function') {
      GM_notification({ title: 'Есть места · МХТ', text: describe(event, group), timeout: 10000 });
    }
    if (offers.size === 1 && field('reserve').checked && date.value === id && Number(price.value) > 0) {
      openWidget(offers.get(id), true);
    } else if (field('auto').checked && offers.size === 1) {
      openWidget(offers.get(id));
    }
  }

  function cancel() {
    revision++;
    clearTimeout(timer);
    activeRequest?.abort?.();
    activeRequest = null;
    field('open').disabled = false;
    field('next').disabled = false;
    field('skip').disabled = false;
  }

  function widgetUrl(id, key, siteOrigin) {
    if (!/^\d+$/.test(id) || !/^[a-z0-9-]{8,100}$/i.test(key || '') ||
        !['https://mxat.ru', 'https://www.mxat.ru'].includes(siteOrigin)) return null;
    const host = encodeURIComponent(siteOrigin + '/afisha/');
    return 'https://www.afisha.ru/w/session/' + id + '/' + key + '/' + host + '?embedType=modal';
  }

  function openWidget(offer, automatic = false) {
    const { event, group } = offer;
    const current = readSchedule(document).get(event.id);
    // Never click the waitlist button, a different date, or a stale card.
    const button = current?.stamp === event.stamp && current.selling &&
      current.button?.isConnected && !current.button.disabled ? current.button : null;
    const id = converted.get(event.id) || event.id;
    const target = widgetUrl(id, appKey, location.origin);
    if (!button && !target) {
      status('Нет доступной ссылки на схему. Поиск продолжен.');
      return false;
    }
    const summary = describe(event, group);
    const token = storeSelection(offer, id, automatic);
    field('checkout').checked = false;
    setRunning(false);
    if (!button) {
      // The schedule can change between loads. Use the same official session URL
      // as the widget, not a reload of the old listing or a checkout request.
      location.assign(target + '#mxat=' + token);
      return true;
    }
    opened = { id, token, text: summary, canFill: field('fill').checked, count: count.value };
    hint(summary);
    status('Проверьте результат в окне «Афиши».');
    minimize(true);
    button.click();
    return true;
  }

  async function review() {
    const offer = offers.values().next().value;
    if (!offer || !running) return;
    if (Date.now() < pauseUntil) {
      status('Пауза до ' + new Date(pauseUntil).toLocaleTimeString('ru-RU'));
      return;
    }
    cancel();
    const token = revision;
    field('open').disabled = true;
    field('next').disabled = true;
    field('skip').disabled = true;
    status('Сверяю места и стоимость…');
    try {
      const fresh = await check(offer.event, token);
      if (token !== revision) return;
      if (fresh.groups.some(group => signature(group) === offer.key)) {
        openWidget(offer);
        return;
      }
      record(offer.event, fresh);
      status('Предложение изменилось. Проверьте новые места.');
    } catch (error) {
      if (revision === token) status(error.message);
    } finally {
      if (revision === token) {
        field('open').disabled = false;
        field('next').disabled = false;
        field('skip').disabled = false;
        timer = setTimeout(() => scan(token), 5000);
      }
    }
  }

  field('next').onclick = () => {
    const first = offers.values().next().value;
    if (!first) return;
    offers.delete(first.event.id);
    offers.set(first.event.id, first);
    render();
  };
  field('open').onclick = review;
  field('skip').onclick = () => {
    const first = offers.values().next().value;
    if (!first) return;
    const id = first.event.id;
    if (!skipped.has(id)) skipped.set(id, new Set());
    skipped.get(id).add(first.key);
    offers.delete(id);
    render();
  };

  async function scan(token) {
    if (!running || token !== revision) return;
    let delay = 5000;
    try {
      if (Date.now() >= refreshAt) {
        refreshAt = Date.now() + 45000;
        await refresh(token);
        if (revision !== token) return;
      }
      const events = matching();
      for (const [id, offer] of offers) {
        if (offer.event.start <= Date.now()) offers.delete(id);
      }
      render();
      const ready = events.filter(event => event.sale <= Date.now());
      const nextSale = Math.min(...events.filter(e => e.sale > Date.now()).map(e => e.sale));
      if (!ready.length) {
        status(events.length ? 'Продажа откроется ' + new Date(nextSale).toLocaleString('ru-RU', {timeZone:'Europe/Moscow'}) + ' МСК' : 'Жду новых сеансов в афише.');
        delay = Math.min(15000, Math.max(500, nextSale - Date.now()));
        return;
      }
      if (Date.now() < pauseUntil) {
        status('Пауза по ограничению «Афиши» до ' + new Date(pauseUntil).toLocaleTimeString('ru-RU'));
        delay = pauseUntil - Date.now();
        return;
      }
      ready.sort((a,b) => (checked.get(a.id) ?? 0) - (checked.get(b.id) ?? 0) ||
        Number(b.selling) - Number(a.selling) || a.start - b.start);
      const event = ready[0];
      checked.set(event.id, Date.now());
      const result = await check(event, token);
      if (revision !== token) return;
      record(event, result);
      if (revision !== token) return;
      const progress = ready.filter(item => checked.get(item.id) > 0).length;
      status('Проверено ' + progress + ' из ' + ready.length + ' · ' + clock() +
        '\n' + event.name + ' · ' + event.label +
        '\nВ бюджете мест: ' + result.free + ' · Предложений: ' + offers.size);
      delay = Math.min(ready.length === 1 ? 6000 : 3500, Math.max(500, nextSale - Date.now()));
    } catch (error) {
      if (token !== revision) return;
      status(error.message + (pauseUntil > Date.now() ? ' Проверки приостановлены.' : ' Повторю через 20 секунд.'));
      delay = Math.max(20000, pauseUntil - Date.now());
    } finally {
      if (running && token === revision) timer = setTimeout(() => scan(token), delay);
    }
  }

  function setRunning(value) {
    cancel();
    running = value && price.validity.valid;
    if (!running) field('reserve').checked = false;
    field('run').textContent = running ? 'Остановить' : 'Запустить';
    for (const map of [checked, offers, prices, skipped]) map.clear();
    render();
    hint('');
    save();
    if (!price.validity.valid) {
      status('Введите положительную цену или оставьте поле пустым.');
      return;
    }
    if (!running) {
      status('Спектаклей: ' + (show.options.length - 1) + ' · Подходящих сеансов: ' + matching().length);
      return;
    }
    status('Проверяю наличие мест…');
    scan(revision);
  }

  field('checkout').onchange = () => {
    hint(field('checkout').checked ? 'Один переход по кнопке «Далее». Оплату подтверждаете вы.' : '');
  };
  field('reserve').onchange = () => {
    if (!field('reserve').checked) return;
    if (!date.value || !(Number(price.value) > 0)) {
      field('reserve').checked = false;
      hint('Для автоброни выберите конкретный сеанс и укажите лимит за билет.');
      return;
    }
    hint('При совпадении выбранные места будут добавлены в пустую корзину.');
    if (running) setRunning(true);
  };
  for (const control of controls) control.onchange = () => {
    if ([show, date, price, count, split].includes(control)) field('reserve').checked = false;
    if (control === show) updateDates('');
    labelCount();
    if (control === field('notify') || control === field('auto')) save();
    else setRunning(running);
  };
  field('run').onclick = () => setRunning(!running);
  document.addEventListener('click', event => {
    if (event.target.closest?.('[data-tickets] button')) {
      if (running) setRunning(false);
      minimize(true);
    }
  }, true);

  setRunning(saved.running === true);
  if (!running && (!schedule.size || location.search)) {
    refresh(revision).then(() => { if (!running) setRunning(false); }).catch(error => status(error.message));
  }
})();
