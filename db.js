// ── Accès PostgreSQL ──────────────────────────────────────
const fs   = require('fs');
const path = require('path');
const { Pool } = require('pg');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const COLS = [
  'description', 'client', 'projet', 'mois', 'categorie', 'transport', 'repas',
  'commentaire', 'vat_lines', 'total_ttc', 'total_ht',
  'tva_2_6', 'tva_5_5', 'tva_10', 'tva_20', 'images',
];

function values(row) {
  return COLS.map(c => c === 'vat_lines' ? JSON.stringify(row[c] || []) : row[c]);
}

async function init() {
  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await pool.query(sql);
}

async function list() {
  const { rows } = await pool.query('SELECT * FROM expenses ORDER BY id');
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

module.exports = { pool, init, list, listByMonths, get, insert, insertMany, update, remove, COLS };
