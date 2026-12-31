# Référence de recherche MCP

[English version](retrieval.md) · [README du projet](../README.fr.md)

La recherche Kimono est progressive : créer un snapshot cohérent, rechercher
des emplacements, puis lire explicitement les seuls passages utiles. Par défaut,
la recherche compacte ne renvoie aucun texte source.

## Cycle de vie d'un snapshot

Commencer chaque recherche en plusieurs appels avec `aikido_snapshot` :

```json
{"operation":"begin"}
```

Transmettre le `snapshotId` retourné à chaque requête `aikido_search` et
`aikido_file`. Terminer le snapshot avec :

```json
{"operation":"end","snapshotId":"<snapshot-id>"}
```

Un snapshot fige le corpus afin que les recherches et lectures utilisent les
mêmes fichiers, même si les sources changent. En ouvrir un nouveau pour voir les
modifications. Les snapshots expirent après 15 minutes sans usage (durée glissante, voir ci-dessous). Par défaut, 8 snapshots
peuvent être actifs ; les budgets d'octets globaux et par snapshot dépendent du
mode. `begin` accepte des `paths` relatifs au ROOT pour ne capturer que certains
fichiers ou répertoires. La réponse indique les limites effectives.

### Snapshots partagés (portée)

Par défaut (`KIMONO_SNAPSHOT_SCOPE=prompt`), un snapshot sert tout un prompt :

- `begin` renvoie votre snapshot vivant (`reused: true`) si le corpus n'a pas
  changé depuis sa capture, pour le même utilisateur, `owner` et `paths`. Tout
  changement (votre modification, celle d'un autre utilisateur, une révision
  publiée, une nouvelle modification préparée dans l'overlay) donne une nouvelle
  capture : « en ouvrir un nouveau pour voir les modifications » reste vrai.
  `fresh: true` capture toujours.
- Un orchestrateur transmet son `snapshotId` aux agents délégués : ils cherchent
  alors dans le même corpus, même si des fichiers changent entre-temps.
- `end` libère (`retained: true`). Un snapshot libéré se ferme seul après
  `KIMONO_SNAPSHOT_IDLE_MS` (120 s par défaut) sans usage ; un snapshot jamais
  terminé par son détenteur se ferme après `KIMONO_SNAPSHOT_HELD_IDLE_MS` (par
  défaut la durée de vie) ; tous se ferment à l'arrêt du serveur. Un snapshot
  remplacé reste lisible par ses détenteurs jusque-là.
- La durée de vie glisse avec l'usage, jusqu'à `KIMONO_SNAPSHOT_MAX_MS` (1 h). À
  la limite de nombre ou d'octets, les snapshots libérés sont fermés d'abord (le
  moins récemment utilisé) ; un `begin` n'échoue que si tous sont en usage.
- Derrière un proxy de confiance (`KIMONO_TRUST_GIT_PROFILE_HEADER=true`, par
  exemple Tatami : une instance par projet pour de nombreux utilisateurs),
  l'en-tête `x-kimono-principal` désigne l'utilisateur ; un snapshot n'est jamais
  partagé entre utilisateurs. `owner` garde son sens (fusion de l'overlay préparé
  de cet utilisateur).

`session` garde un snapshot pour la session du serveur ; `call` rétablit un
snapshot par `begin`/`end` (chaque `end` ferme immédiatement).

### snapshotId facultatif et sessions liées

`snapshotId` est facultatif dans `aikido_search`, `aikido_file`,
`aikido_structure` et l'outil général `aikido`. Kimono le résout dans cet ordre :

1. le `snapshotId` explicite ;
2. la session de travail nommée par l'en-tête `x-kimono-work-session: <label>` ;
3. votre snapshot vivant (portée prompt, ouvert implicitement s'il n'existe pas,
   quelle que soit la valeur de `KIMONO_SNAPSHOT_SCOPE`).

Chaque réponse indique le `snapshotId` utilisé (l'identifiant stable de la
session pour une session liée).

Un orchestrateur (le Core Agent de Tatami) ouvre la session de travail d'une
tâche côté serveur, avec `aikido_snapshot {"operation":"begin","session":"<taskId>","workRoot":"<worktree>"}`,
puis donne à la connexion MCP de chaque agent l'en-tête
`x-kimono-work-session: <taskId>`. Les agents n'appellent alors ni `begin` ni
`end` et omettent `snapshotId`, y compris pour `write` et `checkpoint` (hors d'une
session liée, ces deux-là l'exigent). L'en-tête accepte `^[\w.:-]{1,128}$` ; toute
autre valeur donne HTTP 400. Un label non ouvert donne une erreur d'outil, tout
comme un label ouvert sur plusieurs worktrees : donner alors le `snapshotId` de la
sienne. Quand ROOT est un sous-dossier de son dépôt, `workRoot` est le même
sous-dossier du worktree.

En stdio, où un pont ne peut pas envoyer d'en-têtes HTTP, Kimono lit
`x-kimono-work-session` et `x-kimono-tools` dans `params._meta` de chaque
requête JSON-RPC, sous les mêmes noms et avec les mêmes règles (une valeur
invalide donne une erreur JSON-RPC `InvalidParams`). En HTTP, les en-têtes
restent la source.

Une session de travail appartient à l'identité qui l'a ouverte : le principal de
confiance (`x-kimono-principal`), sinon le jeton de connexion. Un autre principal
qui la rejoint (`begin` avec le même `session`), la nomme dans l'en-tête ou
utilise son identifiant reçoit `403 Forbidden` (HTTP 403 quand l'en-tête nomme
une session déjà ouverte).

`close` et `status` suivent la même règle. `close` avec l'identifiant de session
d'une autre identité reçoit `403 Forbidden` ; `close` par libellé (`session`,
`workRoot` facultatif) ne ferme que les sessions de l'appelant et ignore les
autres sans erreur (`closed: false`) : un nettoyage en fin de tâche, en échec ou
à l'annulation n'échoue jamais et ne révèle pas le libellé d'une autre identité.
`status` ne liste que les sessions et fermetures de l'appelant, plus
`otherSessions`, un compte sans libellé ni chemin. Le bail d'inactivité ferme
toujours toutes les sessions inactives.

Une lecture de session (`aikido_file` `read`, `metadata` et `ranges`) renvoie le
`sha256` de chaque fichier. `write` le reprend comme `base` : si le fichier a
changé entre-temps, il n'est pas écrit et revient dans `conflicts` avec un `error`
(`current: null` s'il a été supprimé) ; le relire avant d'écrire. Modifier ou
supprimer un fichier existant sans `base` est refusé de la même façon. Un nouveau
fichier se passe de `base` ; `null` exige qu'il n'existe pas encore. Les lectures
hors session ne portent pas d'empreinte.

- **Ce qui est lu** : ces lectures comparent les fichiers nommés avec le disque et
  refont la capture quand un éditeur ou Git en a changé un. Les recherches,
  l'arborescence et le graphe gardent la capture jusqu'à la prochaine lecture de
  ce type, écriture, conflit ou `begin`.
- **Lots** : tous les chemins et contenus sont vérifiés avant la première
  écriture ; un seul invalide refuse le lot entier. Un fichier impossible à écrire
  revient ensuite dans `conflicts`, et les autres sont écrits.
- **Plusieurs rédacteurs** : une écriture à la fois par worktree, entre sessions
  et entre serveurs Kimono. Une modification remplace le fichier en une étape et
  garde son mode.
- **Les liens symboliques** du worktree ne sont ni lus ni écrits.
- **Encodage** : un fichier Windows-1252, UTF-16 ou UTF-8 avec BOM garde son
  encodage. Un texte dont un caractère manque à cet encodage est refusé pour ce
  fichier.

`KIMONO_WORK_ROOT_TEMPLATE` (désactivé par défaut) lie `workRoot` à l'appelant,
en défense en profondeur pour les clients qui joignent Kimono sans le relais de
Tatami. On lui donne un chemin absolu contenant `{principal}` et, au besoin,
`{project}`, par exemple `/workspaces/{principal}/.{project}.tasks`. Tout
`workRoot` (session ou vue de travail) doit alors se trouver strictement sous ce
dossier, après le contrôle `KIMONO_WORK_ROOTS` ou worktree Git : `{principal}`
est le `x-kimono-principal` de confiance (obligatoire : un appel sans lui reçoit
403), `{project}` le nom du dossier ROOT. Chacun doit former un seul segment de
`[A-Za-z0-9_.@:-]`, jamais `.` ni `..` ; un modèle invalide arrête le serveur au
démarrage.

### Profils d'outils

`KIMONO_TOOLS=agent|full` (défaut `full`) fixe les outils listés ; l'en-tête
`x-kimono-tools` peut seulement le restreindre (`agent` sur un serveur `full`).
Le profil `agent` liste `aikido_snapshot` (write, checkpoint et close de la
session liée), `aikido_search`, `aikido_structure`, `aikido_file` et
`aikido_graph`. Les outils masqués restent appelables,
comme avec `KIMONO_GENERAL_TOOL=false`.

### Journal d'appels

Chaque appel d'outil ajoute une ligne JSON à `KIMONO_CALL_LOG` (défaut
`$KIMONO_STATE_DIR/calls.jsonl`, sinon `calls.jsonl` dans le dossier de cache de
Kimono ; `KIMONO_CALL_LOG=off` le désactive). Le fichier tourne à 10 Mio et trois
fichiers sont gardés (`calls.jsonl`, `.1`, `.2`). Champs : `ts`, `tool`,
`operation`, `mode`, `ms`, `bytes`, `ok`, `error` (`code`, `message` de 200
caractères au plus, arguments de l'appel et chemins masqués), `session` (label)
et `principal` (empreinte SHA-256 tronquée). Le journal ne contient jamais de
requête, de chemin lu ni de contenu.

`aikido_root` liste ces fonctions dans `capabilities` : `work-session`,
`bound-session`, `tool-profiles`, `call-journal`, puis `code-graph`
(`aikido_graph`), `pack` (`aikido_search pack`) et `graph-impact` (`impact`
avec `tests` et `since`, `orphans`, `cycles`) et `checked-writes` (les lectures de
session donnent `sha256`, l'écriture d'un fichier existant exige `base`).

## Rechercher

`aikido_search` prend en charge les modes `text`, `semantic`, `hybrid`,
`literal`, `regex` et la recherche par vecteur existant. `hybrid` combine les
résultats lexicaux et sémantiques. `aikido` avec `operation: "search"` prend
également en charge ce contrat.

Une seule requête :

```json
{
  "snapshotId":"<snapshot-id>",
  "mode":"hybrid",
  "query":"configuration des snapshots",
  "limit":5
}
```

Ou plusieurs requêtes indépendantes regroupées :

```json
{
  "snapshotId":"<snapshot-id>",
  "mode":"text",
  "queries":["règles d'exclusion","configuration des snapshots","limites de taille"],
  "limit":5,
  "maxBytes":16384
}
```

`queries` accepte de 1 à 20 chaînes, chacune limitée à 8192 octets UTF-8. Les
requêtes d'un lot partagent le snapshot, le mode, les filtres, la limite de
résultats et le budget d'octets. Le serveur les exécute en parallèle, au plus
`KIMONO_SEARCH_BATCH_CONCURRENCY` à la fois (4 par défaut), et les renvoie dans
l'ordre d'entrée. En `mode: "semantic"` ou `"hybrid"`, les vecteurs des requêtes
du lot sont calculés en un seul appel du modèle. La réponse `searches` contient
une entrée par requête renvoyée : `results: []` signifie qu'aucun résultat ne
correspond ; une erreur est indiquée séparément et n'interrompt pas les autres
requêtes.

Par défaut, `detail=compact` renvoie les chemins, les plages de lignes inclusives
et le `snapshotId` :

```json
{
  "results":[
    {"path":"src/index.ts","ranges":[[24,31],[48,50]]}
  ],
  "snapshotId":"<snapshot-id>"
}
```

Les résultats compacts ne contiennent pas de texte source. `detail=locations`
ajoute les diagnostics de recherche ; `detail=excerpts` inclut explicitement
des extraits pour le diagnostic.

Par défaut, une réponse de recherche est limitée à 16 Kio de JSON sérialisé.
Pour une recherche unique, le budget est configurable de 2048 octets à 256 Kio ;
un lot exige au moins 4096 octets. Chaque requête d'un lot reçoit la même part
du budget (au moins 2048 octets) : un premier résultat volumineux ne prive plus
les suivants. Si tous les résultats ne tiennent pas, le lot renvoie les premiers
dans l'ordre d'entrée et `nextQuery`, l'index de la prochaine requête à
reprendre (indexation à partir de zéro) avec le même snapshot et les mêmes
options. Si une recherche individuelle omet des résultats, son indicateur
`truncated` s'applique à cette requête ; affiner la recherche ou ajuster son
budget. La reprise d'un lot ne récupère pas les résultats omis d'une requête
déjà exécutée.

### Classement

Les recherches `text`, `semantic` et `hybrid` partagent un classement
déterministe (`src/scoring.ts`). Aucun modèle n'est appelé en dehors de
l'embedding de la requête.

1. **Listes.** La branche texte est ordonnée par son score texte (couverture des
   termes pondérée par leur fréquence documentaire, expression exacte, titre,
   intertitre, chemin, identifiants). La branche sémantique est redécoupée en une
   liste par profil d'embedding (fichiers de code, autres fichiers) quand l'index
   en a deux : un passage de documentation ne gagne plus une égalité grâce au nom
   de son fichier.
2. **Fusion (D1).** Fusion par rangs réciproques pondérée, `w / (60 + rang)` par
   liste. Une ligne texte située dans un passage sémantique rejoint ce passage.
   En mode `text`, le score texte reste la base.
3. **Structure (D0).** Le score de base est multiplié par :
   - le **rôle du fichier** selon la cible de la requête : une requête qui cite
     des identifiants ou des mots de code (`function`, `calls`, `implémentée`…)
     vise le code, une requête qui cite la documentation (`docs`, `readme`,
     `guide`…) vise les documents, les autres sont ouvertes. Tests, fichiers
     générés, barrels, configuration, documents et fichiers de version
     (`CHANGELOG`, notices, fichiers de verrou) pèsent moins que le code source,
     sauf si la requête les nomme (`tests`, `changelog`…) ;
   - l'**emplacement des termes** : `1 + emplacement`, où chaque terme de la
     requête compte selon l'endroit où il apparaît — nom de symbole 1,
     signature 0,7, intertitre Markdown 0,6, docstring 0,5, corps ou prose 0,3,
     commentaire 0. Un passage dont les termes ne figurent que dans des messages
     (chaînes de plusieurs mots, logs, libellés d'interface) prend −0,3 ; une
     chaîne d'un seul mot comme `'SIGTERM'` compte comme du code ;
   - pour les **requêtes d'usage** (« qui appelle X », « quels fichiers
     utilisent X », « which modules depend on x.ts »), l'identifiant est aussi
     cherché seul, une ligne qui l'appelle, l'importe ou le cite compte comme un
     nom de symbole, et le passage ou le fichier qui le définit est divisé par
     deux ;
   - la **centralité** dans le graphe, `1 + 0,1 × log(1 + backlinks) / log(33)`,
     quand un graphe de code du snapshot fournit déjà le nombre de backlinks :
     dès qu'`aikido_graph` (ou `expand=graph`, `pack`) a construit le graphe
     d'un snapshot, ses recherches en tiennent compte jusqu'à sa fermeture ; une
     recherche ne construit jamais de graphe.
   Les relations du vocabulaire projet (`is_a`, `see_also`) restent dans le
   score texte avec `0,4 × poids` (0,5 à un saut, 0,25 à deux) au lieu d'être
   écartées.
4. **Diversité (D3).** Un passage par symbole ; le n-ième passage d'un fichier
   est divisé par `1 + 0,5 n`.

La décomposition du score (`scoreDetails` : critères texte, `fusion`, `role`,
`roleMultiplier`, `location`, `structure`, `ontology`, `usage`, `centrality`,
`documentMultiplier`) apparaît avec `detail=locations`, pour le meilleur passage
de chaque fichier, et avec `detail=excerpts`, pour chaque passage. Seuls les
champs non nuls sont donnés, arrondis à trois décimales ; un multiplicateur
neutre (1) est omis. Le format `compact` ne la contient pas. Les métadonnées de
la recherche donnent la cible de la requête et le classement appliqué.

Les poids ont été calibrés une fois sur le benchmark code-graph (28 cas FR/EN,
`benchmarks/results/code-graph-k5.md`) et restent fixes à l'exécution. Ils sont
peu nombreux et ronds : l'optimum mesuré ne bougeait que d'un ou deux cas entre
valeurs voisines.

Le vecteur de la requête est réutilisé d'un snapshot à l'autre (LRU du
processus, clé modèle et texte, 256 entrées). Avec deux profils d'embedding
(`auto-speed` sur un dépôt mixte), chaque profil calcule le vecteur une fois avec
son propre modèle puis cherche par vecteur ; leurs listes sont fusionnées par rang
seul, sans départage par nom de fichier.

### Reranker optionnel (D2)

Un cross-encoder peut réordonner la tête du classement D0. Il est **désactivé
par défaut** et Kimono n'inclut aucun modèle de reranking.

- **Modèle.** `bge-reranker-v2-m3` (politique `rerank`) : l'export ONNX int8
  `onnx-community/bge-reranker-v2-m3-ONNX` à une révision figée (571 Mo, environ
  1,5 Go de RAM pendant le calcul), issu de
  [BAAI/bge-reranker-v2-m3](https://huggingface.co/BAAI/bge-reranker-v2-m3),
  licence Apache-2.0. Vous le téléchargez, sous votre responsabilité, avec
  `aikido_models install` (`model: "rerank"` ou `"bge-reranker-v2-m3"`,
  `confirmed: true`) ; les fichiers sont vérifiés par taille et SHA-256 figés.
  Un reranker n'est pas un modèle d'embedding : il n'apparaît jamais dans les
  politiques d'embedding. `aikido_models status` les liste sous `rerankers`,
  avec licence, fiche du modèle, taille de téléchargement et état installé.
- **Activation.** `"rerank": true` sur un `aikido_search` (`text`, `semantic`
  ou `hybrid` avec une `query` ; refusé avec `literal`, `regex` ou un
  `vector`), ou `KIMONO_SEMANTIC_RERANK=true` pour toutes ces recherches du
  serveur (`false` ou absente : désactivé). L'option de la recherche l'emporte
  sur la variable, dans les deux sens.
- **Garde-fous.** Seuls les 20 premiers passages D0 sont évalués
  (`KIMONO_SEMANTIC_RERANK_CANDIDATES`, 1 à 20) ; chaque passage est son chemin
  et son extrait coupés à 128 tokens (`KIMONO_SEMANTIC_RERANK_TOKENS`, 16 à
  256), la requête à 64 ; l'étape entière a un budget de 2 500 ms
  (`KIMONO_SEMANTIC_RERANK_BUDGET_MS`). Le calcul tourne dans
  `kimono-semantic --rerank` sur CPU (`KIMONO_SEMANTIC_RERANK_DEVICE=coreml` ou
  `cuda` pour essayer un autre fournisseur), un processus persistant par modèle,
  chargé à la première recherche.
- **Ordre.** Le lot est classé par `1 / (10 + rang D0) + 1 / (10 + rang
  cross-encoder)`, égalités dans l'ordre D0, puis la diversité (D3) est
  réappliquée. Le cross-encoder seul classait le code moins bien que D0. Avec
  `detail=locations`, `scoreDetails` donne `rerank` (score du cross-encoder, 0
  à 1), `rerankRank`, `d0` et `d0Rank`.
- **Ce que dit la réponse.** À tous les niveaux de détail, `rerank` donne
  `status` (`applied`, `model-missing`, `timeout`, `busy`, `error`,
  `skipped`), `model`, `ms`, et soit `candidates` et `firstFromRank` (rang D0
  du passage désormais premier), soit `order: "D0"` avec une `reason`. Il est
  absent quand le reranker n'a pas été demandé.
- **Jamais d'échec.** Modèle absent, erreur du processus ou budget dépassé :
  l'ordre D0 est renvoyé tel quel et `rerank` dit pourquoi
  (`reason: "install: aikido_models install …"`, `budget 2500 ms exceeded`…).
  La première recherche après le démarrage charge aussi le modèle et dépasse
  en général le budget.
- **Cache.** Les recherches de snapshot sont mises en cache par réglage du
  reranker (activé ou non, modèle, garde-fous). Un résultat dégradé (délai
  dépassé, modèle absent, file pleine, erreur) n'est jamais mis en cache : la
  recherche identique suivante retente le reranker.
- **Valeur mesurée.** Sur le benchmark code-graph (`benchmarks/results/code-graph-k9.md`),
  aucun gain réel au rang 1 sur le code : hit@1 10 → 9 (text), 17 → 16
  (semantic), 15 → 16 (hybrid) sur 28, l'anglais perdant 1 à 3 cas par mode.
  Le français et la prose gagnent : hit@1 hybrid en français 4 → 7,
  EnterpriseRAG semantic 1 → 3 sur 29. Coût : +550 à 750 ms médians par
  recherche sur CPU (p95 0,8 s sur le code, 1,9 s sur de longs documents),
  environ 1,5 Go de RAM. À activer pour un corpus en français ou de prose, pas
  pour du code. Rejouer avec `scripts/bench-code-graph.mjs --rerank --warmup` :
  il ajoute la latence p95 et la présence d'un fichier attendu dans le lot
  reclassé. Le reranker a besoin d'ONNX Runtime : définir `ORT_DYLIB_PATH`
  comme pour la commande de banc de `docs/benchmark-database.md`.

## Lire les passages sélectionnés

Regrouper les plages pertinentes obtenues par recherche dans un seul appel
`aikido_file` :

```json
{
  "operation":"ranges",
  "snapshotId":"<snapshot-id>",
  "contextLines":1,
  "ranges":[
    {"path":"src/index.ts","startLine":24,"endLine":31},
    {"path":"src/config.ts","startLine":90,"endLine":95}
  ],
  "maxBytes":16384
}
```

Les plages sont inclusives et numérotées à partir de 1. Jusqu'à 50 plages
peuvent être demandées dans plusieurs fichiers ; les plages qui se chevauchent
ou sont adjacentes sont fusionnées dans chaque fichier. `contextLines` accepte
de 0 à 20 lignes et vaut 0 par défaut. Si le budget tronque la réponse, le champ
`remaining` indique les plages non retournées. Les chemins inconnus ou illisibles
sont indiqués dans `errors`.

Autres opérations de lecture :

```json
{"operation":"metadata","snapshotId":"<snapshot-id>","path":"src/index.ts"}
{"operation":"outline","snapshotId":"<snapshot-id>","path":"docs/guide.md"}
{"operation":"read","snapshotId":"<snapshot-id>","path":"docs/guide.md","section":"Configuration"}
{"operation":"read","snapshotId":"<snapshot-id>","path":"src/index.ts","startLine":24,"endLine":31}
```

Les numéros de lignes commencent à 1. `outline` renvoie les titres Markdown et
leurs plages. La lecture d'une section inclut ses sous-sections jusqu'au titre
suivant de même niveau ou de niveau supérieur. La lecture complète d'un fichier
est explicite ; elle n'est jamais un repli automatique de la recherche. En cas
de troncature, suivre `nextLine` et `remaining`.

## Graphe du code

`aikido_graph` répond à partir du graphe du code d'un snapshot : un graphe par
snapshot (`snapshotId` explicite, sinon la session liée, sinon votre snapshot
vivant), construit par la commande native `analyze` (symboles, imports, liens et
appels) et tenu à jour par `aikido_index update`. Les exclusions de Kimono
s'appliquent : fichiers cachés, secrets et ignorés ne sont jamais des nœuds, des
liens ni des rétroliens.

| Opération | Entrée | Réponse |
|---|---|---|
| `tree` | `path` (dossier, ROOT par défaut), `depth`, `maxFiles` | `graphResult` de tatami-views + `snapshotId` |
| `focus` | `path` (fichier pivot), `depth`, `maxFiles` (plafonds 2/50) | `focusResult` de tatami-views + `snapshotId` |
| `find` | `query`, `limit` (ou `maxFiles`, 20 par défaut) | `searchResult` de tatami-views : un tableau nu `[{path,name}]` |
| `links` | `path` : fichier, `dossier/` ou `fichier#Symbole` | `{path, edges, truncated}` : arêtes sortantes typées |
| `backlinks` | `path` | `{path, edges, truncated}` : arêtes entrantes typées (un fichier inclut ses symboles) |
| `broken` | `path` (dossier) | `{root, nodes, excluded?, truncated}` : fichiers aux références cassées ; `excluded` liste les fichiers dont les seuls liens non résolus visent des cibles exclues |
| `impact` | `path`, `depth`, `maxFiles` ; `since` | `{target, nodes:[{id,depth,edge,weak?,to?}], tests:[{path,depth,weak?}], sure, truncated, limits}` : qui en dépend, et les fichiers de test atteints |
| `orphans` | `path` (dossier), `type`, `maxFiles` | `{root, nodes, total, truncated, limits}` : documents que rien ne référence, points d'entrée exceptés |
| `cycles` | `path` (dossier), `edge` (défaut `imports`), `maxFiles` | `{root, cycles:[{size,files,path}], total, truncated, limits}` : cycles de dépendances entre fichiers |
| `concept` | `query` (terme du glossaire) | concepts, symboles et fichiers classés qui l'implémentent |
| `vocabulary` | `query` (filtre sur le nom et les alias), `maxFiles` (100 par page), `offset` | `{concepts:[{id,term,aliases,definition,parents,seeAlso,path,line}], total, offset, next?, sources}` : le vocabulaire du projet, page par page, sans construire le graphe du code |

Dans `tree` et `focus`, un appel sûr vers un autre fichier compte comme un lien : le
job d'un programme COBOL apparaît à côté de lui, alors que rien n'est importé entre
eux. Dans `impact`, `to` donne, au-delà du niveau 1, les fichiers du niveau précédent
dont le nœud dépend. Un fichier atteint en entier est listé une fois, sans ses propres
symboles ; ceux qui appellent un programme dépendent aussi de ses paragraphes ; et
quand `maxFiles` est court, les nouveaux fichiers passent avant d'autres symboles du
même fichier.

Les limites sont plafonnées à une profondeur de 2 et 100 fichiers (`focus` : 50) ;
une valeur plus grande est ramenée au plafond, pas refusée. `type` garde les nœuds
d'un type de l'ontologie et de ses sous-types (`code`, `documents`, `function`,
`class`…) ; `edge` garde des types d'arêtes (`imports`, `includes`, `links_to`,
`contains`, `defines`, `calls`, `mentions`). Chaque arête typée porte sa
`confidence` (`explicit`, `import`, `local`, `name`) ; une arête `name` (appel
reconnu par son seul nom, mention) porte toujours `weak: true` et ne compte jamais
comme sûre : `impact` marque `weak` les nœuds atteints par l'une d'elles et compte
les autres dans `sure`. Dans `tree` et `focus`, `weakLinks` et `weakBacklinks`
listent les liens d'un nœud qu'aucune arête sûre ne porte, hors mentions. Les
réponses `concept` sont des indices tirés des noms, pas des preuves.

Les langages mainframe, IBM i et 4GL nomment programmes et membres sans chemin.
Quand plusieurs fichiers répondent, chacun reçoit un lien `weak` ; au-delà de 8
fichiers du même nom, l'appel reste non résolu, comme dans les autres langages. Un
fichier dont le nom contient un `#` est hors du graphe, car les identifiants de
symboles utilisent ce signe : `tree` le liste dans `leftOut`, et la recherche le
lit toujours. Un fichier sur lequel l'analyseur plante ou dépasse son délai y figure
aussi : il reste dans le graphe sans ses symboles ni ses liens, et il est relu quand
il change ou quand le graphe est reconstruit. `focus`, `links`, `backlinks` et
`impact` donnent `leftOut` quand leur cible est un tel fichier.

Un nom importé d'un module absent du projet ne donne pas d'appel sûr. Quand un seul
symbole du projet porte ce nom, l'appel est `weak` : c'est le cas des fonctions
importées d'un autre paquet du dépôt par son nom de paquet.

Cibles cassées et cibles exclues : `broken` ne garde que les cibles réellement
absentes. Un lien explicite non résolu dont la cible existe sur le disque mais
reste hors du corpus passe dans une liste facultative `excluded` du nœud
(`tree`, `focus`, `broken`), sous la forme `{path, reason}` : `ignored`
(.gitignore, `.git/info/exclude`), `policy` (secrets, fichiers temporaires,
`exclude`/`include` de la configuration, dossiers exclus comme `node_modules/`),
`hidden` (un segment commençant par `.`) ou `snapshot` (existe et visible, mais
hors du snapshot, par exemple restreint par `paths`). Les cibles `hidden` et
`policy` par règle de chemin ne sont jamais cherchées sur le disque. Les autres
sont vérifiées sur l'arbre source du snapshot (le worktree d'une vue de travail,
sinon ROOT) : les liens symboliques sont résolus et un chemin qui sort de ROOT
n'est jamais déclaré existant, donc un lien symbolique qui s'échappe de ROOT
reste cassé ; un lien écrit avec `..` au-delà de ROOT n'est dans aucune des deux
listes. Les réponses sont mises en cache par snapshot. `excluded` n'est présent
que s'il n'est pas vide : les formes tatami-views restent inchangées sinon.

`impact` avec `since` (un `snapshotId` antérieur encore ouvert ou en cache, ou
une révision git : branche, tag, commit, `HEAD~n`) dit ce qui a changé et ce que
cela touche : `changes` liste les fichiers et symboles (`chemin#Nom`) ajoutés,
supprimés et modifiés, et les arêtes ajoutées et supprimées, chaque liste bornée
par `maxFiles` (`changes.truncated`). Avec une révision, le dépôt qui contient
`path` (ROOT par défaut) est comparé blob par blob au contenu du snapshot, les
versions antérieures sont analysées à nouveau et `revision` donne le commit ;
`path` restreint aussi le différentiel. Un symbole modifié amorce l'impact comme
sûr, un fichier modifié comme faible (ses importateurs n'utilisent peut-être pas
le changement) ; les utilisateurs de fichiers et symboles supprimés viennent des
références qui ne se résolvent plus. `tests` liste les fichiers de test atteints,
sûrs d'abord : ce qu'il faut relancer. Sans `KIMONO_WATCH`, le graphe partagé suit
`aikido_index update` ; avec `KIMONO_WATCH=true`, les fichiers modifiés de ROOT le
font avancer dès leur enregistrement. Le watcher démarre avec le serveur (stdio
ou HTTP) et s'arrête à son arrêt. Le graphe d'un snapshot est libéré à sa
fermeture.

`orphans` écarte les points d'entrée usuels (tests, `index.*`, `main.*`, `cli.*`,
README et CHANGELOG, configurations, `scripts/`, `bin/`, exemples, benchmarks,
fixtures). `cycles` ne suit que les arêtes sûres ; chaque cycle donne ses fichiers
et une boucle concrète.

## Contexte en un appel : `pack`

`aikido_search` avec `pack: true` et une seule `query` rend, dans `maxBytes`
(16384 par défaut), ce qu'un agent rassemble sinon avec une recherche, un
`outline` et une ou deux lectures de plages :

```json
{"query":"helper","via":"symbol","items":[{"path":"src/b.ts","lines":[1,3],
 "symbol":"helper","kind":"function","signature":"function helper(x: number)",
 "calledBy":[{"id":"src/a.ts#run"},{"id":"src/d.ts#loose","weak":true}],
 "text":"export function helper(x: number) {\n  return x;\n}"}],
 "others":[{"path":"docs/b.md","ranges":[[4,4]]}],
 "neighbors":{"src/b.ts":{"backlinks":["docs/index.md","src/a.ts"]}},
 "more":[{"path":"src/big.ts","startLine":122,"endLine":303}],
 "truncated":false,"snapshotId":"…"}
```

- `via` : `symbol` (la requête est `chemin#Nom` ou un identifiant de symboles
  indexés), `file` (un chemin de fichier : ses symboles de premier niveau) ou
  `search` (une question, cherchée en `mode`, `text` par défaut, avec les filtres
  habituels).
- `items` (6 par défaut, `limit`) : un résultat par fichier d'abord, puis les
  suivants. Un résultat reçoit son symbole englobant s'il fait au plus 30 lignes,
  sinon une fenêtre autour (`symbolLines` donne le symbole). `calls` et
  `calledBy` listent jusqu'à 8 symboles ; les arêtes par nom seul sont `weak`.
  `textLines` est présent quand seule une partie de `lines` tient.
- `others` : les résultats suivants, classés, sans texte ; `neighbors` : liens et
  rétroliens directs des fichiers des items ; `more` : plages qui n'ont pas tenu,
  prêtes pour un appel `aikido_file` ranges.
- Ordre du budget : voisins, listes d'appels, `others`, puis items de fin sont
  retirés avant tout texte ; les textes sont coupés par moitiés. `pack` refuse
  `queries`, `vector`, `detail`, `contextLines`, `snap` et `expand`.

## Filtres et limites du corpus

Les filtres sont appliqués avant la limite de résultats. `pathPrefix` sélectionne
un fichier relatif ou un sous-arbre de répertoire ; ce n'est pas un motif glob.
En mode AI-KIDO, `scope=memory` sélectionne la base de connaissances et
`scope=code` son complément. Les filtres `kind`, `type` et extension restreignent
les documents éligibles ; `type` prend un type du registre `ontology/1` et
inclut ses sous-types. Les opérations de liste `aikido` acceptent des filtres
et une pagination ; suivre `nextOffset`.

Les `.gitignore` racine et imbriqués et les exclusions intégrées s'appliquent à
la découverte, aux snapshots, à la recherche et à la lecture. Aucun chemin hors
du ROOT n'est accepté. Les identifiants secrets, les dépendances, les répertoires
de build/cache et les liens symboliques sont exclus. Voir le [guide RAG local](local-rag.fr.md)
pour la politique de corpus et les limites de fichiers.

## Conseils pour les clients

Les clients doivent vérifier `isError` dans la réponse MCP, analyser le JSON,
conserver `snapshotId`, `truncated`, `nextQuery`, `nextLine` et `remaining`, et
ne récupérer le texte complet que pour les passages sélectionnés. Regrouper les
requêtes et lectures indépendantes réduit les allers-retours. Les résultats
observés en entrée Copilot et temps écoulé figurent dans le
[benchmark actuel](../benchmarks/results/current.md).

### Cache des recherches par snapshot

Chaque snapshot immuable possède un cache mémoire borné à 128 entrées et 8 Mio
de clés/résultats sérialisés, avec éviction des moins récemment utilisées.
Les recherches identiques en cours partagent un calcul. La clé inclut requête
ou vecteur, mode, modèle, filtres, limite et enrichissement ; les résultats
bruts sont réutilisés entre formats de réponse et budgets de sortie.
Erreurs, résultats partiels et états non prêts ne sont pas conservés.
Si les calculs en cours occupent la capacité, les requêtes distinctes
supplémentaires s'exécutent sans cache : ce n'est pas un pool de concurrence.
La fermeture ou la destruction d'un snapshot expiré vide son cache après les
appels actifs, sans TTL supplémentaire par résultat ni stockage disque.
