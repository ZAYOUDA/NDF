// ── Calculs TVA et validation d'une note de frais ─────────
// Partagé par le serveur, le script de migration et les tests.

// Société par défaut : une dépense sans client est imputée à la société
const SOCIETE = process.env.SOCIETE || 'Datatilt';

const STANDARD_RATES = { 20: 'tva_20', 10: 'tva_10', 5.5: 'tva_5_5', 2.6: 'tva_2_6' };
const CATEGORIES = ['Transport', 'Repas', 'Hébergement', 'Carburant', 'Fournitures', 'Formation', 'Communication', 'Autre'];

const round2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

function bucketFor(rate) {
  for (const [r, key] of Object.entries(STANDARD_RATES)) {
    if (Math.abs(Number(r) - rate) < 1e-9) return key;
  }
  return 'tva_autre';
}

// montant : montant TTC total de la dépense
// vatLines : [{ rate, ttc }] — part du montant soumise à chaque taux (le reste est sans TVA)
// Le HT vaut toujours TTC − TVA, y compris quand la TVA ne couvre qu'une partie du montant.
function computeTotals(montant, vatLines) {
  const r = { total_ttc: round2(montant || 0), total_ht: 0, tva_20: 0, tva_10: 0, tva_5_5: 0, tva_2_6: 0, tva_autre: 0 };
  let totalTva = 0;
  for (const line of vatLines || []) {
    const rate = Number(line.rate) || 0;
    const ttc  = Number(line.ttc)  || 0;
    if (rate <= 0 || ttc <= 0) continue;
    const tva = round2(ttc - ttc / (1 + rate / 100));
    r[bucketFor(rate)] = round2(r[bucketFor(rate)] + tva);
    totalTva += tva;
  }
  r.total_ht = round2(r.total_ttc - totalTva);
  return r;
}

// Répartition du montant dans les anciennes colonnes transport / repas (statistiques, exports)
function splitCategory(categorie, montant) {
  return {
    transport: ['Transport', 'Carburant'].includes(categorie) ? round2(montant) : 0,
    repas:     categorie === 'Repas' ? round2(montant) : 0,
  };
}

class ValidationError extends Error {}

function parseBool(v) {
  if (typeof v === 'boolean') return v;
  return ['true', '1', 'on', 'oui', 'yes'].includes(String(v ?? '').trim().toLowerCase());
}

const isDate = d => /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(new Date(d).getTime());
const todayISO = () => new Date().toISOString().slice(0, 10);

function parseNumber(v) {
  if (v === undefined || v === null || v === '') return 0;
  const n = Number(String(v).replace(',', '.').replace(/\s/g, ''));
  return Number.isFinite(n) ? n : NaN;
}

// Valide et normalise les champs envoyés par le formulaire. Lève ValidationError.
function normalizeExpense(body) {
  const errors = [];

  const mois = String(body.mois || '').trim();
  if (!isDate(mois)) errors.push('Date invalide');

  // Imputation : la société (client vide) ou une mission client à refacturer
  let client = String(body.client || '').trim();
  if (body.imputation === 'societe' || client.toLowerCase() === SOCIETE.toLowerCase()) client = '';
  if (body.imputation === 'client' && !client) errors.push('Client obligatoire pour une mission client');

  const avance    = parseBool(body.avance);
  const rembourse = parseBool(body.rembourse);
  let rembourseLe = null;
  if (rembourse) {
    rembourseLe = String(body.rembourseLe || body.rembourse_le || '').trim() || todayISO();
    if (!isDate(rembourseLe)) errors.push('Date de remboursement invalide');
  }

  const categorie = String(body.categorie || '').trim();
  if (!categorie) errors.push('Catégorie obligatoire');

  // Compatibilité : anciens clients (transport/repas) sans champ montant
  let montant = body.montant !== undefined && body.montant !== ''
    ? parseNumber(body.montant)
    : parseNumber(body.transport) + parseNumber(body.repas);
  if (isNaN(montant) || montant < 0) errors.push('Montant invalide');
  else if (montant === 0) errors.push('Montant obligatoire');
  montant = round2(montant);

  let raw = body.vatLines ?? '[]';
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw || '[]'); } catch { raw = null; }
  }
  if (!Array.isArray(raw)) { errors.push('Lignes TVA invalides'); raw = []; }

  const vatLines = [];
  for (const line of raw) {
    const rate = parseNumber(line?.rate);
    const ttc  = parseNumber(line?.ttc);
    if (isNaN(rate) || rate <= 0 || rate > 100) { errors.push(`Taux de TVA invalide : ${line?.rate}`); continue; }
    if (isNaN(ttc)  || ttc < 0)                 { errors.push('Montant de ligne TVA invalide'); continue; }
    if (ttc > 0) vatLines.push({ rate: round2(rate * 100) / 100, ttc: round2(ttc) });
  }
  const covered = round2(vatLines.reduce((s, l) => s + l.ttc, 0));
  if (!isNaN(montant) && covered > montant + 0.005) {
    errors.push(`Les lignes TVA (${covered.toFixed(2)} €) dépassent le montant TTC (${montant.toFixed(2)} €)`);
  }

  if (errors.length) throw new ValidationError(errors.join(' · '));

  return {
    description: String(body.description || '').trim(),
    client,
    avance, rembourse, rembourse_le: rembourseLe,
    projet:      String(body.projet || '').trim(),
    commentaire: String(body.commentaire || '').trim(),
    mois, categorie, montant,
    vat_lines: vatLines,
    ...splitCategory(categorie, montant),
    ...computeTotals(montant, vatLines),
  };
}

module.exports = { SOCIETE, parseBool, isDate, todayISO, computeTotals, splitCategory, normalizeExpense, ValidationError, round2, CATEGORIES, STANDARD_RATES };
