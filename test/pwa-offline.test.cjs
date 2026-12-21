const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const puppeteer = require('puppeteer');
const publicDir = path.resolve(__dirname, '../../estacionamiento-front-demo/public');

test('PWA operativa: entradas, salidas, persistencia offline, cifrado y reintento de sincronización', async () => {
  let disconnected = false, loseReply = true;
  const applied = new Map();
  const server = http.createServer(async (req, res) => {
    if (disconnected) { res.writeHead(503); res.end('unavailable'); return; }
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (pathname === '/api/offline/sync') {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const op = JSON.parse(raw); applied.set(op.id, op);
      if (loseReply) { loseReply = false; res.destroy(); return; }
      res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ status: 'SYNCED', operationId: op.id })); return;
    }
    // Incluye las tipografías del shell (offline-archivo.woff2, …): el service worker las guarda
    // con el resto y su instalación falla si alguna no responde.
    if (pathname === '/sw.js' || /^\/offline[-.][a-z0-9.\-]+$/.test(pathname) || ['/icon-192.png', '/icon-512.png'].includes(pathname)) {
      const file = path.join(publicDir, pathname);
      if (!fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
      res.setHeader('Content-Type', pathname.endsWith('.js') ? 'text/javascript' : pathname.endsWith('.html') ? 'text/html' : pathname.endsWith('.css') ? 'text/css' : pathname.endsWith('.woff2') ? 'font/woff2' : 'image/png');
      res.end(fs.readFileSync(file)); return;
    }
    if (pathname === '/api/private') { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ secret: 'do-not-cache' })); return; }
    res.setHeader('Content-Type', 'text/html');
    res.end('<!doctype html><title>Online</title><p>private-online-content</p><script>navigator.serviceWorker.register("/sw.js")</script>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await puppeteer.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.goto(origin + '/tickets');
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.waitForFunction(() => navigator.serviceWorker.controller);
    await page.evaluate(async () => {
      await fetch('/api/private');
      const vault = await import('/offline-vault.js');
      const capturedAt = new Date().toISOString();
      await vault.saveOperations({ version: 2, receiptDelivery: { print: true, qr: true, whatsapp: true }, business: { name: 'Playa prueba', address: 'Colón 123', phone: '341 555-1234', note: 'Lunes a jueves de 8:30 a 0:00\nViernes y sábado de 8:30 a 2:30' }, sessionId: crypto.randomUUID(), deviceId: crypto.randomUUID(), capturedAt, expiresAt: Date.now() + 86400000, vehicles: [], pending: [], types: [{ code: 'AUTO', name: 'Auto' }], pricing: { version: 1, capturedAt, schedule: { dayStartHour: 8, dayEndHour: 20, graceMinutes: 0, pricingDayTypeBasis: 'ENTRY' }, brackets: [{ id: 'one', vehicleType: 'AUTO', ticketDayType: null, label: 'Hasta una hora', uptoMinutes: null, price: 1000, recurringUnitMinutes: null }] } }, 'frase-local-segura-123');
    });
    const cached = await page.evaluate(async () => { const paths = []; for (const name of await caches.keys()) for (const r of await (await caches.open(name)).keys()) paths.push(new URL(r.url).pathname); return paths; });
    assert.ok(cached.includes('/offline.html')); assert.ok(!cached.includes('/tickets')); assert.ok(!cached.includes('/api/private'));
    disconnected = true; await page.setOfflineMode(true);
    await page.goto(origin + '/tickets', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#unlock', { visible: true });
    await page.type('#password', 'incorrecta'); await page.click('#unlock button');
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('no coincide'));
    await page.type('#password', 'frase-local-segura-123'); await page.click('#unlock button');
    await page.waitForFunction(() => !document.querySelector('#workspace').hidden);
    await page.type('#plate', 'ABC123'); await page.click('#entry button');
    await page.waitForFunction(() => document.querySelector('#pending').textContent.startsWith('1 '));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('#rows').textContent.includes('ABC123'));
    assert.equal(await page.$eval('#unlock', el => el.hidden), true);
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    assert.equal(await page.$eval('#workspace', el => el.hidden), false);
    await page.waitForFunction(() => !document.querySelector('#rows button').disabled);
    await page.click('#rows button');
    await page.waitForFunction(() => !document.querySelector('#exit').hidden).catch(async e => { throw new Error(e.message + ': ' + await page.$eval('#status', el => el.textContent)); });
    // El medio no viene elegido: el operador indica cómo le pagaron.
    await page.select('#method', 'CASH');
    await page.click('#confirm-exit');
    await page.waitForFunction(() => document.querySelector('#pending').textContent.startsWith('2 '));
    assert.doesNotMatch(await page.$eval('#rows', el => el.textContent), /ABC123/);
    assert.equal(await page.$$eval('#receipts button', els => els.length), 2);
    await page.waitForFunction(() => !document.querySelector('#receipts button').disabled);
    await page.click('#receipts button');
    await page.waitForSelector('#receipt-dialog[open]');
    assert.match(await page.$eval('#receipt-paper', el => el.textContent), /Playa prueba/);
    // El teléfono de contacto de la empresa, para llamar sin buscarlo.
    assert.match(await page.$eval('#receipt-paper', el => el.textContent), /Tel\. 341 555-1234/);
    // El texto del pie, renglón por renglón, como en el comprobante con conexión.
    assert.deepEqual(await page.$$eval('#receipt-paper .receipt-note', els => els.map(el => el.textContent)), ['Lunes a jueves de 8:30 a 0:00', 'Viernes y sábado de 8:30 a 2:30']);
    assert.match(await page.$eval('#receipt-paper', el => el.textContent), /pendiente de sincronización/);
    await page.emulateMediaType('print');
    assert.ok(await page.$eval('#receipt-paper', el => el.getBoundingClientRect().height > 0));
    await page.emulateMediaType('screen');
    await page.click('#receipt-close');
    await page.setViewport({ width: 1280, height: 900 });
    await page.screenshot({ path: path.resolve(__dirname, '../.tmp/offline-desktop.png'), fullPage: true });
    await page.setViewport({ width: 390, height: 844 });
    await page.screenshot({ path: path.resolve(__dirname, '../.tmp/offline-mobile.png'), fullPage: true });
    const stored = await page.evaluate(async () => {
      const db = await new Promise(resolve => { const r = indexedDB.open('parking-offline-consultation-v1'); r.onsuccess = () => resolve(r.result); });
      const record = await new Promise(resolve => { const r = db.transaction('vault').objectStore('vault').get('operations'); r.onsuccess = () => resolve(r.result); }); db.close();
      return new TextDecoder().decode(record.encrypted);
    });
    assert.ok(!stored.includes('ABC123'));
    for (const width of [320, 390, 768]) { await page.setViewport({ width, height: 740 }); assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)); }
    disconnected = false; await page.setOfflineMode(false);
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('No se borró'));
    await page.click('#sync');
    await page.waitForFunction(() => document.querySelector('#pending').textContent.startsWith('0 '));
    assert.equal(applied.size, 2);
    const ops = [...applied.values()]; assert.deepEqual(ops.map(o => o.kind), ['ENTRY', 'EXIT']); assert.equal(ops[0].registrationId, ops[1].registrationId);
    assert.equal(ops[1].expectedPrice, 1000);
    const parity = await page.evaluate(async () => {
      const { state } = await (await import('/offline-vault.js')).openOperations('frase-local-segura-123');
      const engine = await import('/offline-stay-pricing.js');
      const entry = '2026-09-24T22:30:00Z';
      const cases = [0, 1, 59, 60, 61, 120, 1440].map(minutes => ({ entry, exit: new Date(Date.parse(entry) + minutes * 60000).toISOString() }));
      return { pricing: state.pricing, cases: cases.map(c => ({ ...c, result: engine.calculateStayPrice(state.pricing, 'AUTO', new Date(c.entry), new Date(c.exit)) })) };
    });
    const backendEngine = require('../dist/tickets/pricing/stay-pricing').calculateStayPrice;
    for (const c of parity.cases) assert.deepEqual(c.result, JSON.parse(JSON.stringify(backendEngine(parity.pricing, 'AUTO', new Date(c.entry), new Date(c.exit)))));
    const race = await page.evaluate(async () => {
      const vault = await import('/offline-vault.js'); const opened = await vault.openOperations('frase-local-segura-123');
      const beforeRevision = await vault.getOperationsRevision();
      await vault.saveOperations(opened.state, 'frase-local-segura-123', opened.revision);
      if (await vault.getOperationsRevision() !== beforeRevision + 1) throw new Error('La revisión debe cambiar al escribir desde otra pestaña.');
      try { await vault.saveOperations(opened.state, 'frase-local-segura-123', opened.revision); return false; } catch { return true; }
    });
    assert.equal(race, true);
    // Un historial grande debe poder consultarse sin red, sin perder registros al paginar.
    await page.evaluate(async () => {
      const vault = await import('/offline-vault.js');
      const opened = await vault.openOperations('frase-local-segura-123');
      opened.state.receipts = Array.from({ length: 23 }, (_, i) => ({
        id: 'receipt-' + i, plate: 'AB' + String(i).padStart(3, '0') + 'CD', vehicleType: 'AUTO',
        kind: i % 2 ? 'EXIT' : 'ENTRY', entry: '2026-10-06T12:00:00Z',
        occurredAt: (i < 12 ? '2026-10-06' : '2026-10-07') + 'T15:' + String(i).padStart(2, '0') + ':00Z',
        price: 1000, collected: 0, method: 'CASH', business: opened.state.business,
        synced: i % 3 === 0, historical: i % 3 === 1,
      }));
      await vault.saveOperations(opened.state, 'frase-local-segura-123', opened.revision);
    });
    disconnected = true; await page.setOfflineMode(true);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelectorAll('.receipt-row').length === 8);
    assert.match(await page.$eval('#receipt-results', el => el.textContent), /1–8 de 23/);
    assert.equal(await page.$eval('#receipt-prev', el => el.disabled), true);
    await page.click('#receipt-next'); await page.click('#receipt-next');
    assert.equal(await page.$$eval('.receipt-row', els => els.length), 7);
    assert.equal(await page.$eval('#receipt-next', el => el.disabled), true);
    await page.type('#receipt-search', 'AB000');
    assert.equal(await page.$$eval('.receipt-row', els => els.length), 1);
    assert.equal(await page.$eval('.receipt-identity strong', el => el.textContent), 'AB000CD');
    await page.click('#receipts button');
    await page.waitForSelector('#receipt-dialog[open]');
    assert.match(await page.$eval('#receipt-paper', el => el.textContent), /AB000CD/);
    await page.click('#receipt-close');
    await page.click('#receipt-reset');
    await page.click('[data-receipt-kind="EXIT"]');
    await page.select('#receipt-state', 'pending');
    await page.$eval('#receipt-from', el => { el.value = '2026-10-07'; el.dispatchEvent(new Event('change')); });
    await page.$eval('#receipt-to', el => { el.value = '2026-10-07'; el.dispatchEvent(new Event('change')); });
    assert.deepEqual(await page.$$eval('.receipt-identity strong', els => els.map(el => el.textContent)), ['AB017CD']);
    await page.select('#receipt-state', 'historical');
    assert.deepEqual(await page.$$eval('.receipt-identity strong', els => els.map(el => el.textContent)), ['AB019CD', 'AB013CD']);
    await page.select('#receipt-state', 'synced');
    assert.deepEqual(await page.$$eval('.receipt-identity strong', els => els.map(el => el.textContent)), ['AB021CD', 'AB015CD']);
    await page.$eval('#receipt-from', el => { el.value = '2026-10-08'; el.dispatchEvent(new Event('change')); });
    assert.match(await page.$eval('#receipt-results', el => el.textContent), /Desde debe ser anterior/);
    assert.equal(await page.$$eval('.receipt-row', els => els.length), 0);
    await page.click('#receipt-reset');
    await page.type('#receipt-search', 'ZZZ');
    assert.equal(await page.$$eval('.receipt-row', els => els.length), 0);
    assert.match(await page.$eval('#receipts', el => el.textContent), /No encontramos/);
    await page.click('#receipt-reset');
    assert.match(await page.$eval('#receipt-results', el => el.textContent), /1–8 de 23/);
    for (const width of [320, 390, 768, 1280]) {
      await page.setViewport({ width, height: 900 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'sin overflow en ' + width);
      assert.ok(await page.evaluate(() => {
        const panel = document.querySelector('#receipts-section').getBoundingClientRect();
        return [...document.querySelectorAll('.receipt-filters input, .receipt-filters select')].every(el => {
          const bounds = el.getBoundingClientRect(); return bounds.left >= panel.left && bounds.right <= panel.right;
        });
      }), 'filtros dentro del panel en ' + width);

    }
    await page.screenshot({ path: path.resolve(__dirname, '../.tmp/offline-desktop.png'), fullPage: true });
    await page.setViewport({ width: 390, height: 844 });
    await page.screenshot({ path: path.resolve(__dirname, '../.tmp/offline-mobile.png'), fullPage: true });

    // La misma pantalla debe operar sin tarifas en gratuito y conservar su cola tras una recarga.
    await page.evaluate(async () => {
      const vault = await import('/offline-vault.js');
      const opened = await vault.openOperations('frase-local-segura-123');
      // Las entradas del servidor y las salidas locales tienen precisión de segundos.
      const capturedAt = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString();
      await vault.saveOperations({ ...opened.state, modalidad: 'GRATUITO', capturedAt, pricing: null, receiptDelivery: null, receipts: [], vehicles: [{ id: crypto.randomUUID(), modalidad: 'GRATUITO', plate: 'PREVIO1', vehicleType: 'AUTO', entry: capturedAt, pricing: null, collected: 0, eligible: true }], pending: [] }, 'frase-local-segura-123', opened.revision);
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('#rows').textContent.includes('PREVIO1'));
    await page.type('#plate', 'GRATIS1'); await page.click('#entry button');
    await page.waitForFunction(() => document.querySelector('#pending').textContent.startsWith('1 '));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('#rows').textContent.includes('GRATIS1'));
    assert.equal(await page.$eval('#receipts-section', el => el.hidden), true);
    for (let i = 0; i < 2; i++) {
      await page.waitForFunction(() => !document.querySelector('#rows button').disabled);
      await page.click('#rows button');
      await page.waitForFunction(() => !document.querySelector('#exit').hidden);
      assert.equal(await page.$eval('#payment-fields', el => el.hidden), true);
      assert.match(await page.$eval('#amount', el => el.textContent), /Permanencia: \d+ min$/);
      assert.doesNotMatch(await page.$eval('#amount', el => el.textContent), /\$|cobr/i);
      assert.equal(await page.$eval('#confirm-exit', el => el.textContent), 'Guardar salida pendiente');
      if (i === 0) {
        for (const [width, name] of [[390, 'mobile'], [1280, 'desktop']]) {
          await page.setViewport({ width, height: 900 });
          await page.screenshot({ path: path.resolve(__dirname, '../.tmp/offline-gratuito-' + name + '.png'), fullPage: true });
        }
      }
      await page.click('#confirm-exit');
      await page.waitForFunction(n => document.querySelector('#pending').textContent.startsWith(n + ' '), {}, i + 2);
    }
    assert.match(await page.$eval('#status', el => el.textContent), /Salida guardada/);
    for (const width of [320, 390, 1280]) {
      await page.setViewport({ width, height: 900 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
    const freeOps = await page.evaluate(async () => (await (await import('/offline-vault.js')).openOperations('frase-local-segura-123')).state.pending);
    assert.deepEqual(freeOps.map(op => op.kind), ['ENTRY', 'EXIT', 'EXIT']);
    for (const op of freeOps) for (const key of ['method', 'expectedPrice', 'expectedCollected']) assert.equal(op[key], undefined);
    disconnected = false; await page.setOfflineMode(false);
    await page.waitForFunction(() => document.querySelector('#pending').textContent.startsWith('0 '));
    assert.equal(applied.size, 5);
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
});
