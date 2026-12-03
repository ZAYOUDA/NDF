// Test de bout en bout de l'interface (navigateur réel).
//   APP_URL=http://localhost:3000 APP_PASSWORD=... node test/e2e/ui.e2e.js [dossier-captures]
// Nécessite Playwright (npm i -D playwright && npx playwright install chromium) et une base vide.
const { chromium, devices } = require('playwright');
const assert = require('node:assert/strict');

const URL = process.env.APP_URL || 'http://localhost:3000';
const PASSWORD = process.env.APP_PASSWORD;
const SHOTS = process.argv[2];

async function login(page) {
  await page.goto(URL);
  await page.waitForURL(/login\.html/);
  await page.fill('#pw', PASSWORD);
  await page.click('#btn');
  await page.waitForURL(URL + '/');
}

async function newExpense(page, { date, montant, categorie, desc, lines = [] }) {
  await page.click('.fab:visible, .btn-primary:visible >> nth=0');
  await page.waitForSelector('#overlay.open');
  if (date) await page.fill('#fMois', date);
  await page.fill('#fMontant', montant);
  if (categorie) await page.click(`#catChips .chip:text-is("${categorie}")`);
  if (desc) await page.fill('#fDesc', desc);
  for (const l of lines) {
    if (l.custom) {
      await page.click('.vat-quick .chip:text("Autre")');
      await page.locator('.vat-line').last().locator('.vl-custom').fill(l.custom);
    } else {
      await page.click(`.vat-quick .chip:text-is("${l.rate}")`);
    }
    if (l.ttc) await page.locator('.vat-line').last().locator('.vl-ttc').fill(l.ttc);
  }
}

(async () => {
  const errors = [];
  const browser = await chromium.launch();
  const desktop = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  desktop.on('pageerror', e => errors.push(e.message));
  desktop.on('dialog', d => d.accept());
  await login(desktop);

  // 1. Hébergement avec un taux manuel de 8,5 %
  await newExpense(desktop, { date: '2026-11-20', montant: '108,50', categorie: 'Hébergement', desc: 'Hôtel Fort-de-France', lines: [{ custom: '8,5' }] });
  assert.equal(await desktop.textContent('#sumHT'), '100,00 €');
  assert.equal(await desktop.textContent('#sumTVA'), '8,50 €');
  if (SHOTS) await desktop.screenshot({ path: `${SHOTS}/form-taux-manuel.png` });
  await desktop.click('#btnSave');
  await desktop.waitForSelector('#overlay.open', { state: 'detached' });

  // 2. Repas avec TVA partielle et deux taux
  await newExpense(desktop, { date: '2026-11-21', montant: '50', categorie: 'Repas', desc: 'Déjeuner client', lines: [{ rate: '10 %', ttc: '30' }, { rate: '20 %', ttc: '12' }] });
  assert.equal(await desktop.textContent('#sumTVA'), '4,73 €');
  assert.match(await desktop.textContent('#vatNote'), /8,00 €\s+sans TVA/);
  await desktop.click('#btnSave');
  await desktop.waitForSelector('#overlay.open', { state: 'detached' });

  // 3. La ligne TVA ajoutée suit le montant tant qu'elle n'est pas modifiée à la main
  await newExpense(desktop, { montant: '10', categorie: 'Carburant', lines: [{ rate: '20 %' }] });
  await desktop.fill('#fMontant', '60');
  assert.equal(await desktop.inputValue('.vat-line .vl-ttc'), '60');
  assert.equal(await desktop.textContent('#sumTVA'), '10,00 €');

  // 4. Erreurs de saisie affichées, rien n'est enregistré
  await desktop.locator('.vat-line .vl-ttc').fill('99');
  await desktop.click('#btnSave');
  assert.match(await desktop.textContent('#formError'), /dépassent/);
  await desktop.fill('#fMontant', '');
  await desktop.click('#btnSave');
  assert.match(await desktop.textContent('#formError'), /montant TTC/);
  await desktop.keyboard.press('Escape'); // demande confirmation (acceptée)
  await desktop.waitForSelector('#overlay.open', { state: 'detached' });

  // 5. Liste, totaux, recherche, filtre mois
  assert.equal(await desktop.locator('#tbody tr').count(), 2);
  assert.equal(await desktop.textContent('#sTTC'), '158,50 €');
  assert.equal(await desktop.textContent('#sTVA'), '13,23 €');
  assert.match(await desktop.textContent('#tbody'), /8,5 %/);
  await desktop.fill('#search', 'hôtel');
  assert.equal(await desktop.locator('#tbody tr').count(), 1);
  await desktop.fill('#search', '');
  if (SHOTS) await desktop.screenshot({ path: `${SHOTS}/liste-desktop.png` });

  // 6. Modification : le taux manuel est bien rechargé
  await desktop.click('#tbody tr:has-text("Hôtel")');
  assert.equal(await desktop.inputValue('.vat-line .vl-rate'), 'autre');
  assert.equal(await desktop.inputValue('.vat-line .vl-custom'), '8,5');
  await desktop.fill('#fMontant', '217');
  await desktop.locator('.vat-line .vl-ttc').fill('217');
  await desktop.click('#btnSave');
  await desktop.waitForSelector('#overlay.open', { state: 'detached' });
  assert.match(await desktop.textContent('#tbody'), /217,00 €/);

  // 7. Enregistrer + nouvelle garde date / imputation client / catégorie
  await newExpense(desktop, { date: '2026-11-22', montant: '15', categorie: 'Transport', desc: 'Taxi' });
  assert.ok(await desktop.isHidden('#fClientWrap'), 'société par défaut : pas de champ client');
  await desktop.click('#impCli');
  await desktop.fill('#fClient', 'ACME');
  await desktop.click('#btnSaveNew');
  await desktop.waitForFunction(() => document.getElementById('fMontant').value === '');
  assert.equal(await desktop.inputValue('#fMois'), '2026-11-22');
  assert.equal(await desktop.inputValue('#fClient'), 'ACME');
  assert.ok(await desktop.isVisible('#fClientWrap'));
  assert.equal(await desktop.locator('#catChips .chip.active').textContent(), 'Transport');
  await desktop.click('.modal-foot .btn-cancel >> nth=0');

  // 8. Suppression depuis la ligne
  await desktop.click('#tbody tr:has-text("Taxi") .btn-icon.del');
  await desktop.waitForFunction(() => !document.getElementById('tbody').textContent.includes('Taxi'));

  // 9. Mission client avec avance : client obligatoire, badges, filtres
  await newExpense(desktop, { date: '2026-11-23', montant: '400', categorie: 'Transport', desc: 'Vol Paris' });
  await desktop.click('#impCli');
  await desktop.click('#btnSave');
  assert.match(await desktop.textContent('#formError'), /client de la mission/);
  await desktop.fill('#fClient', 'ACME');
  await desktop.click('#typAv');
  await desktop.click('#btnSave');
  await desktop.waitForSelector('#overlay.open', { state: 'detached' });
  const vol = desktop.locator('#tbody tr:has-text("Vol Paris")');
  assert.match(await vol.textContent(), /ACME/);
  assert.match(await vol.textContent(), /Avance/);
  assert.match(await desktop.textContent('#tbody tr:has-text("Hôtel")'), /Datatilt/);
  assert.equal(await desktop.textContent('#sDu'), '667,00 €');
  assert.match(await desktop.textContent('#sDuSub'), /Notes de frais 267,00 € · Avances 400,00 €/);
  await desktop.selectOption('#fltImput', 'ACME');
  assert.equal(await desktop.locator('#tbody tr').count(), 1);
  await desktop.selectOption('#fltImput', '__societe__');
  assert.equal(await desktop.locator('#tbody tr').count(), 2);
  await desktop.selectOption('#fltImput', '');
  await desktop.selectOption('#fltType', 'avance');
  assert.equal(await desktop.locator('#tbody tr').count(), 1);
  await desktop.selectOption('#fltType', 'ndf');
  assert.equal(await desktop.locator('#tbody tr').count(), 2);
  await desktop.selectOption('#fltType', '');

  // 10. Remboursement : bascule sur une ligne, puis en lot
  await desktop.click('#tbody tr:has-text("Hôtel") .remb');
  await desktop.waitForFunction(() => document.getElementById('sDu').textContent === '450,00 €');
  assert.match(await desktop.textContent('#tbody tr:has-text("Hôtel") .remb'), /Remboursée/);
  await desktop.selectOption('#fltStatut', 'a_rembourser');
  assert.equal(await desktop.locator('#tbody tr').count(), 2);
  if (SHOTS) await desktop.screenshot({ path: `${SHOTS}/liste-remboursement.png` });
  await desktop.click('#btnBulk');
  await desktop.waitForFunction(() => document.getElementById('sDu').textContent === '0,00 €');
  await desktop.selectOption('#fltStatut', '');
  assert.equal(await desktop.locator('#tbody .remb.oui').count(), 3);
  await desktop.click('#tbody tr:has-text("Vol Paris")');
  assert.ok(await desktop.isChecked('#fRembourse'));
  assert.match(await desktop.getAttribute('#typAv', 'class'), /active/);
  assert.equal(await desktop.inputValue('#fRembLe'), new Date().toISOString().slice(0, 10));
  if (SHOTS) await desktop.screenshot({ path: `${SHOTS}/form-imputation.png` });
  await desktop.click('.modal-foot .btn-cancel >> nth=0');

  // 11. Remboursement par mois : décocher puis recocher novembre
  const nov = desktop.locator('#moisList .mr[data-mois="2026-11"]');
  assert.match(await nov.getAttribute('class'), /\bok\b/);
  assert.match(await desktop.textContent('#monthBar'), /✓/);
  await nov.locator('input').click();
  await desktop.waitForFunction(() => document.getElementById('sDu').textContent === '667,00 €');
  assert.match(await nov.textContent(), /667,00 € à rembourser/);
  await desktop.click('#tbody tr:has-text("Hôtel") .remb');
  await desktop.waitForFunction(() => document.getElementById('sDu').textContent === '450,00 €');
  assert.equal(await nov.locator('input').evaluate(el => el.indeterminate), true, 'mois partiel');
  assert.match(await nov.textContent(), /Reste 450,00 € · 2\/3/);
  if (SHOTS) await desktop.screenshot({ path: `${SHOTS}/remboursement-mois.png` });
  await nov.locator('input').click();
  await desktop.waitForFunction(() => document.getElementById('sDu').textContent === '0,00 €');

  // 12. Tableau de bord : KPI, graphiques, filtres
  await desktop.click('#tabDash');
  assert.ok(await desktop.isHidden('#viewList'));
  await desktop.click('#dashPeriod [data-p="tout"]');
  const kpi = k => desktop.textContent(`[data-kpi="${k}"] .val`);
  assert.equal(await kpi('ttc'), '667,00 €');
  assert.equal(await kpi('tva'), '21,73 €');
  assert.equal(await kpi('av'), '400,00 €');
  assert.equal(await kpi('cli'), '400,00 €');
  assert.equal(await kpi('du'), '0,00 €');
  assert.match(await desktop.textContent('#chCats .hb-row >> nth=0'), /Transport\s+400,00 €/);
  assert.match(await desktop.textContent('#chImput .hb-row >> nth=0'), /ACME\s+400,00 €/);
  assert.match(await desktop.textContent('#dashTable tbody'), /Nov\. 2026[\s\S]*✓ Remboursé/);
  await desktop.click('#dashPeriod [data-p="mois"]');
  await desktop.selectOption('#dashMonth', '2026-11');
  assert.equal(await desktop.locator('#chMonths .cc-col').count(), 12, '12 mois de contexte');
  assert.match(await desktop.textContent('[data-kpi="ttc"]'), /nouveau vs Oct\. 2026/);
  await desktop.selectOption('#dashType', 'ndf');
  assert.equal(await kpi('ttc'), '267,00 €');
  await desktop.selectOption('#dashType', '');
  await desktop.hover('#chMonths .cc-col[data-mois="2026-11"]');
  assert.ok(await desktop.isVisible('#dtip'));
  assert.match(await desktop.textContent('#dtip'), /Nov\. 2026[\s\S]*Avances de frais 400,00 €/);
  if (SHOTS) await desktop.screenshot({ path: `${SHOTS}/dashboard.png`, fullPage: true });
  await desktop.reload();
  assert.ok(await desktop.isVisible('#viewDash'), 'onglet conservé au rechargement');
  await desktop.click('#tabList');
  assert.ok(await desktop.isVisible('#viewList'));

  // 13. Mobile : cartes + bouton flottant
  const mobileCtx = await browser.newContext({ ...devices['iPhone 13'] });
  const mobile = await mobileCtx.newPage();
  mobile.on('pageerror', e => errors.push(e.message));
  await login(mobile);
  assert.ok(await mobile.isVisible('#cards .card'));
  assert.ok(!(await mobile.isVisible('#tableWrap')));
  assert.ok(await mobile.isVisible('.fab'));
  const noOverflow = () => mobile.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
  assert.ok(await noOverflow(), 'pas de débordement horizontal (liste)');
  if (SHOTS) await mobile.screenshot({ path: `${SHOTS}/liste-mobile.png` });
  await mobile.click('#tabDash');
  await mobile.click('#dashPeriod [data-p="tout"]');
  assert.ok(await noOverflow(), 'pas de débordement horizontal (tableau de bord)');
  if (SHOTS) await mobile.screenshot({ path: `${SHOTS}/dashboard-mobile.png`, fullPage: true });
  await mobile.click('#tabList');
  await mobile.click('.fab');
  await mobile.waitForSelector('#overlay.open');
  await mobile.click('.vat-quick .chip:text("Autre")');
  if (SHOTS) await mobile.screenshot({ path: `${SHOTS}/form-mobile.png` });

  assert.deepEqual(errors, [], 'aucune erreur JavaScript');
  await browser.close();
  console.log('✅ Interface OK (13 scénarios)');
})().catch(err => { console.error('❌', err); process.exit(1); });
