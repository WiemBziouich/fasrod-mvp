# Fasrod — boutique simple (v1)

Next.js 14 + SQLite. Pas de compte client. Commande → base locale → export CSV au format Navex.

## Lancer
```bash
npm install
cp .env.example .env      # puis remplacer ADMIN_PASSWORD par une valeur aléatoire longue
npm run dev               # http://localhost:3010
```
Production : `npm run build && npm start` sur un VPS (le dossier `data/` doit être persistant ;
**ne pas déployer sur Vercel**, SQLite y est éphémère).

## Utilisation
- `/` liste des articles · `/produit/[id]` détail + formulaire de commande
- `/admin` (utilisateur `admin`, mot de passe = `ADMIN_PASSWORD`) : liste + bouton d'export CSV.
  L'export ne prend que les commandes **non exportées** puis les marque (pas de doublons).
  `prix` = articles × quantité + 8 DT, pré-rempli : l'employé le vérifie avant l'import Navex.
- `/admin/commandes` : un panier identique, une commande du même téléphone dans l'heure,
  un téléphone signalé, un retour récent ou un colis ouvert/place d'export récent peuvent
  déclencher la revue. Les raisons cumulées sont affichées dans cet ordre : panier identique,
  téléphone récent, téléphone signalé, retour récent, colis ouvert (un export récent contribue
  à cette dernière raison). Une décision admin est conservée dans `order_review_history`.
  L'admin peut aussi rattacher
  une commande non exportée comme doublon d'une autre, la restaurer ou modifier ses coordonnées
  et articles. Une commande en revue peut être refusée; elle reste dans l'historique et n'est
  jamais exportée. La décision est journalisée dans l'historique. Les commandes en revue et les doublons confirmés sont exclues des deux exports
  Navex; les colonnes et le format Navex restent inchangés. Chaque export normal crée
  un lot récupérable et les commandes ne deviennent éligibles au nettoyage qu'après confirmation
  de leur import Navex, puis 30 jours supplémentaires.

## Ordre d'affichage des produits
Avant de déployer le code qui utilise l'ordre personnalisé, ajoutez la colonne aux bases
SQLite/Turso. La migration `scripts/migrate-product-sort-order.sql` contient deux instructions
à exécuter **une par une** dans la console SQL de Turso : d'abord l'ajout de
`products.sort_order`, puis l'attribution des positions aux lignes à 0. Cette attribution
reprend l'ordre d'affichage historique (`rowid`) et utilise des pas de 10; les positions
déjà renseignées sont conservées.

Pour une base locale, après sauvegarde et vérification de `data/orders.db`, exécuter depuis
la racine du dépôt :

```powershell
node .\scripts\migrate-product-sort-order.mjs
```

Le script local n'accepte que `file:data/orders.db`, vérifie que le fichier existe et n'est
pas un lien symbolique, et peut être relancé sans dommage. Il ne charge aucun fichier `.env`
et refuse toute URL distante. Ne lancez pas ce script contre Turso : utilisez uniquement les
deux instructions SQL ci-dessus, avant le déploiement du code.

## Migration locale des lots d'export
La migration additive `scripts/migrate-export-batches.mjs` ajoute les identifiants de lots et
les dates de confirmation, crée `export_batches` et son index. Elle ne modifie ni ne supprime
les commandes existantes. Elle n'accepte que `file:data/orders.db`, vérifie que le fichier local
existe et saute les colonnes déjà présentes.

Après autorisation explicite, arrêter l'application, sauvegarder la base locale et vérifier
qu'il s'agit bien de la base voulue. Depuis la racine du dépôt, exécuter :

```powershell
node --env-file=.env.local .\scripts\migrate-export-batches.mjs
```

Le script refuse toute URL autre que la base SQLite locale et ne permet pas de dérogation distante.
Ne pas exécuter cette migration sur une base distante ni pendant qu'un processus utilise la base.
Cette commande n'autorise ni ne réalise une migration de production.

## Migration locale pour la revue des doublons
La migration additive `scripts/migrate-duplicate-review.mjs` n'est pas exécutée par le démarrage
de l'application. Elle ajoute les statuts `normal`, `pending_review`, `confirmed_new` et
`confirmed_duplicate`, la référence `duplicate_of`, ainsi que l'historique des décisions.
Les commandes existantes reçoivent `normal` par défaut; aucune commande n'est supprimée.

Après autorisation explicite, depuis la racine du dépôt et uniquement lorsque l'application
n'utilise pas la base locale, vérifier que `data/orders.db` est bien la base à migrer puis exécuter
dans PowerShell :

```powershell
cmd.exe /d /c "set TURSO_DATABASE_URL=file:data/orders.db&& node .\scripts\migrate-duplicate-review.mjs"
```

Le script refuse toute valeur autre que `file:data/orders.db`, ne charge pas les fichiers
d'environnement, vérifie le chemin local et ne se connecte jamais à Turso. Ne pas lancer cette
migration contre un processus actif ou avant d'avoir autorisé cette étape. Cette commande transmet
l'URL locale uniquement au processus enfant et ne remplace pas la variable d'environnement de la
session PowerShell appelante.

## Ancienne migration distante de revue des doublons (retirée)

`scripts/migrate-duplicate-review-turso.mjs` est désactivé : il affiche un message de retrait,
renvoie un code d'échec et ne lit aucune variable de connexion ni ne crée de client de base de
données. Ne l'exécutez pas et ne l'utilisez pas comme procédure de migration. La migration locale
`scripts/migrate-duplicate-review.mjs` est distincte et n'accepte que sa cible SQLite locale.

## Modifier et rattacher les commandes
La route d'édition n'autorise que les commandes non exportées. Avant son déploiement, créer
`order_edit_log` dans la base locale avec `node .\scripts\migrate-order-edit-log.mjs` (le
script refuse les URL distantes). Pour une base Turso, le schéma correspondant est fourni dans
`scripts/migrate-order-edit-log.sql`; il n'est pas appliqué automatiquement. Ne pas exécuter de
migration distante sans autorisation et procédure dédiées.

Dans `/admin/commandes`, une commande normale ou confirmée nouvelle peut être marquée comme
doublon d'une autre commande; l'opération et sa restauration sont enregistrées dans
`order_review_history`. Les modifications autorisées sont enregistrées avant/après dans
`order_edit_log`. Les références et les articles sont validés par le serveur; les prix ne sont
jamais repris de l'interface.

## Modifier le catalogue
Depuis `/admin`, ajouter ou modifier les produits, leurs prix, images, couleurs et tailles,
ou les activer/désactiver. Les produits sont stockés dans SQLite et les produits d'origine
sont migrés automatiquement au premier démarrage.
`lib/data.ts` contient uniquement les constantes de commande, les gouvernorats et les données
de migration initiale, ainsi que les frais (`DELIVERY_FEE`) et la quantité max (`MAX_QTY`).
Mettre les photos dans `public/products/` (remplacer les `.svg` provisoires).
Les 24 gouvernorats utilisent l'orthographe exacte de Navex.

## Schéma historique de mémoire client et synchronisation Navex
Avant de déployer le code de mémoire client, exécuter toutes les instructions de
`scripts/migrate-customer-memory.sql` séparément dans la console SQL de Turso, après la migration
de revue des doublons qui crée `order_review_history`. Elles ajoutent
les tables de numéros à risque, colis Navex et état de synchronisation, leurs index, ainsi que
`orders.review_reason`, `orders.review_decision` et `order_review_history.review_action`.
Effectuer cette migration avant le déploiement; les instructions `ALTER TABLE` s'exécutent
chacune une seule fois.

Pour une base SQLite locale existante, arrêter l'application puis lancer
`node .\scripts\migrate-customer-memory.mjs` depuis la racine. Le script ne charge aucun
fichier `.env`, refuse les URL distantes et peut être relancé sans dommage.

La page et l'API d'historique client, la gestion des numéros à risque et l'import Navex par
collage ne sont plus disponibles. Cette phase ne supprime ni les tables ni leurs données:
les lectures historiques nécessaires au flux existant de création et de revue des commandes
restent en place jusqu'à leur remplacement.

La synchronisation Navex existante reste accessible depuis `/admin/commandes`; elle peut aussi
être appelée par `/api/cron/navex-sync`. Elle met à jour jusqu'à 100 colis par exécution, en
requêtes de suivi de 20 codes maximum. Cette synchronisation est conservée séparément de l'ancien
import par collage et sera remplacée ou complétée dans une phase ultérieure.

Configurer `NAVEX_READ_TOKEN` (jeton complet du chemin API Navex) pour la lecture réelle et
`CRON_SECRET` pour `/api/cron/navex-sync`; le cron reçoit ce secret dans `x-cron-secret` ou
`Authorization: Bearer`. Ne jamais inscrire les valeurs des secrets dans le dépôt, les journaux
ou la documentation. Sans `NAVEX_READ_TOKEN`, la synchronisation est ignorée.

Pour découvrir les libellés de statut renvoyés par Navex, préparer un fichier texte local
contenant un code colis par ligne (100 maximum), puis exécuter :

```powershell
node --env-file=.env.local .\scripts\navex-discover-states.mjs .\codes-navex.txt
```

Le rapport n'affiche que les états distincts et leurs nombres, jamais les codes ou les
informations de livreur. N'utiliser que la cible `https://app.navex.tn`.

## Migrations de gestion centralisée des commandes
Les migrations versionnées `0000_baseline`, `0001_central_order_foundation` et
`0002_order_archival` sont exécutées uniquement par l'outil manuel
`scripts/migrate.mjs`. L'application, `npm test` et le build ne le lancent pas. `npm test`
utilise des bases SQLite synthétiques isolées et, pour les tests d'intégration, un serveur HTTP
local sur loopback; il ne valide pas un vrai fichier local ni Turso et ne contacte aucune base
distante.
Le baseline valide le schéma reconnu et enregistre un manifeste de schéma; il ne conserve pas
un condensé métier censé rester constant après la migration. Pour chaque migration de schéma,
le runner calcule dans la transaction des condensés SHA-256 canoniques des commandes et articles
avant/après, refuse l'opération si les valeurs diffèrent, puis enregistre uniquement cette
preuve de préservation avec l'entrée de migration. Les écritures normales ultérieures ne
remettent donc pas en cause cette preuve. Les versions suivantes ajoutent les clients et
l'activité, puis `orders.archived_at` nullable de type `TEXT`, sans valeur par défaut, ainsi
qu'un index non unique, non partiel, ascendant et en collation `BINARY`. Le runner ne modifie pas
`PRAGMA foreign_keys`; `apply` affiche la valeur observée. La signature de base est limitée aux
colonnes, contraintes et variantes explicitement reconnues; les formes non reconnues doivent
être examinées, pas adoptées implicitement. Pour compatibilité, `orders.review_reason`,
`orders.review_decision`, `order_review_history.review_action` et `products.sort_order` sont
optionnelles; les colonnes de prix acceptent les types SQLite `REAL` ou `INTEGER`. Les tables
historiques `flagged_phones`, `navex_parcels` et `navex_sync_state` sont également optionnelles.
`order_parcels` n'est pas inclus dans la signature : aucune définition DDL faisant autorité
n'existe dans le dépôt, et le runner ne crée ni ne modifie cette table.

### Compatibilité avec l'ancien ledger local
L'ancien script `scripts/migrate-central-order-management.mjs` est un outil historique. Il a
créé un ledger `schema_migrations` avec les colonnes `version`, `name` et `applied_at`, sans
checksum ni manifeste. Le runner actuel exige le format plus récent et refuse explicitement
l'ancien ledger. Il ne le modifie pas, ne supprime aucun enregistrement et n'invente pas de
checksum. N'exécutez pas l'ancien script puis le nouveau runner sur le même fichier en pensant
qu'ils partagent un ledger compatible.

Pour un développeur ayant déjà une base locale avec l'ancien ledger :

1. Ne pointez pas le runner sur cette base et ne modifiez pas son ledger.
2. Préservez l'original et faites examiner l'historique et le schéma sur une copie locale
   explicitement jetable, hors de l'application.
3. Comparez chaque version/nom historique au code de migration réellement appliqué. N'ajoutez
   jamais rétroactivement un checksum à une ancienne ligne et ne le déduisez pas du nom ou de la
   forme actuelle du schéma.
4. Si l'équivalence n'est pas démontrable, arrêtez. L'adoption nécessite une procédure distincte,
   explicitement revue, qui conserve l'ancien ledger et toutes ses lignes. Cette adoption n'est
   pas implémentée par le runner.

Validez les changements du runner avec les tests sur bases SQLite synthétiques isolées.
Ces tests ne prouvent ni le comportement d'une base locale existante ni la compatibilité avec
Turso/libSQL. Ne lancez pas `scripts/migrate.mjs apply` contre une base réelle, locale ou distante.

### Limites avant tout usage Turso
Preview et Production utilisent la même base Turso; aucune seconde base ni base de staging ne
doit être créée pour cette procédure. Le runner n'est pas prêt pour la production. Le comportement
transactionnel du DDL avec Turso/libSQL n'a pas été vérifié; les tests SQLite synthétiques ne le
prouvent pas et ne constituent pas une autorisation d'exécution distante.

Le runner ne charge aucun fichier d'environnement et lit uniquement `MIGRATION_DATABASE_URL`
et `MIGRATION_AUTH_TOKEN`; il n'utilise pas `TURSO_DATABASE_URL`. Une cible locale `file:` reste
disponible pour les usages locaux explicitement autorisés. Toute cible distante doit utiliser
HTTPS, `--remote` et `--expect-host <hôte>`; l'hôte doit correspondre et être retapé dans un
terminal interactif. Les exécutions distantes non interactives et HTTP sont refusées. Ces garde-
fous ne constituent pas une autorisation ni une validation de compatibilité Turso.

## Langues
`components/I18n.tsx` : FR (avec touches tounsi) et AR (écriture arabe, RTL). Faire relire les textes par la cible.

## Sécurité
Honeypot + limite 5 commandes/10 min/IP, prix recalculé côté serveur, CSV nettoyé (`;`, retours ligne, formules Excel), UTF-8 BOM.
