require('dotenv').config({ quiet: true });
const express     = require('express');
const multer      = require('multer');
const ExcelJS     = require('exceljs');
const PDFDocument = require('pdfkit');
const path        = require('path');
const fs          = require('fs');
const https       = require('https');
const crypto      = require('crypto');
const db          = require('./db');
const auth        = require('./auth');
const { normalizeExpense, ValidationError, splitCategory, round2, SOCIETE, parseBool, isDate, todayISO } = require('./lib/calc');

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL manquant (ex : postgres://ndf:motdepasse@localhost:5432/ndf). Voir .env.example');
  process.exit(1);
}

const app  = express();
const PORT = process.env.PORT || 3000;
const UPLOAD_DIR = path.resolve(process.env.UPLOAD_DIR || path.join(__dirname, 'uploads'));
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

app.set('trust proxy', 1); // derrière Nginx
app.use(express.json());

// ── Auth (protège tout sauf la page de login) ─────────────
auth.setup(app);

app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(UPLOAD_DIR));

// ── Multer ────────────────────────────────────────────────
const imgFilter  = (req, file, cb) =>
  file.mimetype.startsWith('image/') ? cb(null, true) : cb(new Error('Images uniquement'));
const xlsxFilter = (req, file, cb) =>
  file.mimetype.includes('spreadsheet') || file.originalname.endsWith('.xlsx') ? cb(null, true) : cb(new Error('Fichier Excel uniquement'));

const IMG_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.heic', '.heif']);
const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      cb(null, `${crypto.randomUUID()}${IMG_EXT.has(ext) ? ext : '.jpg'}`);
    },
  }),
  limits: { fileSize: 20*1024*1024 },
  fileFilter: imgFilter,
});

// ── Helpers communs ───────────────────────────────────────
function mapRow(row) {
  const n = v => parseFloat(v) || 0;
  return {
    id:          row.id,
    description: row.description || '',
    client:      row.client      || '',
    projet:      row.projet      || '',
    mois:        row.mois        || '',
    categorie:   row.categorie   || '',
    montant:     n(row.montant) || n(row.total_ttc),
    transport:   n(row.transport),
    repas:       n(row.repas),
    commentaire: row.commentaire || '',
    vatLines:    row.vat_lines   || [],
    totalTTC:    n(row.total_ttc),
    totalHT:     n(row.total_ht),
    tva_2_6:     n(row.tva_2_6),
    tva_5_5:     n(row.tva_5_5),
    tva_10:      n(row.tva_10),
    tva_20:      n(row.tva_20),
    tva_autre:   n(row.tva_autre),
    totalTVA:    n(row.tva_2_6) + n(row.tva_5_5) + n(row.tva_10) + n(row.tva_20) + n(row.tva_autre),
    images:      row.images      || [],
    imputation:  row.client || SOCIETE,
    avance:      !!row.avance,
    rembourse:   !!row.rembourse,
    rembourseLe: row.rembourse_le || null,
    createdAt:   row.created_at,
  };
}

function parseJsonArray(v) {
  try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a : []; } catch { return []; }
}

// Chemin disque d'une image /uploads/<fichier> (null si ce n'est pas un upload local)
function localImagePath(url) {
  if (typeof url !== 'string' || !url.startsWith('/uploads/')) return null;
  return path.join(UPLOAD_DIR, path.basename(url));
}

function deleteImages(urls) {
  for (const url of urls) {
    const p = localImagePath(url);
    if (p) fs.unlink(p, () => {});
  }
}

const uploadedPaths = files => (files||[]).map(f => `/uploads/${f.filename}`);

// Enveloppe async : les erreurs remontent au gestionnaire d'erreurs
const h = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ── API : liste ───────────────────────────────────────────
app.get('/api/expenses', h(async (req, res) => {
  res.json((await db.list()).map(mapRow));
}));

// ── API : ajout ───────────────────────────────────────────
app.post('/api/expenses', upload.array('images', 20), h(async (req, res) => {
  const images = uploadedPaths(req.files);
  try {
    const row = await db.insert({ ...normalizeExpense(req.body), images });
    res.json(mapRow(row));
  } catch (err) {
    deleteImages(images);
    throw err;
  }
}));

// ── API : modification ────────────────────────────────────
app.put('/api/expenses/:id', upload.array('images', 20), h(async (req, res) => {
  const id = parseInt(req.params.id);
  const added = uploadedPaths(req.files);
  const existing = await db.get(id);
  if (!existing) { deleteImages(added); return res.status(404).json({ error: 'Non trouvé' }); }

  // On ne supprime que des images appartenant réellement à cette dépense
  const requested = parseJsonArray(req.body.removeImages);
  const toRemove  = (existing.images||[]).filter(u => requested.includes(u));
  const images    = [...(existing.images||[]).filter(u => !toRemove.includes(u)), ...added];

  let row;
  try {
    row = await db.update(id, { ...normalizeExpense(req.body), images });
  } catch (err) {
    deleteImages(added);
    throw err;
  }
  deleteImages(toRemove);
  res.json(mapRow(row));
}));

// ── API : suppression ─────────────────────────────────────
app.delete('/api/expenses/:id', h(async (req, res) => {
  const id = parseInt(req.params.id);
  const existing = await db.get(id);
  if (existing) {
    await db.remove(id);
    deleteImages(existing.images||[]);
  }
  res.json({ ok: true });
}));

// ── Requête expenses filtrée ──────────────────────────────
// Filtres communs aux exports : mois[], client (nom, ou __societe__), statut, avance
function exportFilters(q) {
  const mois = [].concat(q['mois[]'] || q.mois || []).filter(m => /^\d{4}-\d{2}$/.test(m));
  const client = typeof q.client === 'string' && q.client ? q.client : null;
  const statut = ['a_rembourser', 'rembourse'].includes(q.statut) ? q.statut : null;
  // avance : 1 = avances de frais seulement, 0 = notes de frais seulement
  const avance = ['1', 'true'].includes(q.avance) ? true : ['0', 'false'].includes(q.avance) ? false : null;
  return { mois, client, statut, avance };
}

async function getExpenses(filters) {
  return (await db.listFiltered(filters)).map(mapRow);
}

function exportLabel(f) {
  const parts = [];
  if (f.client) parts.push(f.client === '__societe__' ? SOCIETE : f.client);
  if (f.statut === 'a_rembourser') parts.push('à rembourser');
  if (f.statut === 'rembourse') parts.push('remboursées');
  if (f.avance === true) parts.push('avances de frais');
  if (f.avance === false) parts.push('notes de frais');
  return parts.join(' · ');
}

function exportFileName(prefix, f, ext) {
  const who = f.client ? '_' + (f.client === '__societe__' ? SOCIETE : f.client).replace(/[^\p{L}\p{N}]+/gu, '-') : '';
  return `${prefix}${who}_${new Date().toISOString().slice(0, 10)}.${ext}`;
}

// ── API : configuration (nom de la société) ──────────────
app.get('/api/config', (req, res) => res.json({ societe: SOCIETE }));

// ── API : remboursement en lot ───────────────────────────
// { ids: [...] } ou { mois: '2026-11' } pour tout un mois
app.patch('/api/expenses/rembourse', h(async (req, res) => {
  const body = req.body || {};
  const rembourse = parseBool(body.rembourse);
  const date = body.date || todayISO();
  if (rembourse && !isDate(date)) throw new ValidationError('Date de remboursement invalide');
  if (body.mois !== undefined) {
    if (!/^\d{4}-\d{2}$/.test(String(body.mois))) throw new ValidationError('Mois invalide');
    return res.json({ updated: await db.setRembourseMois(body.mois, rembourse, date) });
  }
  const ids = [].concat(body.ids || []).map(Number).filter(n => Number.isInteger(n) && n > 0);
  if (!ids.length) throw new ValidationError('Aucune dépense sélectionnée');
  res.json({ updated: await db.setRembourse(ids, rembourse, date) });
}));

// ── Import Excel ──────────────────────────────────────────
const uploadXlsx = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20*1024*1024 }, fileFilter: xlsxFilter });

app.post('/api/import/excel', uploadXlsx.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Aucun fichier reçu.' });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(req.file.buffer);
    const ws = wb.worksheets[0];

    // 1. Détecter la ligne d'en-tête et mapper les colonnes par nom
    let headerRowNum = null;
    const colMap = {};

    function cellText(cell) {
      const v = cell.value;
      if (!v) return '';
      if (typeof v === 'string') return v;
      if (typeof v === 'number') return String(v);
      if (v && v.richText) return v.richText.map(r => r.text || '').join('');
      if (v && v.result !== undefined) return String(v.result);
      return String(v);
    }

    function cellNum(cell) {
      const v = cell.value;
      if (!v && v !== 0) return 0;
      if (typeof v === 'number') return v;
      // Cellule formule : {formula, result}
      if (typeof v === 'object' && v.result !== undefined) return parseFloat(v.result) || 0;
      return parseFloat(v) || 0;
    }

    ws.eachRow((row, rowNum) => {
      if (headerRowNum) return;
      let foundTotal = false;
      row.eachCell((cell, colNum) => {
        const v = cellText(cell).replace(/\s+/g,' ').trim().toLowerCase();
        if (v === '#')                                  colMap.num        = colNum;
        else if (v.includes('description') || v.includes('client')) colMap.desc = colNum;
        else if (v === 'transport')                     colMap.transport  = colNum;
        else if (v === 'repas')                         colMap.repas      = colNum;
        else if (v === 'commentaire')                   colMap.commentaire= colNum;
        else if (v === 'total ttc')                   { colMap.totalTTC   = colNum; foundTotal = true; }
        else if (v === 'total ht')                     colMap.totalHT    = colNum;
        else if (v.includes('10%'))                    colMap.tva10      = colNum;
        else if (v.includes('20%'))                    colMap.tva20      = colNum;
        else if (v.includes('2,6%') || v.includes('2.6%')) colMap.tva26 = colNum;
        else if (v.includes('5,5%') || v.includes('5.5%')) colMap.tva55 = colNum;
      });
      if (foundTotal) headerRowNum = rowNum;
    });

    if (!headerRowNum) return res.status(400).json({ error: 'En-tête non trouvée dans le fichier.' });

    // 2. Lire les lignes de données
    const toInsert = [];

    ws.eachRow((row, rowNum) => {
      if (rowNum <= headerRowNum) return;
      const numVal = cellNum(row.getCell(colMap.num || 2));
      if (!numVal || isNaN(numVal)) return;

      const ttc = cellNum(row.getCell(colMap.totalTTC));
      if (ttc === 0) return;

      // Date : colonne C (index 3) = Description/Client/Projet
      let mois = '';
      const dateCell = row.getCell(3); // toujours col C dans ce template
      const dateVal  = dateCell.value;
      if (dateVal instanceof Date) {
        const y=dateVal.getFullYear(), m=String(dateVal.getMonth()+1).padStart(2,'0'), d=String(dateVal.getDate()).padStart(2,'0');
        mois = `${y}-${m}-${d}`;
      } else if (typeof dateVal === 'string') {
        const parts = dateVal.trim().split('/');
        if (parts.length === 3) mois = `${parts[2]}-${parts[1].padStart(2,'0')}-${parts[0].padStart(2,'0')}`;
      }

      const transport   = colMap.transport   ? cellNum(row.getCell(colMap.transport))   : 0;
      const repas       = colMap.repas       ? cellNum(row.getCell(colMap.repas))       : 0;
      const commentaire = colMap.commentaire ? cellText(row.getCell(colMap.commentaire)).trim() : '';
      const totalHT     = colMap.totalHT     ? cellNum(row.getCell(colMap.totalHT))     : 0;
      const tva10       = colMap.tva10       ? cellNum(row.getCell(colMap.tva10))       : 0;
      const tva20       = colMap.tva20       ? cellNum(row.getCell(colMap.tva20))       : 0;
      const tva26       = colMap.tva26       ? cellNum(row.getCell(colMap.tva26))       : 0;
      const tva55       = colMap.tva55       ? cellNum(row.getCell(colMap.tva55))       : 0;

      // Reconstruire les lignes TVA depuis les montants de TVA : TTC de la ligne = TVA × (1 + t) / t
      const vatLines = [];
      for (const [rate, tva] of [[20, tva20], [10, tva10], [5.5, tva55], [2.6, tva26]]) {
        if (tva > 0) vatLines.push({ rate, ttc: round2(tva * (100 + rate) / rate) });
      }

      const cat = transport > 0 ? 'Transport' : repas > 0 ? 'Repas' : 'Autre';
      const montant = round2(ttc);

      toInsert.push({
        description: '', client: '', projet: '', commentaire,
        mois, categorie: cat, montant,
        ...splitCategory(cat, montant),
        vat_lines: vatLines,
        total_ttc: montant,
        total_ht:  round2(totalHT || ttc - tva10 - tva20 - tva26 - tva55),
        tva_10: round2(tva10), tva_20: round2(tva20), tva_2_6: round2(tva26), tva_5_5: round2(tva55), tva_autre: 0,
        images: [],
      });
    });

    if (!toInsert.length) return res.json({ imported: 0 });

    await db.insertMany(toInsert);

    res.json({ imported: toInsert.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Export Excel ──────────────────────────────────────────
function formatDateFR(d) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d || '');
  return m ? `${m[3]}/${m[2]}/${m[1]}` : (d || '');
}

app.get('/api/export/excel', h(async (req, res) => {
  const filters  = exportFilters(req.query);
  const expenses = await getExpenses(filters);

  const wb = new ExcelJS.Workbook();
  wb.creator = 'NDF App';
  const ws = wb.addWorksheet('Notes de Frais', { pageSetup: { orientation: 'landscape', fitToPage: true } });

  const BLUE = 'FF1a1a18', BL2 = 'FFf4f4f4', WHITE = 'FFffffff', DARK = 'FF0a0a0a';
  const border = { top:{style:'thin'}, left:{style:'thin'}, bottom:{style:'thin'}, right:{style:'thin'} };

  // Format de la comptabilité (identique à la v1) : ne pas modifier les colonnes
  ws.columns = [
    { header: 'ID',                 key: 'id',          width: 6  },
    { header: 'Description',        key: 'description', width: 22 },
    { header: 'Client',             key: 'client',      width: 18 },
    { header: 'Projet',             key: 'projet',      width: 18 },
    { header: 'Catégorie',          key: 'categorie',   width: 14 },
    { header: 'Date',               key: 'mois',        width: 12 },
    { header: 'Transport (TTC)',     key: 'transport',   width: 16 },
    { header: 'Repas (TTC)',         key: 'repas',       width: 14 },
    { header: 'Commentaire',        key: 'commentaire', width: 24 },
    { header: 'TOTAL TTC',          key: 'totalTTC',    width: 14 },
    { header: 'TOTAL HT',           key: 'totalHT',     width: 14 },
    { header: 'TVA 10% (Montant)',   key: 'tva_10',      width: 16 },
    { header: 'TVA 20% (Montant)',   key: 'tva_20',      width: 16 },
    { header: 'TVA 2,6% (Montant)',  key: 'tva_2_6',     width: 16 },
    { header: 'TVA 5,5% (Montant)',  key: 'tva_5_5',     width: 16 },
    { header: 'Justificatifs',      key: 'imageCount',  width: 14 },
  ];

  ws.getRow(1).eachCell(cell => {
    cell.fill = { type:'pattern', pattern:'solid', fgColor:{argb:BLUE} };
    cell.font = { bold:true, color:{argb:WHITE}, size:10 };
    cell.alignment = { horizontal:'center', vertical:'middle', wrapText:true };
    cell.border = border;
  });
  ws.getRow(1).height = 28;
  ws.views = [{ state:'frozen', ySplit:1 }];

  const money = '#,##0.00 €';
  const MONEY_KEYS = ['transport','repas','totalTTC','totalHT','tva_10','tva_20','tva_2_6','tva_5_5'];
  const sums = Object.fromEntries(MONEY_KEYS.map(k => [k, 0]));

  expenses.forEach((e,i) => {
    MONEY_KEYS.forEach(k => { sums[k] += e[k] || 0; });
    // Taux de TVA manuel : pas de colonne dans ce format, on le note dans le commentaire
    const autres = (e.vatLines || []).filter(l => ![20, 10, 5.5, 2.6].includes(Number(l.rate)));
    const commentaire = [e.commentaire, ...(e.tva_autre ? [`TVA ${autres.map(l => String(l.rate).replace('.', ',')).join(' / ')} % : ${e.tva_autre.toFixed(2).replace('.', ',')} €`] : [])]
      .filter(Boolean).join(' — ');
    const row = ws.addRow({ id:e.id, description:e.description, client:e.client, projet:e.projet, categorie:e.categorie, mois:e.mois,
      transport:round2(e.transport), repas:round2(e.repas), commentaire, totalTTC:round2(e.totalTTC), totalHT:round2(e.totalHT),
      tva_10:e.tva_10||'', tva_20:e.tva_20||'', tva_2_6:e.tva_2_6||'', tva_5_5:e.tva_5_5||'', imageCount:e.images.length });
    if (i%2===1) row.eachCell(cell => { cell.fill = {type:'pattern',pattern:'solid',fgColor:{argb:BL2}}; });
    MONEY_KEYS.forEach(k => { const c=row.getCell(k); if(typeof e[k]==='number'&&e[k]!==0) c.numFmt=money; });
    row.getCell('imageCount').alignment = { horizontal:'center' };
    row.eachCell(cell => { cell.border = border; });
  });

  const tr = ws.addRow({ id:'TOTAL', ...Object.fromEntries(MONEY_KEYS.map(k => [k, round2(sums[k])])) });
  tr.eachCell(cell => { cell.font={bold:true,color:{argb:DARK}}; cell.fill={type:'pattern',pattern:'solid',fgColor:{argb:'FFe8e8e4'}}; cell.border=border; });
  MONEY_KEYS.forEach(k => tr.getCell(k).numFmt=money);

  // Feuilles de synthèse : seulement sur demande (?syntheses=1), le fichier comptable reste à une feuille
  if (['1', 'true'].includes(req.query.syntheses)) {
    // Feuille de synthèse : une ligne par imputation (société ou client)
    const syn = wb.addWorksheet('Par client');
    syn.columns = [
      { header: 'Imputation',     key: 'imputation', width: 24 },
      { header: 'Dépenses',       key: 'count',      width: 10 },
      { header: 'TOTAL TTC',      key: 'ttc',        width: 14 },
      { header: 'TOTAL HT',       key: 'ht',         width: 14 },
      { header: 'TVA',            key: 'tva',        width: 12 },
      { header: 'Notes de frais',        key: 'ndf',     width: 15 },
      { header: 'Avances de frais',      key: 'avances', width: 16 },
      { header: 'NDF à rembourser',      key: 'duNdf',   width: 17 },
      { header: 'Avances à rembourser',  key: 'duAv',    width: 20 },
      { header: 'Total à rembourser',    key: 'du',      width: 18 },
    ];
    syn.getRow(1).eachCell(cell => {
      cell.fill = { type:'pattern', pattern:'solid', fgColor:{argb:BLUE} };
      cell.font = { bold:true, color:{argb:WHITE}, size:10 };
      cell.border = border;
    });
    const groups = new Map();
    for (const e of expenses) {
      const g = groups.get(e.imputation) || { imputation: e.imputation, count: 0, ttc: 0, ht: 0, tva: 0, ndf: 0, avances: 0, duNdf: 0, duAv: 0, du: 0 };
      g.count++; g.ttc += e.totalTTC; g.ht += e.totalHT; g.tva += e.totalTVA;
      g[e.avance ? 'avances' : 'ndf'] += e.totalTTC;
      if (!e.rembourse) { g.du += e.totalTTC; g[e.avance ? 'duAv' : 'duNdf'] += e.totalTTC; }
      groups.set(e.imputation, g);
    }
    // La société d'abord, puis les clients par ordre alphabétique
    const sorted = [...groups.values()].sort((a, b) =>
      (a.imputation === SOCIETE ? -1 : b.imputation === SOCIETE ? 1 : a.imputation.localeCompare(b.imputation)));
    for (const g of sorted) {
      const SUMS = ['ttc','ht','tva','ndf','avances','duNdf','duAv','du'];
      const r = syn.addRow({ ...g, ...Object.fromEntries(SUMS.map(k => [k, round2(g[k])])) });
      SUMS.forEach(k => { r.getCell(k).numFmt = money; });
      r.eachCell(cell => { cell.border = border; });
    }

    // Feuille de synthèse : remboursement mois par mois
    const pm = wb.addWorksheet('Par mois');
    pm.columns = [
      { header: 'Mois',               key: 'mois',    width: 16 },
      { header: 'Dépenses',           key: 'count',   width: 10 },
      { header: 'TOTAL TTC',          key: 'ttc',     width: 14 },
      { header: 'Notes de frais',     key: 'ndf',     width: 15 },
      { header: 'Avances de frais',   key: 'avances', width: 16 },
      { header: 'Statut',             key: 'statut',  width: 15 },
      { header: 'Remboursé le',       key: 'le',      width: 13 },
      { header: 'Reste à rembourser', key: 'du',      width: 18 },
    ];
    pm.getRow(1).eachCell(cell => {
      cell.fill = { type:'pattern', pattern:'solid', fgColor:{argb:BLUE} };
      cell.font = { bold:true, color:{argb:WHITE}, size:10 };
      cell.border = border;
    });
    const months = new Map();
    for (const e of expenses) {
      const m = String(e.mois || '').slice(0, 7);
      const g = months.get(m) || { m, count: 0, ttc: 0, ndf: 0, avances: 0, du: 0, nDu: 0, le: '' };
      g.count++; g.ttc += e.totalTTC; g[e.avance ? 'avances' : 'ndf'] += e.totalTTC;
      if (!e.rembourse) { g.du += e.totalTTC; g.nDu++; }
      else if (e.rembourseLe && e.rembourseLe > g.le) g.le = e.rembourseLe;
      months.set(m, g);
    }
    for (const g of [...months.values()].sort((a, b) => a.m.localeCompare(b.m))) {
      const [y, mo] = g.m.split('-');
      const r = pm.addRow({
        mois: new Date(Date.UTC(+y, +mo - 1, 1)).toLocaleDateString('fr-FR', { month: 'long', year: 'numeric', timeZone: 'UTC' }),
        count: g.count, ttc: round2(g.ttc), ndf: round2(g.ndf), avances: round2(g.avances),
        statut: !g.nDu ? 'Remboursé' : g.nDu === g.count ? 'À rembourser' : 'Partiel',
        le: g.nDu === g.count ? '' : formatDateFR(g.le), du: round2(g.du),
      });
      ['ttc','ndf','avances','du'].forEach(k => { r.getCell(k).numFmt = money; });
      r.eachCell(cell => { cell.border = border; });
    }

  }

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(exportFileName('NDF', filters, 'xlsx'))}`);
  await wb.xlsx.write(res);
  res.end();
}));

// ── Export PDF ────────────────────────────────────────────
function fetchImageBuffer(url, redirects=5) {
  return new Promise((resolve, reject) => {
    if (redirects===0) return reject(new Error('Too many redirects'));
    https.get(url, r => {
      if (r.statusCode>=300&&r.statusCode<400&&r.headers.location) return resolve(fetchImageBuffer(r.headers.location, redirects-1));
      const chunks=[];
      r.on('data',c=>chunks.push(c));
      r.on('end',()=>resolve(Buffer.concat(chunks)));
      r.on('error',reject);
    }).on('error',reject);
  });
}

async function readImageBuffer(url) {
  const local = localImagePath(url);
  if (local) return fs.promises.readFile(local);
  if (url.startsWith('https://')) return fetchImageBuffer(url); // anciennes URL éventuelles
  throw new Error('Image introuvable');
}

app.get('/api/export/pdf', h(async (req, res) => {
  const filters  = exportFilters(req.query);
  const expenses = await getExpenses(filters);
  const scope    = exportLabel(filters);

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(exportFileName('NDF_Justificatifs', filters, 'pdf'))}`);

  const doc = new PDFDocument({ size:'A4', margin:40, info:{ Title:'Notes de Frais — Justificatifs' } });
  doc.pipe(res);
  const W = doc.page.width;

  doc.rect(0,0,W,110).fill('#1a1a18');
  doc.fillColor('white').fontSize(24).font('Helvetica-Bold').text('Notes de Frais', 40, 30, {align:'center'});
  doc.fontSize(12).font('Helvetica').text(`Justificatifs${scope ? ' — ' + scope : ''} — ${new Date().toLocaleDateString('fr-FR')}`, 40, 62, {align:'center'});
  doc.fontSize(10).text(`${expenses.length} dépense(s)`, 40, 84, {align:'center'});

  let y = 140;
  doc.fillColor('#0a0a0a').fontSize(13).font('Helvetica-Bold').text('Récapitulatif', 40, y);
  y += 22;

  const C = { id:{x:35,w:25}, desc:{x:63,w:195}, cat:{x:261,w:70}, mois:{x:334,w:50}, ttc:{x:387,w:60}, ht:{x:450,w:55}, tva:{x:508,w:50} };
  const ROW_H = 16;
  doc.rect(35,y-2,W-70,ROW_H).fill('#1a1a18');
  doc.fillColor('white').fontSize(7.5).font('Helvetica-Bold');
  doc.text('ID',        C.id.x,      y, {width:C.id.w});
  doc.text('Description',C.desc.x,  y, {width:C.desc.w});
  doc.text('Catégorie', C.cat.x,    y, {width:C.cat.w});
  doc.text('Date',      C.mois.x,   y, {width:C.mois.w});
  doc.text('TTC',       C.ttc.x,    y, {width:C.ttc.w,     align:'right'});
  doc.text('HT',        C.ht.x,     y, {width:C.ht.w,      align:'right'});
  doc.text('TVA',       C.tva.x,    y, {width:C.tva.w,     align:'right'});

  let sumTTC=0, sumHT=0, sumTVA=0;
  expenses.forEach((e,i) => {
    y += ROW_H;
    if (y>doc.page.height-60) { doc.addPage(); y=40; }
    if (i%2===0) doc.rect(35,y-2,W-70,ROW_H).fill('#f4f4f4');
    doc.fillColor('#0a0a0a').fontSize(7).font('Helvetica');
    const label   = [e.description, e.imputation, e.avance ? 'avance de frais' : 'note de frais'].filter(Boolean).join(' / ');
    const tva     = (e.totalTVA||0).toFixed(2);
    doc.text(String(e.id),               C.id.x,      y, {width:C.id.w,      lineBreak:false});
    doc.text(label||'—',                 C.desc.x,    y, {width:C.desc.w,    lineBreak:false});
    doc.text(e.categorie||'—',           C.cat.x,     y, {width:C.cat.w,     lineBreak:false});
    doc.text(formatDateFR(e.mois)||'—',  C.mois.x,    y, {width:C.mois.w,    lineBreak:false});
    doc.text(e.totalTTC.toFixed(2)+' €', C.ttc.x,     y, {width:C.ttc.w,    align:'right', lineBreak:false});
    doc.text(e.totalHT.toFixed(2)+' €',  C.ht.x,      y, {width:C.ht.w,     align:'right', lineBreak:false});
    doc.text(tva+' €',                   C.tva.x,     y, {width:C.tva.w,     align:'right', lineBreak:false});
    sumTTC+=e.totalTTC; sumHT+=e.totalHT; sumTVA+=e.totalTVA||0;
  });

  y += ROW_H+4;
  doc.rect(35,y-2,W-70,ROW_H).fill('#e8e8e4');
  doc.fillColor('#0a0a0a').fontSize(8).font('Helvetica-Bold');
  doc.text('TOTAL',                  C.id.x,  y, {width:200,        lineBreak:false});
  doc.text(sumTTC.toFixed(2)+' €',   C.ttc.x, y, {width:C.ttc.w,   align:'right', lineBreak:false});
  doc.text(sumHT.toFixed(2)+' €',    C.ht.x,  y, {width:C.ht.w,    align:'right', lineBreak:false});
  doc.text(sumTVA.toFixed(2)+' €',   C.tva.x, y, {width:C.tva.w,   align:'right', lineBreak:false});

  for (const e of expenses) {
    if (!e.images.length) continue;
    doc.addPage();
    doc.rect(0,0,W,80).fill('#1a1a18');
    doc.fillColor('#aaa').fontSize(9).font('Helvetica').text(`NDF #${e.id}${e.avance ? ' · Avance de frais' : ' · Note de frais'} · ${e.rembourse ? 'Remboursée le ' + formatDateFR(e.rembourseLe) : 'Non remboursée'}`, 40, 12, {width:W-80});
    doc.fillColor('white').fontSize(13).font('Helvetica-Bold');
    const label = [e.description, e.imputation, e.projet].filter(Boolean).join(' — ')||`NDF #${e.id}`;
    doc.text(label, 40, 26, {width:W-80});
    doc.fontSize(9).font('Helvetica');
    const catLabel = `${e.categorie||'Dépense'} du ${formatDateFR(e.mois)} : ${(e.montant||0).toFixed(2)} €`;
    doc.text(`${catLabel}  |  TTC: ${e.totalTTC.toFixed(2)} €  |  HT: ${e.totalHT.toFixed(2)} €`, 40, 48, {width:W-80});
    const parts=[];
    if(e.tva_2_6) parts.push(`TVA 2,6%: ${e.tva_2_6.toFixed(2)} €`);
    if(e.tva_5_5) parts.push(`TVA 5,5%: ${e.tva_5_5.toFixed(2)} €`);
    if(e.tva_10)  parts.push(`TVA 10%: ${e.tva_10.toFixed(2)} €`);
    if(e.tva_20)  parts.push(`TVA 20%: ${e.tva_20.toFixed(2)} €`);
    if(e.tva_autre) {
      const rates = (e.vatLines||[]).map(l => Number(l.rate)).filter(r => ![20,10,5.5,2.6].includes(r));
      parts.push(`TVA ${rates.length ? rates.map(r => String(r).replace('.', ',')+'%').join('/') : 'autre'}: ${e.tva_autre.toFixed(2)} €`);
    }
    if(parts.length) doc.text(parts.join('  |  '), 40, 62, {width:W-80});

    let imgY=95;
    const maxH = (doc.page.height-imgY-40)/Math.min(e.images.length,2);
    for (let i=0; i<e.images.length; i++) {
      if (i>0&&i%2===0) { doc.addPage(); imgY=40; }
      try {
        const buf = await readImageBuffer(e.images[i]);
        doc.image(buf, 40, imgY, { fit:[W-80, maxH-10], align:'center' });
        imgY+=maxH;
      } catch(_) {
        doc.fillColor('#999').fontSize(9).text('[Image non disponible]', 40, imgY);
        imgY+=30;
      }
    }
  }
  doc.end();
}));

// ── Erreurs ───────────────────────────────────────────────
app.use((err, req, res, next) => {
  if (res.headersSent) return res.end();
  const client = err instanceof ValidationError || err instanceof multer.MulterError
    || err.message === 'Images uniquement' || err.message === 'Fichier Excel uniquement';
  if (!client) console.error(err);
  res.status(client ? 400 : 500).json({ error: client ? err.message : 'Erreur serveur' });
});

// ── Démarrage ─────────────────────────────────────────────
async function start(port = PORT) {
  await db.init();
  return new Promise(resolve => {
    const server = app.listen(port, () => resolve(server));
  });
}

if (require.main === module) {
  start()
    .then(server => console.log(`NDF App v2 : http://localhost:${server.address().port}`))
    .catch(err => { console.error('Connexion PostgreSQL impossible :', err.message); process.exit(1); });
}

module.exports = { app, start, UPLOAD_DIR };
