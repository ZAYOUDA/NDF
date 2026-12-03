// Tests d'intégration de l'API contre une vraie base PostgreSQL.
// TEST_DATABASE_URL doit pointer vers une base DÉDIÉE aux tests : elle est vidée à chaque lancement.
const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');

const DB_URL = process.env.TEST_DATABASE_URL;
if (!DB_URL) {
  test('API (ignoré : TEST_DATABASE_URL non défini)', { skip: true }, () => {});
  return;
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ndf-test-'));
process.env.DATABASE_URL   = DB_URL;
process.env.UPLOAD_DIR     = path.join(TMP, 'uploads');
process.env.APP_PASSWORD   = 'mot-de-passe-test';
process.env.SESSION_SECRET = 'x'.repeat(64);

const ExcelJS = require('exceljs');
const db = require('../db');
const { start } = require('../server');

// PNG 1×1 valide
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8cfc0000003010100c9fe92ef0000000049454e44ae426082', 'hex');

let server, base, cookie = '';

async function req(method, url, { form, json, auth = true } = {}) {
  const headers = {};
  if (auth && cookie) headers.cookie = cookie;
  let body;
  if (json) { headers['content-type'] = 'application/json'; body = JSON.stringify(json); }
  if (form) {
    body = new FormData();
    for (const [k, v] of Object.entries(form)) {
      for (const item of [].concat(v)) body.append(k, item);
    }
  }
  return fetch(base + url, { method, headers, body, redirect: 'manual' });
}
const img = (name = 'ticket.png', type = 'image/png') => new File([PNG], name, { type });
const expense = (extra = {}) => ({ mois: '2026-11-05', categorie: 'Repas', montant: '30', vatLines: '[]', ...extra });

test.before(async () => {
  await db.pool.query('DROP TABLE IF EXISTS expenses');
  server = await start(0);
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  server?.close();
  await db.pool.end();
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('accès refusé sans connexion', async () => {
  assert.equal((await req('GET', '/api/expenses', { auth: false })).status, 401);
  const page = await req('GET', '/', { auth: false });
  assert.equal(page.status, 302);
  assert.equal(page.headers.get('location'), '/login.html');
  assert.equal((await req('GET', '/login.html', { auth: false })).status, 200);
  // Installation sur l'écran d'accueil (Android) : manifeste et icônes accessibles avant connexion
  const mf = await req('GET', '/manifest.webmanifest', { auth: false });
  assert.equal(mf.status, 200);
  assert.equal((await mf.json()).display, 'standalone');
  const icon = await req('GET', '/icons/icon-512.png', { auth: false });
  assert.equal(icon.status, 200);
  assert.equal(icon.headers.get('content-type'), 'image/png');
  assert.equal((await req('GET', '/icons/../index.html', { auth: false })).status, 302, 'pas de contournement');
});

test('connexion : mauvais puis bon mot de passe', async () => {
  assert.equal((await req('POST', '/api/login', { json: { password: 'faux' }, auth: false })).status, 401);
  const ok = await req('POST', '/api/login', { json: { password: 'mot-de-passe-test' }, auth: false });
  assert.equal(ok.status, 200);
  cookie = ok.headers.get('set-cookie').split(';')[0];
  assert.equal((await req('GET', '/api/expenses')).status, 200);
});

test('cookie falsifié refusé', async () => {
  const res = await fetch(base + '/api/expenses', { headers: { cookie: `ndf_session=${Date.now() + 1e9}.abcdef` } });
  assert.equal(res.status, 401);
});

test('toutes les catégories enregistrent leur montant (bug v1)', async () => {
  for (const categorie of ['Transport', 'Repas', 'Hébergement', 'Carburant', 'Fournitures', 'Formation', 'Communication', 'Autre']) {
    const res = await req('POST', '/api/expenses', { form: expense({ categorie, montant: '120', vatLines: '[{"rate":20,"ttc":120}]' }) });
    assert.equal(res.status, 200, categorie);
    const e = await res.json();
    assert.equal(e.montant, 120, categorie);
    assert.equal(e.totalTTC, 120, categorie);
    assert.equal(e.totalHT, 100, categorie);
    assert.equal(e.tva_20, 20, categorie);
  }
  const all = await (await req('GET', '/api/expenses')).json();
  assert.equal(all.length, 8);
  assert.equal(all.filter(e => e.categorie === 'Carburant')[0].transport, 120);
});

test('taux de TVA manuel', async () => {
  const res = await req('POST', '/api/expenses', { form: expense({ montant: '108,50', vatLines: '[{"rate":8.5,"ttc":108.5}]' }) });
  const e = await res.json();
  assert.equal(e.tva_autre, 8.5);
  assert.equal(e.totalTVA, 8.5);
  assert.equal(e.totalHT, 100);
  assert.deepEqual(e.vatLines, [{ rate: 8.5, ttc: 108.5 }]);
});

test('TVA partielle et multi-taux', async () => {
  const e = await (await req('POST', '/api/expenses', {
    form: expense({ montant: '80', vatLines: JSON.stringify([{ rate: 10, ttc: 33 }, { rate: 20, ttc: 24 }]) }),
  })).json();
  assert.equal(e.tva_10, 3);
  assert.equal(e.tva_20, 4);
  assert.equal(e.totalHT, 73);
});

test('validation : 400 avec un message clair, aucune image conservée', async () => {
  const before = fs.readdirSync(process.env.UPLOAD_DIR).length;
  const cases = [
    [expense({ mois: '' }), /Date/],
    [expense({ categorie: '' }), /Catégorie/],
    [expense({ montant: '' }), /Montant/],
    [expense({ vatLines: '[{"rate":-3,"ttc":10}]' }), /Taux/],
    [expense({ vatLines: '[{"rate":20,"ttc":99}]' }), /dépassent/],
  ];
  for (const [form, re] of cases) {
    const res = await req('POST', '/api/expenses', { form: { ...form, images: img() } });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, re);
  }
  assert.equal(fs.readdirSync(process.env.UPLOAD_DIR).length, before);
});

test('fichier non image refusé', async () => {
  const res = await req('POST', '/api/expenses', { form: { ...expense(), images: new File(['x'], 'a.txt', { type: 'text/plain' }) } });
  assert.equal(res.status, 400);
});

test('justificatifs : ajout, affichage, retrait, suppression', async () => {
  const e = await (await req('POST', '/api/expenses', { form: { ...expense(), images: [img('a.png'), img('a.png')] } })).json();
  assert.equal(e.images.length, 2, 'deux photos de même nom sont bien gardées');
  assert.equal((await req('GET', e.images[0])).status, 200);
  assert.equal((await req('GET', e.images[0], { auth: false })).status, 401, 'images protégées par le login');

  const upd = await (await req('PUT', `/api/expenses/${e.id}`, {
    form: { ...expense({ montant: '35' }), removeImages: JSON.stringify([e.images[0]]), images: img('b.jpg', 'image/jpeg') },
  })).json();
  assert.equal(upd.montant, 35);
  assert.equal(upd.images.length, 2);
  assert.ok(!upd.images.includes(e.images[0]));
  assert.ok(!fs.existsSync(path.join(process.env.UPLOAD_DIR, path.basename(e.images[0]))));

  await req('DELETE', `/api/expenses/${e.id}`);
  for (const u of upd.images) assert.ok(!fs.existsSync(path.join(process.env.UPLOAD_DIR, path.basename(u))));
});

test("impossible de supprimer un fichier hors de la dépense", async () => {
  const victim = path.join(TMP, 'victime.txt');
  fs.writeFileSync(victim, 'ne pas supprimer');
  const other = await (await req('POST', '/api/expenses', { form: { ...expense(), images: img() } })).json();
  const e = await (await req('POST', '/api/expenses', { form: expense() })).json();
  await req('PUT', `/api/expenses/${e.id}`, {
    form: { ...expense(), removeImages: JSON.stringify(['/uploads/../victime.txt', '../victime.txt', other.images[0]]) },
  });
  assert.ok(fs.existsSync(victim));
  assert.ok(fs.existsSync(path.join(process.env.UPLOAD_DIR, path.basename(other.images[0]))));
});

test('modification : 404 si la dépense n’existe pas', async () => {
  assert.equal((await req('PUT', '/api/expenses/999999', { form: expense() })).status, 404);
});

test('exports Excel et PDF filtrés par mois', async () => {
  await req('POST', '/api/expenses', { form: expense({ mois: '2026-10-15', description: 'Octobre', montant: '11', vatLines: '[{"rate":10,"ttc":11}]' }) });
  const xl = await req('GET', '/api/export/excel?mois[]=2026-10');
  assert.equal(xl.status, 200);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(await xl.arrayBuffer()));
  assert.equal(wb.worksheets.length, 1, 'une seule feuille par défaut');
  const ws = wb.worksheets[0];
  assert.equal(ws.name, 'Notes de Frais');
  // Format de la comptabilité : colonnes identiques à la v1
  assert.deepEqual(ws.getRow(1).values.slice(1), ['ID', 'Description', 'Client', 'Projet', 'Catégorie', 'Date',
    'Transport (TTC)', 'Repas (TTC)', 'Commentaire', 'TOTAL TTC', 'TOTAL HT',
    'TVA 10% (Montant)', 'TVA 20% (Montant)', 'TVA 2,6% (Montant)', 'TVA 5,5% (Montant)', 'Justificatifs']);
  assert.equal(ws.rowCount, 3, 'en-tête + 1 dépense + total');
  const col = name => ws.getRow(1).values.indexOf(name);
  assert.equal(ws.getRow(2).getCell(col('Description')).value, 'Octobre');
  assert.equal(ws.getRow(2).getCell(col('Date')).value, '2026-10-15');
  assert.equal(ws.getRow(2).getCell(col('TOTAL TTC')).value, 11);
  assert.equal(ws.getRow(2).getCell(col('TOTAL HT')).value, 10);
  assert.equal(ws.getRow(3).getCell(col('TVA 10% (Montant)')).value, 1);

  // Taux manuel : pas de colonne dans le format comptable, reporté dans le commentaire
  await req('POST', '/api/expenses', { form: expense({ mois: '2026-12-15', description: 'Martinique', categorie: 'Formation', montant: '108.5', commentaire: 'Séminaire', vatLines: '[{"rate":8.5,"ttc":108.5}]' }) });
  const wb2 = new ExcelJS.Workbook();
  await wb2.xlsx.load(Buffer.from(await (await req('GET', '/api/export/excel?mois[]=2026-12')).arrayBuffer()));
  const ws2 = wb2.worksheets[0];
  assert.equal(ws2.getRow(2).getCell(col('Commentaire')).value, 'Séminaire — TVA 8,5 % : 8,50 €');
  assert.equal(ws2.getRow(2).getCell(col('TOTAL HT')).value, 100);

  const pdf = await req('GET', '/api/export/pdf?mois[]=2026-11');
  assert.equal(pdf.status, 200);
  assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 4).toString(), '%PDF');
});

test('import Excel : montants et TVA reconstitués', async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('NDF');
  ws.addRow(['', '#', 'Description / Client / Projet', 'Transport', 'Repas', 'Commentaire', 'Total TTC', 'Total HT', 'TVA 10%', 'TVA 20%']);
  ws.addRow(['', 1, new Date('2026-09-03'), 0, 44, 'Déjeuner', 44, 40, 4, 0]);
  ws.addRow(['', 2, '04/09/2026', 0, 0, 'Hôtel', 120, 100, 0, 20]);
  const fd = { file: new File([await wb.xlsx.writeBuffer()], 'ndf.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }) };
  const res = await req('POST', '/api/import/excel', { form: fd });
  assert.deepEqual(await res.json(), { imported: 2 });

  const all = await (await req('GET', '/api/expenses')).json();
  const dej = all.find(e => e.commentaire === 'Déjeuner');
  assert.equal(dej.mois, '2026-09-03');
  assert.equal(dej.categorie, 'Repas');
  assert.deepEqual(dej.vatLines, [{ rate: 10, ttc: 44 }]);
  const hotel = all.find(e => e.commentaire === 'Hôtel');
  assert.equal(hotel.montant, 120);
  assert.equal(hotel.tva_20, 20);
  assert.equal(hotel.mois, '2026-09-04');
});

test('import Excel sans fichier : 400', async () => {
  assert.equal((await req('POST', '/api/import/excel', { form: {} })).status, 400);
});

test('réparation des dépenses v1 dont le montant était perdu', async () => {
  const { rows } = await db.pool.query(
    `INSERT INTO expenses (categorie, mois, vat_lines, total_ttc, montant) VALUES ('Hébergement', '2026-08-01', '[{"rate":10,"ttc":110}]', 0, 0) RETURNING id`);
  await db.repair();
  const e = await db.get(rows[0].id);
  assert.equal(Number(e.montant), 110);
  assert.equal(Number(e.total_ttc), 110);
  assert.equal(Number(e.total_ht), 100);
});

test('imputation, avance, remboursement : enregistrement et filtres d’export', async () => {
  await db.pool.query('TRUNCATE expenses RESTART IDENTITY');
  const mk = async extra => (await req('POST', '/api/expenses', { form: expense({ mois: '2026-07-10', montant: '100', ...extra }) })).json();
  const soc  = await mk({ description: 'Fournitures bureau' });
  const vol  = await mk({ description: 'Vol mission', imputation: 'client', client: 'ACME', avance: '1', montant: '450' });
  const hot  = await mk({ description: 'Hôtel mission', imputation: 'client', client: 'ACME', avance: '1', rembourse: '1', rembourseLe: '2026-07-20', montant: '220' });
  const beta = await mk({ description: 'Taxi', imputation: 'client', client: 'Beta Corp', montant: '30' });

  assert.equal(soc.imputation, 'Datatilt');
  assert.equal(soc.client, '');
  assert.equal(vol.imputation, 'ACME');
  assert.equal(vol.avance, true);
  assert.equal(vol.rembourse, false);
  assert.equal(hot.rembourse, true);
  assert.equal(hot.rembourseLe, '2026-07-20');

  const bad = await req('POST', '/api/expenses', { form: expense({ imputation: 'client', client: '' }) });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /Client obligatoire/);

  const cfg = await (await req('GET', '/api/config')).json();
  assert.equal(cfg.societe, 'Datatilt');

  // Export Excel filtré sur un client
  const load = async qs => {
    const res = await req('GET', '/api/export/excel?syntheses=1&' + qs);
    assert.equal(res.status, 200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.from(await res.arrayBuffer()));
    return { wb, cd: res.headers.get('content-disposition') };
  };
  const descs = ws => { const c = ws.getRow(1).values.indexOf('Description'); const out = []; ws.eachRow((r, i) => { if (i > 1 && r.getCell(1).value !== 'TOTAL') out.push(r.getCell(c).value); }); return out.sort(); };

  let { wb, cd } = await load('mois[]=2026-07&client=ACME');
  assert.deepEqual(descs(wb.worksheets[0]), ['Hôtel mission', 'Vol mission']);
  assert.match(decodeURIComponent(cd), /NDF_ACME_/);
  const syn = wb.getWorksheet('Par client');
  assert.equal(syn.getRow(2).getCell(1).value, 'ACME');
  assert.equal(syn.getRow(2).getCell(3).value, 670, 'TTC ACME');
  const synCol = h => syn.getRow(1).values.indexOf(h);
  assert.equal(syn.getRow(2).getCell(synCol('Notes de frais')).value, 0);
  assert.equal(syn.getRow(2).getCell(synCol('Avances de frais')).value, 670);
  assert.equal(syn.getRow(2).getCell(synCol('Avances à rembourser')).value, 450);
  assert.equal(syn.getRow(2).getCell(synCol('Total à rembourser')).value, 450);
  const ws = wb.worksheets[0];
  assert.equal(ws.getRow(2).getCell(ws.getRow(1).values.indexOf('Client')).value, 'ACME');

  ({ wb } = await load('mois[]=2026-07&client=__societe__'));
  assert.deepEqual(descs(wb.worksheets[0]), ['Fournitures bureau']);

  ({ wb } = await load('mois[]=2026-07&statut=a_rembourser'));
  assert.deepEqual(descs(wb.worksheets[0]), ['Fournitures bureau', 'Taxi', 'Vol mission']);
  const synAll = wb.getWorksheet('Par client');
  assert.deepEqual([2, 3, 4].map(i => synAll.getRow(i).getCell(1).value), ['Datatilt', 'ACME', 'Beta Corp'], 'société en premier');

  ({ wb } = await load('mois[]=2026-07&avance=1'));
  assert.deepEqual(descs(wb.worksheets[0]), ['Hôtel mission', 'Vol mission']);
  ({ wb } = await load('mois[]=2026-07&avance=0'));
  assert.deepEqual(descs(wb.worksheets[0]), ['Fournitures bureau', 'Taxi']);
  const synNdf = wb.getWorksheet('Par client');
  const col = h => synNdf.getRow(1).values.indexOf(h);
  assert.equal(synNdf.getRow(2).getCell(col('NDF à rembourser')).value, 100, 'Datatilt');

  const pdf = await req('GET', '/api/export/pdf?mois[]=2026-07&client=Beta%20Corp');
  assert.equal(pdf.status, 200);
  assert.match(decodeURIComponent(pdf.headers.get('content-disposition')), /NDF_Justificatifs_Beta-Corp_/);

  // Remboursement en lot
  const r1 = await req('PATCH', '/api/expenses/rembourse', { json: { ids: [soc.id, vol.id], rembourse: true, date: '2026-08-01' } });
  assert.deepEqual(await r1.json(), { updated: 2 });
  const all = await (await req('GET', '/api/expenses')).json();
  assert.equal(all.find(e => e.id === vol.id).rembourseLe, '2026-08-01');
  const r2 = await req('PATCH', '/api/expenses/rembourse', { json: { ids: [vol.id], rembourse: false } });
  assert.equal(r2.status, 200);
  assert.equal((await db.get(vol.id)).rembourse_le, null);
  assert.equal((await req('PATCH', '/api/expenses/rembourse', { json: { ids: [] } })).status, 400);
  assert.equal((await req('PATCH', '/api/expenses/rembourse', { json: { ids: [1], rembourse: true }, auth: false })).status, 401);

  // Modifier une mission client en dépense société
  const upd = await (await req('PUT', `/api/expenses/${beta.id}`, { form: expense({ mois: '2026-07-10', montant: '30', imputation: 'societe', client: 'Beta Corp' }) })).json();
  assert.equal(upd.imputation, 'Datatilt');
});

test('remboursement par mois', async () => {
  await db.pool.query('TRUNCATE expenses RESTART IDENTITY');
  const mk = async extra => (await req('POST', '/api/expenses', { form: expense(extra) })).json();
  await mk({ mois: '2026-09-03', montant: '40' });
  await mk({ mois: '2026-09-20', montant: '60', avance: '1', rembourse: '1', rembourseLe: '2026-09-25' });
  await mk({ mois: '2026-10-02', montant: '25' });

  const r = await req('PATCH', '/api/expenses/rembourse', { json: { mois: '2026-09', rembourse: true, date: '2026-10-05' } });
  assert.deepEqual(await r.json(), { updated: 1 }, 'seule la dépense non remboursée change');
  let all = await (await req('GET', '/api/expenses')).json();
  const by = d => all.find(e => e.mois === d);
  assert.equal(by('2026-09-03').rembourseLe, '2026-10-05');
  assert.equal(by('2026-09-20').rembourseLe, '2026-09-25', 'date existante conservée');
  assert.equal(by('2026-10-02').rembourse, false, 'les autres mois ne bougent pas');

  const res = await req('GET', '/api/export/excel?syntheses=1');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(await res.arrayBuffer()));
  const pm = wb.getWorksheet('Par mois');
  const col = h => pm.getRow(1).values.indexOf(h);
  assert.equal(pm.getRow(2).getCell(col('Mois')).value, 'septembre 2026');
  assert.equal(pm.getRow(2).getCell(col('Statut')).value, 'Remboursé');
  assert.equal(pm.getRow(2).getCell(col('Remboursé le')).value, '05/10/2026');
  assert.equal(pm.getRow(2).getCell(col('Avances de frais')).value, 60);
  assert.equal(pm.getRow(3).getCell(col('Statut')).value, 'À rembourser');
  assert.equal(pm.getRow(3).getCell(col('Reste à rembourser')).value, 25);

  await req('PATCH', '/api/expenses/rembourse', { json: { mois: '2026-09', rembourse: false } });
  all = await (await req('GET', '/api/expenses')).json();
  assert.ok(all.every(e => !e.rembourse && !e.rembourseLe));
  assert.equal((await req('PATCH', '/api/expenses/rembourse', { json: { mois: '2026-9', rembourse: true } })).status, 400);
});

test('déconnexion', async () => {
  await req('POST', '/api/logout');
  cookie = '';
  assert.equal((await req('GET', '/api/expenses')).status, 401);
});
