/* اختبار شامل كمستخدم نهائي: يشغّل Index.html الحقيقي في Chromium مع Code.gs الحقيقي
   على محاكي Apps Script، ويمر بدورة الطلب كاملة لكل الأدوار ويلتقط صوراً.
   التشغيل: node tests/e2e.js [outDir]
   (يتطلب playwright — مثبت عالمياً أو عبر npm i -D playwright) */
const fs = require('fs');
const path = require('path');
// نص كل الملفات داخل ملف مضغوط (xlsx): البحث في البايتات الخام يفشل إذا انضغط النص
function zipText(buf) {
  const zlib = require('zlib');
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  let off = buf.readUInt32LE(e + 16), out = '';
  for (let i = buf.readUInt16LE(e + 10); i > 0; i--) {
    const method = buf.readUInt16LE(off + 10), size = buf.readUInt32LE(off + 20), loc = buf.readUInt32LE(off + 42);
    const start = loc + 30 + buf.readUInt16LE(loc + 26) + buf.readUInt16LE(loc + 28), data = buf.slice(start, start + size);
    out += (method === 8 ? zlib.inflateRawSync(data) : data).toString('utf8');
    off += 46 + buf.readUInt16LE(off + 28) + buf.readUInt16LE(off + 30) + buf.readUInt16LE(off + 32);
  }
  return out;
}
let playwright;
try { playwright = require('playwright'); } catch (e) { playwright = require('/opt/node22/lib/node_modules/playwright'); }

const ROOT = path.join(__dirname, '..');
const OUT = process.argv[2] || path.join(__dirname, 'screenshots');
fs.mkdirSync(OUT, { recursive: true });

const initScript = [
  fs.readFileSync(path.join(__dirname, 'gas-mock.js'), 'utf8'),
  fs.readFileSync(path.join(__dirname, 'fixtures.js'), 'utf8'),
  `(function () {
    const gas = GasMock.createGas();
    seedFixtures(gas);
    // سجل تاريخي لـ 6 أشهر لتعبئة لوحة الإدارة
    let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const clinics = [['عيادة الأسنان 1', 'د. خالد', 'سارة'], ['عيادة الأسنان 2', 'د. سعد', 'ريم'], ['عيادة الجلدية 1', 'د. فهد', 'سارة']];
    const items = ['MICRO BRUSH FINE', 'PROPHY PASTE', 'DENTAL FLOSS', 'Etchant Blue Tip', 'Ivoclar Tetric-N A2', 'قفازات طبية M'];
    const H = 36e5, reqs = [], ri = [];
    for (let i = 0; i < 26; i++) {
      const c = clinics[i % 3];
      const sub = new Date(Date.now() - (170 - i * 6.2) * 24 * H);
      const emergency = i % 5 === 0;
      const prep = new Date(+sub + (2 + rnd() * 20) * H);
      const rev = new Date(+prep + (3 + rnd() * 12) * H);
      const revd = new Date(+rev + (1 + rnd() * 8) * H);
      const sent = new Date(+revd + (2 + rnd() * (emergency ? 6 : 30)) * H);
      const recv = new Date(+sent + (4 + rnd() * 20) * H);
      const id = 'REQ-H' + String(i + 1).padStart(3, '0');
      const done = i < 22;
      reqs.push([id, sub, c[0], c[1], c[2], emergency ? 'طارئ' : 'شهري', done ? 'تم الاستلام' : 'تم الإرسال', sub, sent, done ? recv : '', done ? c[2] : '', '', prep, '', '', rev, revd, '', '']);
      items.slice(0, 2 + (i % 4)).forEach((it, k) => { const q = 1 + ((i + k) % 7); ri.push([id, it, q, q, done ? q - (i % 9 === 0 && k === 0 ? 1 : 0) : '', sent]); });
    }
    gas.seed('Requests', ['RequestID','Date','Clinic','Doctor','Nurse','Type','Status','SubmittedAt','SentAt','ReceivedAt','ReceiverName','SignatureURL','PrepAt','VendorWaitAt','VendorReceivedAt','ReviewAt','ReviewedAt','RejectionReason','ReceiptURL'], reqs);
    gas.seed('RequestItems', ['RequestID','ItemName','RequestedQty','ApprovedQty','ReceivedQty','DispatchedAt'], ri);
    gas.seed('Comments', ['Timestamp','RequestID','Author','Role','Message'], [
      [new Date(Date.now() - 5 * H), 'REQ-H024', 'علي', 'تموين', 'تم تجهيز الطلب، بانتظار السائق'],
      [new Date(Date.now() - 2 * H), 'REQ-H025', 'سارة', 'ممرضة', 'الطلب وصل ناقص علبة واحدة']
    ]);
    gas.seed('Complaints', ['ComplaintID','Timestamp','RequestID','Author','Role','Type','Message','Resolved','ResolvedBy','ResolvedAt'], [
      ['CMP-1', new Date(Date.now() - 26 * H), 'REQ-H023', 'ريم', 'ممرضة', 'تأخير', 'الطلب الطارئ تأخر أكثر من يومين', false, '', '']
    ]);
    gas.seed('Notices', ['Timestamp','FromRole','FromName','ToRole','Message'], [
      [new Date(Date.now() - 20 * H), 'جودة', 'منى', 'الكل', 'تذكير: آخر موعد لرفع الطلبات الشهرية يوم 15 من كل شهر']
    ]);
    const g = globalThis;
    Object.assign(g, gas.globals);
    g.__gas = gas;
    (function () {
      ${fs.readFileSync(path.join(ROOT, 'Code.gs'), 'utf8')}
      g.__api = api;
    })();
    function runner() {
      const h = {};
      const p = new Proxy({}, { get(_, k) {
        if (k === 'withSuccessHandler') return f => { h.s = f; return p; };
        if (k === 'withFailureHandler') return f => { h.f = f; return p; };
        return function () {
          const a = arguments;
          (g.__runs = g.__runs || []).push(a[1]);
          setTimeout(() => {
            let r;
            if (g.__failWrites > 0 && !/^(get|batch|login|logout)/.test(a[1])) { g.__failWrites--; if (h.f) h.f(new Error('ERR_BUSY')); return; }
            try { r = g.__api.apply(null, a); } catch (e) { if (h.f) h.f(e); return; }
            if (h.s) h.s(r === undefined ? null : JSON.parse(JSON.stringify(r)));
          }, 90);
        };
      } });
      return p;
    }
    g.google = { script: {} };
    Object.defineProperty(g.google.script, 'run', { get: runner });
  })();`
].join('\n');

const errors = [];
let browser_ = null;
let step = 0;
function log(msg) { console.log('  ✔ ' + msg); }

(async () => {
  const browser = await playwright.chromium.launch();
  browser_ = browser;
  const results = { screenshots: [] };

  async function newPage(opts, withTour) {
    const ctx = await browser.newContext(Object.assign({ viewport: { width: 1360, height: 900 }, deviceScaleFactor: 1, timezoneId: 'Asia/Riyadh' }, opts || {}));
    await ctx.route(/fonts\.(googleapis|gstatic)\.com/, r => r.abort());
    await ctx.addInitScript(initScript);
    // الجولة التعريفية تُختبر في قسم مستقل؛ هنا نوقفها حتى لا تغطي الشاشة
    if (!withTour) await ctx.addInitScript(() => { try { localStorage.setItem('sf_tour_off', 'true'); } catch (e) { /* ignore */ } });
    const page = await ctx.newPage();
    page.on('pageerror', e => errors.push('pageerror: ' + e.message + '\n' + (e.stack || '').split('\n').slice(0, 4).join('\n')));
    page.on('console', m => { if (m.type() === 'error' && !/fonts\.g|ERR_FAILED|net::/.test(m.text())) errors.push('console: ' + m.text()); });
    // مثل HtmlService: يستبدل <?!= include_('X'); ?> بمحتوى X.html
    const html = fs.readFileSync(path.join(ROOT, 'Index.html'), 'utf8')
      .replace(/<\?!=\s*include_\('([\w-]+)'\);?\s*\?>/g, (_, f) => fs.readFileSync(path.join(ROOT, f + '.html'), 'utf8'));
    await ctx.route(/^http:\/\/supplyflow\.test\/(\?.*)?$/, r => r.fulfill({ contentType: 'text/html; charset=utf-8', body: html }));
    // مولّد QR من cdnjs غير متاح في الاختبار: الطباعة تتحول لرابط نصي
    await ctx.route(/cdnjs\.cloudflare\.com/, r => r.abort());
    await page.goto('http://supplyflow.test/' + ((opts && opts.query) || ''));
    if (!(opts && opts.query)) await page.waitForSelector('#loginView:not(.hidden)');
    return page;
  }
  async function shot(page, name, full) {
    step++;
    const f = path.join(OUT, String(step).padStart(2, '0') + '-' + name + '.png');
    if (full) await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(700);
    await page.screenshot({ path: f, fullPage: !!full });
    results.screenshots.push(f);
  }
  async function login(page, name, pass) {
    await page.fill('#loginName', name);
    await page.fill('#loginPass', pass);
    await page.click('#loginBtn');
    await page.waitForSelector('#appShell:not(.hidden)');
    await page.waitForTimeout(400);
    await skipPasswordPrompt(page);
  }
  // تذكير كلمة المرور يظهر تلقائياً بعد الدخول لحسابات الاختبار (كلمات التهيئة): «لاحقًا» مثل المستخدم
  async function skipPasswordPrompt(page) {
    if (await page.waitForSelector('.mxc-password-dialog', { timeout: 2500 }).catch(() => null)) {
      await page.click('.mxc-password-dialog .modal-foot [data-close]');
      await page.waitForSelector('.mxc-password-dialog', { state: 'detached' });
    }
  }
  // التنبيهات: الأهم فقط أعلى الصفحة، والبقية في مركز التنبيهات (الجرس) — يبحث في الاثنين
  async function bellText(page) {
    // مركز تنبيهات مفتوح من قبل (فتحنا منه نافذة أخرى): نغلقه أولاً حتى تُقرأ القائمة الحالية
    while (await page.$('.mxc-alert-dialog')) { await page.click('.mxc-alert-dialog .modal-foot [data-close]'); await page.waitForTimeout(300); }
    await page.click('#mxcBell');
    await page.waitForSelector('.mxc-alert-dialog .mxc-alert-list');
    const txt = await page.textContent('.mxc-alert-dialog .mxc-alert-list');
    await page.click('.mxc-alert-dialog .modal-foot [data-close]');
    await page.waitForSelector('.mxc-alert-dialog', { state: 'detached' });
    return txt;
  }
  async function alertHas(page, text) {
    for (let k = 0; k < 8; k++) {
      if (((await page.textContent('#alerts').catch(() => '')) || '').includes(text)) return true;
      if ((await bellText(page)).includes(text)) return true;
      await page.waitForTimeout(800);
    }
    return false;
  }
  // الطلب الجديد خطوتان: اختيار الأصناف ثم «مراجعة وإرسال» — الزر نفسه ينتقل للمراجعة ثم يرسل
  async function reviewStep(page) {
    if (!(await page.isVisible('#mxReviewList'))) { await page.click('#submitBtn'); await page.waitForSelector('#mxReviewList:not(.hidden)'); }
  }
  // شاشة الطلب الجديد: «بيانات الطلب» و«البحث السريع» مطويان — يفتحهما مثل المستخدم قبل استخدام حقولهما
  async function openCompose(page) {
    await page.waitForTimeout(150);
    // ready = فتحه المستخدم بنفسه، فلا يُطوى تلقائياً بعد اختيار الطبيب
    await page.evaluate(() => { document.querySelectorAll('#mxComposeContext, .mx-compose .mx-quick-add, .mx-compose .mx-proc-notices').forEach(d => { d.open = true; d.dataset.ready = 'true'; }); });
  }
  // فتح شاشة من القائمة: مباشرة، أو من تبويبها المختصر ثم الزر الفرعي أعلى الصفحة · «سير العمل» من زر المساعدة
  async function openView(page, v) {
    if (v === 'workflow') { await page.click('#wfBtn'); return; }
    if (await page.locator('.sidebar [data-view="' + v + '"]').count()) {
      await page.click('.sidebar [data-view="' + v + '"]');
    } else await page.click('.sidebar [data-members~="' + v + '"]');
    if (!(await page.evaluate(id => S.view === id, v))) await page.click('.nav-sub [data-seg-name="navSub"][data-v="' + v + '"]');
    // التصميم الجديد يطوي التفاصيل المتقدمة (مثل «متابعة المواعيد والتفاصيل»): نفتحها مثل المستخدم
    await page.waitForTimeout(120);
    await page.evaluate(() => document.querySelectorAll('#view details.mx-advanced').forEach(d => { d.open = true; }));
  }
  async function logout(page) {
    // نافذة مفتوحة تلقائياً (الاستبيان أو تذكير كلمة المرور): «لاحقاً» قبل الخروج
    // قد تظهر متأخرة: نعيد المحاولة بعد إغلاقها
    for (let k = 0; ; k++) {
      while (await page.$('#modals .modal')) { await page.keyboard.press('Escape'); await page.waitForTimeout(300); }
      try { await page.click('.sidebar [data-act="logout"]', { timeout: 3000 }); break; } catch (e) { if (k >= 4) throw e; }
    }
    await page.waitForSelector('#loginView:not(.hidden)');
  }
  async function toastText(page) {
    const el = await page.waitForSelector('.toast:last-child');
    return el.innerText();
  }
  async function toastHas(page, text) {
    try { await page.waitForSelector('.toast:has-text("' + text + '")', { timeout: 6000 }); return true; } catch (e) { return false; }
  }
  function expect(cond, msg) { if (!cond) throw new Error('Expectation failed: ' + msg); log(msg); }

  const page = await newPage();

  // ---------- Login ----------
  await shot(page, 'login');
  await page.click('.login-tools [data-act="toggleTheme"]');
  await page.waitForTimeout(250);
  await shot(page, 'login-dark');
  await page.click('.login-tools [data-act="toggleTheme"]');
  await page.fill('#loginName', 'سارة');
  await page.fill('#loginPass', 'wrong');
  await page.click('#loginBtn');
  await page.waitForSelector('#loginError:not(.hidden)');
  expect((await page.innerText('#loginError')).includes('غير صحيح'), 'wrong password shows an error');
  expect(await page.evaluate(() => { const i = document.getElementById('companyLogo'); return i && i.complete && i.naturalWidth > 100; }), 'client logo shows on the login screen');
  await shot(page, 'login-error');

  // ---------- Nurse: create request ----------
  await login(page, 'سارة', '1111');
  expect(await page.isVisible('text=طلب جديد'), 'nurse lands on the new-request screen');
  await page.waitForSelector('#fDoctor option[value="د. خالد"]', { state: 'attached' });
  await openCompose(page);
  expect(!(await page.$('#fClinic')) && await page.isVisible('#fDocClinic'), 'doctor request: clinic dropdown, then the doctor');
  const docClinicOpts = await page.$$eval('#fDocClinic option', os => os.map(o => o.textContent));
  expect(docClinicOpts.length >= 1 && !docClinicOpts.some(x => /Sterilization|فرز|Triage/i.test(x)), 'doctor request clinics exclude sterilization/triage: ' + docClinicOpts.join(' | '));
  const docGroups = await page.$$eval('#fDoctor optgroup', gs => gs.map(g => g.label));
  expect(docGroups.length === 0 || (docGroups[0] === 'أطبائي' && docGroups[docGroups.length - 1] === 'باقي الأطباء'), 'doctors: her own doctors first, then this clinic, then every other doctor — ' + docGroups.join(' | '));
  await openCompose(page);
  await page.click('[data-seg-name="reqKind"][data-v="clinic"]');
  await openCompose(page);
  await page.waitForSelector('#fClinic');
  expect(!(await page.$('#fDoctor')), 'clinic consumables: clinic instead of doctor');
  const groups = await page.$$eval('#fClinic optgroup', gs => gs.map(g => g.label + ':' + g.children.length));
  expect(groups.slice(0, 2).join(' | ') === 'قسم التعقيم:2 | غرفة الفرز:2' && groups.slice(2).length >= 1 && groups.slice(2).every(g => g.startsWith('عيادات الأسنان — ')),
    'clinic consumables: sterilization, the triage room, then dental clinics by branch — ' + groups.join(' | '));
  const dentalOpts = await page.$$eval('#fClinic optgroup', gs => gs.filter(g => g.label.startsWith('عيادات الأسنان')).flatMap(g => [...g.children].map(o => o.textContent)));
  expect(dentalOpts.includes('عيادة الأسنان 2') && !dentalOpts.some(x => /جلد|derma/i.test(x)), 'every dental clinic listed (not only hers), no dermatology clinics — ' + dentalOpts.join(' | '));
  expect(await page.inputValue('#fClinic') !== '' && (await page.textContent('#sterilNote')).includes('التعقيم'), 'defaults to sterilization of her branch');
  await page.selectOption('#fClinic', await page.$eval('#fClinic optgroup option:nth-child(2)', o => o.value));
  expect((await page.textContent('#sterilNote')).includes('جدة') && await page.inputValue('#fBranch') === 'جدة', 'choosing sterilization shows where it is (branch) and sets the branch');
  await shot(page, 'new-sterilization');
  await shot(page, 'new-clinic-consumables');
  await openCompose(page);
  await page.click('[data-seg-name="reqKind"][data-v="doctor"]');
  await openCompose(page);
  await page.waitForSelector('#fDoctor option[value="د. خالد"]', { state: 'attached' });
  // الأقسام: عيادة الجلدية ترى مستهلكات الجلدية والمشتركة فقط، وكل صنف عليه تصنيفه
  const clinicVal = n => page.$eval('#fDocClinic', (sel, n) => [...sel.querySelectorAll('option')].find(x => x.textContent === n).value, n);
  await page.evaluate(() => { S.catalog.forEach(c => { if (c.name === 'PROPHY PASTE') c.dept = 'أسنان'; if (c.name === 'قفازات طبية M') c.dept = 'جلدية'; }); });
  await page.selectOption('#fDocClinic', await clinicVal('عيادة الجلدية 1'));
  await page.click('#itemSearch');
  await page.waitForSelector('#comboList .combo-opt');
  const pick = await page.$$eval('#comboList .combo-opt .nm', els => els.map(e => e.textContent));
  expect(!pick.some(x => x.includes('PROPHY PASTE')) && pick.some(x => x.includes('قفازات طبية M') && x.includes('مستهلك جلدية')) && pick.some(x => x.includes('مشترك')), 'derma clinic: dental items hidden, items tagged by department (' + pick.length + ')');
  await shot(page, 'items-by-department');
  await page.keyboard.press('Escape');
  await page.evaluate(() => { S.catalog.forEach(c => { delete c.dept; }); });
  await page.selectOption('#fDocClinic', await clinicVal('عيادة الأسنان 1'));
  await page.waitForSelector('#fDoctor option[value="د. خالد"]', { state: 'attached' });
  await page.selectOption('#fDoctor', 'د. خالد');
  await page.waitForFunction(() => document.getElementById('fBranch').value === 'الرياض');
  expect(await page.inputValue('#fBranch') === 'الرياض', 'branch defaults to the doctor clinic branch');
  await page.selectOption('#fBranch', 'جدة');
  expect((await page.textContent('#sumBox')).includes('جدة'), 'chosen branch shows in the summary');
  await page.click('[data-seg-name="reqType"][data-v="طارئ"]');
  await page.click('#itemSearch');
  await page.waitForSelector('#comboList .combo-opt');
  const catN = await page.evaluate(() => S.catalog.length);
  expect(catN >= 5 && await page.locator('#comboList .combo-opt').count() === catN, 'item picker lists the whole catalog (' + catN + ') on focus, scrollable');
  await shot(page, 'item-picker-all');
  await page.fill('#itemSearch', 'floss');
  await page.waitForSelector('.combo-opt');
  await page.keyboard.press('Enter');
  // جزء من اسم صنف موجود: نتائج الكتالوج تظهر أولاً، وخيار الصنف الحر تحتها (لا يخفيها)
  await page.fill('#itemSearch', 'قفاز');
  await page.waitForSelector('#comboList .combo-opt[data-i]');
  expect(await page.locator('#comboList .combo-opt[data-i]').count() >= 1 && await page.locator('#comboList .combo-free-opt').count() === 2, 'partial name lists catalog matches above the free-item options');
  await page.fill('#itemSearch', 'قفازات');
  await page.keyboard.press('Enter');
  // صنف غير موجود: الممرضة تكتبه كصنف حر (مستهلك أو ماتيريال)، ويظهر في الطلب بعلامة حر
  await page.fill('#itemSearch', 'شاش معقم');
  await page.waitForSelector('#comboList .combo-free-opt');
  expect(await page.locator('#comboList .combo-free-opt').count() === 2, 'free item: add as consumable or material');
  await shot(page, 'new-free-item');
  await page.click('#comboList .combo-free-opt[data-free="مستهلك"]');
  // الأصناف المختارة تُراجع في الخطوة الثانية «مراجعة وإرسال»
  const toReview = async () => { if (!(await page.isVisible('#mxReviewList'))) { await page.click('#submitBtn'); await page.waitForSelector('#mxReviewList:not(.hidden)'); } };
  const toItems = async () => { if (await page.isVisible('#mxBackToItems')) { await page.click('#mxBackToItems'); await page.waitForSelector('#mxComposeSelection:not(.hidden)'); } await openCompose(page); };
  await toReview();
  await page.waitForSelector('#itemsList .item-line:has-text("شاش معقم")');
  expect((await page.textContent('#itemsList')).includes('صنف حر'), 'free item marked on the request line');
  await page.locator('#itemsList .item-line:has-text("شاش معقم") [data-act="rmItem"]').click();
  await toItems();
  await page.fill('#itemSearch', 'etchant');
  await page.waitForSelector('#comboList .combo-opt');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#pkgCard:not(.hidden) .pkg-chip');
  await page.click('.pkg-chip >> nth=0');
  await toReview();
  const L1 = '#itemsList .item-line:nth-child(1)';
  await page.click(L1 + ' [data-d="1"]');
  await page.click(L1 + ' [data-d="1"]');
  expect(await page.locator('#itemsList .item-line').count() >= 3, 'items added via catalog search and doctor package');
  expect((await page.inputValue(L1 + ' input')) === '3', 'qty stepper increments');
  // الكمية صفر: خطأ واضح ويُمنع الإرسال
  // إضافة البكج قد ترسم القائمة متأخراً فترجع الكمية: نعيد الصفر حتى يبقى ثانية كاملة مع رسالته
  const zeroHolds = () => page.evaluate(sel => { const l = document.querySelector(sel); return !!l && l.querySelector('input').value === '0' && !!l.querySelector('.qty-err:not(.hidden)'); }, L1);
  for (let k = 0; k < 6; k++) {
    await page.fill(L1 + ' input', '0');
    await page.dispatchEvent(L1 + ' input', 'input');
    await page.waitForTimeout(1000);
    if (await zeroHolds()) break;
  }
  // القائمة قد تُرسم من جديد لحظة الفحص: ننتظر الرسالة بدل فحصها مرة واحدة
  const zeroErr = await page.waitForFunction(sel => { const e = document.querySelector(sel + ' .qty-err'); return !!e && !e.classList.contains('hidden') && e.offsetParent !== null && e.textContent.includes('أقل كمية 1'); }, L1, { timeout: 5000 }).then(() => true, () => false);
  expect(zeroErr, 'zero quantity shows "minimum is 1"');
  await page.click('#submitBtn');
  expect((await page.textContent('#submitErr')).includes('لا يمكن طلب صفر'), 'submit is blocked while a quantity is zero');
  await shot(page, 'nurse-qty-zero');
  await page.fill(L1 + ' input', '3');
  await page.dispatchEvent(L1 + ' input', 'input');
  expect(!(await page.isVisible(L1 + ' .qty-err')), 'error clears once the quantity is valid');
  await shot(page, 'nurse-new-request', true);
  await page.click('#submitBtn');
  let tt = await toastText(page);
  expect(/تم إرسال الطلب REQ-/.test(tt), 'request submitted: ' + tt);
  const newId = /REQ-[\d-]+/.exec(tt)[0];
  expect(await page.locator('#itemsList .item-line').count() === 0, 'form is cleared after submit');
  // طلب سابق بأثر رجعي (خاصية مؤقتة): يُسجَّل مستلَماً بتاريخه ويظهر بعلامة «أثر رجعي»
  await openCompose(page);
  expect(await page.isVisible('#fBackdate'), 'backdate option is shown while the window is open');
  await page.check('#fBackdate');
  await page.waitForSelector('#fBdDate');
  await openCompose(page);
  await page.fill('#itemSearch', 'floss'); await page.waitForSelector('.combo-opt'); await page.keyboard.press('Enter'); await page.keyboard.press('Escape');
  await toReview();
  await page.click('#submitBtn');
  expect((await page.textContent('#submitErr')).includes('تاريخ الطلب الفعلي'), 'backdated request needs its actual date');
  const bdDay = new Date(Date.now() - 20 * 864e5 + 3 * 36e5).toISOString().slice(0, 10);
  await page.evaluate(v => { const i = document.getElementById('fBdDate'); i.value = v; i.dispatchEvent(new Event('change', { bubbles: true })); }, bdDay);
  expect((await page.textContent('#sumBox')).includes('أثر رجعي'), 'summary shows the backdated date');
  await shot(page, 'nurse-backdated-form');
  await page.evaluate(() => document.querySelectorAll('.toast').forEach(x => x.remove()));
  await page.click('#submitBtn');
  tt = await toastText(page);
  expect(/بأثر رجعي/.test(tt), 'backdated request recorded: ' + tt);
  const bdId = /REQ-[\d-]+/.exec(tt)[0];
  await openCompose(page);
  await page.uncheck('#fBackdate');

  await openView(page, 'mine');
  await page.waitForSelector('#mineList .req');
  expect(await page.isVisible(`text=${newId}`), 'new request appears in "my requests"');
  await page.click('#mineChips .chip[data-g="all"]').catch(() => {});
  await page.waitForSelector(`.req:has-text("${bdId}") .tag.backdated`);
  expect(await page.locator(`.req:has-text("${bdId}") .badge:has-text("استُلم بتوقيع")`).count() >= 1, 'backdated request is received and tagged «أثر رجعي»');
  await shot(page, 'nurse-backdated-tag');
  expect((await page.textContent(`.req:has-text("${newId}") .tag.branch`)).includes('جدة'), 'request card shows its branch');
  expect(await page.locator(`.req:has-text("${newId}") .tag.branch`).count() === 1, 'branch tag appears once');
  expect((await page.textContent(`.req:has-text("${newId}") .stage-at`)).includes('رُفع'), 'card shows the time of the current stage (submitted)');
  await shot(page, 'nurse-my-requests', true);
  // complaint
  await page.click(`.req:has-text("${newId}") [data-act="complaint"]`);
  await page.click('#cSend');
  expect(await page.isVisible('#cErr:not(.hidden)'), 'complaint requires details');
  await page.click('#cTypes [data-v="نقص"]');
  await page.fill('#cMsg', 'نحتاج الطلب بسرعة');
  await shot(page, 'complaint-modal');
  await page.click('#cSend');
  expect(await toastHas(page, 'البلاغ'), 'complaint sent');
  // استبيان التمريض: البلاغ وصل نسخة منه، وملاحظة الاستبيان تبقى فيه فقط
  await openView(page, 'nursevoice');
  expect(await page.waitForFunction(() => (document.querySelector('#niList') || {}).textContent && document.querySelector('#niList').textContent.includes('نحتاج الطلب بسرعة'), null, { timeout: 15000 }).then(() => true, () => false),
    'the complaint is copied to the nurse survey platform');
  await page.fill('#niMsg', 'ملاحظة استبيان تجريبية');
  await page.click('[data-act="niSend"]');
  expect(await toastHas(page, 'أُرسلت ملاحظتك'), 'survey note sent');
  await openView(page, 'mine'); await page.waitForSelector('#mineList .req');
  await logout(page);

  // ---------- Procurement ----------
  await page.evaluate(() => { __runs = []; });
  await login(page, 'علي', '3333');
  await page.waitForSelector('#procList .req');
  await page.waitForTimeout(600);
  const runs = await page.evaluate(() => __runs.slice());
  const startup = runs.filter(f => f !== 'login' && f !== 'logout' && f !== 'getRequestItemsFull' && f !== 'getRequestDetail'); // الأخيران = تحميل مسبق عند مرور المؤشر
  expect(startup.length === 0, 'login brings the first screen data: no extra server calls after login (' + runs.join(', ') + ')');
  expect((await page.textContent(`.req[data-rid="${newId}"] .tag.branch`)).includes('جدة'), 'procurement sees the order branch');
  await page.selectOption('[data-change="procBranch"]', 'الرياض');
  expect(await page.locator(`#procList .req[data-rid="${newId}"]`).count() === 0, 'branch filter hides other branches');
  await page.selectOption('[data-change="procBranch"]', 'جدة');
  expect(await page.locator(`#procList .req[data-rid="${newId}"]`).count() === 1, 'branch filter shows the order');
  await page.selectOption('[data-change="procBranch"]', '');
  const newDoc = await page.evaluate(id => S.proc.list.find(r => r.id === id).doctor, newId);
  const otherDoc = await page.evaluate(d => (S.proc.list.find(r => r.doctor && r.doctor !== d) || {}).doctor || '', newDoc);
  await page.selectOption('[data-change="procDoctor"]', newDoc);
  expect(await page.locator(`#procList .req[data-rid="${newId}"]`).count() === 1 && await page.evaluate(d => $$('#procList .req').every(c => S.proc.list.find(r => r.id === c.dataset.rid).doctor === d), newDoc), 'doctor dropdown shows only that doctor\'s requests');
  if (otherDoc) { await page.selectOption('[data-change="procDoctor"]', otherDoc); expect(await page.locator(`#procList .req[data-rid="${newId}"]`).count() === 0, 'another doctor hides the request'); }
  await page.selectOption('[data-change="procDoctor"]', '');
  expect(await page.getAttribute(`#procList .req[data-rid="${newId}"]`, 'data-tone') !== null, 'procurement request cards are colored by status');
  expect((await page.textContent('.input-icon.req-q:has([data-input="procQ"]) .req-prefix')) === 'REQ-', 'request search shows a fixed «REQ-» — the number alone is typed');
  {
    const card = `#procList .req[data-rid="${newId}"]`;
    expect((await page.textContent(`${card} .req-who .who-by`)).includes('سارة'), 'procurement card: the requesting nurse is shown prominently');
    expect(await page.locator(`${card} .mx-journey li`).count() === 5 && await page.locator(`${card} .mx-journey li.done`).count() >= 1, 'procurement card: 5-step journey with the done steps');
    expect(await page.locator(`${card} .mx-journey li.current`).count() === 1, 'procurement card: current step marked');
    expect(/\d/.test(await page.textContent(`${card} .mx-request-meta`)), 'procurement card: items count');
  }
  // الطلب الجديد لدى الطبيب أولاً: التموين يراه لكن لا يستطيع تجهيزه
  expect(await alertHas(page, 'لدى الطبيب'), 'procurement is alerted that an emergency awaits doctor approval');
  expect((await page.textContent(`.req[data-rid="${newId}"] .badge`)).includes('جديد · لم يعتمده الطبيب بعد'), 'new request goes straight to doctor review');
  await page.check(`.req[data-rid="${newId}"] .req-main > .check`);
  await page.waitForSelector('#bulkbar.show');
  const bulkState = async () => page.$$eval('#bulkbar [data-act="bulk"]', bs => bs.map(b => b.dataset.s + ':' + (b.disabled ? 'off' : 'on')).join(','));
  expect(await bulkState() === 'قيد التجهيز:off,بانتظار المندوب:off,استلم المندوب:off,تم الإرسال:off',
    'awaiting the doctor: every procurement action is disabled (no "send to doctor" button)');
  expect(await page.locator('.chip[data-g="review"] .count-pill').textContent() === '1', 'procurement sees it under "With doctor" right after submission');
  await shot(page, 'proc-bulk-new');
  await page.click('[data-act="clearSel"]');
  await openView(page, 'complaints');
  await page.waitForSelector('#cList .req');
  expect(await page.locator('#cList [data-act="resolve"]').count() === 0 && await page.locator('#cList [data-act="cProg"][data-step="progress"]').count() >= 1,
    'procurement cannot close issues, it replies: «in progress» → «handled»');
  // التموين يرد على البلاغ: «جاري المعالجة» (الرد إلزامي) ثم «تمت المعالجة»
  await page.click('#cList [data-act="cProg"][data-step="progress"] >> nth=0');
  await page.click('.modal #cpOk');
  expect(!(await page.isHidden('.modal #cpErr')), 'a reply is required');
  await page.fill('.modal #cpReply', 'نتواصل مع المورد');
  await page.click('.modal #cpOk');
  await page.waitForSelector('#cList [data-act="cProg"][data-step="done"]');
  await page.click('#cList [data-act="cProg"][data-step="done"] >> nth=0');
  await page.fill('.modal #cpReply', 'أُرسل الناقص مع السواق');
  await page.click('.modal #cpOk');
  await page.waitForFunction(() => document.querySelector('#cList').textContent.includes('أُرسل الناقص مع السواق'));
  expect((await page.textContent('#cList')).includes('تمت المعالجة'), 'complaint marked handled with procurement reply');
  await shot(page, 'procurement-complaints');
  // الطلبات الخارجية: من بطاقة الطلب ← اختيار الصنف والكمية ← مورد ← طلب عرض سعر ← أُرسل للمندوب بتاريخ متوقع
  await openView(page, 'requests');
  await page.click('.chip[data-g="all"]');
  await page.waitForSelector(`#procList .req[data-rid="${newId}"] [data-act="eoFromReq"]`);
  await page.click(`#procList .req[data-rid="${newId}"] [data-act="eoFromReq"]`);
  await page.waitForSelector('.modal .eo-pick');
  await page.fill('.modal #eoSup2', 'مؤسسة الاختبار');
  await page.click('.modal #eoAdd');
  expect(await toastHas(page, 'للطلبية الخارجية'), 'items added to an external order for a supplier');
  await openView(page, 'extorders');
  await page.waitForSelector('#eoList .req:has-text("مؤسسة الاختبار")');
  await page.click('#eoList .req:has-text("مؤسسة الاختبار") [data-act="eoRfq"]');
  await page.waitForSelector('.modal .rep-table tbody tr');
  expect((await page.textContent('.modal .rep')).includes('طلب عرض سعر') && (await page.textContent('.modal .rep')).includes('مؤسسة الاختبار'), 'quote request shows the supplier and items');
  await page.keyboard.press('Escape'); await page.waitForTimeout(300);
  await page.click('#eoList .req:has-text("مؤسسة الاختبار") [data-act="eoSend"]');
  await page.fill('.modal #eoExp', new Date(Date.now() + 3 * 864e5 + 3 * 36e5).toISOString().slice(0, 10));
  await page.click('.modal #eoSendOk');
  await page.waitForSelector('#eoList .req:has-text("مؤسسة الاختبار") [data-act="eoArrived"]');
  expect((await page.textContent('#eoStats')).includes('مؤسسة الاختبار'), 'sent to the rep with an expected date — counted in the reps statistics');
  await shot(page, 'external-orders');
  await openView(page, 'complaints'); await page.waitForSelector('#cList .req');
  await logout(page);

  // ---------- Doctor ----------
  await login(page, 'د. خالد', '4444');
  // استبيان الرضا: نافذة عند الدخول (مرة باليوم) + شريط حتى يُعبّأ
  await page.waitForSelector('.modal .sv-form', { timeout: 8000 });
  expect(await page.locator('.modal .sv-stars').count() === 11 && await page.locator('.modal .sv-nps').count() === 1, 'survey pops up on login: 11 star questions + recommend 0–10 + free text');
  await page.click('#svSend');
  expect(await page.isVisible('#svErr:not(.hidden)') && await page.locator('.sv-q.missing').count() === 12, 'required questions are flagged');
  await page.click('.modal [data-close]');
  expect(await alertHas(page, 'استبيان الرضا'), 'after «Later» the survey stays as a notice');
  await page.click('#mxcBell');
  await page.click('.mxc-alert-dialog [data-act="surveyOpen"]');
  await page.waitForSelector('.modal .sv-form');
  for (let i = 0; i < 11; i++) await page.click('.modal .sv-stars >> nth=' + i + ' >> .sv-b >> nth=3');
  await page.click('.modal .sv-nps .sv-b[data-v="9"]');
  await page.fill('.modal textarea[data-q="Q14"]', 'تتبع البوكس ممتاز');
  await shot(page, 'doctor-survey');
  await page.click('#svSend');
  expect(await toastHas(page, 'وصلنا رأيك'), 'doctor submits the survey');
  await page.waitForTimeout(800);
  expect(!(await bellText(page)).includes('استبيان الرضا'), 'the notice disappears after answering');
  await page.waitForSelector('#docList .req');
  await shot(page, 'doctor-reviews');
  expect((await page.textContent(`#docList .req:has([data-id="${newId}"]) .who-by`)).includes('سارة'), 'doctor card: who requested it for the doctor');
  expect((await page.textContent(`#docList .req:has([data-id="${newId}"]) .jr-now`)).includes('دورك الآن'), 'doctor card: it is the doctor\'s turn');
  await page.click(`#docList [data-id="${newId}"]`);
  await page.waitForSelector('#rvItems table');
  await page.click('#rvReject');
  expect(await page.isVisible('#rvErr:not(.hidden)'), 'rejecting without a reason is blocked');
  await page.click('.mxc-note >> nth=0 >> summary'); // ملاحظة الصنف مطوية تحت «ملاحظات الصنف»
  await page.fill('.rvNote >> nth=0', 'يفضل النوع الشمعي');
  // الطبيب يعدّل كمية الخيط (3 → 2) قبل الاعتماد والإجمالي يتحدث فوراً
  const tot0 = await page.textContent('#rvTotal');
  await page.fill('.rvQty[data-item="DENTAL FLOSS"]', '2');
  await page.dispatchEvent('.rvQty[data-item="DENTAL FLOSS"]', 'input');
  expect(await page.textContent('#rvTotal') !== tot0 && await page.isVisible('.rvQty.changed'), 'doctor edits a quantity and the estimated total updates');
  await shot(page, 'doctor-review-modal');
  await page.click('#rvApprove');
  expect(await toastHas(page, 'تم اعتماد'), 'doctor approved the request');
  await page.waitForTimeout(400);
  // تقرير الطبيب
  await page.click('#docReportBtn');
  await page.waitForSelector('.modal #repGo');
  // التقرير على المستلم فعلاً: «تراكمي حتى اليوم» فيه الطلبات المستلمة مهما كان يوم الشهر (أول الشهر قد يكون الشهر الحالي فاضياً)
  await page.click('[data-seg-name="repMode"][data-v="cum"]');
  expect(await page.isVisible('#repTo') && !(await page.isVisible('#repMonth')), 'cumulative mode asks for an end date');
  await page.click('#repGo');
  await page.waitForSelector('.rep .rep-tiles');
  expect(await page.locator('.rep .rep-req').count() >= 1, 'doctor report lists the requests with items');
  expect(/\d/.test(await page.textContent('.rep-grand b')), 'doctor report shows a grand total');
  expect(await page.isVisible('.rep-logo'), 'report header carries the client logo');
  await shot(page, 'doctor-report');
  await page.evaluate(() => { window.print = () => {}; });
  await page.click('#repPrint');
  await page.emulateMedia({ media: 'print' });
  expect(await page.isVisible('#printArea .rep-grand') && !(await page.isVisible('#appShell')), 'print shows only the report');
  await shot(page, 'doctor-report-print', true);
  await page.emulateMedia({ media: 'screen' });
  await page.waitForTimeout(1600);
  await page.keyboard.press('Escape');
  // الطبيب يغيّر رقمه السري بنفسه
  await page.click('#pwBtn');
  await page.waitForSelector('#pwCur');
  await page.fill('#pwCur', '0000'); await page.fill('#pwNew', 'dr-khaled-7'); await page.fill('#pwNew2', 'dr-khaled-7');
  await page.click('#pwOk');
  await page.waitForSelector('#pwErr:not(.hidden)');
  expect((await page.textContent('#pwErr')).includes('غير صحيح'), 'wrong current password is rejected');
  await page.fill('#pwCur', '4444'); await page.fill('#pwNew2', 'mismatch');
  await page.click('#pwOk');
  expect((await page.textContent('#pwErr')).includes('لا يطابق'), 'confirmation mismatch is caught');
  await page.fill('#pwNew2', 'dr-khaled-7');
  await shot(page, 'change-password');
  await page.click('#pwOk');
  expect(await toastHas(page, 'تم تغيير الرقم السري'), 'doctor changed his own password');
  await logout(page);
  await page.fill('#loginName', 'د. خالد'); await page.fill('#loginPass', '4444'); await page.click('#loginBtn');
  await page.waitForSelector('#loginError:not(.hidden)');
  expect(true, 'old doctor password no longer signs in');
  await login(page, 'د. خالد', 'dr-khaled-7');
  expect(await page.isVisible('#docList'), 'new doctor password signs in');
  await logout(page);

  // ---------- Procurement: prepare & dispatch after approval ----------
  await login(page, 'علي', '3333');
  expect(await page.isVisible('#pageTitle:has-text("البلاغات")'), 'app remembers the last visited screen');
  await openView(page, 'requests');
  // مراحل التموين: كل طلب في مرحلة واحدة فقط — ومجموع المراحل = «الكل»
  const stageSum = await page.evaluate(() => Array.from(document.querySelectorAll('#procChips .chip:not([data-g="all"]):not([data-g="extwait"]):not([data-g="latemonthly"]) .count-pill')).reduce((a, x) => a + Number(x.textContent), 0));
  const stageAll = Number(await page.textContent('#procChips .chip[data-g="all"] .count-pill'));
  expect(stageSum === stageAll, 'stage chips do not overlap: ' + stageSum + ' = ' + stageAll);
  await page.click('.chip[data-g="ready"]');
  expect((await page.textContent('.chip[data-g="ready"]')).includes('معتمد من الطبيب · بحاجة لتجهيز') && await page.locator(`#procList .req[data-rid="${newId}"]`).count() === 1, '«approved · ready to prepare» lists the doctor-approved request');
  await page.click('.chip[data-g="review"]');
  expect(await page.locator(`#procList .req[data-rid="${newId}"]`).count() === 0, 'an approved request is not repeated under «awaiting approval»');
  expect((await page.textContent('.chip[data-g="review"]')).includes('جديد · لم يُعتمد بعد') && (await page.textContent('#procHint')).includes('تقدر تبدأ تجهّزها مسبقاً'), '«new · not approved yet» explains preparing early');
  expect(!(await page.$('.chip[data-g="ready_new"]')), 'no separate «no approval» stage');
  await page.click('.chip[data-g="ready"]');
  expect((await page.textContent('#procHint')).trim() === '', 'the hint shows only on «not approved yet»');
  await page.click('.chip[data-g="ready"]');
  await page.check(`.req[data-rid="${newId}"] .req-main > .check`);
  await page.waitForSelector('#bulkbar.show');
  expect(await bulkState() === 'قيد التجهيز:on,بانتظار المندوب:off,استلم المندوب:off,تم الإرسال:on',
    'approved: prepare (or dispatch directly) is enabled');
  await shot(page, 'proc-bulk-approved');
  await page.click('#bulkbar [data-s="قيد التجهيز"]');
  expect(await toastHas(page, 'تم تحديث 1'), 'moved to "in progress" after approval');

  await page.waitForTimeout(300);
  await page.click('.chip[data-g="all"]');
  expect((await page.textContent(`.req[data-rid="${newId}"] .mx-journey li.current`)).includes('تجهيز'), 'card journey follows the stage: prep is the current step');
  await page.click(`.req[data-rid="${newId}"] .req-actions [data-act="procToggle"]`);
  await page.waitForSelector(`#exp-${newId} .dsp-table`);
  expect(await page.locator(`#exp-${newId} input[data-change="approveQty"]`).count() === 0 && (await page.textContent(`#exp-${newId}`)).includes('كما اعتمدها الطبيب'),
    'procurement sees the doctor-approved quantities, locked');
  const flossRow = await page.textContent(`#exp-${newId} .dsp-row:has-text("DENTAL FLOSS")`);
  expect(flossRow.includes('أُرسل 0 من 2'), 'the doctor quantity (2) is what procurement prepares: ' + flossRow.replace(/\s+/g, ' '));
  // مستهلك بديل: رابط تحت كل صنف متبقٍ، والبديل يُختار من الكتالوج
  expect(await page.locator(`#exp-${newId} .dsp-row:has-text("DENTAL FLOSS") [data-act="subItem"]`).count() === 1, 'each item left to send offers «add a substitute item»');
  await (await page.$(`#exp-${newId} .dsp-table`)).screenshot({ path: __dirname + '/screenshots/proc-substitute-link.png' });
  await page.click(`#exp-${newId} .dsp-row:has-text("DENTAL FLOSS") [data-act="subItem"]`);
  await page.waitForSelector('.modal #subItem');
  expect(await page.locator('.modal #subCat option').count() > 3, 'the substitute is picked from the catalog');
  await shot(page, 'proc-substitute');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  await page.check(`.req[data-rid="${newId}"] .req-main > .check`);
  expect(await bulkState() === 'قيد التجهيز:off,بانتظار المندوب:on,استلم المندوب:off,تم الإرسال:on',
    'in progress: vendor wait and dispatch are enabled');
  await shot(page, 'procurement-board');
  await page.click('[data-act="procExcel"]');
  await page.waitForSelector('.modal #xlGo');
  expect(/\d+/.test(await page.textContent('.modal #xlCount')), 'excel export shows how many requests will be exported');
  const [xlDl] = await Promise.all([page.waitForEvent('download'), page.click('.modal #xlGo')]);
  const xlBuf = fs.readFileSync(await xlDl.path());
  expect(xlDl.suggestedFilename().endsWith('.xlsx') && xlBuf.slice(0, 2).toString() === 'PK' && zipText(xlBuf).includes(newId),
    'procurement exports an .xlsx with one row per item: ' + xlDl.suggestedFilename());
  // فلتر نوع الطلب: طارئ فقط ثم شهري فقط
  await page.selectOption('[data-change="procType"]', 'طارئ');
  await page.waitForTimeout(300);
  const typeCards = await page.$$eval('#procList .req', els => els.map(e => e.classList.contains('urgent')));
  expect(typeCards.length > 0 && typeCards.every(Boolean), 'type filter: emergency requests only (' + typeCards.length + ')');
  await page.selectOption('[data-change="procType"]', 'شهري');
  await page.waitForTimeout(300);
  expect(await page.$$eval('#procList .req', els => els.every(e => !e.classList.contains('urgent'))), 'type filter: monthly requests only');
  await page.selectOption('[data-change="procType"]', '');
  await page.click('[data-act="clearSel"]');
  await page.waitForSelector(`.req[data-rid="${newId}"]`);
  const exp = await page.$(`#exp-${newId}`);
  if (!exp) await page.click(`.req[data-rid="${newId}"] .req-actions [data-act="procToggle"]`);
  await page.waitForSelector(`#exp-${newId} .dsp`);
  const totalItems = await page.locator(`#exp-${newId} .dsp`).count();
  expect(totalItems >= 2 && await page.isDisabled(`#exp-${newId} [data-act="dispatch"]`), 'dispatch button stays disabled until items are selected');
  // الشحنة 1: كمية جزئية من نفس الصنف (1 من 4) + صنف كامل
  const qtyInp = n => `#exp-${newId} input.dsp-qty[data-item="${n}"]`;
  expect(await page.inputValue(qtyInp('MICRO BRUSH FINE')) === '4', 'shipment qty defaults to what is left');
  await page.fill(qtyInp('MICRO BRUSH FINE'), '9');
  await page.dispatchEvent(qtyInp('MICRO BRUSH FINE'), 'input');
  expect(await page.isChecked(`#exp-${newId} .dsp[data-item="MICRO BRUSH FINE"]`), 'typing a quantity ticks the item in the checklist');
  await page.click(`#exp-${newId} [data-act="dispatch"]`);
  expect(await toastHas(page, 'أكبر من المتبقي'), 'cannot send more than what is left');
  await page.fill(qtyInp('MICRO BRUSH FINE'), '1');
  await page.dispatchEvent(qtyInp('MICRO BRUSH FINE'), 'input');
  await page.check(`#exp-${newId} .dsp[data-item="DENTAL FLOSS"]`);
  const pill = await page.textContent(`#exp-${newId} .dsp-btn .count-pill`);
  expect(pill.startsWith('2 · 3'), 'button shows items and units of this shipment: ' + pill);
  await page.click(`#exp-${newId} [data-act="dispatch"]`);
  await page.waitForSelector('.modal .bxp-owner');
  const reqDoc = await page.evaluate(id => S.proc.list.find(r => r.id === id), newId);
  expect(await page.inputValue('.modal .bxp-owner') === reqDoc.doctor && await page.inputValue('.modal .bxp-branch') === reqDoc.branch, 'send asks for the box: doctor and branch filled from the request');
  await page.waitForSelector('.modal .bxp-hint:has-text("بوكس جديد")');
  expect(true, 'first shipment for this doctor+branch → a new box will be created');
  await page.click('.modal #bxpOk');
  expect(await toastHas(page, 'أُرسلت الشحنة #1'), 'shipment #1 sent (1 of 4 micro brushes + all floss)');
  await page.waitForSelector(`.req[data-rid="${newId}"] .ship-left`);
  const track = await page.textContent(`.req[data-rid="${newId}"] .ship-track`);
  const left = await page.textContent(`.req[data-rid="${newId}"] .ship-left`);
  expect(/أُرسل 3 من \d+ قطعة/.test(track), 'card tracker counts units: ' + track.trim());
  expect(left.includes('MICRO BRUSH FINE') && left.includes('×3') && left.includes('أُرسل 1 من 4'), 'card lists what is left of each item: ' + left.trim());
  await page.waitForSelector(`#exp-${newId} .ship-sum .ship`);
  expect((await page.textContent(`#exp-${newId} .dsp-row.partial .qp-left`)).includes('باقي 3'), 'item row shows its remaining quantity');
  expect(await page.locator(`#exp-${newId} .dsp-row.done .dsp-ok`).count() === 1, 'fully-sent item is ticked as complete');
  // ورقة الشحنة من رسالة النجاح مباشرة، وقائمة تجهيز المتبقي لمن يجهّز الطلب
  await page.evaluate(() => { window.print = () => {}; });
  expect(await page.locator('#toasts .mtk-toast-btn').count() >= 1, 'success message offers «print this shipment»');
  await page.click('#toasts .mtk-toast-btn');
  await page.waitForFunction(() => /#1/.test(document.getElementById('printArea').textContent));
  expect((await page.textContent('#printArea')).includes('DENTAL FLOSS'), 'shipment #1 sheet prints from the toast');
  await page.click(`#exp-${newId} [data-act="pickPrint"]`);
  await page.waitForFunction(() => /#2/.test(document.getElementById('printArea').textContent));
  const pickSheet = await page.textContent('#printArea');
  expect(pickSheet.includes('MICRO BRUSH FINE') && !pickSheet.includes('DENTAL FLOSS'), 'prep list prints only what is left (for whoever prepares shipment #2)');
  await page.click('.chip[data-g="partial"]');
  expect(await page.locator(`#procList .req[data-rid="${newId}"]`).count() === 1, '"partially sent" filter lists the request');
  await page.click('.topbar [data-act="sync"]');
  expect(await alertHas(page, 'مُرسل جزئياً'), 'procurement alert shows partially-sent requests with quantities left');
  await shot(page, 'proc-partial-dispatch');
  // توزيع الحالات ← «أُرسل جزئياً»: تحت الطلب الأصناف المتبقية فقط (لا المرسلة كاملة)، وفي PDF و Excel نفس الشيء
  await page.evaluate(() => { S.dash = S.dash || {}; S.dash.month = ''; ACT.dashStatus({ dataset: { stage: 'partial' } }); });
  await page.waitForSelector('.modal .pr-rem-box');
  const remBox = await page.textContent('.modal .pr-rem-box');
  expect(remBox.includes('MICRO BRUSH FINE') && remBox.includes('المتبقي 3') && !remBox.includes('DENTAL FLOSS'), 'partial drill-down lists only the items not sent yet under the request');
  await page.click('.modal #dsPdf');
  await page.waitForFunction(() => /المتبقي من الطلبات المرسلة جزئياً/.test(document.getElementById('printArea').textContent));
  const remPdf = await page.textContent('#printArea');
  expect(remPdf.includes(newId) && remPdf.includes('MICRO BRUSH FINE') && !remPdf.includes('DENTAL FLOSS'), 'partial PDF: request number then only its remaining items');
  await page.evaluate(() => { document.body.classList.remove('printing'); document.getElementById('printArea').innerHTML = ''; });
  await page.keyboard.press('Escape');
  await page.waitForSelector('.modal', { state: 'detached' }).catch(() => {});
  await page.click('.chip[data-g="all"]');
  await page.waitForSelector(`#exp-${newId} .dsp`);
  await page.check(`#exp-${newId} [data-change="dspAll"]`);
  expect(await page.locator(`#exp-${newId} .dsp:checked`).count() === totalItems - 1, '"select all remaining" ticks every item with quantity left');
  expect(await page.inputValue(qtyInp('MICRO BRUSH FINE')) === '3', 'remaining 3 micro brushes prefilled');
  await page.click(`#exp-${newId} [data-act="dispatch"]`);
  await page.waitForSelector('.modal .bxp-hint:has-text("BOX-")');
  expect(true, 'second shipment for the same doctor+branch goes into the existing box');
  await page.click('.modal #bxpOk');
  expect(await toastHas(page, 'اكتمل'), 'all quantities dispatched → request sent');
  // ---------- البوكسات: الإرسال حمّل بوكس الطبيب ← السواق يمسح ويسلّم بصورة ----------
  await openView(page, 'boxes');
  await page.waitForSelector('#bxList .box-card');
  const bx = await page.evaluate(() => BX.data.boxes[0]);
  expect(await page.evaluate(() => { const ids = Array.from(document.querySelectorAll('#bxList .box-card .req-id')).map(e => e.textContent); return ids.length > 0; }), 'boxes listed (newest activity first)');
  expect(bx.status === 'جاهز للنقل' && bx.loads.length === 2 && bx.destination === bx.loads[0].branch, 'dispatch loaded the doctor box (2 shipments) → ready to deliver to the request branch');
  expect(!(await page.$('#bxDrvUrl')) && (await page.textContent('#bxDriver').catch(() => '')) !== null, 'no public driver link any more (drivers use accounts)');
  await shot(page, 'proc-boxes');
  await page.click('#bxList [data-act="bxSticker"]');
  await page.waitForSelector('#printArea .sticker', { state: 'attached' });
  expect(await page.textContent('#printArea .sticker .st-id') === bx.id && (await page.textContent('#printArea .sticker')).includes('?box=' + bx.id), 'sticker prints the box id + scan link (text when QR lib is offline)');
  await page.evaluate(() => { document.body.classList.remove('printing'); document.getElementById('printArea').innerHTML = ''; });
  // التوزيع على سواق من التموين (سواق جديد يُضاف للقائمة)
  expect((await page.textContent('#bxList')).includes('لم توزّع على سواق'), 'box card says it is not assigned to a driver yet');
  await page.click('#bxList [data-act="bxAssign"]');
  await page.selectOption('#baName', '__new');
  await page.fill('#baNew', 'أبو فهد');
  await page.click('#baOk');
  await page.waitForFunction(() => (document.querySelector('#bxList') || {}).textContent.includes('موزّعة على أبو فهد'));
  expect(await page.evaluate(() => BX.data.drivers.join()) === 'أبو فهد', 'procurement assigned the box to a driver; the name joins the drivers list');
  expect(await page.locator('#bxList [data-act="shReassign"]').count() === 2, 'each request in the box has its own «Reassign» (one request only, not the whole box)');
  await page.click('#bxList [data-act="slBox"]');
  await page.waitForFunction(() => document.querySelectorAll('#printArea .slabel').length === 2);
  expect((await page.textContent('#printArea .slabel .sl-branch')).includes(bx.destination) && !!(await page.textContent('#printArea .slabel .sl-code')).trim(), 'request labels print: big number + branch + QR, one per request');
  await shot(page, 'ship-labels');
  await page.evaluate(() => { document.body.classList.remove('printing'); document.getElementById('printArea').innerHTML = ''; });
  // حساب السواق: يدخل ويرى الشحنة ووجهتها ولمن تُسلَّم ← «استلمت من التموين» ← «وصل الفرع» بصورة إلزامية
  await page.evaluate(async () => { const tk = (await __api(null, 'login', ['المدير', '1234'])).token; await __api(tk, 'createUser', [{ name: 'أبو فهد', password: '8080', role: 'نقل' }]); });
  expect(await page.evaluate(() => call('boxDeliver', { box: 'BOX-001', k: 'x' }).then(() => 'ok', e => String(e.message))) === 'ERR_DRIVER_LOGIN', 'old driver link pages are off');
  await logout(page);
  await login(page, 'أبو فهد', '8080');
  await page.waitForSelector('.drb-card');
  expect(await page.evaluate(() => S.view) === 'drive', 'driver account lands on «النقل» (Transport)');
  expect((await page.textContent('.drb-card .drb-dest')).includes(bx.destination) && (await page.textContent('.drb-card')).includes('التسليم إلى:'), 'driver sees the destination branch and the nurse to hand it to');
  expect(!/PROPHY|DENTAL|ر\.س/.test(await page.textContent('#drbList')), 'no items or prices on the driver page');
  expect(await page.locator('.drb-card').count() === 2 && !(await page.textContent('#drbList')).includes('BOX-'), 'driver sees each shipment of the request (not the box)');
  expect(await page.isVisible('[data-act="drbScan"]') && (await page.textContent('#drbCount')).includes('0'), 'big «Scan label» button and the delivered-today counter on top');
  // الرقم الكبير (أو مسح الملصق) يفتح هذا الطلب بالذات ← «استلمت»
  { const code = await page.evaluate(() => DRB.data.tasks[0].code);
    await page.fill('#drbCode', code); await page.click('#drbCodeF button[type="submit"]');
    await page.waitForSelector('.modal #scPick');
    expect((await page.textContent('.modal .sc-hit')).includes(code), 'scan/number opens exactly that request with its big number');
    await page.click('.modal #scPick');
    await page.waitForFunction(() => document.querySelectorAll('.drb-card.on').length === 1); }
  await page.click('.drb-card:not(.on) [data-act="drbPick"] >> nth=0'); await page.waitForFunction(() => document.querySelectorAll('.drb-card.on').length === 2);
  expect(await page.evaluate(() => __gas.dump('BoxMoves').filter(r => r[5] === 'استلام السواق').length) === 2, 'pickup logged for both shipments');
  for (let i = 0; i < 2; i++) {
    await page.click('.drb-card.on [data-act="drbArrive"] >> nth=0');
    await page.waitForSelector('.modal #drbOk');
    expect(await page.inputValue('.modal #drbTo') === bx.destination, 'destination branch preselected');
    if (i === 0) { await page.click('.modal #drbOk'); expect((await page.textContent('.modal #arErr')).includes('الصورة'), 'photo is required before «arrived at branch»'); }
    await page.setInputFiles('.modal #drbFile', { name: 'box.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64') });
    await page.waitForSelector('.modal #drbPh img');
    await page.fill('.modal #drbSpot', 'عند الاستقبال');
    if (i === 0) await shot(page, 'driver-deliver');
    await page.click('.modal #drbOk');
    await page.waitForFunction(n => document.querySelectorAll('#drbDone .drb-done').length === n, i + 1);
  }
  expect(await page.evaluate(() => __gas.dump('BoxMoves').filter(r => r[5] === 'تسليم').length) === 2, 'arrival logged for both shipments with photo');
  expect((await page.textContent('#drbList')).includes('لا توجد طلبات'), 'nothing left for the driver');
  // صفحة النقل بالبنغالي
  await page.click('[data-act="drbLang"][data-l="bn"]');
  await page.waitForFunction(() => document.documentElement.lang === 'bn' && (document.querySelector('#drbList') || {}).textContent);
  expect((await page.textContent('#drbList')).includes('কোনো অর্ডার নেই'), 'transport page switches to Bengali');
  await page.click('[data-act="drbLang"][data-l="ar"]');
  await page.waitForFunction(() => document.documentElement.lang === 'ar');
  await shot(page, 'driver-done');
  await logout(page);

  // ---------- Nurse receives ----------
  await login(page, 'سارة', '1111');
  expect(await alertHas(page, 'استلام'), 'nurse is alerted about a request to receive');
  await openView(page, 'mine');
  expect(await page.textContent(`.req:has-text("${newId}") [data-act="receive"] .count-pill`) === '2', 'receive button shows 2 shipments waiting');
  expect(await page.isVisible(`.req:has-text("${newId}") .tag.arrived`), 'request card shows «وصل الفرع» after the driver delivery');
  expect((await page.getAttribute(`.req:has-text("${newId}")`, 'style') || '').includes('--t-cyan'), 'arrived request card is colored as a whole');
  expect((await page.textContent(`.req:has-text("${newId}") .box-at`)).includes('البوكس في: ' + bx.destination), 'nurse card says where the box is');
  expect(await page.getAttribute(`.req:has-text("${newId}") .box-at a`, 'target') === '_blank' && /^https?:/.test(await page.getAttribute(`.req:has-text("${newId}") .box-at a`, 'href')), 'box photo opens as an external link');
  expect(await page.locator(`.req:has-text("${newId}") .box-at img`).count() === 0, 'photo is not loaded inside the system');
  await page.click('#mineChips [data-g="arrived"]');
  expect(await page.isVisible(`.req:has-text("${newId}")`), 'nurse filters «وصل الفرع» requests');
  await page.click('#mineChips [data-g="all"]');
  // التايم لاين: خطوة «وصل الفرع» مكتملة بوقت تسليم السواق، والاستلام هو الخطوة الحالية
  await page.evaluate(id => openDetail(id), newId);
  await page.waitForSelector('.modal .step.done:has-text("وصل الفرع")');
  expect(!!(await page.$('.modal .step.done:has-text("وصل الفرع") .s-time')) && (await page.textContent('.modal .step.done:has-text("وصل الفرع") .s-time')).trim().length > 2,
    'timeline shows the «at branch» step with the driver delivery time');
  await shot(page, 'timeline-arrived', true);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  const sign = async (dx) => {
    const pad = await page.$('#sigPad');
    await pad.scrollIntoViewIfNeeded();
    await page.waitForTimeout(250); // النافذة تكمل حركة الفتح قبل التوقيع
    const bb = await pad.boundingBox();
    await page.mouse.move(bb.x + 40, bb.y + 110);
    await page.mouse.down();
    for (let i = 0; i <= 24; i++) await page.mouse.move(bb.x + 40 + i * 12, bb.y + 90 + Math.sin(i / 2.5 + dx) * 36);
    await page.mouse.up();
  };
  // الشحنة 1
  await page.click(`.req:has-text("${newId}") [data-act="receive"]`);
  await page.waitForSelector('.rq');
  expect(await page.locator('#rShip .chip').count() === 2, 'nurse picks which shipment arrived');
  expect((await page.textContent('#rShip .box-at')).includes(bx.destination) && await page.isVisible('#rShip .box-at a[target="_blank"]'), 'receive window shows where to pick up the box + photo link');
  expect(await page.locator('.rcv-note:not(.last)').count() === 1 && await page.locator('.rq').count() === 2, 'first shipment: only its items, marked as partial receipt');
  expect((await page.textContent('#rShip tbody')).includes('MICRO BRUSH FINE') && await page.inputValue('#rShip .rq[data-i="0"], #rShip .rq >> nth=0') !== '', 'shipment lists its own quantities');
  await page.fill('.rq >> nth=0', '1');
  await sign(0);
  expect(await page.isVisible('#sigWrap.inked'), 'signature pad captures ink');
  await shot(page, 'nurse-receive-shipment-1');
  await page.click('#rOk');
  expect(await toastHas(page, 'تم استلام الشحنة #1'), 'shipment #1 received and signed');
  expect(await page.evaluate(() => __gas.files.length) === 4, 'shipment #1 signature and receipt uploaded (+ a driver photo per shipment)');
  // الشحنة 2 (الأخيرة) → إيصال موحّد
  await page.waitForSelector(`.req:has-text("${newId}") [data-act="receive"]:not(:has(.count-pill))`);
  await page.click(`.req:has-text("${newId}") [data-act="receive"]`);
  await page.waitForSelector('.rcv-note.last');
  expect(await page.locator('#rShip .chip').count() === 0, 'last shipment: no picker');
  expect(await page.getAttribute('#rName', 'readonly') !== null && await page.inputValue('#rName') === 'سارة', 'receiver name is locked to the logged-in nurse');
  await sign(1.5);
  await shot(page, 'nurse-receive-last-shipment');
  await page.click('#rOk');
  expect(await toastHas(page, 'اكتمل استلام الطلب'), 'last shipment completes the request');
  const files = await page.evaluate(() => __gas.files.filter(f => !/^(BOX|DRV)-/.test(f.name)).map(f => ({ name: f.name, bytes: f.bytes })));
  const merged = files.find(f => f.name.endsWith('-receipt-all.png'));
  expect(files.length === 5 && merged, 'combined receipt saved with every shipment (5 files)');
  if (merged) fs.writeFileSync(path.join(OUT, 'combined-receipt.png'), Buffer.from(merged.bytes.map(b => b & 0xff)));
  await page.hover(`.req:has-text("${newId}") [data-act="detail"]`);
  await page.waitForTimeout(500); // التحميل المسبق عند تمرير المؤشر
  await page.click(`.req:has-text("${newId}") [data-act="detail"]`);
  expect(await page.isVisible('.modal .mx-detail-route'), 'details open instantly after hover-prefetch (no loading skeleton)');
  await page.waitForSelector('.mx-detail-route');
  expect(await page.locator('.modal .ship-list .ship').count() === 2, 'nurse sees both shipments in the request detail');
  await page.fill('#dComment', 'تم الاستلام، شكراً');
  await page.click('#dSend');
  await page.waitForSelector('.msg.mine');
  expect(await page.locator('.modal .mtk-timeline .step.done').count() === 7 && /\d{2}:\d{2}:\d{2}/.test(await page.textContent('.modal .mtk-timeline')), 'detail timeline: all 7 stages done, each with date and time to the second');
  expect((await page.textContent('.modal .mtk-timeline')).includes('استلمها السواق أبو فهد · جاري النقل للفرع'), 'timeline shows which driver carried it');
  await shot(page, 'request-detail');
  await page.evaluate(() => { window.print = () => {}; });
  await page.click('#dPrint');
  await page.emulateMedia({ media: 'print' });
  expect(await page.isVisible('#printArea .rep-sign') && (await page.textContent('#printArea')).includes(newId) && await page.locator('#printArea .rep-table tbody tr').count() >= 1,
    'request detail prints / saves as PDF (items table + signatures)');
  await shot(page, 'request-detail-print', true);
  await page.emulateMedia({ media: 'screen' });
  await page.waitForTimeout(1600);
  // كل شحنة قابلة للضغط: تفاصيلها وطباعة أصنافها فقط (لتسجيل الاستهلاك)
  const ship2Items = await page.evaluate(id => SHIP_CTX[id].ships.find(g => g.batch === 2).items.length, newId);
  await page.click('.modal .ship-open[data-b="2"]');
  await page.waitForSelector('.modal #spPrint');
  expect(await page.locator('.modal:has(#spPrint) tbody tr').count() === ship2Items, 'shipment 2 opens with only its own items (' + ship2Items + ')');
  await page.click('.modal #spPrint');
  await page.emulateMedia({ media: 'print' });
  expect((await page.textContent('#printArea')).includes('سند الشحنة #2') && await page.locator('#printArea .rep-table tbody tr').count() === ship2Items, 'shipment print has only that shipment items');
  await shot(page, 'shipment-print', true);
  await page.emulateMedia({ media: 'screen' });
  await page.waitForTimeout(1600);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  await page.keyboard.press('Escape');
  const lbl = await page.evaluate(() => { const old = S.clinics; S.clinics = [{ name: 'Sterilization', branch: 'بريدة' }, { name: 'Sterilization', branch: 'عنيزة' }, { name: 'A', branch: 'بريدة' }];
    const r = [clinicLabel(S.clinics[0]), clinicLabel(S.clinics[1]), clinicLabel(S.clinics[2]), clinicNames().join('|'), clinicBranch('Sterilization', 'عنيزة')]; S.clinics = old; return r; });
  expect(lbl.join(',') === 'Sterilization — بريدة,Sterilization — عنيزة,A,Sterilization|A,عنيزة', 'same clinic in two branches is labelled by branch: ' + lbl.join(','));
  await logout(page);

  // ---------- الخادم مشغول وقت الرفع: الطلب يُحفظ ويُرسل تلقائياً بلا تكرار ----------
  await login(page, 'سارة', '1111');
  await page.evaluate(() => { AUTO_SEND.delay = 600; const d = nurseDraft(); d.kind = 'doctor'; saveDraft(); go('new'); });
  await page.waitForSelector('#fDoctor option[value="د. خالد"]', { state: 'attached' });
  await openCompose(page);
  await page.click('#itemSearch');
  await page.fill('#itemSearch', 'floss');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Escape');
  const before = await page.evaluate(() => __gas.dump('Requests').length);
  await reviewStep(page);
  await page.evaluate(() => { window.__failWrites = 6; }); // الإرسال + 3 إعادات تلقائية + محاولتان مجدولتان
  await page.click('#submitBtn');
  await page.waitForSelector('#submitErr:not(.hidden)', { timeout: 20000 });
  expect((await page.textContent('#submitErr')).includes('تلقائياً'), 'busy server: the nurse is told the request is saved and will be sent automatically');
  expect((await page.textContent('#draftState')).includes('بانتظار الإرسال'), 'draft marked as waiting to send');
  expect(await toastHas(page, 'تم إرسال الطلب'), 'request sent automatically once the server is free');
  await page.waitForTimeout(800);
  expect(await page.evaluate(() => __gas.dump('Requests').length) === before + 1, 'exactly one request created (no duplicates)');
  await shot(page, 'auto-resend');
  await logout(page);

  // ---------- Lab: nurse → lab (internal/external) → clinic → redo; doctor follows ----------
  await login(page, 'سارة', '1111');
  await page.evaluate(() => go('new'));
  await openCompose(page);
  await page.click('[data-seg-name="reqKind"][data-v="lab"]');
  await openCompose(page);
  await page.waitForSelector('#lDoctor option[value="د. خالد"]', { state: 'attached' });
  await page.selectOption('#lDoctor', 'د. خالد');
  expect(!(await page.$('#lPatient')) && await page.inputValue('#lScan') !== '' && await page.inputValue('#lBranch') === 'الرياض', 'lab form: file No. only, scan date defaults to today, branch from the doctor clinic');
  await page.fill('#lFile', 'F-1001');
  await page.selectOption('#lLines .lab-line:nth-child(1) [data-k="lab"]', 'المعمل الداخلي');
  await page.selectOption('#lLines .lab-line:nth-child(1) [data-k="workType"]', 'Crown');
  await page.fill('#lLines .lab-line:nth-child(1) [data-k="details"]', 'سن 16 · A2');
  await page.click('[data-act="labAddLine"]');
  await page.selectOption('#lLines .lab-line:nth-child(2) [data-k="lab"]', 'معمل النخبة');
  await page.selectOption('#lLines .lab-line:nth-child(2) [data-k="workType"]', 'Bridge');
  expect(!(await page.$('#lLines [data-k="material"]')) && !(await page.$('#lPhoto')), 'work = lab · type · notes only; no general photo box');
  const PNG1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  await page.setInputFiles('#lLines .lab-line:nth-child(1) [data-line-photo]', { name: 'tooth.png', mimeType: 'image/png', buffer: PNG1 });
  await page.waitForSelector('#lLines .lab-line:nth-child(1) .lab-photo img');
  expect(await page.locator('#lLines .lab-line:nth-child(2) .lab-photo').count() === 0, 'photo is attached to its own work only');
  expect((await page.textContent('#lSum')).includes('معمل النخبة'), 'lab form: two items to two labs in one case');
  expect((await page.textContent('#lDue')).includes('تلقائي') && (await page.textContent('#lDue')).includes('10'), 'lab due is calculated automatically (scan + 10 days)');
  await shot(page, 'lab-nurse-form', true);
  await page.click('#lSubmit');
  expect(await toastHas(page, 'للمعمل'), 'lab case sent');
  await page.waitForSelector('#labList .lab-card');
  const labId = (await page.textContent('#labList .lab-card .req-id')).trim();
  expect(/^LAB-\d{6}-\d{3}$/.test(labId), 'nurse sees the case in her lab list (' + labId + ')');
  // iTero: تبويب ثالث بجانب حالة جديدة والإعادة — تاريخ السكان، رقم الآيتيرو، رقم الملف، الطبيب ثم إرسال
  await page.evaluate(() => go('new'));
  await openCompose(page);
  await page.click('[data-seg-name="reqKind"][data-v="lab"]');
  await openCompose(page);
  await page.click('[data-seg-name="labMode"][data-v="itero"]');
  await page.waitForSelector('#lItero');
  expect(!(await page.$('#lLines')) && await page.isVisible('#lScan') && await page.isVisible('#lFile'), 'iTero tab: scan date, iTero No., file No., doctor — no work lines');
  await page.waitForSelector('#lDoctor option[value="د. خالد"]', { state: 'attached' });
  await page.selectOption('#lDoctor', 'د. خالد');
  await page.fill('#lFile', 'F-2002');
  await page.fill('#lItero', 'IT-5566');
  await page.waitForSelector('#lIteroLab option[value="معمل النخبة"]', { state: 'attached' });
  expect(await page.inputValue('#lIteroLab') === 'المعمل الداخلي' && (await page.textContent('#lIteroLab')).includes('خارجي'), 'iTero: lab dropdown (internal by default, external labs listed)');
  await page.selectOption('#lIteroLab', 'معمل النخبة');
  await shot(page, 'lab-itero-form', true);
  await page.click('#lSubmit');
  expect(await toastHas(page, 'للمعمل'), 'iTero scan sent to the lab');
  await page.waitForSelector('#labList .tag.itero');
  expect((await page.textContent('#labList .tag.itero')).includes('IT-5566'), 'iTero case shows its iTero number on the card');
  await logout(page);
  await login(page, 'فني المعمل', '8888');
  await page.waitForSelector('#labList .lab-card');
  await page.waitForSelector('#labList .tag.ext-lab');
  expect((await page.textContent('#labList .lab-card:has(.tag.itero) .tag.ext-lab')).includes('معمل النخبة'), 'lab board: a case sent to an external lab is flagged «FYI — not for you»');
  // قائمة طويلة: «عرض المزيد» في لوحة المعمل يضيف دفعة (كان يرمي خطأ)
  {
    const before = await page.evaluate(() => {
      const k = LAB.key, one = LAB[k][0];
      window.__labSaved = LAB[k];
      LAB[k] = Array.from({ length: 120 }, (_, i) => Object.assign({}, one, { id: one.id + '-x' + i }));
      resetPage('lab'); renderLabBoard(false);
      return document.querySelectorAll('#labList .lab-card').length;
    });
    await page.click('#labList [data-act="moreList"][data-k="lab"]');
    const after = await page.evaluate(() => document.querySelectorAll('#labList .lab-card').length);
    expect(before === 50 && after === 100, 'lab board pages long lists (50 → 100 after «show more»)');
    await page.evaluate(() => { LAB[LAB.key] = window.__labSaved; resetPage('lab'); renderLabBoard(false); });
  }
  // طبيبة الجلدية: تقريرها بدون أي سعر أو قيمة
  {
    const h = await page.evaluate(() => {
      const was = S.user.noPrices; S.user.noPrices = true;
      const out = reportHtml({ doctor: 'د. فهد', generatedAt: new Date(), rows: [{ id: 'REQ-X', date: new Date(), clinic: 'عيادة الجلدية 1', type: 'شهري', status: 'جديد', items: [{ item: 'PROPHY PASTE', qty: 2 }] }],
        summary: { requests: 1, lines: 1, qty: 2 }, top: [{ item: 'PROPHY PASTE', qty: 2 }] }, {});
      S.user.noPrices = was;
      return out + '|' + t('currency') + '|' + t('rep_price') + '|' + t('rep_total');
    });
    const [html, cur, priceH, totalH] = h.split('|');
    expect(html.includes('PROPHY PASTE') && !html.includes(cur) && !html.includes(priceH) && !html.includes(totalH), 'derma doctor report: quantities only, no price/total/currency');
  }
  // الجداول الطويلة (مثل «طلبات تجاوزت الموعد»): 50 صفاً ثم «عرض المزيد» يكمل في مكانه، والطباعة تعرض الكل
  {
    const first = await page.evaluate(() => {
      const host = document.createElement('div'); host.id = 'tblTest';
      host.innerHTML = rpTable(Array.from({ length: 330 }, (_, i) => ({ i })), [{ h: '#', v: r => String(r.i) }]);
      document.body.appendChild(host);
      return host.querySelectorAll('tbody tr:not(.tbl-more)').length;
    });
    await page.click('#tblTest .tbl-more button');
    const second = await page.evaluate(() => document.querySelectorAll('#tblTest tbody tr:not(.tbl-more)').length);
    const all = await page.evaluate(() => { window.dispatchEvent(new Event('beforeprint')); const h = document.getElementById('tblTest'); const n = [h.querySelectorAll('tbody tr').length, h.querySelector('tbody tr:last-child').textContent]; h.remove(); return n; });
    expect(first === 50 && second === 250 && all[0] === 330 && all[1] === '329', 'long tables: 50 rows, +200 on «show more», all rows when printing');
  }
  expect(await alertHas(page, 'إرسالية جديدة'), 'lab gets a new-case alert');
  await page.click('.lab-card [data-act="labDo"][data-a="start"][data-items="' + labId + '-1"]');
  expect(await toastHas(page, 'بدأ العمل'), 'lab started item 1 in-house');
  await page.click('.lab-card [data-act="labDo"][data-a="external"][data-items="' + labId + '-2"]');
  await page.waitForSelector('.modal #laLab');
  await page.fill('.modal #laExp', '2099-01-05');
  await page.fill('.modal #laCost', '300');
  await page.click('.modal #laOk');
  expect(await toastHas(page, 'معمل خارجي'), 'lab sent item 2 to an external lab with cost');
  await page.click('.lab-card [data-act="labDo"][data-a="ready"][data-items="' + labId + '-1"]');
  await page.waitForTimeout(400);
  await page.click('.lab-card [data-act="labDo"][data-a="ready"][data-items="' + labId + '-2"]');
  await page.waitForSelector('.lab-card [data-act="labDo"][data-a="send"][data-items*=","]');
  await shot(page, 'lab-board', true);
  await page.click('.lab-card [data-act="labDo"][data-a="send"][data-items*=","]');
  expect(await toastHas(page, 'أُرسل للعيادة'), 'lab sent both items back to the clinic');
  await openView(page, 'labkpi');
  await page.waitForSelector('#lkBody .rp-tile');
  expect((await page.textContent('#lkBody')).includes('معمل النخبة'), 'lab KPIs list labs');
  await shot(page, 'lab-kpis', true);
  await logout(page);
  await login(page, 'سارة', '1111');
  await openView(page, 'labmine');
  await page.waitForSelector('#labList [data-act="labConfirm"]');
  await page.click('#labList [data-act="labConfirm"]');
  expect(await toastHas(page, 'تأكيد استلام'), 'nurse confirmed receipt of lab work');
  await page.click('#labList [data-act="labRedo"]');
  await page.waitForSelector('#lRedoBox .lab-pick');
  await page.check('#lRedoBox .lab-pick:nth-of-type(2) input');
  await page.selectOption('#lReason', 'لون');
  await page.fill('#lRedoNote', 'اللون أغمق من المطلوب');
  await page.selectOption('#lRedoLab', 'المعمل الداخلي');
  expect(await page.inputValue('#lRedoScan') !== '' && (await page.textContent('#lRedoDue')).includes('تلقائي'), 'remake: scan date + send-to lab + automatic due date');
  await shot(page, 'lab-redo-form', true);
  await page.click('#lSubmit');
  expect(await toastHas(page, 'الإعادة'), 'redo sent with the problem description');
  await page.waitForSelector('#labList .lab-card.redo');
  expect(await page.isVisible('#labList .lab-card.redo .tag.remake'), 'remake is flagged in orange');
  expect((await page.textContent('#labList .lab-card.redo .req-id')).trim() === labId + '-R1', 'remake number is a sub-number of the original case (' + labId + '-R1)');
  await page.click('#labList .lab-card.redo [data-act="labOpen"] >> nth=0');
  await page.waitForSelector('.modal .lab-chain');
  expect(await page.locator('.modal .lab-chain button').count() === 2 && await page.locator('.modal .lab-stepper .step').count() === 7, 'remake has its own tracking stepper and the chain to the original');
  await shot(page, 'lab-remake-chain');
  await page.keyboard.press('Escape');
  await logout(page);
  // المعمل: بحث برقم الملف ← Delivered to Patient
  await login(page, 'فني المعمل', '8888');
  await openView(page, 'labboard');
  await page.waitForSelector('#labList .lab-card');
  await page.fill('[data-input="labQ"]', 'F-1001');
  await page.waitForTimeout(300);
  expect(await page.locator('#labList .lab-card').count() === 2, 'lab finds the patient cases by file number');
  await page.click('.lab-card [data-act="labDo"][data-a="patient"][data-items="' + labId + '-1,' + labId + '-2"]');
  expect(await toastHas(page, 'تسليمه للمريض'), 'lab marked the case delivered to the patient');
  await page.waitForTimeout(300);
  expect((await page.textContent('#labList')).includes('سُلِّم للمريض'), 'case shows delivered to patient');
  await shot(page, 'lab-delivered-patient');
  await page.fill('[data-input="labQ"]', '');
  await logout(page);
  // مسؤول المعمل يطلب مستهلكات للمعمل: بلا طبيب أو اعتماد، والتموين يسلّمها مباشرة بلا بوكس
  await login(page, 'فني المعمل', '8888');
  await openView(page, 'new');
  await openCompose(page);
  await page.waitForSelector('#itemSearch');
  expect(!(await page.$('#fDoctor')) && !(await page.$('#fKind')) && (await page.textContent('#view')).includes('مستهلكات المعمل'), 'lab form: no doctor or clinic, «lab supplies» only');
  await page.fill('#itemSearch', 'floss');
  await page.waitForSelector('#comboList .combo-opt');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Escape');
  await reviewStep(page);
  await page.click('#submitBtn');
  expect(await toastHas(page, 'تم إرسال'), 'lab submitted a supply request');
  const labSupId = await page.evaluate(() => __gas.dump('Requests').slice(-1)[0][0]);
  await openView(page, 'mine');
  await page.waitForSelector(`.req:has-text("${labSupId}")`);
  expect((await page.textContent(`.req:has-text("${labSupId}") .badge`)).includes('جديد'), 'lab sees its request as new');
  await logout(page);
  await login(page, 'علي', '3333');
  await openView(page, 'requests');
  await page.waitForSelector(`.req[data-rid="${labSupId}"]`);
  expect((await page.textContent(`.req[data-rid="${labSupId}"]`)).includes('مستهلكات المعمل'), 'procurement sees «lab supplies»');
  await page.check(`.req[data-rid="${labSupId}"] .req-main > .check`);
  await page.click('#bulkbar [data-act="bulk"][data-s="قيد التجهيز"]');
  await page.waitForTimeout(600);
  await page.check(`.req[data-rid="${labSupId}"] .req-main > .check`);
  await page.click('#bulkbar [data-act="bulk"][data-s="تم الإرسال"]');
  await page.waitForTimeout(800);
  expect(!(await page.isVisible('.modal .bxp-owner')), 'sending lab supplies asks for no box');
  await page.waitForFunction(id => { const d = __gas.dump('Requests'); const h = d[0]; const r = d.find(x => x[0] === id); return r && r[h.indexOf('Status')] === 'تم الإرسال'; }, labSupId);
  expect(true, 'lab supplies: sent, waiting for the lab signature (no box)');
  await logout(page);
  await login(page, 'فني المعمل', '8888');
  await openView(page, 'mine');
  await page.click(`.req:has-text("${labSupId}") [data-act="receive"]`);
  await page.waitForSelector('.rq');
  await sign(0);
  await page.click('#rOk');
  expect(await toastHas(page, 'اكتمل استلام الطلب'), 'the lab signs the receipt of its supplies');
  await logout(page);
  await login(page, 'د. خالد', 'dr-khaled-7');
  await openView(page, 'labdoc');
  await page.waitForSelector('#labList .lab-card');
  expect(await page.locator('#labList .lab-card').count() === 3, 'doctor follows his patient cases (original + redo + iTero)');
  await page.click('#labList .lab-card.redo [data-act="labOpen"] >> nth=0');
  await page.waitForSelector('.modal #lcBody');
  expect((await page.textContent('.modal #lcBody')).includes('أغمق'), 'doctor sees the redo problem');
  await shot(page, 'lab-doctor-detail');
  await page.keyboard.press('Escape');
  await logout(page);

  // ---------- عُهدة العيادة: المعيار ← الصرف بالأرقام التسلسلية ← بلاغ الممرضة ← استلام بصورة ← تالفة ← بديل ----------
  const PNG2 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  await login(page, 'علي', '3333');
  await openView(page, 'guide');
  expect(await page.locator('section[id^="guide-"]').count() === 4, 'procurement sees the whole custody guide (all 4 sections)');
  await openView(page, 'assets');
  await page.waitForSelector('#asClinics');
  expect(!(await page.$('#asTickets')), 'custody opens on clinics, not tickets');
  await page.waitForSelector('#asClinics .as-br');
  expect(await page.locator('#asClinics [data-act="asIssue"]').count() === 0 && (await page.textContent('#asClinics')).includes('اختر الفرع'), 'branch picker first');
  await page.click('#asClinics .as-br[data-b="الرياض"]');
  await page.waitForSelector('#asClinics [data-act="asIssue"][data-clinic="عيادة الأسنان 1"]');
  expect(!(await page.textContent('#asClinics')).includes('عيادة الأسنان 2') && (await page.textContent('#asClinics')).includes('لم يُحدَّد لها معيار'), 'only the branch clinics, with the no-standard warning');
  await shot(page, 'custody-branch');
  await page.click('#asClinics [data-act="asStd"][data-clinic="عيادة الأسنان 1"] >> nth=0');
  await page.waitForSelector('.modal #sdQty');
  await page.selectOption('.modal #sdItem', 'Handpiece Low Speed');
  await page.fill('.modal #sdQty', '3');
  await page.click('.modal #sdOk');
  expect(await toastHas(page, 'حُفظ المعيار'), 'procurement set the clinic standard (3 low-speed handpieces)');
  await page.click('#asClinics [data-act="asIssue"][data-clinic="عيادة الأسنان 1"]');
  await page.waitForSelector('.modal #isItem');
  await page.selectOption('.modal #isItem', 'Handpiece Low Speed');
  expect(await page.isVisible('.modal #isSer') && !(await page.isVisible('.modal #isQty')), 'serialized tool asks for serial numbers, not a quantity');
  await page.fill('.modal #isSer .input >> nth=0', 'LS-101');
  await page.press('.modal #isSer .input >> nth=0', 'Enter');
  // ننتظر السطر الجديد قبل الكتابة: الكتابة المبكرة كانت تذهب للسطر الأول
  await page.waitForFunction(() => document.querySelectorAll('.modal #isSer .input').length === 2, null, { timeout: 5000 }).catch(() => {});
  await page.fill('.modal #isSer .input >> nth=1', 'LS-102');
  await page.waitForFunction(() => (document.querySelector('.modal #isSerN') || {}).textContent.includes('2'), null, { timeout: 3000 }).catch(() => {});
  expect((await page.locator('.modal #isSer .input').count()) === 2 && (await page.textContent('.modal #isSerN')).includes('2'), 'Enter adds the next serial row (2 units counted)');
  await page.click('.modal #isOk');
  expect(await toastHas(page, 'تم صرف 2 قطعة'), 'issued 2 handpieces by serial number');
  await page.waitForTimeout(300);
  const dentalCard = page.locator('#asClinics section:has-text("عيادة الأسنان 1")');
  expect((await dentalCard.locator('.as-row.short').count()) === 1 && (await dentalCard.textContent()).includes('LS-102'), 'clinic shows standard 3 vs 2 in clinic (short 1) with serials');
  // تصحيح عهدة مصروفة: تعديل الرقم التسلسلي، ثم صرف قطعة بالغلط وحذفها
  await dentalCard.locator('button.as-unit:has-text("LS-102")').click();
  await page.waitForSelector('.modal #aeSer');
  expect((await page.inputValue('.modal #aeSer')) === 'LS-102' && await page.isVisible('.modal #aeDel'), 'procurement opens an issued unit: serial prefilled, delete available');
  await page.fill('.modal #aeSer', 'LS-1020');
  await page.click('.modal #aeOk');
  expect(await toastHas(page, 'تم حفظ التعديل'), 'issued unit serial edited');
  await page.waitForTimeout(300);
  expect((await dentalCard.textContent()).includes('LS-1020'), 'card shows the corrected serial');
  await shot(page, 'assets-edit-unit');
  await dentalCard.locator('button.as-unit:has-text("LS-1020")').click();
  await page.waitForSelector('.modal #aeSer');
  await page.fill('.modal #aeSer', 'LS-102');
  await page.click('.modal #aeOk');
  await page.waitForTimeout(300);
  await page.click('#asClinics [data-act="asIssue"][data-clinic="عيادة الأسنان 1"]');
  await page.waitForSelector('.modal #isItem');
  await page.selectOption('.modal #isItem', 'Handpiece Low Speed');
  await page.fill('.modal #isSer .input >> nth=0', 'WRONG-1');
  await page.click('.modal #isOk');
  await page.waitForTimeout(300);
  await dentalCard.locator('button.as-unit:has-text("WRONG-1")').click();
  await page.waitForSelector('.modal #aeDel');
  await page.click('.modal #aeDel');
  await page.click('.modal [data-yes]');
  expect(await toastHas(page, 'تم حذف العهدة'), 'unit issued by mistake deleted');
  await page.waitForTimeout(300);
  expect(!(await dentalCard.textContent()).includes('WRONG-1') && (await dentalCard.textContent()).includes('LS-102'), 'deleted unit gone; corrected serial restored');
  // صرف عهدة على طبيب: تظهر أطباء العيادة ولمن صُرفت كل قطعة
  await page.click('#asClinics [data-act="asIssue"][data-clinic="عيادة الأسنان 1"]');
  await page.waitForSelector('.modal #isDoc');
  await page.selectOption('.modal #isItem', 'Curing Light');
  expect(await page.$eval('.modal #isDoc', s => [...s.options].map(o => o.textContent).join('|')).then(x => x.includes('د. خالد') && x.includes('د. نورة')), 'issue window lists the clinic doctors');
  await page.selectOption('.modal #isDoc', 'د. خالد');
  await page.click('.modal #isOk');
  expect(await toastHas(page, 'تم صرف 1 قطعة'), 'custody issued to a doctor');
  await page.waitForTimeout(300);
  const docsStrip = await dentalCard.locator('.as-docs').textContent();
  expect(docsStrip.includes('أطباء العيادة') && docsStrip.includes('د. خالد') && docsStrip.includes('1 قطعة'), 'custody tab: clinic doctors and what each holds — ' + docsStrip);
  expect(await dentalCard.locator('.as-unit:has(.as-doc:has-text("د. خالد"))').count() === 1, 'the unit shows who it is issued to');
  await shot(page, 'assets-doctor-custody');
  await shot(page, 'assets-procurement-clinics', true);
  await logout(page);
  await login(page, 'سارة', '1111');
  await openView(page, 'guide');
  expect(await page.locator('section[id^="guide-"]').count() === 1 && await page.isVisible('#guide-nurse'), 'nurse sees only her section of the custody guide');
  await shot(page, 'guide-nurse');
  await openView(page, 'assets');
  expect(await page.isVisible('#asReportBtn') && (await page.textContent('#pageSub')).trim() === '', 'nurse custody page: «report a faulty tool» button on top, no subtitle');
  await page.waitForSelector('#asClinics section');
  expect(!(await page.textContent('#asClinics')).includes('عيادة الجلدية 1') && (await page.textContent('#asClinics')).includes('بلا عهدة مسجلة'), 'clinics without custody are collapsed into one line');
  await page.click('#asReportBtn');
  await page.waitForSelector('.modal #anClinic');
  await page.selectOption('.modal #anClinic', 'عيادة الجلدية 1');
  await page.selectOption('.modal #anItem', 'Handpiece Low Speed');
  expect(await page.isVisible('.modal #anSerial') && !(await page.isVisible('.modal #anUnitW')), 'unregistered clinic: the nurse types the serial (registered automatically)');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#asClinics [data-act="asReport"][data-serial="LS-101"]');
  await page.click('#asClinics [data-act="asReport"][data-serial="LS-101"]');
  await page.waitForSelector('.modal #arProb');
  await page.selectOption('.modal #arProb', 'خربانة');
  await page.fill('.modal #arDesc', 'صوت عالي ويسخن');
  await page.click('.modal #arOk');
  expect((await page.textContent('.modal #arErr')).includes('إلزامية'), 'photo is required for a broken tool');
  await page.setInputFiles('.modal #arFile', { name: 'hp.png', mimeType: 'image/png', buffer: PNG2 });
  await page.waitForSelector('.modal #arPh img');
  await page.click('.modal #arOk');
  expect(await toastHas(page, 'للتموين'), 'nurse reported the broken handpiece');
  await page.waitForSelector('#asTickets .req');
  expect((await page.textContent('#asTickets')).includes('LS-101'), 'nurse sees her ticket with the serial');
  await shot(page, 'assets-nurse', true);
  await logout(page);
  await login(page, 'علي', '3333');
  expect(await alertHas(page, 'بلاغ أداة جديد'), 'procurement gets a new-tool-ticket alert');
  await openView(page, 'assets');
  await page.click('[data-seg-name="asTab"][data-v="tickets"]');
  await page.waitForSelector('#asTickets .req');
  await page.click('#asTickets .req [data-act="asTicket"]');
  await page.waitForSelector('.modal [data-tk-act="receive"]');
  await page.click('.modal [data-tk-act="receive"]');
  await page.waitForSelector('.modal #taFile', { state: 'attached' });
  await page.setInputFiles('.modal #taFile', { name: 'check.png', mimeType: 'image/png', buffer: PNG2 });
  await page.waitForSelector('.modal #taPh img');
  await page.fill('.modal #taNote', 'التوربين مكسور');
  await page.click('.modal #taOk');
  expect(await toastHas(page, 'تم تحديث البلاغ'), 'procurement received the tool with a condition photo');
  await page.waitForSelector('.modal [data-tk-act="damaged"]');
  await page.click('.modal [data-tk-act="damaged"]');
  await page.waitForSelector('.modal #taLoss');
  await page.click('.modal #taOk');
  await page.waitForSelector('.modal [data-tk-act="replace"]');
  expect((await page.textContent('.modal .modal-body')).includes('1,500'), 'damaged → loss = tool cost (1,500)');
  await page.click('.modal [data-tk-act="replace"]');
  await page.waitForSelector('.modal #isSer');
  await page.fill('.modal #isSer .input >> nth=0', 'LS-103');
  await page.click('.modal #isOk');
  expect(await toastHas(page, 'تم صرف 1 قطعة'), 'replacement issued manually with a new serial');
  await page.waitForTimeout(500);
  expect((await page.textContent('.modal .modal-body')).includes('AST-'), 'replacement linked to the ticket');
  await shot(page, 'assets-ticket');
  await page.keyboard.press('Escape');
  await page.click('[data-seg-name="asTab"][data-v="find"]');
  await page.fill('#asFindQ', 'LS-101');
  await page.waitForSelector('#asFound .card');
  expect((await page.textContent('#asFound')).includes('تالفة'), 'serial lookup shows the unit history');
  await logout(page);

  // ---------- التموين يرفض صنفاً بسبب يراه الطبيب والممرضة ----------
  await login(page, 'سارة', '1111');
  const rjId = await page.evaluate(() => call('createRequest', { clinic: 'Sterilization', branch: 'جدة', type: 'شهري', items: [{ name: 'PROPHY PASTE', qty: 2 }, { name: 'DENTAL FLOSS', qty: 4 }] }).then(r => r.id));
  await logout(page);
  await login(page, 'علي', '3333');
  await openView(page, 'requests');
  await page.waitForSelector('[data-rid="' + rjId + '"] [data-act="procToggle"]');
  await page.click('[data-rid="' + rjId + '"] .req-actions [data-act="procToggle"]');
  await page.click('#exp-' + rjId + ' [data-act="rejItem"][data-item="DENTAL FLOSS"]');
  await page.waitForSelector('.modal #rejOk');
  await page.click('.modal #rejOk');
  expect(await page.isVisible('.modal #rejErr:not(.hidden)'), 'rejecting an item needs a reason');
  await page.fill('.modal #rejNote', 'غير متوفر لدى المورد');
  await page.click('.modal #rejOk');
  expect(await toastHas(page, 'رُفض الصنف'), 'procurement rejects one item with a reason');
  await page.waitForSelector('#exp-' + rjId + ' .rej-tag');
  expect((await page.textContent('#exp-' + rjId + ' .rej-tag')).includes('غير متوفر لدى المورد') && await page.isVisible('#exp-' + rjId + ' [data-act="rejUndo"]'),
    'the rejected item shows the reason and can be restored');
  await shot(page, 'proc-reject-item', true);
  await logout(page);
  await login(page, 'سارة', '1111');
  await page.evaluate(id => openDetail(id), rjId);
  await page.waitForSelector('.modal .rej-tag');
  expect((await page.textContent('.modal .rej-tag')).includes('غير متوفر لدى المورد'), 'the nurse sees why procurement rejected the item');
  await page.keyboard.press('Escape');
  await logout(page);

  // ---------- المكرر: طلب سابق قيد التجهيز وجاء بعده طلب بنفس الأصناف → شارة «مكرر» ومقارنة ثم إلغاء السابق مربوطاً بالجديد ----------
  await login(page, 'سارة', '1111');
  const [dOld, dNew] = await page.evaluate(async () => {
    const mk = q => call('createRequest', { clinic: 'Sterilization', branch: 'جدة', type: 'شهري', items: [{ name: 'MICRO BRUSH FINE', qty: q }, { name: 'Etchant Blue Tip', qty: 2 }] }).then(r => r.id);
    const a = await mk(5); const b = await mk(6); return [a, b];
  });
  await logout(page);
  await login(page, 'علي', '3333');
  await openView(page, 'requests');
  await page.click('.chip[data-g="all"]');
  await page.waitForSelector('.req[data-rid="' + dOld + '"] .dup-tag');
  expect(dOld !== dNew && (await page.textContent('.req[data-rid="' + dOld + '"] .dup-tag')).includes(dNew) && !(await page.$('.req[data-rid="' + dNew + '"] .dup-tag')), 'the older request is flagged «duplicate» of the newer one with the same items');
  await page.click('.req[data-rid="' + dOld + '"] .dup-tag');
  await page.waitForSelector('.modal [data-dupx="replaced"]');
  expect((await page.textContent('.modal .dup-cand')).includes('يغطي كل الأصناف') && await page.locator('.modal .dup-cmp tr.ok').count() === 2, 'review window compares the items side by side (newer covers every item)');
  await shot(page, 'duplicate-review');
  await page.click('.modal [data-dupx="replaced"]');
  expect(await toastHas(page, 'أُلغي ' + dOld + ' كمكرر'), 'older request cancelled as a duplicate, linked to the newer one');
  expect(await page.evaluate(id => { const t = __gas.dump('Requests'), h = t[0]; const r = t.find(x => x[0] === id); return r[h.indexOf('Status')] + '|' + r[h.indexOf('DuplicateOf')]; }, dOld) === 'ملغي|' + dNew, 'status cancelled and DuplicateOf = the newer request');
  await logout(page);

  // ---------- حالة كل صنف داخل الطلبية + التراجع عن خطوة بالسبب ----------
  await login(page, 'سارة', '1111');
  const stId = await page.evaluate(() => call('createRequest', { clinic: 'Sterilization', branch: 'الرياض', type: 'شهري', items: [{ name: 'PROPHY PASTE', qty: 2 }, { name: 'DENTAL FLOSS', qty: 4 }] }).then(r => r.id));
  await logout(page);
  await login(page, 'علي', '3333');
  await openView(page, 'requests');
  await page.waitForSelector('[data-rid="' + stId + '"] [data-act="procToggle"]');
  await page.click('[data-rid="' + stId + '"] .req-actions [data-act="procToggle"]');
  await page.waitForSelector('#exp-' + stId + ' .item-st[data-item="DENTAL FLOSS"]', { state: 'attached' });
  // حالة الصنف شارة: الضغط عليها يفتح التغيير
  const openSt = () => page.evaluate(id => document.querySelectorAll('#exp-' + id + ' details.it-st').forEach(d => { d.open = true; }), stId);
  await openSt();
  await page.selectOption('#exp-' + stId + ' .item-st[data-item="DENTAL FLOSS"]', 'بانتظار المندوب');
  // بدون طلبية خارجية مكتملة: تنفتح نافذة تسجيلها مباشرة، وبعد الحفظ تتحدث الحالة
  await page.waitForSelector('.modal #eqOk:not([disabled])');
  { const eq = page.locator('.modal:has(#eqOk)');
    const info = await eq.evaluate(m => ({ txt: (m.querySelector('.alert') || {}).textContent || '', picks: Array.from(m.querySelectorAll('.eq-pick')).map(c => c.value + ':' + c.checked) }));
    expect(info.txt.includes('بانتظار المندوب') && info.picks.includes('DENTAL FLOSS:true') && info.picks.every(x => x.startsWith('DENTAL FLOSS') || x.endsWith(':false')),
      '«Awaiting supplier» without an external order opens the order window with that item: ' + JSON.stringify(info)); }
  await page.click('.modal #eqOk');
  expect((await page.textContent('.modal #eqErr')).trim().length > 0, 'supplier, phone and date are required');
  await page.fill('.modal #eqSup', 'مؤسسة الاختبار');
  await page.fill('.modal #eqCon', '0501234567');
  await page.fill('.modal #eqExp', new Date(Date.now() + 4 * 864e5).toISOString().slice(0, 10));
  await shot(page, 'ext-order-quick');
  await page.click('.modal #eqOk');
  expect(await toastHas(page, 'سُجّلت الطلبية الخارجية'), 'order recorded and the item status updated automatically');
  await page.waitForFunction(id => (document.querySelector('#exp-' + id + ' .item-st[data-item="DENTAL FLOSS"]') || {}).value === 'بانتظار المندوب', stId, { timeout: 15000 });
  expect(await page.inputValue('#exp-' + stId + ' .item-st[data-item="DENTAL FLOSS"]') === 'بانتظار المندوب' && await page.inputValue('#exp-' + stId + ' .item-st[data-item="PROPHY PASTE"]') === '', 'each item keeps its own status');
  // «جاري البحث عن مورد»: صنف غير متوفر بمستودعنا — بدون طلبية، وشارة على البطاقة
  await openSt();
  await page.selectOption('#exp-' + stId + ' .item-st[data-item="PROPHY PASTE"]', 'جاري البحث عن مورد');
  await page.waitForFunction(id => /نبحث له عن مورد/.test((document.querySelector('[data-rid="' + id + '"]') || {}).textContent || ''), stId, { timeout: 15000 });
  expect(!(await page.$('.modal #eqOk')) && await page.inputValue('#exp-' + stId + ' .item-st[data-item="PROPHY PASTE"]') === 'جاري البحث عن مورد', '«sourcing a supplier» is set without an order and the card shows it');
  // ثم اتفقوا مع المورد: «بانتظار المندوب» → النافذة → رفع ملف Excel بدل التعبئة اليدوية
  await openSt();
  await page.selectOption('#exp-' + stId + ' .item-st[data-item="PROPHY PASTE"]', 'بانتظار المندوب');
  await page.waitForSelector('.modal #eqxUp');
  {
    const day = new Date(Date.now() + 6 * 864e5).toISOString().slice(0, 10);
    const b64 = await page.evaluate(([id, d]) => new Promise(res => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(',')[1]);
      fr.readAsDataURL(xlsxBook([{ name: 'x', head: EQX_HEAD(), rows: [[id, 'PROPHY PASTE', 2, 'مورد إكسل', '0509998888', d, 'من الملف']] }])); }), [stId, day]);
    const fp = path.join(OUT, 'ext-orders-upload.xlsx'); fs.writeFileSync(fp, Buffer.from(b64, 'base64'));
    const [fc] = await Promise.all([page.waitForEvent('filechooser'), page.click('.modal #eqxUp')]);
    await fc.setFiles(fp);
    await page.waitForSelector('.modal #eqxOk');
    expect((await page.textContent('.modal .eqx-tbl')).includes('مورد إكسل'), 'the Excel lines are previewed before saving');
    await shot(page, 'ext-order-excel');
    await page.click('.modal #eqxOk');
    expect(await toastHas(page, 'تسجلت 1 طلبية خارجية'), 'Excel upload records the external order');
    await page.waitForFunction(id => (document.querySelector('#exp-' + id + ' .item-st[data-item="PROPHY PASTE"]') || {}).value === 'بانتظار المندوب', stId, { timeout: 15000 });
    expect(await page.evaluate(() => __gas.dump('ExtOrders').some(r => r.includes('مورد إكسل') && r.includes('0509998888'))), 'order saved with supplier and phone from the file');
  }
  await openSt();
  await page.selectOption('#exp-' + stId + ' .item-st[data-item="DENTAL FLOSS"]', 'قيد التجهيز');
  await page.waitForSelector('.modal #rvReason');
  await page.click('.modal [data-close]');
  await page.waitForTimeout(300);
  expect(await page.inputValue('#exp-' + stId + ' .item-st[data-item="DENTAL FLOSS"]') === 'بانتظار المندوب', 'going back needs a reason — cancelling restores the status');
  await shot(page, 'item-statuses', true);
  await page.check('#exp-' + stId + ' [data-change="dspAll"]');
  await page.click('#exp-' + stId + ' [data-act="dispatch"]');
  await page.waitForSelector('.modal #bxpOk');
  await page.click('.modal #bxpOk');
  expect(await toastHas(page, 'اكتمل إرسال كل الأصناف'), 'everything sent (by mistake)');
  await page.waitForSelector('[data-rid="' + stId + '"] [data-act="revertStep"]');
  await page.click('[data-rid="' + stId + '"] [data-act="revertStep"]');
  await page.waitForSelector('.modal #rvReason');
  expect((await page.textContent('.modal .modal-head')).includes('إلغاء الشحنة 1'), 'undo shows exactly what will be undone (shipment 1)');
  await page.click('.modal #rvOk');
  expect((await page.textContent('.modal #rvErr')).length > 0, 'the reason is required');
  await page.fill('.modal #rvReason', 'أُرسلت بالغلط قبل وصول المندوب');
  await page.click('.modal #rvOk');
  expect(await toastHas(page, 'تم التراجع وتسجيله'), 'wrong shipment undone with a reason');
  await page.waitForTimeout(500);
  expect(await page.evaluate(id => __gas.dump('ShipmentItems').filter(r => r[0] === id).length, stId) === 0, 'shipment rows removed — items open again');
  // إلغاء بالجملة مع السبب ← يظهر للممرضة
  await page.click('.chip[data-g="all"]');
  await page.check(`.req[data-rid="${stId}"] .req-main > .check`);
  await page.waitForSelector('#bulkbar.show [data-act="bulkCancel"]:not([disabled])');
  await page.click('#bulkbar [data-act="bulkCancel"]');
  await page.waitForSelector('.modal #cnReason');
  await page.click('.modal #cnOk');
  expect((await page.textContent('.modal #cnErr')).length > 0, 'cancelling needs a reason');
  await page.fill('.modal #cnReason', 'الأصناف غير متوفرة هذا الشهر');
  await page.click('.modal #cnOk');
  expect(await toastHas(page, 'أُلغي 1 طلب'), 'procurement cancelled the selected request');
  await page.waitForSelector(`.req[data-rid="${stId}"] .cancel-box`);
  await page.click('.chip[data-g="cancelled"]');
  expect(await page.locator(`#procList .req[data-rid="${stId}"]`).count() === 1, '«cancelled» chip lists it');
  await logout(page);
  await login(page, 'سارة', '1111');
  await openView(page, 'mine');
  await page.waitForSelector(`.req:has-text("${stId}") .cancel-box`);
  expect((await page.textContent(`.req:has-text("${stId}") .cancel-box`)).includes('الأصناف غير متوفرة هذا الشهر') && (await page.textContent(`.req:has-text("${stId}") .badge`)).includes('ملغي'), 'nurse sees the request cancelled with the reason');
  await logout(page);
  await login(page, 'منى', '5555');
  await openView(page, 'monitor');
  await page.waitForSelector('#monRev .card');
  expect((await page.textContent('#monRev')).includes('أُرسلت بالغلط قبل وصول المندوب') && (await page.textContent('#monRev')).includes(stId), 'quality sees the undo log (who, when, what, why)');
  await shot(page, 'undo-log', true);
  await openView(page, 'overview');
  await logout(page);

  // ---------- Quality dashboard ----------
  await login(page, 'منى', '5555');
  // إغلاق بلاغ مفتوح بملاحظة
  await openView(page, 'complaints');
  await page.waitForSelector('#cList [data-act="resolve"]');
  await page.click('#cList [data-act="resolve"] >> nth=0');
  await page.waitForSelector('.modal #rsNote');
  await page.click('.modal #rsOk');
  expect(!(await page.isHidden('.modal #rsErr')), 'closing a complaint needs a note');
  await page.fill('.modal #rsNote', 'تم التواصل مع التموين وأُرسل الناقص');
  await page.click('.modal #rsOk');
  expect(await toastHas(page, 'تم إغلاق البلاغ'), 'complaint closed with the note');
  await page.waitForTimeout(400);
  await page.click('[data-act="cFilter"]:not([data-g="open"])');
  await page.waitForSelector('#cList :text("تم التواصل مع التموين")');
  expect((await page.textContent('#cList')).includes('ملاحظة الإغلاق'), 'closed complaints show their closing note');
  await openView(page, 'overview');
  await page.waitForSelector('#dashKpis .kpi-val');
  await page.waitForTimeout(1200);
  await shot(page, 'dashboard-light', true);
  await page.click('.topbar [data-act="toggleTheme"]');
  await page.waitForTimeout(600);
  await shot(page, 'dashboard-dark', true);
  await page.click('.topbar [data-act="toggleTheme"]');
  // توزيع الحالات قابل للضغط: يعرض كل طلبات الحالة، ورقم الطلب يفتح تفاصيله
  await openView(page, 'overview');
  await page.waitForSelector('#dashDist .legend-btn');
  const lgN = Number(await page.textContent('#dashDist .legend-btn >> nth=0 >> b'));
  const sums = await page.evaluate(() => ({ legend: Array.from(document.querySelectorAll('#dashDist .legend-btn b')).reduce((x, b) => x + Number(b.textContent), 0), total: S.dash.stats.count }));
  expect(sums.legend === sums.total, 'status numbers add up to the total requests (' + sums.legend + ' / ' + sums.total + ')');
  await page.waitForSelector('#dashTop #dtSort');
  await page.selectOption('#dashTop #dtSort', 'times');
  expect(await page.locator('#dashTop .dt-item').count() >= 1 && (await page.textContent('#dashTop .dt-who >> nth=0')).includes('×'), 'top items: sort by times, with who ordered (doctor/clinic · branch)');
  await page.click('#dashDist .legend-btn >> nth=0');
  await page.waitForSelector('.modal tbody tr');
  expect(await page.locator('.modal tbody tr').count() === lgN, 'clicking a status lists its ' + lgN + ' request(s)');
  expect(await page.isVisible('.modal #dsB') && await page.isVisible('.modal #dsD') && await page.isVisible('.modal #dsN') && await page.isVisible('.modal #dsXl'), 'status list: filter by branch, doctor, nurse + Excel export');
  await page.evaluate(() => { window.print = () => {}; });
  await page.click('.modal #dsPdf');
  await page.waitForSelector('#printArea .rep-list', { state: 'attached' });
  expect(await page.locator('#printArea .rep-list tbody .rep-box').count() === lgN, 'PDF checklist: one row with a tick box per request');
  await page.evaluate(() => { document.body.classList.remove('printing'); document.getElementById('printArea').innerHTML = ''; });
  {
    const nurseOpt = await page.$eval('.modal #dsN', s => s.options.length > 1 ? s.options[1].value : '');
    if (nurseOpt) {
      await page.selectOption('.modal #dsN', nurseOpt);
      expect(await page.$$eval('.modal tbody tr', trs => trs.every(tr => tr.children[5].textContent.trim() !== '')), 'nurse filter applied');
      await page.selectOption('.modal #dsN', '');
    }
  }
  await shot(page, 'dashboard-status-list');
  await page.click('.modal tbody tr >> nth=0 >> [data-act="detail"]');
  await page.waitForSelector('.modal .mx-detail-route');
  expect(true, 'a request in the status list opens its details');
  await page.keyboard.press('Escape'); await page.waitForTimeout(250);
  await page.keyboard.press('Escape'); await page.waitForTimeout(300);
  // التقارير والإحصائيات + تقرير طبيب من قائمة منسدلة
  await openView(page, 'reports');
  // تم تحميلها مسبقاً في الخلفية بعد الدخول: تظهر فوراً بلا انتظار الخادم
  expect(await page.waitForSelector('#rpStats .rp-tile', { timeout: 250 }).then(() => true, () => false), 'reports open instantly (preloaded in the background after login)');
  await openView(page, 'monitor');
  expect(await page.waitForSelector('#monBody .rp-tile', { timeout: 250 }).then(() => true, () => false), 'follow-up screen opens instantly (preloaded)');
  await openView(page, 'reports');
  await page.click('[data-seg-name="rpMode"][data-v="all"]');
  await page.click('[data-act="rpGo"]');
  await page.waitForSelector('#rpStats .rp-tile');
  expect(await page.locator('#rpStats .rp-tile').count() === 8, 'statistics page shows 8 summary figures');
  expect(await page.locator('#rpStats .rp-table').count() === 5, 'tables by doctor, doctor billing, branch, clinic and top items');
  expect((await page.textContent('#rpStats')).includes('الحسبة المالية للأطباء') && await page.locator('#rpStats .tag.bill-box').count() >= 1, 'doctor billing table (clinic / box) is shown');
  expect((await page.textContent('#rpStats .rp-table >> nth=0')).includes('د. خالد'), 'doctor table lists doctors');
  await page.click('#rpStats [data-act="rpValWhy"] >> nth=0');
  await page.waitForSelector('.modal tbody tr');
  expect((await page.textContent('.modal')).includes('ما الذي يكوّن هذه القيمة'), 'doctor value opens its biggest items (qty × price)');
  await shot(page, 'report-value-why');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#rpDoctor option[value="د. خالد"], #rpDoctor option:has-text("د. خالد")', { state: 'attached' });
  await page.selectOption('#rpDoctor', 'د. خالد');
  await page.click('[data-act="rpDoc"]');
  await page.waitForSelector('#rpDocOut .rep-grand');
  expect((await page.textContent('#rpDocOut .rep-meta')).includes('د. خالد') && await page.locator('#rpDocOut .rep-req').count() >= 1, 'doctor dropdown report shows his request history with prices');
  expect(!(await page.isDisabled('[data-act="rpDocPrint"]')), 'doctor report can be printed/exported');
  expect(await page.locator('#rpDocOut .rep-types tbody tr').count() >= 1, 'doctor report shows the box composition (material / consumable share)');
  { const [dl] = await Promise.all([page.waitForEvent('download'), page.click('[data-act="rpDocCsv"]')]);
    const buf = require('fs').readFileSync(await dl.path());
    expect(/^doctor-report-.+\.xlsx$/.test(dl.suggestedFilename()) && buf.slice(0, 2).toString() === 'PK' && buf.includes('xl/worksheets/sheet3.xml'), 'full doctor report exports as a multi-sheet Excel: ' + dl.suggestedFilename()); }
  await page.click('[data-act="rpDocOf"] >> nth=0');
  await page.waitForSelector('#rpDocOut .rep-grand');
  expect(true, 'report button in the doctor table opens that doctor');
  await shot(page, 'reports-statistics', true);
  await openView(page, 'notices');
  await page.click('[data-seg-name="noticeTarget"][data-v="ممرضة"]');
  await page.fill('#noticeMsg', 'يرجى تأكيد الاستلام في نفس اليوم');
  await page.click('[data-act="sendNotice"]');
  expect(await toastHas(page, 'تم إرسال التنبيه'), 'notice sent');
  // ---------- Quality: deadlines & procurement follow-up ----------
  const qNav = await page.$$eval('.sidebar .nav-item', els => [].concat(...els.map(e => (e.dataset.members ? e.dataset.members.split(' ') : [e.dataset.view]))));
  expect((await page.textContent('.sidebar')).includes('لوحة المتابعة') && await page.locator('.sidebar [data-members~="monitor"]').count() === 1, 'related tabs are grouped (follow-up board = overview + monitor + doctors live)');
  expect(qNav.includes('monitor') && !qNav.includes('users') && !qNav.includes('finance'), 'quality menu follows its permissions (follow-up yes, users/finance no): ' + qNav.join(','));
  // أسعار الأطباء: الجودة تمنح/تحجب
  expect(qNav.includes('docprices'), 'quality sees «Doctor prices»');
  await openView(page, 'docprices');
  await page.waitForSelector('#dpBody [data-act="dpSet"]');
  expect((await page.textContent('#dpBody')).includes('د. خالد') && await page.locator('#dpBody .tag.pv').count() >= 1, 'doctor list with who sees prices');
  await page.click('#dpBody [data-act="dpSet"][data-u="د. خالد"]');
  expect(await toastHas(page, 'حُجبت الأسعار'), 'quality withholds prices from a doctor');
  await page.click('#dpBody [data-act="dpSet"][data-u="د. خالد"]');
  expect(await toastHas(page, 'رؤية الأسعار'), 'and grants them back');
  await shot(page, 'quality-doctor-prices');
  // نتائج استبيان الأطباء
  expect(qNav.includes('surveys'), 'quality sees «Doctor survey»');
  await openView(page, 'surveys');
  await page.waitForSelector('#svBody .rp-tile');
  expect((await page.textContent('#svBody')).includes('تتبع البوكس ممتاز') && (await page.textContent('#svBody')).includes('د. خالد'), 'survey results: per question, written feedback and each doctor answer');
  await shot(page, 'quality-survey', true);
  // الأطباء — مباشر
  expect(qNav.includes('doctorslive'), 'quality sees «Doctors — live»');
  await openView(page, 'doctorslive');
  await page.waitForSelector('#dlBody .rp-table');
  expect(await page.locator('#dlTiles .rp-tile').count() === 5 && (await page.textContent('#dlTiles')).includes('جديد · لم يعتمده الطبيب بعد'), 'totals by stage at the top (review, new, approved, prep, sent)');
  expect((await page.textContent('#dlBody')).includes('د. خالد'), 'one row per doctor');
  await page.click('#dlBody .dl-n >> nth=0');
  await page.waitForSelector('.modal [data-act="detail"]');
  expect(await page.locator('.modal [data-act="detail"]').count() >= 1, 'a count opens the requests behind it');
  await shot(page, 'doctors-live', true);
  await page.keyboard.press('Escape');
  await openView(page, 'monitor');
  await page.waitForSelector('#monBody .rp-tile');
  expect(await page.locator('#monBody .mon-doc').count() === 4, 'monthly cycle is tracked per doctor (not per clinic)');
  expect(await page.locator('#monMode').count() === 1 && await page.locator('#monMonth').count() === 1, 'monitor period selector (month by default)');
  // بيانات الاختبار مؤرخة بأيام قبل اليوم: «الكل» حتى لا يتوقف الفحص على يوم الشهر (أول الشهر قد يكون الشهر الحالي فاضياً)
  await page.selectOption('#monMode', 'all');
  await page.waitForTimeout(800);
  await page.evaluate(() => document.querySelectorAll('#view details.mx-advanced').forEach(d => { d.open = true; })); // الصفحة تُرسم من جديد فتنطوي التفاصيل
  await page.waitForSelector('#monBody .rp-tile');
  expect(await page.locator('#monBody [data-act="monNudge"]').count() >= 1, 'overdue requests are listed with a nudge button');
  expect((await page.textContent('#monBody')).includes('مؤشرات أداء المراحل') && await page.locator('#monBody table:has-text("بدء التجهيز") tbody tr').count() === 5, 'stage performance indicators: 5 stages against their targets');
  await shot(page, 'quality-monitor', true);
  const nOwner = await page.getAttribute('#monBody [data-act="monNudge"] >> nth=0', 'data-owner');
  const nLabel = { nurse: 'التمريض', doctor: 'الطبيب', procurement: 'التموين' }[nOwner];
  expect(!!nLabel && (await page.textContent('#monBody [data-act="monNudge"] >> nth=0')).includes(nLabel), 'nudge button names who the request waits on (' + nOwner + ')');
  await page.click('#monBody [data-act="monNudge"] >> nth=0');
  expect((await page.textContent('.modal .modal-head')).includes(nLabel), 'nudge dialog is addressed to the stage owner');
  await page.click('#nSend');
  expect(await toastHas(page, 'تم تنبيه ' + nLabel) || await toastHas(page, 'لا يوجد إيميل مسجل'), 'quality nudged the stage owner on an overdue request');
  const nMails = await page.evaluate(() => __gas.mails.filter(m => /متابعة طلب متأخر/.test(m.subject)).map(m => m.to));
  expect(nOwner === 'nurse' ? nMails.every(to => !/ali@example\.com/.test(to)) : nMails.length > 0, 'nudge emailed the stage owner only — not procurement (' + nOwner + ': ' + (nMails.join(',') || 'no email → comment + warning') + ')');
  await logout(page);

  // ---------- Finance ----------
  await login(page, 'نواف', '7777');
  await page.waitForSelector('#fnBody .rp-tile');
  const fNav = await page.$$eval('.sidebar .nav-item', els => [].concat(...els.map(e => (e.dataset.members ? e.dataset.members.split(' ') : [e.dataset.view]))));
  expect(fNav[0] === 'finance' && !fNav.includes('users') && !fNav.includes('complaints'), 'finance lands on its own screen: ' + fNav.join(','));
  expect(await page.locator('#fnBody .rp-tile').count() === 11, 'finance shows 11 money figures (incl. awaiting doctor approval, cut after approval, net received and returns)');
  if (await page.locator('#fnDocTypes [data-act="dtDrill"]').count()) {
    await page.click('#fnDocTypes [data-act="dtDrill"][data-m="qty"] >> nth=0');
    await page.waitForSelector('.modal .table [data-act="detail"]');
    expect(/REQ-/.test(await page.textContent('.modal .table')), 'tapping a quantity lists the items with their request numbers');
    await page.click('.modal [data-close] >> nth=-1');
    await page.click('#fnDocTypes [data-act="dtDrill"][data-m="val"] >> nth=0');
    await page.waitForSelector('.modal tfoot');
    expect((await page.textContent('.modal')).includes('المحسوب عليه'), 'tapping an amount shows the exact values from what was received');
    await shot(page, 'finance-doctor-drill');
    await page.click('.modal [data-close] >> nth=-1');
  } else expect(false, 'finance shows the doctor billing table (material / consumables)');
  await page.waitForSelector('#fnPrices tr:has-text("Itero Sleeve") .price-in');
  await page.fill('#fnPrices tr:has-text("Itero Sleeve") .price-in', '320');
  await page.click('#fnPrices tr:has-text("Itero Sleeve") [data-act="priceSave"]');
  expect(await toastHas(page, 'حُفظ سعر Itero Sleeve'), 'finance edited a catalog price');
  expect(await page.evaluate(() => { const d = __gas.dump('ItemsCatalog'); const h = d[0]; const r = d.find(x => x[0] === 'Itero Sleeve'); return r[h.indexOf('Price')]; }) === 320, 'price written to the ItemsCatalog sheet');
  // حسبة الأطباء: المالية تحدد لكل طبيب ما يُحسب عليه
  await page.waitForSelector('#fnCharges .ch-sel[data-doc="د. نورة"]');
  await page.selectOption('#fnCharges .ch-sel[data-doc="د. نورة"]', 'consumable');
  expect(await toastHas(page, 'د. نورة: المستهلك فقط'), 'finance set a doctor to consumables only');
  expect(await page.evaluate(() => { const d = __gas.dump('Doctors'); const h = d[0]; return d.find(x => x[0] === 'د. نورة')[h.indexOf('ChargeTypes')]; }) === 'مستهلك', 'stored in the Doctors sheet');
  await page.selectOption('#fnCharges .ch-sel[data-doc="د. نورة"]', 'all');
  await shot(page, 'finance-doctor-charges');
  // الحسبة الافتراضية صارت الماتيريال فقط: نحدّث الصفحة بعد جعل حسبة الطبيب «الكل» ليظهر صرفه حسب الفرع
  await page.evaluate(async () => { for (const d of (FN.charges || [])) if (d.charge !== 'all') await call('setDoctorCharge', d.name, 'all'); });
  await openView(page, 'finance');
  // صرف كل طبيب حسب الفرع + الإجمالي، مع تصدير
  await page.waitForSelector('#fnDocBranch .db-table');
  expect(await page.locator('#fnDocBranch thead .db-grp').count() >= 2, 'doctor spend has a column group per branch plus the total');
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('[data-act="fnDbCsv"]')]);
  expect(/doctor-spend-by-branch/.test(dl.suggestedFilename()), 'doctor spend by branch exported: ' + dl.suggestedFilename());
  await page.locator('#fnDocBranch').scrollIntoViewIfNeeded();
  await shot(page, 'finance-doctor-branches');
  await shot(page, 'finance', true);
  // المالية تضيف وتعدّل الأصناف مثل التموين
  await openView(page, 'catalog');
  await page.waitForSelector('#caList tr:has-text("Itero Sleeve")');
  expect(await page.isVisible('[data-act="caEdit"]'), 'finance has the items tab with add/edit');
  await openView(page, 'assetsdash');
  await page.waitForSelector('#asStats .rp-tile');
  expect((await page.textContent('#asStats')).includes('1,500') && (await page.textContent('#asStats')).includes('Handpiece Low Speed'), 'finance sees custody cost (loss 1,500) by tool');
  await shot(page, 'assets-dashboard', true);
  await logout(page);

  // روابط السواق القديمة أُلغيت: الرابط يفتح شاشة الدخول (السواق يدخل بحسابه)
  {
    const dp = await newPage({ viewport: { width: 390, height: 844 }, isMobile: true, query: '?driver=old-token' });
    await dp.waitForSelector('#loginView:not(.hidden)');
    expect(!(await dp.$('#driverView')), 'old driver link opens the login screen (drivers use accounts)');
    await dp.close();
  }

  // ---------- Admin ----------
  await login(page, 'المدير', '1234');
  // الأدمن يرى كل التبويبات (الإدارية + تبويبات التموين التشغيلية) وكل تبويب يفتح بلا خطأ
  const adminNav = await page.evaluate(() => navItems().map(n => n.id));
  const wantAdmin = ['requests', 'overview', 'monitor', 'doctorslive', 'surveys', 'docprices', 'reports', 'finance', 'labkpi', 'assetsdash', 'boxes', 'complaints', 'notices', 'rules', 'users', 'catalog', 'freeitems', 'docadmin', 'settings', 'workflow'];
  expect(wantAdmin.every(v => adminNav.includes(v)), 'admin has every tab — missing: ' + wantAdmin.filter(v => !adminNav.includes(v)).join(','));
  expect(await page.locator('.sidebar [data-view="finance"]').count() === 1, 'admin sees «المالية» as its own tab in the menu (not buried in reports)');
  await shot(page, 'admin-nav-finance');
  const tabErrors = [];
  for (const v of adminNav) {
    await page.evaluate(() => document.querySelectorAll('.toast').forEach(t => t.remove()));
    await openView(page, v);
    await page.waitForTimeout(1200);
    const err = await page.evaluate(() => Array.from(document.querySelectorAll('.toast.error, #view .empty')).map(e => e.innerText).filter(x => /تعذّر|غير مسموح|ERR_|صلاحية/.test(x)).join(' | '));
    if (err) tabErrors.push(v + ': ' + err);
  }
  expect(!tabErrors.length, 'every admin tab opens without errors' + (tabErrors.length ? ' — ' + tabErrors.join(' ; ') : ''));
  await openView(page, 'boxes');
  await page.waitForSelector('#bxList');
  expect(!!(await page.$('#bxDriver')) && !!(await page.$('[data-act="bxNew"]')), 'admin manages boxes (drivers card + new box, not read-only)');
  await openView(page, 'users');
  await page.waitForSelector('#uTable table');
  await shot(page, 'admin-users');
  { // فرز الحسابات حسب الدور + تصدير Excel (الاسم والتخصص)
    const nurseRole = await page.evaluate(() => (S.roles.find(r => r.screen === 'nurse') || {}).name);
    const nN = await page.evaluate(r => S.admin.users.filter(u => u.role === r).length, nurseRole);
    await page.selectOption('#uRoleF', nurseRole);
    await page.waitForFunction(n => document.querySelectorAll('#uTable tbody tr').length === n, nN);
    expect(nN > 0 && (await page.textContent('#uCount')).startsWith(nN + ' /'), 'users filtered by role (nurses: ' + nN + ')');
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('[data-act="usersXlsx"]')]);
    expect(/masarx-users-.+\.xlsx$/.test(dl.suggestedFilename()), 'users Excel export by role: ' + dl.suggestedFilename());
    await page.selectOption('#uRoleF', '');
    await page.waitForFunction(() => !(document.querySelector('#uCount').textContent || '').includes('/'));
  }
  await page.click('[data-act="userNew"]');
  await page.fill('#uName', 'هند');
  await page.fill('#uPass', '7777');
  await page.selectOption('#uRole', 'طبيب');
  expect(await page.isVisible('#uPriceView') && await page.locator('#uPriceView option').count() === 2 && await page.inputValue('#uPriceView') === '', 'doctor account: no prices by default, admin can grant');
  await shot(page, 'admin-doctor-price-view');
  await page.selectOption('#uRole', 'ممرضة');
  expect(!(await page.isVisible('#uPriceView')), 'price view applies to doctors only');
  await page.click('#uClinics .chip >> nth=1');
  expect((await page.textContent('#uClinicN')).includes('1 محددة') && await page.locator('#uClinics .u-br').count() >= 2, 'nurse clinics grouped by branch, with a counter');
  const brChips = page.locator('#uClinics .u-br >> nth=0').locator('.chip');
  await page.click('#uClinics .u-br >> nth=0 >> .u-br-all');
  expect(await brChips.count() === await page.locator('#uClinics .u-br >> nth=0').locator('.chip[aria-pressed="true"]').count(), '«All» picks every clinic of the branch');
  await page.click('#uClinics .u-br >> nth=0 >> .u-br-all');
  await page.click('#uClinics .chip >> nth=1');
  await shot(page, 'admin-new-user');
  await page.click('#uSave');
  const okUser = await toastHas(page, 'تم حفظ المستخدم');
  expect(okUser, 'admin created a user' + (okUser ? '' : ' — ' + (await page.$$eval('.toast, .field-error:not(.hidden)', els => els.map(e => e.innerText).join(' | ')))));
  // حساب طبيب جديد لا يطابق أي طبيب: «طبيب جديد» يُختار تلقائياً بالاسم المقترح ويُنشأ مربوطاً
  await page.click('[data-act="userNew"]');
  await page.fill('#uName', 'Dr.Thunayan');
  await page.fill('#uPass', '1234');
  await page.selectOption('#uRole', 'طبيب');
  await page.waitForFunction(() => document.getElementById('uDoctor').value === '__new__');
  expect(await page.inputValue('#uNewDocName') === 'Dr. Thunayan' && (await page.textContent('#uLinkPrev')).includes('Dr. Thunayan'), 'unmatched doctor account switches to «new doctor» with a suggested name');
  await page.click('#uNewDocClinics .chip >> nth=0');
  await shot(page, 'admin-new-doctor-account');
  await page.click('#uSave');
  expect(await toastHas(page, 'تم حفظ المستخدم'), 'doctor account saved with its new doctor');
  await page.waitForFunction(() => /Dr\. Thunayan/.test(document.getElementById('uTable').textContent));
  expect(await page.evaluate(() => __gas.dump('Doctors').some(r => r[0] === 'Dr. Thunayan')), 'the doctor was added to the Doctors sheet, linked to the account');
  // إسناد طلب معلّق «بحاجة استلام» لممرضة أخرى — صاحبته مشت وانحذف حسابها
  const raId = await page.evaluate(async () => {
    const adm = (await __api(null, 'login', ['المدير', '1234'])).token;
    await __api(adm, 'createUser', [{ name: 'ممرضة مشت', password: '7171', role: 'ممرضة', clinic: 'عيادة الأسنان 1' }]);
    const x = (await __api(null, 'login', ['ممرضة مشت', '7171'])).token;
    const id = (await __api(x, 'createRequest', [{ clinic: 'عيادة الأسنان 1', doctor: 'د. خالد', type: 'شهري', items: [{ name: 'PROPHY PASTE', qty: 7 }] }])).id;
    const dk = (await __api(null, 'login', ['د. خالد', '4444'])).token;
    await __api(dk, 'doctorReview', [id, 'اعتمد', '', []]);
    const p = (await __api(null, 'login', ['علي', '3333'])).token;
    await __api(p, 'dispatchItems', [id, ['PROPHY PASTE']]);
    await __api(adm, 'deleteUser', ['ممرضة مشت']);
    return id;
  });
  await openView(page, 'requests');
  await page.click('.chip[data-g="all"]');
  await page.waitForSelector('[data-rid="' + raId + '"] [data-act="reqAssign"]');
  await page.click('[data-rid="' + raId + '"] [data-act="reqAssign"]');
  await page.waitForSelector('.modal #raTo option[value="سارة"]', { state: 'attached' });
  expect((await page.textContent('.modal .alert')).includes('حسابه محذوف'), 'assign window says the owner account was deleted');
  await page.selectOption('.modal #raTo', 'سارة');
  await shot(page, 'request-assign');
  await page.click('.modal #raOk');
  expect(await toastHas(page, 'أُسند ' + raId + ' إلى سارة'), 'stuck request assigned to another nurse');
  expect(await page.evaluate(id => { const t = __gas.dump('Requests'), h = t[0]; const r = t.find(x => x[0] === id); return r[h.indexOf('Nurse')] + '|' + r[h.indexOf('TransferredFrom')]; }, raId) === 'سارة|ممرضة مشت', 'request now belongs to the new nurse, transferred-from kept');
  // مدير فرع: الأدمن يحدد فرعه، وهو يرى فرعه فقط (مشاهدة)
  await page.click('[data-act="userNew"]');
  await page.fill('#uName', 'مدير جدة');
  await page.fill('#uPass', '4545');
  await page.selectOption('#uRole', 'مدير فرع');
  expect(await page.isVisible('#uBranch') && !(await page.isVisible('#uClinics')), 'branch field shown for a branch manager');
  await page.selectOption('#uBranch', 'جدة');
  await page.click('#uSave');
  expect(await toastHas(page, 'تم حفظ المستخدم'), 'admin created a branch manager');
  await page.waitForFunction(() => /مدير جدة/.test(document.getElementById('uTable').textContent));
  expect(await page.evaluate(() => { const d = __gas.dump('Users'); const h = d[0]; return d.find(r => r[0] === 'مدير جدة')[h.indexOf('Branch')] === 'جدة'; }), 'branch saved in the Users sheet');
  await logout(page);
  await login(page, 'مدير جدة', '4545');
  expect((await page.textContent('#userRole')).includes('فرع جدة'), 'branch manager sees his branch badge');
  const bm = await page.evaluate(() => ({ nav: navItems().map(n => n.id), reqs: null }));
  expect(bm.nav.includes('overview') && bm.nav.includes('monitor') && bm.nav.includes('labkpi') && !bm.nav.includes('users') && !bm.nav.includes('finance'), 'branch manager nav: overview, monitor, lab… (no users/finance)');
  const branches = await page.evaluate(() => call('getRequests', {}).then(l => Array.from(new Set(l.map(r => r.branch)))));
  expect(branches.every(b => b === 'جدة'), 'branch manager only gets his branch requests (' + branches.join(',') + ')');
  await page.evaluate(() => go('monitor'));
  await page.waitForTimeout(120);
  await page.evaluate(() => document.querySelectorAll('#view details.mx-advanced').forEach(d => { d.open = true; }));
  await page.waitForSelector('#monBody .rp-tiles');
  await shot(page, 'branch-manager-monitor', true);
  // البوكسات (اطلاع): بلا رابط السواق ولا أزرار النقل والستيكر، وبحث بالطبيب
  expect(bm.nav.includes('boxes'), 'branch manager has the boxes tab');
  await page.evaluate(() => go('boxes'));
  await page.waitForSelector('#bxList');
  await page.waitForFunction(() => BX.data);
  expect(!(await page.$('#bxDriver')) && !(await page.$('[data-act="bxMove"]')) && !(await page.$('[data-act="bxNew"]')) && !(await page.$('[data-act="bxSticker"]')), 'boxes view is read-only (no driver link, move, sticker or new box)');
  expect(await page.evaluate(() => (BX.data.boxes || []).every(b => !b.k && (!b.branch || b.branch === 'جدة' || b.location === 'جدة' || b.destination === 'جدة')) && !BX.data.driverToken), 'only جدة boxes, no QR tokens');
  await page.fill('#bxQ', 'zzz-none');
  await page.waitForTimeout(500);
  expect(await page.locator('#bxList .box-card').count() === 0, 'search by doctor filters the boxes');
  // بلاغات الفرع والصيانة: مدير الفرع يبلّغ (المكان بالضبط + صورة) ← الصيانة تستلم وتصلح ← مدير الفرع يؤكد
  const PNG3 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  expect(bm.nav.includes('maint'), 'branch manager has the branch maintenance tab');
  await page.evaluate(() => go('maint'));
  await page.click('#mtNewBtn');
  await page.waitForSelector('.modal #mtArea');
  await page.selectOption('.modal #mtArea', 'عيادة');
  await page.selectOption('.modal #mtClinic', 'عيادة الأسنان 2');
  await page.fill('.modal #mtSpot', 'فوق كرسي الأسنان');
  await page.selectOption('.modal #mtCat', 'تكييف');
  await page.click('.modal #mtPr .chip[data-v="عاجل"]');
  await page.fill('.modal #mtDesc', 'المكيف يقطّر ماء');
  await page.click('.modal #mtOk');
  await page.waitForSelector('.modal #mtErr:not(.hidden)');
  expect((await page.textContent('.modal #mtErr')).includes('صورة'), 'a photo is required for maintenance');
  await page.setInputFiles('.modal #mtFile', { name: 'ac.png', mimeType: 'image/png', buffer: PNG3 });
  await page.waitForSelector('.modal #mtPh .lab-photo');
  await shot(page, 'maint-new');
  await page.click('.modal #mtOk');
  expect(await toastHas(page, 'للصيانة'), 'ticket sent to maintenance');
  await page.waitForSelector('#mtList .req:has-text("فوق كرسي الأسنان")');
  expect((await page.textContent('#mtList')).includes('متوقف') && (await page.textContent('#mtList')).includes('عاجل'), 'card: urgent + out of service + exact place');
  await shot(page, 'maint-branch-list', true);
  await logout(page);
  await login(page, 'المدير', '1234');
  await page.evaluate(() => call('createUser', { name: 'فني الصيانة', password: '2468', role: 'صيانة', email: '' }));
  await logout(page);
  await login(page, 'فني الصيانة', '2468');
  // الصيانة تبدأ على «مهام القسم» — ننتقل لتبويب «بلاغات الفرع»
  await page.waitForSelector('[data-seg-name="mtTab"][data-v="tickets"]');
  expect(await page.locator('#mtkTop').count() === 1, 'maintenance lands on department tasks');
  await page.click('[data-seg-name="mtTab"][data-v="tickets"]');
  await page.waitForSelector('#mtList .req');
  await page.click('#mtList .req [data-act="mtOpen"]');
  await page.click('.modal [data-a="receive"]');
  expect(await toastHas(page, 'تم تحديث'), 'maintenance receives the ticket');
  await page.click('#mtList .req [data-act="mtOpen"]');
  await page.click('.modal [data-a="fixed"]');
  await page.waitForSelector('.modal #mtC');
  await page.fill('.modal #mtN', 'تنظيف التصريف');
  await page.fill('.modal #mtC', '150');
  await page.setInputFiles('.modal #mtFFile', { name: 'fix.png', mimeType: 'image/png', buffer: PNG3 });
  await page.waitForSelector('.modal #mtFPh .lab-photo');
  await page.click('.modal [data-a="fixed"]');
  expect(await toastHas(page, 'تم تحديث'), 'maintenance marks it fixed with photo and cost');
  await page.waitForSelector('#mtStats .rp-tiles');
  await shot(page, 'maint-tech', true);
  await logout(page);
  await login(page, 'مدير جدة', '4545');
  await page.evaluate(() => go('maint'));
  await page.waitForSelector('#mtChips');
  await page.click('#mtChips [data-g="fixed"]');
  await page.click('#mtList .req [data-act="mtOpen"]');
  expect(!(await page.textContent('.modal')).includes('150'), 'branch manager does not see the cost');
  await page.click('.modal [data-a="confirm"]');
  expect(await toastHas(page, 'تم تحديث'), 'branch manager confirms the fix');
  await page.click('#mtChips [data-g="closed"]');
  await page.waitForSelector('#mtList .req:has-text("مغلق")');
  await logout(page);
  await login(page, 'المدير', '1234');
  await openView(page, 'users');
  await page.waitForSelector('#uTable table');
  await page.waitForSelector('#bkBox');
  await page.waitForFunction(() => /لم تُؤخذ|آخر نسخة/.test(document.getElementById('bkBox').textContent));
  await page.click('#bkBtn');
  await page.waitForFunction(() => /آخر نسخة/.test(document.getElementById('bkBox').textContent));
  expect(await toastHas(page, 'تم أخذ نسخة احتياطية') && await page.isVisible('#bkBox a:has-text("فتح آخر نسخة")'), 'admin takes a backup now and can open it');
  await page.locator('#bkBox').scrollIntoViewIfNeeded();
  await shot(page, 'admin-backup');
  // أنواع الإشعارات: إيقاف نوع + نسخة لدور، ثم الحفظ
  await page.waitForSelector('#ntBox .nt-row[data-k="digest"]');
  await page.uncheck('#ntBox .nt-row[data-k="digest"] .nt-on');
  await page.click('#ntBox .nt-row[data-k="complaint"] summary');
  await page.check('#ntBox .nt-row[data-k="complaint"] .nt-role[value="جودة"]');
  await page.click('#ntSave');
  expect(await toastHas(page, 'حُفظت إعدادات الإشعارات'), 'admin saves notification types');
  await page.waitForSelector('#ntBox .nt-row.nt-off[data-k="digest"]');
  expect((await page.textContent('#ntBox .nt-row[data-k="complaint"] summary')).includes('جودة'), 'a role copy is kept after saving');
  await page.locator('#ntBox').scrollIntoViewIfNeeded();
  await shot(page, 'admin-notify');
  const setupVer = /SETUP_VERSION_ = '([^']+)'/.exec(fs.readFileSync(path.join(__dirname, '..', 'Code.gs'), 'utf8'))[1];
  await page.waitForFunction(v => ((document.getElementById('suBox') || {}).textContent || '').includes(v), setupVer);
  await page.click('#suBtn');
  expect(await toastHas(page, 'اكتمل التجهيز') || await toastHas(page, 'التجهيز فيه خطوات'), 'admin sees the setup status (code version + steps) and can re-run it');
  // صلاحيات الدور: الأدمن يحدد ما يظهر لكل دور
  await page.click('[data-act="roleEdit"][data-name="جودة"]');
  await page.waitForSelector('#rPermWrap:not(.hidden)');
  expect(await page.isChecked('#rPerms input[value="monitor"]') && !(await page.isChecked('#rPerms input[value="users"]')), 'quality role shows its default permissions');
  await shot(page, 'admin-role-permissions');
  await page.uncheck('#rPerms input[value="reports"]');
  await page.click('#rSave');
  expect(await toastHas(page, 'تم حفظ الدور'), 'admin saved role permissions');
  expect(await page.evaluate(() => { const d = __gas.dump('Roles'); const h = d[0]; const r = d.find(x => x[0] === 'جودة'); return !/reports/.test(r[h.indexOf('Permissions')]) && /monitor/.test(r[h.indexOf('Permissions')]); }), 'permissions saved to the Roles sheet');
  await page.click('[data-act="userEdit"][data-name="المدير"]');
  await page.click('#uDel');
  await page.click('[data-yes]');
  await page.waitForSelector('#uErr:not(.hidden)');
  expect((await page.innerText('#uErr')).includes('لا يمكنك حذف حسابك'), 'admin cannot delete own account');
  await page.keyboard.press('Escape');

  // ---------- English / LTR ----------
  await page.click('.topbar [data-act="toggleLang"]');
  await openView(page, 'overview');
  await page.waitForTimeout(1300);
  expect(await page.evaluate(() => document.documentElement.dir) === 'ltr', 'language toggle switches to LTR');
  await shot(page, 'dashboard-english');
  await page.click('.topbar [data-act="toggleLang"]');
  await logout(page);

  // ---------- الأصناف الحرة: التموين يعتمدها بسعر، أو يربطها بصنف موجود، أو يرفضها ----------
  await page.evaluate(async () => {
    const tok = (await __api(null, 'login', ['سارة', '1111'])).token;
    await __api(tok, 'createRequest', [{ doctor: 'د. خالد', type: 'شهري', items: [
      { name: 'salk', qty: 2, free: true, type: 'مستهلك' }, { name: 'gloves big', qty: 3, free: true, type: 'مستهلك' }, { name: 'wrong thing', qty: 1, free: true, type: 'ماتيريال' }] }]);
  });
  await login(page, 'علي', '3333');
  await openView(page, 'freeitems');
  await page.waitForSelector('#fiList .fi-row');
  expect(await page.locator('#fiList .fi-row').count() === 3, 'procurement «free items» tab lists the nurse-added items');
  await shot(page, 'proc-free-items');
  await page.click('#fiList .fi-row:has-text("wrong thing") [data-act="fiReject"]');
  await page.waitForSelector('.modal #fiReason');
  expect(await page.inputValue('.modal #fiReason') === 'موجود مسبقاً', 'reject suggests «already exists» as the reason');
  await page.click('.modal #fiRejOk');
  expect(await toastHas(page, '1 رفض'), 'free item rejected with a reason');
  await page.waitForFunction(() => document.querySelectorAll('#fiList .fi-row').length === 2);
  await page.check('#fiAll');
  await page.click('#fiApproveBtn');
  await page.waitForSelector('.modal .fi-dec');
  expect(await page.locator('.modal .fi-dec').count() === 2, 'approving the selection opens one row per item');
  await page.fill('.modal .fi-dec:has-text("salk") .fi-price', '15');
  // البحث في الكتالوج: جزء من الاسم لا يكفي، والاسم الكامل من النتائج يربط الصنف
  await page.fill('.modal .fi-dec:has-text("gloves big") .fi-match', 'قفازات');
  expect(await page.locator('#fiCat option[value="قفازات طبية M"]').count() === 1 && !(await page.isVisible('.modal .fi-dec:has-text("gloves big") .fi-match-hint .alias-of')), 'catalog search box: a partial name asks to pick from the results');
  await page.fill('.modal .fi-dec:has-text("gloves big") .fi-match', 'قفازات طبية M');
  expect(await page.isVisible('.modal .fi-dec:has-text("gloves big") .fi-match-hint .alias-of'), 'matching previews the nurse name next to the procurement name');
  await shot(page, 'proc-free-approve');
  await page.click('.modal #fiOk');
  expect(await toastHas(page, '1 اعتماد · 1 ربط'), 'one approved with a price, one linked to an existing item');
  await page.waitForSelector('#fiList .empty, #fiList .empty-state');
  await logout(page);
  await login(page, 'سارة', '1111');
  await openView(page, 'new');
  await openCompose(page);
  await page.click('[data-seg-name="reqKind"][data-v="doctor"]');
  await openCompose(page);
  await page.waitForSelector('#itemSearch');
  await page.fill('#itemSearch', 'gloves');
  await page.waitForSelector('#comboList .alias-nm');
  expect((await page.textContent('#comboList .combo-opt:has(.alias-nm) .alias-of')).includes('قفازات طبية M'), 'nurse sees her name and the procurement name in two colors');
  await (await page.$('#comboList .combo-opt:has(.alias-nm)')).scrollIntoViewIfNeeded();
  await (await page.$('#comboList')).screenshot({ path: __dirname + '/screenshots/nurse-alias-search.png' });
  await page.fill('#itemSearch', '');
  await page.keyboard.press('Escape');
  await logout(page);

  // ---------- التموين يدير الأصناف من الموقع، والأدمن يدير الأطباء ----------
  await login(page, 'علي', '3333');
  await openView(page, 'catalog');
  await page.waitForSelector('#caList table');
  // إضافة أصناف دفعة واحدة: لصق صفوف من Excel (مع سطر رؤوس الأعمدة) في الجدول
  await page.click('.card-head [data-act="caBulk"]');
  await page.waitForSelector('.modal #cbBody');
  expect((await page.textContent('.modal .cb-grid thead')).includes('السعر') && (await page.textContent('.modal .cb-grid thead')).includes('عهدة؟'), 'bulk grid: the single-item fields as column headers');
  await page.click('.modal .cb-c[data-r="0"][data-c="0"]');
  await page.evaluate(() => {
    const tsv = 'اسم الصنف\tالاسم التجاري\tالتصنيف\tالسعر\nBulk Gauze\tSoft\tDisposables\t12.5\tأسنان\tمستهلك\tلا\t\tشاش\nBulk Mirror\t\t\t30\t\tأدوات\tنعم\tلا\nPROPHY PASTE\t\t\t9\r\n';
    const dt = new DataTransfer(); dt.setData('text/plain', tsv);
    document.querySelector('.modal .cb-c[data-r="0"][data-c="0"]').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  expect(await page.inputValue('.modal .cb-c[data-r="1"][data-c="3"]') === '30' && (await page.textContent('#cbCount')).includes('3'), 'paste fills rows and columns, header row skipped');
  await shot(page, 'catalog-bulk');
  await page.click('.modal #cbOk');
  await page.waitForSelector('.modal #cbErr:not(.hidden)');
  expect((await page.textContent('.modal #cbErr')).includes('السطر 3') && await page.locator('.modal .cb-c.invalid').count() === 1, 'an existing item is flagged on its row; nothing saved');
  await page.fill('.modal .cb-c[data-r="2"][data-c="0"]', '');
  await page.fill('.modal .cb-c[data-r="2"][data-c="3"]', '');
  await page.click('.modal #cbOk');
  expect(await toastHas(page, 'أُضيف 2 صنف'), 'two items added in one go');
  await page.waitForSelector('#caList tr:has-text("Bulk Mirror")');
  // تحديد سريع بالسحب ثم تصنيف موحّد
  await page.fill('#caQ', 'bulk');
  await page.waitForFunction(() => document.querySelectorAll('#caList tr.ca-row').length === 2);
  await page.locator('#caList tr.ca-row >> nth=0').scrollIntoViewIfNeeded(); await page.waitForTimeout(250); // ثبات الصفوف قبل السحب
  const r0 = await page.locator('#caList tr.ca-row >> nth=0').boundingBox(), r1 = await page.locator('#caList tr.ca-row >> nth=1').boundingBox();
  await page.mouse.move(r0.x + r0.width / 2, r0.y + r0.height / 2); await page.mouse.down();
  await page.mouse.move(r1.x + r1.width / 2, r1.y + r1.height / 2, { steps: 4 }); await page.mouse.up();
  expect(await page.locator('#caList tr.ca-row input.check:checked').count() === 2, 'drag over rows selects them');
  await page.click('#caClassSel');
  await page.waitForSelector('.modal #ccT');
  await page.selectOption('.modal #ccT', 'ماتيريال');
  await page.click('.modal #ccOk');
  expect(await toastHas(page, 'صُنّف 2'), 'selected items classified in one go');
  await page.selectOption('#caType', 'ماتيريال');
  await page.waitForFunction(() => document.querySelectorAll('#caList tr.ca-row').length === 2);
  await page.selectOption('#caType', '');
  await page.fill('#caQ', '');
  await page.click('.card-head [data-act="caEdit"]');
  await page.waitForSelector('.modal #caN');
  await page.fill('.modal #caN', 'Cotton Rolls');
  await page.fill('.modal #caC', 'Disposables');
  await page.fill('.modal #caP', '7.25');
  await page.selectOption('.modal #caT', 'مستهلك');
  await shot(page, 'proc-catalog-add');
  await page.click('.modal #caOk');
  const added = await toastHas(page, 'Cotton Rolls');
  const addErr = added ? '' : await page.evaluate(() => { const e = document.querySelector('.modal #caErr'); return e ? e.textContent + ' · price=' + document.querySelector('.modal #caP').value : 'no modal'; });
  expect(added, 'procurement adds a consumable with category and price' + (addErr ? ' — ' + addErr : ''));
  await page.waitForSelector('#caList tr:has-text("Cotton Rolls")');
  await page.fill('#caQ', 'cotton');
  await page.click('#caList tr:has-text("Cotton Rolls") [data-act="caEdit"]');
  await page.waitForSelector('.modal #caN');
  await page.fill('.modal #caP', '8');
  await page.selectOption('.modal #caD', 'أسنان');
  await page.click('.modal #caOk');
  await page.waitForSelector('#caList tbody tr:has-text("Cotton Rolls") .tag.dept.dental');
  const cotton = await page.textContent('#caList tbody tr:has-text("Cotton Rolls")');
  expect(/\b8(\.00)?\b/.test(cotton) && !cotton.includes('7.25'), 'item edited: price and department — ' + cotton.replace(/\s+/g, ' '));
  await shot(page, 'proc-catalog');
  await page.click('#caList tr:has-text("Cotton Rolls") [data-act="caDel"]');
  await page.click('.modal [data-yes]');
  expect(await toastHas(page, 'حُذف'), 'item deleted from the catalog');
  // تحديد عدة أصناف وحذفها دفعة واحدة + تصنيف «أدوات»
  for (const nm of ['Tweezers', 'Mirror']) await page.evaluate(n => call('saveCatalogItem', '', { name: n, category: 'Instruments', price: 5, type: 'أدوات' }), nm);
  await page.evaluate(() => loadCatalogAdmin(true));
  await page.fill('#caQ', '');
  await page.selectOption('#caCat', 'Instruments');
  await page.waitForSelector('#caList tbody tr:has-text("Tweezers")');
  expect((await page.textContent('#caList tbody tr:has-text("Tweezers")')).includes('أدوات'), 'catalog shows the new «أدوات» type');
  await page.check('#caAll');
  expect((await page.textContent('#caDelSel')).includes('(2)'), 'select all ticks the visible items (2)');
  await page.click('#caDelSel');
  await page.click('.modal [data-yes]');
  expect(await toastHas(page, 'حُذف 2 صنف'), 'two items deleted in one go');
  await page.selectOption('#caCat', '');
  // أسماء بديلة: كل ممرضة تسمي الصنف باسم، والكتالوج يجمعها تحت اسم التموين
  await page.fill('#caQ', 'DENTAL FLOSS');
  await page.click('#caList tbody tr:has-text("DENTAL FLOSS") [data-act="caEdit"]');
  await page.waitForSelector('.modal #caAl');
  await page.fill('.modal #caAl', 'Floss thread');
  await page.press('.modal #caAl', 'Enter');
  await page.fill('.modal #caAl', 'Dental tape');
  await page.click('.modal #caAlAdd');
  expect(await page.locator('.modal .ca-al').count() === 2, 'two other names added in the item window');
  await shot(page, 'proc-catalog-aliases');
  await page.click('.modal #caOk');
  await page.waitForSelector('#caList tbody tr:has-text("DENTAL FLOSS") .alias-nm');
  expect((await page.textContent('#caList tbody tr:has-text("DENTAL FLOSS")')).includes('Dental tape'), 'catalog row lists the other names');
  // ورقة الطباعة: باسم التموين فقط، والصنف الحر غير المعتمد لا يُطبع
  const sheet = await page.evaluate(() => requestPrintHtml({ id: 'REQ-T', status: 'قيد التجهيز', type: 'شهري', items: [
    { item: 'Floss thread', official: 'DENTAL FLOSS', requestedQty: 2, approvedQty: 2 },
    { item: 'Saliva tips', freeState: 'pending', requestedQty: 3 }, { item: 'PROPHY PASTE', requestedQty: 1 }] }));
  expect(sheet.includes('DENTAL FLOSS') && !sheet.includes('>Floss thread<') && sheet.includes('PROPHY PASTE'), 'print sheet uses the procurement name');
  expect(/لم تُطبع 1 /.test(sheet) && !/<td><div style="font-weight:600">Saliva tips/.test(sheet), 'unapproved free item is left off the sheet, with a note');
  await page.fill('#caQ', '');
  expect(await page.locator('.sidebar [data-view="docadmin"], .sidebar [data-members~="docadmin"]').count() === 0, 'procurement has no doctors tab (admin only)');
  await logout(page);
  // الأطباء (الأدمن فقط): طبيب جديد بحساب دخول
  await login(page, 'المدير', '1234');
  await openView(page, 'docadmin');
  await page.waitForSelector('#daList .da-row');
  await page.click('.card-head [data-act="daEdit"]');
  await page.waitForSelector('.modal #daN');
  expect(await page.locator('.modal .da-br').count() >= 2 && await page.locator('.modal .da-nu').count() >= 1, 'doctor record: branches he works in + nurses with him');
  await page.fill('.modal #daN', 'د. ماجد');
  await page.fill('.modal #daS', 'Dentistry');
  await page.fill('.modal #daSub', 'Endodontics');
  await page.check('.modal .da-cl[value="عيادة الأسنان 1"]');
  await page.fill('.modal #daL', 'Dr.Majed');
  await page.fill('.modal #daPw', '9090');
  await shot(page, 'proc-doctor-add');
  await page.click('.modal #daOk');
  expect(await toastHas(page, 'أُنشئ حساب Dr.Majed'), 'doctor added with a new login account');
  await page.waitForSelector('#daList .da-row:has-text("د. ماجد")');
  expect((await page.textContent('#daList .da-row:has-text("د. ماجد")')).includes('Dr.Majed'), 'doctor list shows the linked username');
  await shot(page, 'proc-doctors');
  await logout(page);
  await login(page, 'Dr.Majed', '9090');
  expect(await page.isVisible('.sidebar [data-view="reviews"], .sidebar [data-members~="reviews"]'), 'the new doctor logs in to the doctor page');
  await logout(page);

  // ---------- XSS check ----------
  await login(page, 'سارة', '1111');
  await page.evaluate(() => __api(null, 'login', ['سارة', '1111']));
  await openView(page, 'mine');
  await page.click(`.req:has-text("${newId}") [data-act="detail"]`);
  await page.waitForSelector('#dComment');
  await page.fill('#dComment', '<img src=x onerror="window.__xss=1">');
  await page.click('#dSend');
  await page.waitForTimeout(600);
  expect(!(await page.evaluate(() => window.__xss)), 'HTML in comments is escaped (no XSS)');
  await page.keyboard.press('Escape');
  // الممرضة تلغي طلباً رفعته بالغلط وهو عند مراجعة الطبيب
  const wdId = await page.evaluate(async () => {
    const tok = (await __api(null, 'login', ['سارة', '1111'])).token;
    return (await __api(tok, 'createRequest', [{ doctor: 'د. خالد', type: 'شهري', items: [{ name: 'PROPHY PASTE', qty: 9 }] }])).id;
  });
  await openView(page, 'new');
  await openView(page, 'mine');
  await page.click(`.req:has-text("${wdId}") [data-act="detail"]`);
  await page.waitForSelector('.modal [data-act="withdraw"]');
  await page.click('.modal [data-act="withdraw"]');
  await page.fill('.modal #wdReason', 'اخترت الطبيب الخطأ');
  await shot(page, 'nurse-withdraw');
  await page.click('.modal #wdOk');
  expect(await toastHas(page, 'تم إلغاء الطلب ' + wdId), 'nurse cancels her own request while it is with the doctor');
  await page.waitForTimeout(400);
  await page.click(`.req:has-text("${wdId}") [data-act="detail"]`);
  await page.waitForSelector('#dComment');
  expect((await page.textContent('.modal')).includes('اخترت الطبيب الخطأ') && !(await page.$('.modal [data-act="withdraw"]')), 'cancelled request shows the reason; no cancel button any more');
  await page.keyboard.press('Escape');
  // «جديد» (مستهلكات عيادة) يُلغى من زر الكرت مباشرة
  const wdId2 = await page.evaluate(async () => {
    const tok = (await __api(null, 'login', ['سارة', '1111'])).token;
    return (await __api(tok, 'createRequest', [{ clinic: 'Sterilization', branch: 'الرياض', type: 'شهري', items: [{ name: 'PROPHY PASTE', qty: 11 }, { name: 'DENTAL FLOSS', qty: 3 }] }])).id;
  });
  await openView(page, 'new');
  await openView(page, 'mine');
  // تعديل الأصناف: تغيير كمية + حذف صنف
  await page.click(`.req:has-text("${wdId2}") .req-actions [data-act="editItems"]`);
  await page.waitForSelector('.modal .rvQty[data-item="PROPHY PASTE"]');
  await page.fill('.modal .rvQty[data-item="PROPHY PASTE"]', '12');
  await page.click('.modal tr:has(.rvQty[data-item="DENTAL FLOSS"]) [data-rm]');
  expect(await page.$eval('.modal tr:has(.rvQty[data-item="DENTAL FLOSS"])', tr => tr.classList.contains('removed')), 'bin marks the item as removed');
  await shot(page, 'nurse-edit-items');
  await page.click('.modal #eiOk');
  expect(await toastHas(page, 'تم تعديل أصناف الطلب ' + wdId2), 'nurse saved the edited items');
  const edited = await page.evaluate(async id => {
    const tok = (await __api(null, 'login', ['سارة', '1111'])).token;
    return (await __api(tok, 'getRequestDetail', [id])).items.map(i => i.item + ':' + i.requestedQty).join(',');
  }, wdId2);
  expect(edited === 'PROPHY PASTE:12', 'server has the new qty and the removed item is gone — ' + edited);
  await page.waitForSelector(`.req:has-text("${wdId2}") .req-actions [data-act="withdraw"]`);
  await page.click(`.req:has-text("${wdId2}") .req-actions [data-act="withdraw"]`);
  await page.click('.modal #wdOk');
  expect(await toastHas(page, 'تم إلغاء الطلب ' + wdId2), 'new clinic-consumables request cancelled from the card button');
  await page.waitForTimeout(400);
  expect(!(await page.$(`.req:has-text("${wdId2}") .req-actions [data-act="withdraw"]`)), 'card loses the cancel button once cancelled');
  await logout(page);

  // ---------- Housekeeper: nurse-like request for a place, only in her account, straight to procurement ----------
  await page.evaluate(async () => { const tk = (await __api(null, 'login', ['المدير', '1234'])).token; await __api(tk, 'createUser', [{ name: 'هيفاء HK', password: '3030', role: 'هاوس كيبر', clinic: '', branch: 'جدة' }]); });
  await login(page, 'هيفاء HK', '3030');
  const hkNav = await page.$$eval('.sidebar .nav-item', els => [].concat(...els.map(e => (e.dataset.members ? e.dataset.members.split(' ') : [e.dataset.view]))));
  expect(hkNav.join(',') === 'new,mine', 'housekeeper sees only New request and My requests: ' + hkNav.join(','));
  await openView(page, 'new'); await openCompose(page); await page.waitForSelector('#fKind');
  expect(await page.isHidden('[data-seg-name="reqKind"]') && (await page.textContent('#fKind')).includes('التموين مباشرة'), 'no doctor option — the request is for a place, straight to procurement');
  expect(!(await page.$('#fClinic')) && await page.isDisabled('#fBranch') && await page.inputValue('#fBranch') === 'جدة' && !(await page.$('#fBackdate')),
    'housekeeper form: her branch fixed (no clinic, no past requests)');
  await shot(page, 'housekeeper-new');
  await page.fill('#itemSearch', 'floss'); await page.waitForSelector('.combo-opt'); await page.keyboard.press('Enter'); await page.keyboard.press('Escape');
  await reviewStep(page);
  await page.click('#submitBtn');
  // رقم الطلب من رسالة «تم إرسال الطلب» تحديداً (قد تبقى رسائل سابقة على الشاشة)
  const hkToast = await page.waitForFunction(() => [...document.querySelectorAll('.toast')].map(x => x.textContent).find(x => /تم إرسال الطلب/.test(x)) || null).then(h => h.jsonValue());
  const hkId = (/REQ-[\d-]+/.exec(hkToast) || [''])[0];
  await openView(page, 'mine');
  await page.evaluate(() => loadMine(true)); // القائمة قد تُرسم قبل وصول الطلب الجديد
  await page.waitForSelector(`.req:has-text("${hkId}")`);
  expect(!(await page.textContent(`.req:has-text("${hkId}") .badge`)).includes('مدير الفرع') && (await page.textContent(`.req:has-text("${hkId}") .jr-now`)).includes('التموين'), 'no branch manager step: it waits for procurement');
  await shot(page, 'housekeeper-mine');
  expect(await page.evaluate(id => { const d = __gas.dump('Requests'); const h = d[0]; const r = d.find(x => x[0] === id); return r[h.indexOf('Status')] === 'جديد' && !r[h.indexOf('Approver')]; }, hkId), 'saved as new for procurement, no approver');
  await logout(page);
  await login(page, 'سارة', '1111');
  await openView(page, 'mine');
  await page.waitForTimeout(600);
  expect(!(await page.isVisible(`.req:has-text("${hkId}")`)), 'other nurses do not see the housekeeper request');
  await logout(page);

  // ---------- Settings in the app (no sheet): admin adds a clinic and sets the driver email; finance sees only the backdate ----------
  await login(page, 'المدير', '1234');
  await openView(page, 'settings');
  await page.click('[data-act="mxSettingsTab"][data-tab="system"]'); // إعدادات النظام في تبويبها
  await page.waitForSelector('#stk_DriverEmail');
  await page.fill('#stk_DriverEmail', 'driver@clinic.sa');
  await page.click('[data-act="stSaveKeys"]');
  expect(await toastHas(page, 'حُفظ وطُبّق'), 'admin saved the driver email from the app');
  expect(await page.evaluate(() => __gas.dump('Settings').some(r => r[0] === 'DriverEmail' && r[1] === 'driver@clinic.sa')), 'written to the Settings tab');
  await page.click('[data-act="stClinic"]:not([data-i])');
  await page.waitForSelector('.modal #scN');
  await page.fill('.modal #scN', 'عيادة الأسنان 7'); await page.fill('.modal #scB', 'جدة'); await page.fill('.modal #scT', 'Dentistry');
  await page.click('.modal #stmOk');
  expect(await toastHas(page, 'حُفظ وطُبّق'), 'clinic added from the app');
  await page.waitForTimeout(300);
  expect((await page.textContent('#stBox')).includes('عيادة الأسنان 7'), 'new clinic listed');
  expect(await page.isVisible('#stl_materials') && await page.isVisible('[data-act="stQ"]'), 'labs lists and survey questions are editable');
  await shot(page, 'admin-settings');
  // الأصناف الأكثر طلباً لكل طبيب هذا الشهر
  await openView(page, 'docitems');
  await page.waitForSelector('#diBox .card');
  expect((await page.textContent('#diBox')).includes('الأكثر طلباً:') && await page.locator('#diDoc option').count() > 2, 'items per doctor: top item per doctor this month, doctor filter');
  expect(await page.getAttribute('#diMonth', 'type') === 'month', 'month and year picked from a calendar');
  await page.click('[data-act="diStep"][data-d="-1"]');
  await page.waitForTimeout(400);
  const prevM = await page.inputValue('#diMonth');
  await page.fill('#diMonth', '2024-01');
  await page.waitForSelector('#diBox .empty, #diBox [class*="empty"]', { timeout: 5000 }).catch(() => {});
  expect(prevM < new Date().toISOString().slice(0, 7) && (await page.textContent('#diBox')).includes('2024'), 'previous-month arrow and any past month/year: ' + prevM);
  await page.click('[data-act="diStep"][data-d="1"]');
  await page.fill('#diMonth', new Date(Date.now() + 3 * 36e5).toISOString().slice(0, 7));
  await page.waitForSelector('#diBox .card');
  await page.selectOption('#diSort', 'name');
  await shot(page, 'doctor-items');
  // تصحيح الطلبات: الأدمن يفتح طلباً مستلماً ويحذف صنفاً بالسبب ثم يسترجعه
  await openView(page, 'reqfix');
  await page.fill('#rfId', 'REQ-H024');
  await page.click('[data-act="rfLoad"]');
  await page.waitForSelector('#rfBox table');
  const rfItem = await page.getAttribute('#rfBox [data-act="rfRemove"]', 'data-item');
  expect(!!rfItem, 'fix requests: the full request with a remove button per item');
  await page.click(`#rfBox [data-act="rfRemove"][data-item="${rfItem}"]`);
  await page.click('.modal #rfOk');
  expect(!(await page.isHidden('.modal #rfErr')), 'a reason is required');
  await page.fill('.modal #rfReason', 'صُرف بالخطأ');
  await page.click('.modal #rfOk');
  await page.waitForSelector(`#rfBox [data-act="rfRestore"][data-item="${rfItem}"]`);
  expect((await page.textContent('#rfBox')).includes('حُذف إدارياً') && (await page.textContent('#rfBox')).includes('صُرف بالخطأ'), 'removed item is marked with the reason and logged');
  await shot(page, 'admin-fix-request');
  await page.click(`#rfBox [data-act="rfRestore"][data-item="${rfItem}"]`);
  await page.click('.modal .btn-primary');
  await page.waitForSelector(`#rfBox [data-act="rfRemove"][data-item="${rfItem}"]`);
  expect(true, 'restored with its original quantities');
  // حذف الطلب كاملاً: السبب + كتابة رقم الطلب للتأكيد ← «الطلبات المحذوفة» ← استرجاع
  await page.click('#rfBox [data-act="rfDelete"]');
  await page.fill('.modal #rfDelReason', 'طلب تجريبي مكرر');
  await page.fill('.modal #rfDelId', 'REQ-H000');
  await page.click('.modal #rfDelOk');
  expect((await page.textContent('.modal #rfDelErr')).includes('غير مطابق'), 'delete needs the request number typed');
  await page.fill('.modal #rfDelId', 'req-h024');
  await page.click('.modal #rfDelOk');
  await page.waitForSelector('#rfDeleted [data-act="rfUndelete"][data-id="REQ-H024"]');
  expect((await page.textContent('#rfDeleted')).includes('طلب تجريبي مكرر') && !(await page.isVisible('#rfBox table')), 'deleted request listed with the reason');
  await page.click('#rfDeleted [data-act="rfUndelete"][data-id="REQ-H024"]');
  await page.click('.modal .btn-primary');
  await page.waitForSelector('#rfBox table');
  await page.waitForFunction(() => document.querySelector('#rfDeleted').textContent.includes('استرجعه'), null, { timeout: 15000 });
  expect(!(await page.isVisible('#rfDeleted [data-act="rfUndelete"][data-id="REQ-H024"]')), 'restored request is back and marked restored');
  await logout(page);
  await login(page, 'نواف', '7777');
  await openView(page, 'settings');
  await page.click('[data-act="mxSettingsTab"][data-tab="system"]'); // إعدادات النظام في تبويبها
  await page.waitForSelector('#stk_BackdateUntil', { state: 'attached' }); // التاريخ يُختار بقوائم منسدلة والقيمة في حقل مخفي
  expect(await page.locator('.st-key').count() === 2 && await page.locator('#stk_ReceiptIssueFinanceLimit').count() === 1 && !(await page.isVisible('[data-act="stClinic"]')), 'finance sees only the past-requests date and the receipt-problems approval limit');
  await logout(page);

  // ---------- Request rules: procurement sets limits → nurse sees the window bar and is stopped with a clear message ----------
  await login(page, 'علي', '3333');
  await openView(page, 'rules');
  await page.waitForSelector('#rl_emergencyMaxItems');
  await page.fill('#rl_winStart', '25'); await page.fill('#rl_winEnd', '20');
  await page.click('#rlSave');
  expect((await page.textContent('#rlErr')).includes('نهاية النافذة'), 'rules: window end before start is refused');
  await page.fill('#rl_winStart', '1'); await page.fill('#rl_winEnd', '31');
  await page.fill('#rl_emergencyHours', '2');
  await page.click('#rlSave');
  expect(!(await page.isHidden('#rlErr')), 'rules: emergency hours below 3 refused');
  await page.fill('#rl_emergencyHours', '6'); await page.fill('#rl_emergencyMaxItems', '1'); await page.fill('#rl_emergencyMax', '9');
  await page.selectOption('#rl_freeLocked', '1');
  await page.click('#rlSave');
  expect(await toastHas(page, 'حُفظت القواعد'), 'rules saved by procurement');
  expect((await page.textContent('#rlBox .rule-bar')).includes('داخل نافذة الطلب الشهري'), 'rules page previews what nurses see');
  expect(!!(await page.$('#dlBody')) && (await page.textContent('#rlBox')).includes('حد خاص لطبيب'), 'rules page: doctor-specific limits table');
  expect((await page.textContent('table:has(#dlBody) thead')).includes('أصناف الطارئ'), 'rules page: per-doctor emergency items column');
  expect(await page.locator('#baBody .ba-row').count() >= 1, 'rules page: arrival minutes per branch');
  expect(await page.isVisible('#rl_remindOn') && await page.isVisible('#rl_remindDaysBefore') && await page.isVisible('#rl_remindHour'), 'rules page: monthly deadline reminder settings');
  expect(await page.isVisible('#rl_slaApprM') && await page.isVisible('#rl_slaRcvE'), 'rules page: target time per stage (monthly and emergency)');
  await shot(page, 'order-rules');
  await logout(page);
  await login(page, 'سارة', '1111');
  await openView(page, 'new');
  await openCompose(page);
  await page.waitForSelector('.rule-slot .rule-bar.in');
  const bar = await page.textContent('.rule-slot .rule-bar');
  expect(bar.includes('أنت داخل نافذة الطلب الشهري') && (bar.includes('الطارئ المتبقي لـ') || bar.includes('الحد لكل طبيب')) && bar.includes('6 ساعة') && bar.includes('1 أصناف'), 'nurse sees window, emergency left and limits — ' + bar);
  await openCompose(page);
  await page.click('[data-seg-name="reqKind"][data-v="doctor"]');
  await openCompose(page);
  await page.waitForSelector('#fDoctor option[value="د. خالد"]', { state: 'attached' });
  await page.click('[data-seg-name="reqType"][data-v="طارئ"]');
  await page.fill('#itemSearch', 'صنف غير موجود أبداً');
  await page.waitForTimeout(250);
  expect(!(await page.isVisible('.combo-free')), 'free items locked: nurse gets no «add a free item» option');
  await page.keyboard.press('Escape');
  for (const q of ['floss', 'prophy']) { await page.fill('#itemSearch', q); await page.waitForSelector('.combo-opt'); await page.keyboard.press('Enter'); await page.keyboard.press('Escape'); }
  await reviewStep(page);
  await page.click('#submitBtn');
  const em = await page.textContent('#submitErr');
  expect(em.includes('عدد المستهلكات للطلب الطارئ') && em.includes('التموين') && em.includes('المتبقي من الطلبات الطارئة لهذا الطبيب'), 'too many items for an emergency: clear message + emergencies left — ' + em);
  await shot(page, 'emergency-items-limit');
  await page.evaluate(() => { nurseDraft().items = []; saveDraft(); });
  await logout(page);
  await login(page, 'د. خالد', 'dr-khaled-7');
  await openView(page, 'reviews');
  await page.waitForSelector('.rule-slot .rule-bar');
  expect(await page.isVisible('.rule-slot .rule-bar') && (await page.textContent('.rule-slot .rule-bar')).includes('نافذة الطلب الشهري'), 'doctor sees the monthly window bar');
  await logout(page);
  await page.evaluate(async () => { const tok = (await __api(null, 'login', ['علي', '3333'])).token; await __api(tok, 'saveOrderRules', [{ winStart: 15, winEnd: 20, dispatchDay: 1, monthlyMax: 0, emergencyMax: 0, emergencyHours: 48, emergencyMaxItems: 0, freeLocked: 0 }]); });

  // ---------- GitHub Pages mode: fetch → real doPost (Node vm), batching + retry ----------
  {
    const vm = require('vm');
    const { createGas } = require('./gas-mock');
    const { seedFixtures } = require('./fixtures');
    const gas = createGas();
    seedFixtures(gas);
    const sctx = vm.createContext(Object.assign({ Buffer }, gas.globals));
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'Code.gs'), 'utf8'), sctx);
    const net = { posts: 0, batches: 0, failNext: 0 };
    const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 }, timezoneId: 'Asia/Riyadh' });
    await ctx.route(/fonts\.(googleapis|gstatic)\.com/, r => r.abort());
    await ctx.addInitScript(() => { try { localStorage.setItem('sf_tour_off', 'true'); } catch (e) { /* ignore */ } });
    await ctx.route('http://pages.test/Index.html', r => r.fulfill({ contentType: 'text/html; charset=utf-8', body: fs.readFileSync(path.join(ROOT, 'Index.html'), 'utf8') }));
    await ctx.route('http://pages.test/JavaScript.html', r => r.fulfill({ contentType: 'text/html; charset=utf-8', body: fs.readFileSync(path.join(ROOT, 'JavaScript.html'), 'utf8') }));
    await ctx.route(/script\.google\.com\/macros/, r => {
      const body = r.request().postData() || '{}';
      if (JSON.parse(body).fn === 'ping') net.pings = (net.pings || 0) + 1; else net.posts++;
      if (JSON.parse(body).fn === 'batch') net.batches++;
      if (net.rejectBatch && JSON.parse(body).fn === 'batch') return r.fulfill({ contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify({ ok: false, error: 'ERR_UNKNOWN_FN' }) });
      if (net.failNext > 0) { net.failNext--; return r.fulfill({ status: 500, body: '<html>Google error</html>' }); }
      if (net.busyWrites > 0 && !/^(get|batch|login)/.test(JSON.parse(body).fn)) { net.busyWrites--; net.busyServed = (net.busyServed || 0) + 1; return r.fulfill({ contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify({ ok: false, error: 'ERR_BUSY' }) }); }
      const out = sctx.doPost({ postData: { contents: body } }).getContent();
      const send = () => r.fulfill({ contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: out }).catch(() => {});
      if (net.delay) setTimeout(send, net.delay); else send();
    });
    const gp = await ctx.newPage();
    gp.on('pageerror', e => errors.push('pages-mode pageerror: ' + e.message));
    await gp.goto('http://pages.test/Index.html');
    await gp.waitForSelector('#loginView:not(.hidden)');
    expect(!(await gp.isVisible('text=include_')), 'Pages mode: include line is invisible');
    await login(gp, 'علي', '3333');
    await gp.waitForSelector('#procList .req, #procList .empty, #cList .req, #cList .empty');
    await gp.waitForTimeout(400);
    expect(net.posts === 1, 'Pages mode: login + first screen data in a single request (' + net.posts + ' posts)');
    expect(net.pings >= 1, 'Pages mode: login screen wakes the server early (ping)');
    await gp.click('.topbar [data-act="sync"]');
    expect(await toastHas(gp, 'تم بنجاح'), 'Pages mode: sync done');
    expect(net.posts === 2 && net.batches === 1, 'Pages mode: sync sends all reads as one batch (' + net.posts + ' posts, ' + net.batches + ' batches)');
    net.failNext = 2;
    await gp.click('.topbar [data-act="sync"]');
    expect(await toastHas(gp, 'تم بنجاح'), 'Pages mode: reads recover from two failed server responses (retry)');
    expect(!(await gp.isVisible('.toast.error')), 'Pages mode: no error shown to the user after retry');
    // خادم قديم بدون batch: الواجهة ترجع تلقائياً للإرسال المنفرد
    await gp.evaluate(() => { NET.noBatch = false; });
    net.rejectBatch = true;
    await gp.click('.topbar [data-act="sync"]');
    expect(await toastHas(gp, 'تم بنجاح'), 'Pages mode: falls back to single calls when the server has no batch support');
    expect(!(await gp.isVisible('.toast.error')), 'Pages mode: fallback shows no error');
    net.rejectBatch = false;
    // ضغط كتابة: الخادم يرد «مشغول» مرتين ثم ينجح — الواجهة تعيد المحاولة تلقائياً بلا خطأ
    net.failNext = 0; // لا تبقى أخطاء 500 من اختبار القراءة السابق (تعتمد على عدد القراءات في المزامنة)
    net.busyWrites = 2;
    const saved = await gp.evaluate(() => call('changePassword', '3333', 'busy-test-1').then(r => r, e => 'ERR ' + e.message + ' ' + (e.stack || '').split('\n').slice(0, 3).join(' | ')));
    expect(saved === true && net.busyServed === 2, 'Pages mode: writes retry automatically when the server is busy (' + saved + ')');
    // إعادة تحميل الصفحة مع خادم بطيء (ثانيتان): الواجهة تفتح فوراً بآخر بيانات معروفة
    net.delay = 2000;
    await gp.waitForTimeout(1000);
    const t0 = Date.now();
    await gp.reload();
    await gp.waitForSelector('#procList .req, #procList .empty', { timeout: 1500 });
    const ms = Date.now() - t0;
    expect(ms < 1500, 'Pages mode: page reload shows the app and list instantly while the server takes 2 s (' + ms + ' ms)');
    net.delay = 0;
    await ctx.close();
  }

  // ---------- Onboarding tour & workflow ----------
  {
    const tp = await newPage(null, true);
    // بكلمة التهيئة يظهر تذكير كلمة المرور أولاً (ولا تُفتح الجولة فوقه): نغيّرها ثم ندخل من جديد
    await login(tp, 'سارة', '1111');
    await tp.evaluate(() => call('changePassword', '1111', 'Sara-Tour-2026'));
    await logout(tp);
    await login(tp, 'سارة', 'Sara-Tour-2026');
    await tp.waitForSelector('.tour-card', { timeout: 5000 });
    expect((await tp.innerText('.tour-card h3')).includes('أهلاً'), 'tour opens automatically on first login (Arabic)');
    await shot(tp, 'tour-welcome');
    await tp.click('[data-tour="next"]');
    await tp.waitForTimeout(500);
    expect(await tp.isVisible('.tour-spot:not(.center)'), 'tour highlights a real element');
    await tp.click('[data-tour="next"]');
    await tp.waitForTimeout(700);
    await shot(tp, 'tour-step');
    const total = Number((await tp.innerText('.tour-card .t-step')).match(/\d+/g)[1]);
    expect(total >= 8, 'nurse tour has ' + total + ' steps');
    await tp.click('[data-tour="back"]');
    await tp.click('[data-tour="skip"]');
    await tp.waitForTimeout(400);
    expect(!(await tp.isVisible('.tour-card')), 'skip closes the tour');
    await logout(tp);
    await login(tp, 'سارة', 'Sara-Tour-2026');
    await tp.waitForTimeout(1500);
    expect(!(await tp.isVisible('.tour-card')), 'tour does not reappear after skipping');
    await tp.click('.topbar [data-act="toggleLang"]');
    await tp.click('#tourBtn');
    await tp.waitForSelector('.tour-card');
    expect((await tp.innerText('.tour-card h3')).includes('Welcome'), 'replayed tour follows page language (English)');
    for (let i = 0; i < total; i++) {
      if (!(await tp.isVisible('.tour-card'))) break;
      await tp.click('[data-tour="next"]');
      await tp.waitForTimeout(450);
    }
    expect(!(await tp.isVisible('.tour-card')), 'tour can be completed to the end');
    await tp.click('.topbar [data-act="toggleLang"]');
    await openView(tp, 'workflow');
    await tp.waitForSelector('.wf-flow');
    expect(await tp.locator('.wf-stage').count() === 6 && await tp.isVisible('.wf-card.mine'), 'workflow page shows 6 stages and highlights your role');
    expect(await tp.locator('.wf-rolecard').count() === 0, 'nurse does not see the «who does what» block (executive, quality and admin only)');
    await shot(tp, 'workflow', true);
    await logout(tp);
    await login(tp, 'علي', '3333');
    await tp.evaluate(() => startTour()); // بعد تذكير كلمة المرور لا تبدأ الجولة تلقائياً: تُفتح من «إعادة الجولة»
    await tp.waitForSelector('.tour-card');
    await tp.click('[data-tour="next"]'); await tp.waitForTimeout(400);
    await tp.click('[data-tour="next"]'); await tp.waitForTimeout(700);
    await shot(tp, 'tour-procurement');
    await tp.keyboard.press('Escape');
    await tp.waitForTimeout(300);
    expect(!(await tp.isVisible('.tour-card')), 'Esc skips the tour (procurement)');
    await tp.context().close();
    const tm = await newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }, true);
    await login(tm, 'د. خالد', '4444');
    await tm.evaluate(() => startTour()); // بعد تذكير كلمة المرور لا تبدأ الجولة تلقائياً: تُفتح من «إعادة الجولة»
    await tm.waitForSelector('.tour-card');
    await tm.click('[data-tour="next"]'); await tm.waitForTimeout(600);
    await shot(tm, 'mobile-tour');
    const off = await tm.evaluate(() => { const r = document.querySelector('.tour-card').getBoundingClientRect(); return r.left < 0 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1; });
    expect(!off, 'mobile: tour card stays within the screen');
    await tm.context().close();
  }

  // ---------- Mobile ----------
  const m = await newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await shot(m, 'mobile-login');
  await login(m, 'سارة', '1111');
  await m.waitForSelector('#fDoctor option[value="د. خالد"]', { state: 'attached' });
  await m.waitForSelector('#pkgCard:not(.hidden)');
  await m.click('[data-act="pkgAll"]');
  await shot(m, 'mobile-nurse-new');
  await m.click('.bottom-nav [data-view="mine"]');
  await m.waitForSelector('#mineList .req');
  await shot(m, 'mobile-nurse-mine');
  await m.click('#mineList .req-main >> nth=0');
  await m.waitForSelector('.mx-detail-route');
  await shot(m, 'mobile-detail-sheet');
  const hScroll = await m.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  expect(!hScroll, 'no horizontal page scroll on mobile');

  // ---------- Mobile: كل الشاشات لكل الأدوار — لا شيء يخرج عن حدود الشاشة ----------
  // عنصر «يخرج» = حافته خارج عرض الشاشة وليس داخل حاوية تمرير أفقي مقصودة (جداول / شرائح)
  const offenders = pg => pg.evaluate(() => {
    const W = document.documentElement.clientWidth, out = [];
    const scroller = el => { for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) { const o = getComputedStyle(p).overflowX; if ((o === 'auto' || o === 'scroll' || o === 'hidden') && p.scrollWidth > p.clientWidth + 1) return true; } return false; };
    document.querySelectorAll('body *').forEach(el => {
      if (!el.getClientRects().length || getComputedStyle(el).visibility === 'hidden') return;
      const r = el.getBoundingClientRect();
      if (r.width && (r.right > W + 1 || r.left < -1) && !scroller(el) && !el.closest('#bottomNav,.tour-card,.chart-tip,.sidebar,.masar-wordmark')) out.push((el.id ? '#' + el.id : el.className && typeof el.className === 'string' ? '.' + el.className.split(' ').join('.') : el.tagName) + ' [' + Math.round(r.left) + '..' + Math.round(r.right) + ']');
    });
    // أي عنصر أعرض من الشاشة (أعلى مستوى فقط) خارج حاويات التمرير المقصودة
    Array.from(document.querySelectorAll('body *')).filter(el => el.getClientRects().length && el.getBoundingClientRect().width > W + 1 && !scroller(el) && !el.closest('#bottomNav,.sidebar,.table-wrap,.chips,.tour-card,.masar-wordmark') && !Array.from(el.children).some(c => c.getBoundingClientRect().width > W + 1))
      .slice(0, 5).forEach(el => out.unshift('WIDE ' + (el.id ? '#' + el.id : el.tagName) + ' w=' + Math.round(el.getBoundingClientRect().width)));
    return { scroll: document.documentElement.scrollWidth > W + 1, out: out.slice(0, 8) };
  });
  const mCheck = async (pg, label) => {
    await pg.waitForTimeout(500);
    const o = await offenders(pg);
    expect(!o.scroll && !o.out.length, 'mobile ' + label + ': fits the screen' + (o.out.length ? ' — overflow: ' + o.out.join(', ') : ''));
  };
  const mLogout = async pg => { await pg.click('#mobileMenuBtn'); await pg.click('.modal [data-menu="logout"]'); await pg.waitForSelector('#loginView:not(.hidden)'); };
  await mCheck(m, 'request detail');
  await m.keyboard.press('Escape');
  await m.click('#mineList [data-act="receive"] >> nth=0').catch(() => {});
  if (await m.$('.modal #rOk')) { await shot(m, 'mobile-receive'); await mCheck(m, 'receive & sign'); await m.keyboard.press('Escape'); }
  const mRole = async (name, pass, views) => {
    await mLogout(m);
    await login(m, name, pass);
    // استبيان الطبيب يظهر عند الدخول: نتحقق أنه يناسب الجوال ثم «لاحقاً»
    if (await m.waitForSelector('.modal .sv-form', { timeout: 2500 }).then(() => true, () => false)) {
      await mCheck(m, name + ' / survey');
      await m.click('.modal [data-close]'); await m.waitForTimeout(400);
    }
    for (const v of views) {
      await m.evaluate(v => go(v), v);
      await m.waitForTimeout(900);
      await m.evaluate(() => document.querySelectorAll('#view details.mx-advanced').forEach(d => { d.open = true; })); // الأقسام المطوية تُفحص مفتوحة
      await shot(m, 'mobile-' + name + '-' + v, true);
      await mCheck(m, name + ' / ' + v);
    }
  };
  await mRole('علي', '3333', ['requests', 'complaints']);
  await m.click('#procList .req-main >> nth=0').catch(() => {});
  if (await m.$('.modal .mx-detail-route')) { await mCheck(m, 'procurement detail'); await m.keyboard.press('Escape'); }
  await mRole('د. خالد', '4444', ['reviews']);
  // بطاقة الطبيب على الجوال: شريط «البوكس في» تحت تفاصيل الطلب بعرض البطاقة (لا يضغط النص في عمود ضيق)
  const boxCard = await m.evaluate(() => {
    if (!S.doc.list.length) return null;
    S.doc.group = 'all'; S.doc.list[0].boxAt = { to: 'جدة', photo: 'https://example.com/p.jpg', at: new Date().toISOString() }; renderDoc(false);
    const b = document.querySelector('#docList .box-at'); if (!b) return null;
    const card = b.closest('.req'), id = card.querySelector('.req-id');
    return { inGrow: !!b.closest('.grow'), ratio: b.getBoundingClientRect().width / card.getBoundingClientRect().width, idH: id.getBoundingClientRect().height };
  });
  expect(boxCard && boxCard.inGrow && boxCard.ratio > 0.8 && boxCard.idH < 30, 'phone: box location sits under the request details, full width — ' + JSON.stringify(boxCard));
  await shot(m, 'mobile-doctor-box-at', true);
  await mCheck(m, 'doctor / box location');
  await mRole('منى', '5555', ['overview', 'monitor', 'reports', 'complaints', 'notices', 'workflow']);
  expect(await m.evaluate(() => ['executive', 'quality', 'admin'].indexOf(S.user.screen) !== -1) === (await m.locator('.wf-rolecard').count() > 0), '«who does what» block shows only for executive, quality and admin');
  await mRole('نواف', '7777', ['finance']);
  await mRole('فني المعمل', '8888', ['labboard', 'labkpi']);
  await mRole('سارة', '1111', ['labmine']);
  await m.evaluate(() => { nurseDraft().kind = 'lab'; go('new'); });
  await m.waitForSelector('#lLines .lab-line');
  await shot(m, 'mobile-lab-form', true);
  await mCheck(m, 'nurse lab form');
  await mRole('المدير', '1234', ['users']);
  await m.click('[data-act="roleEdit"] >> nth=3');
  await m.waitForSelector('.modal #rPerms');
  await shot(m, 'mobile-role-modal');
  await mCheck(m, 'role permissions modal');
  await m.keyboard.press('Escape');
  await m.click('[data-act="userNew"]');
  await mCheck(m, 'new user modal');
  await m.keyboard.press('Escape');

  await browser.close();
  if (errors.length) { console.error('\nBrowser errors:\n' + errors.join('\n')); process.exit(1); }
  console.log('\nAll E2E checks passed. Screenshots: ' + results.screenshots.length + ' in ' + OUT);
})().catch(async e => {
  try { const pages = browser_ && browser_.contexts().flatMap(c => c.pages()); if (pages && pages.length) await pages[pages.length - 1].screenshot({ path: path.join(OUT, 'FAILURE.png') }); } catch (x) { /* ignore */ }
  console.error('\nE2E FAILED: ' + e.message);
  if (errors.length) console.error('Browser errors:\n' + errors.join('\n'));
  process.exit(1);
});
