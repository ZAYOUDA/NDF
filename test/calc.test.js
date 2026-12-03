const test = require('node:test');
const assert = require('node:assert/strict');
const { computeTotals, normalizeExpense, ValidationError, splitCategory, round2 } = require('../lib/calc');

test('sans TVA : HT = TTC', () => {
  const t = computeTotals(42.5, []);
  assert.equal(t.total_ttc, 42.5);
  assert.equal(t.total_ht, 42.5);
  assert.equal(t.tva_20 + t.tva_10 + t.tva_5_5 + t.tva_2_6 + t.tva_autre, 0);
});

test('TVA 20 % sur tout le montant', () => {
  const t = computeTotals(120, [{ rate: 20, ttc: 120 }]);
  assert.equal(t.tva_20, 20);
  assert.equal(t.total_ht, 100);
});

test('TVA partielle : le HT inclut la part sans TVA (bug v1)', () => {
  const t = computeTotals(50, [{ rate: 10, ttc: 30 }]);
  assert.equal(t.tva_10, 2.73);
  assert.equal(t.total_ht, 47.27);
});

test('plusieurs taux sur un même ticket', () => {
  const t = computeTotals(100, [{ rate: 20, ttc: 60 }, { rate: 5.5, ttc: 40 }]);
  assert.equal(t.tva_20, 10);
  assert.equal(t.tva_5_5, 2.09);
  assert.equal(t.total_ht, 87.91);
});

test('taux manuel → colonne tva_autre', () => {
  const t = computeTotals(108.5, [{ rate: 8.5, ttc: 108.5 }]);
  assert.equal(t.tva_autre, 8.5);
  assert.equal(t.total_ht, 100);
  assert.equal(t.tva_20, 0);
});

test('taux standard donné en texte reconnu', () => {
  assert.equal(computeTotals(11, [{ rate: '10', ttc: '11' }]).tva_10, 1);
});

test('arrondi au centime (demi-centime : HT 8,325 → 8,33 comme sur les tickets)', () => {
  const t = computeTotals(9.99, [{ rate: 20, ttc: 9.99 }]);
  assert.equal(t.tva_20, 1.66);
  assert.equal(t.total_ht, 8.33);
  assert.equal(round2(t.tva_20 + t.total_ht), 9.99);
});

test('répartition transport / repas selon la catégorie', () => {
  assert.deepEqual(splitCategory('Carburant', 60), { transport: 60, repas: 0 });
  assert.deepEqual(splitCategory('Repas', 25), { transport: 0, repas: 25 });
  assert.deepEqual(splitCategory('Hébergement', 90), { transport: 0, repas: 0 });
});

const base = { mois: '2026-11-05', categorie: 'Hébergement', montant: '120', vatLines: '[{"rate":10,"ttc":120}]' };

test('normalizeExpense : Hébergement garde son montant (bug v1)', () => {
  const e = normalizeExpense(base);
  assert.equal(e.montant, 120);
  assert.equal(e.total_ttc, 120);
  assert.equal(e.tva_10, 10.91);
});

test('normalizeExpense : montant avec virgule', () => {
  assert.equal(normalizeExpense({ ...base, montant: '12,50', vatLines: '[]' }).montant, 12.5);
});

test('normalizeExpense : compatibilité ancien format transport/repas', () => {
  const e = normalizeExpense({ mois: '2026-11-05', categorie: 'Repas', repas: '30' });
  assert.equal(e.montant, 30);
  assert.equal(e.repas, 30);
});

test('normalizeExpense : erreurs de saisie', () => {
  const bad = [
    [{ ...base, mois: '' }, /Date/],
    [{ ...base, mois: '2026-13-45' }, /Date/],
    [{ ...base, categorie: '' }, /Catégorie/],
    [{ ...base, montant: '0' }, /Montant obligatoire/],
    [{ ...base, montant: 'abc' }, /Montant invalide/],
    [{ ...base, montant: '-5' }, /Montant invalide/],
    [{ ...base, vatLines: '[{"rate":150,"ttc":10}]' }, /Taux/],
    [{ ...base, vatLines: '[{"rate":0,"ttc":10}]' }, /Taux/],
    [{ ...base, vatLines: '[{"rate":20,"ttc":200}]' }, /dépassent/],
    [{ ...base, vatLines: 'pas du json' }, /Lignes TVA/],
  ];
  for (const [body, re] of bad) {
    assert.throws(() => normalizeExpense(body), err => err instanceof ValidationError && re.test(err.message), JSON.stringify(body));
  }
});

test('normalizeExpense : lignes TVA à 0 € ignorées', () => {
  const e = normalizeExpense({ ...base, vatLines: '[{"rate":20,"ttc":0},{"rate":10,"ttc":120}]' });
  assert.equal(e.vat_lines.length, 1);
});

test('imputation : société par défaut, client si mission', () => {
  assert.equal(normalizeExpense(base).client, '');
  assert.equal(normalizeExpense({ ...base, imputation: 'client', client: ' ACME ' }).client, 'ACME');
  assert.equal(normalizeExpense({ ...base, imputation: 'societe', client: 'ACME' }).client, '', 'imputation société ignore le client');
  assert.equal(normalizeExpense({ ...base, client: 'datatilt' }).client, '', 'le nom de la société vaut imputation société');
  assert.throws(() => normalizeExpense({ ...base, imputation: 'client', client: '' }), /Client obligatoire/);
});

test('avance et remboursement', () => {
  const e = normalizeExpense({ ...base, avance: '1', rembourse: 'true', rembourseLe: '2026-12-01' });
  assert.equal(e.avance, true);
  assert.equal(e.rembourse, true);
  assert.equal(e.rembourse_le, '2026-12-01');
  const d = normalizeExpense({ ...base, rembourse: '1' });
  assert.match(d.rembourse_le, /^\d{4}-\d{2}-\d{2}$/, 'date du jour par défaut');
  const n = normalizeExpense({ ...base, avance: '0', rembourse: '0', rembourseLe: '2026-12-01' });
  assert.equal(n.avance, false);
  assert.equal(n.rembourse_le, null, 'pas de date si non remboursée');
  assert.throws(() => normalizeExpense({ ...base, rembourse: '1', rembourseLe: '2026-02-31x' }), /remboursement/);
});
