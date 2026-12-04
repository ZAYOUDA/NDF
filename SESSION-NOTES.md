# NDF v2 : notes de reprise de session

Ce fichier résume la session de travail sur Claude Code (cloud) pour pouvoir la reprendre dans VS Code.

## Où en est le code

- Dépôt : `ZAYOUDA/NDF`
- Branche de travail : `ccr-baf3400d-q0g0g9`
- Pull request : **#1**, https://github.com/ZAYOUDA/NDF/pull/1. Elle est ouverte, les tests sont au vert et elle est fusionnable sans conflit.
- Dernier commit : `8aad360`, « Retrait de l'installation comme application ».
- ⚠️ **Ne pas fusionner la PR #1 dans `master` tant que le serveur OVH n'est pas en ligne.** Vercel déploie `master`, et la v2 ne fonctionne plus sur Vercel (elle n'utilise plus Supabase).

### Récupérer le travail sur le PC (Windows)

```powershell
cd C:\00-Projects\Claude
git clone https://github.com/ZAYOUDA/NDF.git ndf-app   # si le dossier n'existe pas encore
cd ndf-app
git fetch origin
git checkout ccr-baf3400d-q0g0g9
git pull
npm install
```

## Ce qui a été fait (dans l'ordre)

| Commit | Contenu |
|---|---|
| `b8fd21d` | **v2 auto-hébergée**. Passage de Vercel + Supabase à Node/Express + PostgreSQL dans Docker sur un VPS OVH. Les justificatifs sont stockés sur disque, la connexion se fait par mot de passe (cookie signé HMAC) et un script de migration des données v1 est fourni. |
| `42b7eb4` | Ergonomie, **taux de TVA manuel** (en plus de 2,6 / 5,5 / 10 / 20 %), corrections de calcul, tests automatiques. |
| `802e463` | **Imputation** : les dépenses vont par défaut sur la société (Datatilt, réglable avec `SOCIETE`), sinon sur une mission client à refacturer. Ajout de l'export par client et de la case « remboursé » avec sa date. |
| `aa9a67b` | **Type de dépense** : « Note de frais » (payée par moi, à me rembourser) ou « Avance de frais ». Un filtre par type est ajouté. |
| `570787c` | **Remboursement par mois** : une case par mois marque d'un coup toutes les dépenses du mois comme remboursées, avec la date. Un mois peut être partiellement remboursé, et le reste dû s'affiche. |
| `4c31664` | **Tableau de bord** : indicateurs sur un mois, depuis le début de l'année, sur 12 mois glissants, sur une année ou sur tout l'historique, avec comparaison à la période précédente. Il contient un graphique mensuel notes de frais / avances, des répartitions par catégorie et par imputation, et un tableau mensuel. |
| `a22cf99` | **Export Excel au format de la comptabilité** : la feuille « Notes de Frais » est identique à la v1 (mêmes colonnes, mêmes styles). Les feuilles de synthèse « Par client » et « Par mois » sont optionnelles (case à cocher). |
| `62c999d` | Mobile : la barre des mois ne déborde plus et les libellés sont plus courts. |
| `2ea00c7` → `8aad360` | Une version installable sur Android a été ajoutée, puis **retirée à ta demande**. L'appli reste un simple site, utilisé dans le navigateur, qui s'adapte au PC et au mobile. |

## Décisions à respecter

- **Format Excel** : la feuille principale « Notes de Frais » ne doit pas changer, c'est le format demandé par le service comptabilité. Ses colonnes sont : ID, Description, Client, Projet, Catégorie, Date, Transport (TTC), Repas (TTC), Commentaire, TOTAL TTC, TOTAL HT, les montants de TVA 10 %, 20 %, 2,6 % et 5,5 %, puis Justificatifs. Une TVA à taux manuel est notée dans le commentaire, sous la forme `TVA 8,5 % : 17,00 €`.
- **Pas d'application mobile** : on garde un site responsive dans le navigateur, sans installation, sans manifest et sans service worker.
- **Remboursement** : il se fait par mois.

## Structure du projet

```
server.js          API Express (dépenses, import/export Excel, export PDF, remboursements)
db.js              Accès PostgreSQL (pg)
auth.js            Connexion par mot de passe, cookie signé
schema.sql         Schéma de la base (idempotent, appliqué au démarrage)
lib/calc.js        Calculs HT / TVA / TTC
public/index.html  Interface (liste, formulaire, export, tableau de bord)
public/login.html  Page de connexion
scripts/migrate.js Migration des données v1 (Supabase) vers PostgreSQL
deploy/            nginx + script de sauvegarde
Dockerfile, docker-compose.yml
DEPLOIEMENT-OVH.md Guide de déploiement complet
test/              Tests API + calculs (node:test) et test d'interface (Playwright)
```

API principale :
- `GET/POST /api/expenses`, puis `PUT/DELETE /api/expenses/:id`.
- `PATCH /api/expenses/rembourse`, qui prend `{ ids: [...] }` ou `{ mois: "2026-11" }`, ainsi que `rembourse` et `date`.
- `POST /api/import/excel`.
- `GET /api/export/excel` et `/api/export/pdf`, avec les filtres mois, imputation, statut, `avance=1/0` et `syntheses=1`.

## Lancer en local

Copier `.env.example` en `.env`, puis remplir `APP_PASSWORD`, `SESSION_SECRET` et `DATABASE_URL`.

```bash
npm install
npm start                # http://localhost:3000
```

Ou avec Docker : `docker compose up -d`. Voir `DEPLOIEMENT-OVH.md`.

## Tests

```bash
# Tests API + calculs : base dédiée, vidée à chaque lancement
TEST_DATABASE_URL=postgres://postgres@localhost:5432/ndf_test npm test        # 33 tests OK

# Test d'interface (application lancée sur une base vide, Playwright installé)
APP_URL=http://localhost:3000 APP_PASSWORD=... node test/e2e/ui.e2e.js        # 13 scénarios OK
```

Sous PowerShell, les variables se définissent ainsi : `$env:TEST_DATABASE_URL="postgres://..."; npm test`.

## Prochaines étapes

1. Déployer sur le VPS OVH en suivant `DEPLOIEMENT-OVH.md` : serveur, Docker, domaine + HTTPS, migration des données Supabase, sauvegardes.
2. Vérifier l'appli en production (connexion, ajout d'une dépense avec photo, export Excel envoyé à la compta).
3. **Ensuite seulement**, fusionner la PR #1 dans `master` et couper le projet Vercel / Supabase.
