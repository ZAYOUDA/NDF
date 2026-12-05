# NDF v2 — Déploiement sur le VPS OVH

**En production : https://vps-17c8cdb6.vps.ovh.net** (mise en ligne le 5 décembre 2026).

Architecture : **Caddy (HTTPS)** → **app Node** (Docker, `127.0.0.1:3000`) → **PostgreSQL 16** (Docker, même serveur).
Les justificatifs sont stockés dans le dossier `uploads/` du serveur.

> ⚠️ Le VPS héberge aussi **ProjMaster** (Supabase auto-hébergé, CRM, sites `*.misterproj.com`).
> **On ne touche à rien qui lui appartient.** NDF vit uniquement dans `~/ndf`, avec ses propres conteneurs
> (`ndf-app-1`, `ndf-db-1`), son réseau Docker et sa base. Le seul point commun est Caddy (voir § 3).

## Le serveur

| | |
|---|---|
| Adresse | `vps-17c8cdb6.vps.ovh.net` (152.228.236.255), Ubuntu 26.04 |
| Connexion | `ssh ubuntu@vps-17c8cdb6.vps.ovh.net` |
| Dossier NDF | `/home/ubuntu/ndf` (branche `master`) |
| Configuration | `~/ndf/.env` : `APP_PASSWORD`, `SESSION_SECRET`, `POSTGRES_PASSWORD` (droits 600, jamais dans Git) |
| Sauvegardes | `~/ndf/backups/`, chaque nuit à 3h15, conservées 30 jours |

## 1. Prérequis

Docker est déjà installé (il sert aussi à ProjMaster). **Ne pas installer Nginx** : les ports 80/443 sont tenus par Caddy.

## 2. Installer l'application

```bash
cd ~ && git clone https://github.com/ZAYOUDA/NDF.git ndf && cd ndf
cp .env.example .env
sed -i "s/^SESSION_SECRET=.*/SESSION_SECRET=$(openssl rand -hex 32)/; s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$(openssl rand -hex 16)/" .env
chmod 600 .env
nano .env                                          # APP_PASSWORD = mot de passe de connexion
mkdir -p uploads && sudo chown 1000:1000 uploads   # l'app tourne avec l'utilisateur "node" (uid 1000)
docker compose up -d --build
docker compose logs app --tail 20                  # doit afficher « NDF App v2 : http://localhost:3000 »
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:3000/login.html   # 200
```

## 3. HTTPS : bloc NDF dans le Caddy de ProjMaster

Caddy tourne dans le conteneur `projmaster-infra-caddy-1` (`network_mode: host`) et lit
`~/projmaster-infra/Caddyfile`. NDF y a **un bloc ajouté à la fin**, rien d'autre n'est modifié :

```
vps-17c8cdb6.vps.ovh.net {
    request_body {
        max_size 25MB
    }
    reverse_proxy 127.0.0.1:3000
}
```

Procédure suivie (à reproduire pour toute modification) :

```bash
cd ~/projmaster-infra && cp Caddyfile Caddyfile.bak-avant-ndf          # 1. sauvegarde
# 2. ajout du bloc en fin de fichier (>> : ne pas utiliser sed -i, le fichier est monté dans le conteneur)
docker exec projmaster-infra-caddy-1 caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile   # 3. « Valid configuration »
docker exec -w /etc/caddy projmaster-infra-caddy-1 caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile  # 4. sans coupure
for d in app api core crm; do printf "$d : "; curl -s -o /dev/null -w "%{http_code}\n" https://$d.misterproj.com; done  # 5. les autres sites répondent
```

Le certificat Let's Encrypt est obtenu et renouvelé automatiquement par Caddy.
Retour arrière : `cp Caddyfile.bak-avant-ndf Caddyfile` puis la commande de rechargement.

Pour une adresse plus lisible (ex. `ndf.misterproj.com`) : créer un enregistrement DNS **A** vers 152.228.236.255,
remplacer le nom dans le bloc Caddy, valider puis recharger.

## 4. Migration des données de la v1 (faite le 5 décembre 2026)

133 dépenses et 94 justificatifs importés depuis Supabase, totaux contrôlés.
La v1 laissait à 0 le total TTC des dépenses hors Transport / Repas : la migration a récupéré
ces montants (+702,60 €), d'où un total v2 de 5 504,20 € contre 4 801,60 € affichés par la v1.

Pour mémoire, la procédure :

1. Ajouter temporairement dans `.env` : `SUPABASE_URL=…` et `SUPABASE_SERVICE_KEY=…`
   (Supabase → Project Settings → API Keys → *Legacy API keys* → clé `service_role`, qui commence par `eyJ`).
2. `docker compose run --rm app node scripts/migrate.js --from-supabase`
   Les dépenses gardent leur **id d'origine**, chaque justificatif est téléchargé dans `uploads/`.
   Le script peut être relancé : rien n'est importé deux fois.
3. Vérifier dans l'app, puis **retirer les lignes Supabase** : `sed -i '/^SUPABASE_/d' .env`.

Données en mode local v1 (`data.json`) : copier `data.json` et `uploads/` sur le serveur, puis
`docker compose run --rm -v $PWD/v1:/v1 app node scripts/migrate.js --from-json /v1/data.json --uploads /v1/uploads`.

## 5. Sauvegardes (indispensable : le serveur est la seule copie)

`deploy/backup.sh` sauvegarde la base (`db-AAAA-MM-JJ.sql.gz`) et les justificatifs (`uploads-AAAA-MM-JJ.tar.gz`)
dans `~/ndf/backups/`, et supprime ce qui a plus de 30 jours. Il est lancé chaque nuit par la crontab de `ubuntu` :

```
15 3 * * * /home/ubuntu/ndf/deploy/backup.sh >> /home/ubuntu/ndf/backups/backup.log 2>&1
```

Vérifier : `tail ~/ndf/backups/backup.log` et `ls -lh ~/ndf/backups/`.

**Copie hors du serveur**, à faire régulièrement depuis PowerShell sur le PC (remplacer la date) :

```powershell
scp "ubuntu@vps-17c8cdb6.vps.ovh.net:ndf/backups/*-2026-12-05.*" "C:\00-Projects\Claude\ndf-app\backups\"
```

Le dossier `backups/` est exclu de Git (`.gitignore`) : les sauvegardes contiennent des données personnelles
et le dépôt GitHub est public.

**Restaurer** (sur le serveur, dans `~/ndf`) :

```bash
gunzip -c backups/db-AAAA-MM-JJ.sql.gz | docker compose exec -T db psql -U ndf -d ndf
tar -xzf backups/uploads-AAAA-MM-JJ.tar.gz
```

## 6. Mettre à jour l'application

```bash
cd ~/ndf && git pull && docker compose up -d --build
```

Seuls les conteneurs `ndf-*` sont reconstruits ; ProjMaster n'est pas concerné.

## Commandes utiles

```bash
cd ~/ndf
docker compose ps                     # état des conteneurs NDF
docker compose logs app --tail 50     # journaux de l'app
docker compose restart app            # redémarrer l'app
docker compose exec db psql -U ndf -d ndf -c "SELECT count(*), sum(total_ttc) FROM expenses;"
```

## Imputation, avances et remboursements

- **Imputation** : par défaut une dépense est imputée à la société (`SOCIETE`, Datatilt si non renseigné dans `.env`).
  Choisir « Mission client » impose un nom de client : la dépense est à refacturer à ce client.
- **Type** : « Note de frais » (mes frais) ou « Avance de frais » (vol, hôtel… payés pour la société).
  La carte « À me rembourser » sépare les deux montants.
- **Remboursement** : chaque dépense est « à rembourser » ou « remboursée le … » ; bascule d'un clic dans la liste,
  ou en lot sur toutes les dépenses affichées (après filtrage).
- **Remboursement par mois** : une case par mois coche (ou décoche) toutes ses dépenses d'un coup ; un mois partiellement
  remboursé affiche le reste dû. La feuille optionnelle « Par mois » donne le statut, la date et le reste à rembourser.
- **Tableau de bord** (onglet en haut) : indicateurs par mois, depuis janvier, 12 mois glissants, par année ou depuis le début,
  comparés à la période précédente ; graphiques par mois, par catégorie et par imputation ; détail mensuel.
- **Export par client** : la fenêtre d'export filtre par imputation, statut de remboursement et type.
  L'Excel garde le format de la comptabilité (une feuille « Notes de Frais », colonnes de la v1) ; un taux de TVA
  manuel est reporté dans le commentaire. En option, des feuilles « Par client » et « Par mois » sont ajoutées.
  Les anciennes dépenses sont imputées à la société et « à rembourser » après la migration.

## Développement en local (sans Docker)

```bash
# PostgreSQL installé localement, base "ndf" créée
echo 'DATABASE_URL=postgres://ndf:motdepasse@localhost:5432/ndf' > .env
npm install && npm start          # sans APP_PASSWORD, pas de login (dev uniquement)
```

## Tests

```bash
# Tests automatiques (calculs + API) — sur une base dédiée, vidée à chaque lancement
TEST_DATABASE_URL=postgres://ndf:motdepasse@localhost:5432/ndf_test npm test

# Test de l'interface dans un navigateur (app lancée sur une base vide, Playwright installé)
APP_URL=http://localhost:3000 APP_PASSWORD=... node test/e2e/ui.e2e.js
```
Les tests (calculs + API) tournent aussi automatiquement sur GitHub à chaque push.
