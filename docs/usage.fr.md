# Utiliser Kimono

[English version](usage.en.md) · [README du projet](../README.fr.md)

Kimono propose deux modes de corpus via MCP :

- **RAG** est le mode par défaut pour le code source et la documentation de
  tout projet pris en charge. Il indexe localement les fichiers éligibles et
  fournit la recherche, ainsi qu'une collaboration explicite sur les mêmes
  fichiers texte.
- **AI-KIDO** s'adresse à une base de connaissances contenant
  `.aikido/index.md` ou `index.md`. Il ajoute la découverte des connaissances,
  l'activation explicite des consignes et les opérations de collaboration
  AI-KIDO.

Dans les deux modes, les résultats indiquent d'abord les emplacements, puis le
client peut demander le texte des extraits utiles. L'indexation est locale,
mais un client MCP peut transmettre les extraits au fournisseur de son modèle.

Le benchmark Copilot actuel avec Gemini 3.8 Flash mesure 67,5 % d'entrée
cumulée en moins et 28,9 % de temps en moins pour une recherche dans le dépôt,
puis 71,4 % d'entrée cumulée en moins et 52,0 % de temps en moins pour préparer
un plan `maxDepth`. Voir les [résultats du benchmark](../benchmarks/results/current.md).

## Choisir un mode

Choisir le mode dans la configuration du client ou du serveur :

| Configuration | RAG | AI-KIDO |
| --- | --- | --- |
| Variable d'environnement | `KIMONO_CORPUS_MODE=rag` | `KIMONO_CORPUS_MODE=aikido` |
| CLI | `--corpus-mode rag` | `--corpus-mode aikido` |
| VS Code | `kimono.corpusMode: "rag"` | `kimono.corpusMode: "aikido"` |

RAG est le mode par défaut. La présence d'un index AI-KIDO ne sélectionne pas
automatiquement ce mode.

## Rechercher et lire

Pour plusieurs étapes de recherche cohérentes, commencer un snapshot immuable
et réutiliser son identifiant pour chaque recherche et lecture :

1. Appeler `aikido_snapshot` avec `{"operation":"begin"}`.
2. Appeler `aikido_search` avec le `snapshotId` retourné. Utiliser `text` pour
   une recherche lexicale, `semantic` pour une recherche par sens ou `hybrid`
   pour combiner les deux.
3. Lire les plages sélectionnées avec `aikido_file` et
   `operation: "ranges"`.
4. Appeler `aikido_snapshot` avec
   `{"operation":"end","snapshotId":"..."}`.

Par défaut, la recherche renvoie les chemins et plages de lignes inclusives,
sans texte source. Regrouper les requêtes indépendantes dans un appel de
recherche et les plages retenues dans un seul appel de lecture. Un snapshot est
immuable ; en créer un nouveau pour voir les changements de fichiers. La
[référence de recherche](retrieval.fr.md) décrit les requêtes, budgets et
reprises de résultats tronqués.

`snapshotId` est facultatif : sans lui, Kimono utilise la session de travail
liée par l'en-tête `x-kimono-work-session`, sinon votre snapshot vivant, et
chaque réponse indique le `snapshotId` utilisé. Un orchestrateur ouvre une fois
la session de la tâche et y lie les connexions de ses agents, qui n'appellent
alors jamais `begin` ni `end`.
Une session appartient à l'identité qui l'a ouverte : `status` ne montre que vos
sessions (les autres sont comptées dans `otherSessions`) et `close` ne ferme que
les vôtres. `KIMONO_WORK_ROOT_TEMPLATE` peut aussi lier `workRoot` au dossier de
chaque principal (voir [recherche](retrieval.fr.md)).

Options liées au code : `aikido_search` avec `snap: "symbol"` élargit chaque
résultat à la fonction, la classe ou la section qui le contient (200 lignes au
plus) et la nomme dans `symbols` ; `expand: "graph"` ajoute jusqu'à 5 voisins
directs du graphe (`neighbors`) par fichier. `outline` d'`aikido_file` liste les
symboles d'un fichier de code (`detail: "signatures"` ajoute leurs signatures).
`aikido_graph` répond aux questions de structure (arbre, liens, rétroliens, liens
cassés, focus, recherche, impact avec les tests atteints, changements `since` un
snapshot ou une révision git, orphelins, cycles d'import, « où est implémenté
X ») ; voir la [référence de recherche](retrieval.fr.md#graphe-du-code). Pour
obtenir le contexte en un appel, `aikido_search` avec `pack: true` rend les
symboles utiles, leurs signatures et leur texte, appelants et appelés et les
voisins des fichiers dans `maxBytes` ([pack](retrieval.fr.md#contexte-en-un-appel--pack)).
`rerank: true` demande à un cross-encoder optionnel de réordonner les 20
premiers résultats d'une recherche `text`, `semantic` ou `hybrid` ; le modèle se
télécharge une fois avec `aikido_models install`, et le champ `rerank` de la
réponse dit s'il a été appliqué ([reranker](retrieval.fr.md#reranker-optionnel-d2) ;
utile sur du français ou de la prose, pas sur du code).

## Structure du projet

`aikido_structure` renvoie l'arbre des fichiers d'un snapshot en quelques centaines
de tokens, sans lire aucun fichier. Il liste tous les fichiers qui passent les règles
d'ignore de Kimono (`.gitignore`, `exclude`, secrets, sorties de build), indexés ou non,
et reflète le snapshot de l'appelant, overlay en attente compris.

```json
{"v":"…","n":151,"idx":148,"types":{"ts":["TypeScript","code"]},
 "data":{"Dockerfile":["docker",1,3023],"src/":{"app.ts":["ts",1,812],"logo.png":["image",0,5120]}}}
```

- Une clé finissant par `/` est un dossier (les chaînes à enfant unique sont repliées en
  `a/b/`) ; un fichier est `[type, idx, taille]`, `idx` valant 1 s'il est indexé, 0 sinon.
  Aucun chemin n'est répété.
- `path` limite à un sous-arbre ou un fichier, `depth` remplace les dossiers plus profonds
  par leur nombre de fichiers, `type` et `idx` filtrent, `format: "text"` donne une liste
  indentée, `legend: false` omet la table des types, `limit` plafonne le nombre de fichiers
  (`truncated: true`).
- Repasser le `v` reçu dans `since` : une structure inchangée répond
  `{"v":"…","unchanged":true}`. Le changement d'un autre utilisateur apparaît au prochain
  `begin` de `aikido_snapshot`, et `v` change avec lui.

Les types viennent du registre `ontology/1` (hiérarchique : `ts` est un `code`, une
`function` est un `symbol`) couvrant tout ce que Kimono sait indexer, plus les
fichiers courants non indexés (images, polices, archives, binaires…), chacun avec un libellé
et un groupe (`code`, `doc`, `config`, `data`, `media`, `binary`…) utilisable pour
l'affichage. `KIMONO_TYPES_FILE` (chemin JSON absolu) place vos propres règles en premier :

```json
{"rules":[
  {"pattern":"docs/glossaire/**","type":"glossaire","label":"Glossaire","group":"doc"},
  {"pattern":"*.md","type":"produit","label":"Fiche produit","head":"^kind:\\s*produit"}
]}
```

`pattern` est un glob (sans `/` il s'applique au nom du fichier à toute profondeur) ; la
première règle qui correspond l'emporte. `head` est une regex testée sur les 2 premiers Ko
du fichier : une même extension peut ainsi avoir plusieurs natures. Le fichier est relu
quand il change.

## Opérations de connaissances AI-KIDO

Le mode AI-KIDO permet de lister et rechercher les connaissances, lire des
documents et activer explicitement des consignes ou workflows pour l'assistant
connecté. `activate` renvoie les instructions au client ; il ne lance pas de
modèle ni de workflow autonome sur le serveur.

`aikido_index` maintient les index lexicaux et sémantiques. Utiliser
`{"operation":"status","mode":"semantic"}` pour consulter la progression de
l'index sémantique. L'index reste local et peut être reconstruit depuis le ROOT.

Pour travailler sur plusieurs copies d'une base AI-KIDO,
`aikido_collaboration` propose les opérations explicites d'état, de comparaison,
de lecture d'une révision et de publication. Vérifier la version partagée avant
les modifications, examiner les conflits et ne publier qu'avec la version
attendue. La collaboration n'effectue aucun commit ni push Git.

La collaboration couvre les fichiers de l'index : tout fichier texte UTF-8
accepté par la configuration du corpus (`extensions`, `filenames` ; liste RAG
comprise), hors chemins sensibles et originaux Office/PDF. Les manifestes n'ont
aucun plafond global de fichiers ou d'octets ; chaque fichier est borné par
`maxFileBytes` du corpus (indiqué dans `limits.perFileBytes`). `compare` pagine
avec `offset`/`limit` (100 par page). Pour un gros lot de changements, appeler
`stage` plusieurs fois, puis `sync` sans `changes` pour tout publier en une
révision.

### Synchronisation automatique des deltas

`aikido_collaboration` automatise aussi le flux par utilisateur. Appeler `mode`
avec le `clientRoot` absolu de l'espace de travail du client :

- `same-root` : le client modifie ce ROOT exact (stdio embarqué vérifié
  uniquement, jamais déduit en HTTP). Les fichiers sont déjà partagés ; `stage`,
  `overlay` et `discard` sont ignorés et `sync` ne fait que rafraîchir l'index
  littéral.
- `replica` : le client dispose d'un espace séparé. Les changements passent par
  un overlay persistant par utilisateur (`owner`, `default` par défaut).

Flux replica :

1. `stage` avec `changes` (`content: null` supprime) **au moment de l'édition**.
   Le staging enregistre la révision partagée dont part chaque changement ;
   synchroniser sans stager d'abord perd cette base et empêche de détecter une
   édition concurrente.
2. `overlay` liste chaque élément avec un statut : `pending`, `integrated` (la
   copie partagée correspond déjà) ou `conflict` (le fichier partagé a bougé
   depuis le début du changement).
3. `sync` publie les éléments `pending`, retire les `integrated`, signale
   explicitement les conflits et réindexe les chemins publiés. Résoudre un
   conflit avec `resolutions: {"chemin": "local" | "shared"}` ; il n'y a aucun
   dernier-écrivain-gagne.
4. `discard` retire des éléments stagés sans les publier.

`aikido_snapshot` `begin` accepte `owner` pour capturer le ROOT partagé fusionné
avec l'overlay de cet utilisateur (les ajouts et modifications stagés
remplacent ou ajoutent des fichiers, les suppressions stagées les masquent). La
`version` du snapshot identifie alors le corpus fusionné et `provenance.overlay`
indique le propriétaire et le nombre de fichiers. Les autres utilisateurs et les
appels sans `owner` ne voient que le ROOT partagé. Un échec d'index pendant
`sync` est signalé par `reindexed: false` et n'annule jamais la publication.

L'outil `aikido_git` fournit les informations du dépôt et une synchronisation
distante en lecture seule après configuration explicite d'une cible. Il
n'effectue ni commit, ni push, ni merge, ni création de branche. Les opérations
Git locales restent à la charge du client.

## Construire un serveur stdio local

Pour un client compatible avec MCP stdio, compiler Kimono et ses moteurs de
recherche natifs depuis les sources. Suivre les
[étapes de construction native](local-rag.fr.md#serveur-natif-depuis-les-sources),
puis configurer le client pour lancer :

```sh
AIKIDO_ROOT=/absolute/path/to/project KIMONO_CORPUS_MODE=rag node dist/cli.js serve
```

Utiliser `KIMONO_CORPUS_MODE=aikido` et un ROOT AI-KIDO pour activer les
opérations AI-KIDO. Les intégrations directes adaptées à certains outils CLI
LLM sont prévues. Pour les IDE qui acceptent les extensions du Visual Studio
Marketplace, installer l'[extension Kimono](../vscode/README.fr.md).

## Servir plusieurs clients

Un serveur MCP HTTP peut fournir un corpus partagé à plusieurs sessions clientes.
Configurer un jeton bearer autorisé et connecter les clients à son endpoint
`/mcp`. Utiliser loopback en local ; un accès distant nécessite TLS et un
reverse proxy authentifié. Chaque processus de serveur indépendant doit avoir
son propre cache. Le [guide de distribution](vscode-distribution.fr.md) décrit
la construction de l'extension VS Code ; le README détaille la configuration du
serveur, l'image GHCR publiée et son utilisation avec GitHub Copilot cloud
agent ([français](../README.fr.md), [English](../README.md)).

`KIMONO_TOOLS=agent` (ou l'en-tête `x-kimono-tools: agent`, qui peut seulement
restreindre) liste seulement `aikido_snapshot` et les outils de recherche ; les outils masqués restent
appelables. Chaque appel ajoute une ligne au journal d'appels
(`KIMONO_CALL_LOG`, `off` pour le désactiver), qui ne contient jamais de
requête, de chemin lu ni de contenu. Voir la
[référence de recherche](retrieval.fr.md#profils-doutils).

## Limites et confidentialité

Kimono indexe les fichiers sélectionnés par la politique du corpus ; il ne
détecte pas les secrets et n'applique pas de contrôle d'accès par fichier.
L'indexation locale ne garantit pas que les contenus récupérés restent locaux :
le client MCP décide des extraits transmis au fournisseur de son modèle.
Vérifier les fichiers inclus et ne pas placer de secrets dans le corpus.
