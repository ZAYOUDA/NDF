// ── Accès PostgreSQL ──────────────────────────────────────
const fs   = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { computeTotals, round2 } = require('./lib/calc');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const COLS = [
  'description', 'client', 'projet', 'mois', 'categorie', 'montant', 'transport', 'repas',
  'commentaire', 'vat_lines', 'total_ttc', 'total_ht',
  'tva_2_6', 'tva_5_5', 'tva_10', 'tva_20', 'tva_autre', 'images',
];

function values(row) {
  return COLS.map(c => c === 'vat_lines' ? JSON.stringify(row[c] || []) : row[c]);
}

async function init() {
  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await pool.query(sql);
  await repair();
}

// Récupère le montant des dépenses de la v1 où il n'était pas enregistré
// (catégories autres que Transport / Repas : total TTC resté à 0).
async function repair() {
  const { rows } = await pool.query(
    `SELECT id, transport, repas, total_ttc, vat_lines FROM expenses
      WHERE montant = 0 AND (total_ttc > 0 OR transport > 0 OR repas > 0 OR vat_lines <> '[]'::jsonb)`);
  for (const r of rows) {
    const lines   = r.vat_lines || [];
    const fromVat = lines.reduce((s, l) => s + (Number(l.ttc) || 0), 0);
    const montant = round2(Math.max(Number(r.total_ttc) || 0, (Number(r.transport) || 0) + (Number(r.repas) || 0), fromVat));
    if (!montant) continue;
    if (Number(r.total_ttc) > 0) {
      // Montant déjà connu : on ne touche pas aux totaux existants
      await pool.query('UPDATE expenses SET montant = $1 WHERE id = $2', [montant, r.id]);
    } else {
      const t = computeTotals(montant, lines);
      await pool.query(
        `UPDATE expenses SET montant = $1, total_ttc = $2, total_ht = $3, tva_20 = $4, tva_10 = $5,
                tva_5_5 = $6, tva_2_6 = $7, tva_autre = $8 WHERE id = $9`,
        [montant, t.total_ttc, t.total_ht, t.tva_20, t.tva_10, t.tva_5_5, t.tva_2_6, t.tva_autre, r.id]);
    }
  }
  if (rows.length) console.log(`Réparation : montant récupéré pour ${rows.length} dépense(s) de la v1.`);
}

async function list() {
  const { rows } = await pool.query('SELECT * FROM expenses ORDER BY mois DESC, id DESC');
  return rows;
}

async function listByMonths(moisFilter) {
  if (!moisFilter.length) {
    const { rows } = await pool.query('SELECT * FROM expenses ORDER BY mois, id');
    return rows;
  }
  const { rows } = await pool.query(
    `SELECT * FROM expenses
      WHERE mois LIKE ANY ($1::text[])
      ORDER BY mois, id`,
    [moisFilter.map(m => `${m}%`)],
  );
  return rows;
}

async function get(id) {
  const { rows } = await pool.query('SELECT * FROM expenses WHERE id = $1', [id]);
  return rows[0] || null;
}

async function insert(row, client = pool) {
  const ph = COLS.map((_, i) => `$${i + 1}`).join(', ');
  const { rows } = await client.query(
    `INSERT INTO expenses (${COLS.join(', ')}) VALUES (${ph}) RETURNING *`,
    values(row),
  );
  return rows[0];
}

async function insertMany(list) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const row of list) await insert(row, client);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function update(id, row) {
  const set = COLS.map((c, i) => `${c} = $${i + 1}`).join(', ');
  const { rows } = await pool.query(
    `UPDATE expenses SET ${set}, updated_at = now() WHERE id = $${COLS.length + 1} RETURNING *`,
    [...values(row), id],
  );
  return rows[0] || null;
}

async function remove(id) {
  await pool.query('DELETE FROM expenses WHERE id = $1', [id]);
}

module.exports = { pool, init, repair, list, listByMonths, get, insert, insertMany, update, remove, COLS };
