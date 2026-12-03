# NDF v2 — Déploiement sur un VPS OVH

Architecture : **Nginx (HTTPS)** → **app Node** (Docker) → **PostgreSQL 16** (Docker, même serveur).
Les justificatifs sont stockés dans le dossier `uploads/` du serveur. Tout est gratuit à part le VPS.

> ⚠️ Il faut un **VPS** (ou serveur dédié). Un hébergement *mutualisé* OVH ne fait pas tourner Node.js.

## 1. Préparer le serveur (une seule fois)

```bash
ssh ubuntu@IP_DU_VPS
sudo apt update && sudo apt upgrade -y
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER      # puis se déconnecter / reconnecter
sudo apt install -y nginx certbot python3-certbot-nginx git
sudo ufw allow OpenSSH && sudo ufw allow 'Nginx Full' && sudo ufw enable
```

## 2. Installer l'application

```bash
git clone https://github.com/zayouda/ndf.git && cd ndf
cp .env.example .env
nano .env    # APP_PASSWORD, SESSION_SECRET (openssl rand -hex 32), POSTGRES_PASSWORD (openssl rand -hex 16)
mkdir -p uploads && sudo chown 1000:1000 uploads   # l'app tourne avec l'utilisateur "node" (uid 1000)
docker compose up -d --build
docker compose logs -f app     # doit afficher « NDF App v2 : http://localhost:3000 »
```

## 3. Nom de domaine + HTTPS

1. Chez OVH (Web Cloud → Domaines → Zone DNS) : un enregistrement **A** `ndf.tondomaine.fr` → IP du VPS.
2. ```bash
   sudo cp deploy/nginx-ndf.conf /etc/nginx/sites-available/ndf
   sudo nano /etc/nginx/sites-available/ndf        # remplacer ndf.example.com
   sudo ln -s /etc/nginx/sites-available/ndf /etc/nginx/sites-enabled/
   sudo nginx -t && sudo systemctl reload nginx
   sudo certbot --nginx -d ndf.tondomaine.fr
   ```

## 4. Migrer les données de la v1 (Supabase)

1. Ajouter temporairement dans `.env` : `SUPABASE_URL=…` et `SUPABASE_SERVICE_KEY=…`
   (Supabase → Project Settings → API → clé *service_role*).
2. ```bash
   docker compose up -d                 # recharge le .env
   docker compose run --rm app node scripts/migrate.js --from-supabase
   ```
   Les dépenses sont copiées avec leurs **id d'origine**, et chaque justificatif est téléchargé dans `uploads/`.
   Le script peut être relancé : rien n'est importé deux fois.
3. Vérifier dans l'app, puis **retirer les deux lignes Supabase du `.env`** et `docker compose up -d`.
4. Une fois satisfait : couper le projet Vercel et (plus tard) supprimer le projet Supabase.

Données en mode local v1 (`data.json`) : copier `data.json` et `uploads/` sur le serveur, puis
`docker compose run --rm -v $PWD/v1:/v1 app node scripts/migrate.js --from-json /v1/data.json --uploads /v1/uploads`.

## 5. Sauvegardes (indispensable : le serveur devient la seule copie)

```bash
crontab -e
15 3 * * * /home/ubuntu/ndf/deploy/backup.sh >> /home/ubuntu/ndf/backups/backup.log 2>&1
```
Idéalement, recopier aussi `backups/` ailleurs (OVH Object Storage, ton PC via `rsync`…).

Restaurer : `gunzip -c backups/db-AAAA-MM-JJ.sql.gz | docker compose exec -T db psql -U ndf -d ndf`
puis `tar -xzf backups/uploads-AAAA-MM-JJ.tar.gz`.

## 6. Mettre à jour l'application

```bash
cd ~/ndf && git pull && docker compose up -d --build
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

## Installer l'application sur Android

Une fois le site en ligne en HTTPS : ouvrir l'adresse dans Chrome, se connecter, puis menu ⋮ → « Installer l'application »
(ou « Ajouter à l'écran d'accueil »). L'application s'ouvre ensuite en plein écran avec sa propre icône ;
un appui long sur l'icône donne un raccourci direct vers le tableau de bord.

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
