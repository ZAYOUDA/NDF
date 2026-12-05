#!/usr/bin/env node
// Migration des données de la v1 vers la v2 (PostgreSQL + justificatifs sur disque).
//
//   node scripts/migrate.js --from-supabase      (lit SUPABASE_URL / SUPABASE_SERVICE_KEY)
//   node scripts/migrate.js --from-json data.json [--uploads ./ancien/uploads]
//
// Les identifiants (id) sont conservés. Le script peut être relancé sans risque :
// une dépense déjà présente (même id) est ignorée, une image déjà téléchargée n'est pas re-téléchargée.
require('dotenv').config({ quiet: true });
const fs   = require('fs');
const path = require('path');
const db   = require('../db');

const UPLOAD_DIR = path.resolve(process.env.UPLOAD_DIR || path.join(__dirname, '..', 'uploads'));
const args = process.argv.slice(2);
const opt  = name => { const i = args.indexOf(name); return i === -1 ? null : (args[i + 1] || ''); };

// ── Sources ───────────────────────────────────────────────
async function readSupabase() {
  const url = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = process.env.SUPABASE_SERVICE_KEY;
  if (!url || !key) throw new Error('SUPABASE_URL et SUPABASE_SERVICE_KEY sont requis dans .env');
  const rows = [];
  const PAGE = 1000;
  for (let offset = 0; ; offset += PAGE) {
    const res = await fetch(`${url}/rest/v1/expenses?select=*&order=id.asc&limit=${PAGE}&offset=${offset}`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` },
    });
    if (!res.ok) throw new Error(`Supabase ${res.status} : ${await res.text()}`);
    const page = await res.json();
    rows.push(...page);
    if (page.length < PAGE) break;
  }
  return rows;
}

function readJson(file) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  return data.expenses || [];
}

// ── Images ────────────────────────────────────────────────
async function migrateImage(url, oldUploadsDir) {
  const name = path.basename(decodeURIComponent(String(url).split('?')[0]));
  const dest = path.join(UPLOAD_DIR, name);
  const newPath = `/uploads/${name}`;
  if (fs.existsSync(dest)) return newPath;

  if (/^https?:\/\//.test(url)) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`téléchargement ${res.status}`);
    fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
  } else {
    const src = path.join(oldUploadsDir, name);
    if (!fs.existsSync(src)) throw new Error(`fichier absent : ${src}`);
    fs.copyFileSync(src, dest);
  }
  return newPath;
}

// ── Main ──────────────────────────────────────────────────
async function main() {
  let rows, oldUploads = null;
  if (args.includes('--from-supabase')) {
    console.log('Lecture des dépenses depuis Supabase…');
    rows = await readSupabase();
  } else if (opt('--from-json')) {
    const file = path.resolve(opt('--from-json'));
    oldUploads = path.resolve(opt('--uploads') || path.join(path.dirname(file), 'uploads'));
    console.log(`Lecture de ${file}…`);
    rows = readJson(file);
  } else {
    console.log('Usage : node scripts/migrate.js --from-supabase | --from-json <data.json> [--uploads <dossier>]');
    process.exit(1);
  }
  console.log(`${rows.length} dépense(s) trouvée(s).`);

  await db.init();
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });

  let inserted = 0, skipped = 0, imgOk = 0;
  const imgErrors = [];

  for (const r of rows) {
    const images = [];
    for (const url of r.images || []) {
      try { images.push(await migrateImage(url, oldUploads)); imgOk++; }
      catch (err) { imgErrors.push(`#${r.id} ${url} → ${err.message}`); }
    }
    const row = {
      description: r.description || '', client: r.client || '', projet: r.projet || '',
      mois: r.mois || '', categorie: r.categorie || '', montant: r.montant || 0,
      transport: r.transport || 0, repas: r.repas || 0, commentaire: r.commentaire || '',
      vat_lines: r.vat_lines || r.vatLines || [],
      total_ttc: r.total_ttc ?? r.totalTTC ?? 0, total_ht: r.total_ht ?? r.totalHT ?? 0,
      tva_2_6: r.tva_2_6 || 0, tva_5_5: r.tva_5_5 || 0, tva_10: r.tva_10 || 0, tva_20: r.tva_20 || 0, tva_autre: r.tva_autre || 0,
      avance: !!r.avance, rembourse: !!r.rembourse, rembourse_le: r.rembourse_le || null,
      images,
    };
    const cols = ['id', ...db.COLS, 'created_at'];
    const vals = [r.id, ...db.COLS.map(c => c === 'vat_lines' ? JSON.stringify(row[c]) : row[c]),
                  r.created_at || r.createdAt || new Date().toISOString()];
    const ph = cols.map((_, i) => `$${i + 1}`).join(', ');
    const res = await db.pool.query(
      `INSERT INTO expenses (${cols.join(', ')}) VALUES (${ph}) ON CONFLICT (id) DO NOTHING`, vals);
    res.rowCount ? inserted++ : skipped++;
  }

  // Montants non enregistrés par la v1 (catégories autres que Transport / Repas)
  await db.repair();

  // Les prochains ajouts reprennent après le plus grand id importé
  await db.pool.query(`SELECT setval(pg_get_serial_sequence('expenses', 'id'), GREATEST((SELECT MAX(id) FROM expenses), 1))`);

  console.log(`✅ ${inserted} dépense(s) importée(s), ${skipped} déjà présente(s).`);
  console.log(`🖼  ${imgOk} justificatif(s) copié(s) dans ${UPLOAD_DIR}.`);
  if (imgErrors.length) {
    console.log(`⚠️  ${imgErrors.length} justificatif(s) en échec :`);
    imgErrors.forEach(e => console.log('   ' + e));
  }
  await db.pool.end();
}

main().catch(err => { console.error('❌', err.message); process.exit(1); });
