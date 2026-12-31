# Guide RAG local

[English version](local-rag.md) · [README du projet](../README.fr.md)

Ce guide décrit les modes disponibles, les fichiers indexés et la configuration
d'un client MCP.

## Choisir un mode

| Mode | À choisir pour | Corpus |
| --- | --- | --- |
| `rag` (défaut) | Rechercher dans le code et la documentation d'un projet courant | Code, documentation, texte Office/PDF et métadonnées des fichiers ; aucune structure AI-KIDO requise |
| `aikido` | Exploiter une base de connaissances AI-KIDO existante | Nécessite `.aikido/index.md` ou `index.md` dans le ROOT configuré |

RAG effectue une recherche locale. Kimono découvre les fichiers éligibles, crée
des index lexicaux et sémantiques et expose des outils MCP de recherche et de
lecture. Il n'écrit dans le projet que par une publication explicite
d'`aikido_collaboration` (`publish` ou `sync`) ; il ne synchronise jamais le
ROOT depuis un dépôt Git distant (la synchronisation `aikido_git` est réservée
au mode AI-KIDO).

Dans les deux modes, la collaboration porte les mêmes fichiers que l'index :
tout fichier texte UTF-8 accepté par les `extensions` et `filenames` du corpus
(la liste RAG en mode RAG), hors chemins sensibles et originaux Office/PDF. Les
fichiers binaires ou non UTF-8 restent hors collaboration. Aucun plafond global
de fichiers ou d'octets n'est propre à la collaboration : `maxFiles`,
`maxCorpusBytes` et `maxFileBytes` du corpus s'appliquent.

Le mode AI-KIDO ajoute la découverte structurée des connaissances et leur
activation, ainsi que les opérations explicites de publication, comparaison et
synchronisation Git existantes. Elles ne sont exécutées que sur demande.
Kimono n'est ni un éditeur, ni une interface de chat, ni un agent de
programmation autonome, ni un outil de commit/push Git.

Configurer le mode du corpus dans le client ou le serveur :

| Client | RAG | AI-KIDO |
| --- | --- | --- |
| VS Code | `kimono.corpusMode: "rag"` (défaut) | `kimono.corpusMode: "aikido"` |
| Environnement | `KIMONO_CORPUS_MODE=rag` (défaut) | `KIMONO_CORPUS_MODE=aikido` |
| CLI | `--corpus-mode rag` (défaut) | `--corpus-mode aikido` |

La présence d'un index AI-KIDO dans le dépôt ne change pas automatiquement le
mode.

## Fichiers indexés

Kimono indexe les contenus texte correspondant à la liste d'extensions du mode.
RAG prend en charge des formats courants de code, documentation, build et
configuration, notamment TypeScript/JavaScript, Python, Java, Go, Rust, PHP,
C/C++, C#, Swift, SQL, HTML/CSS et shell, ainsi que les langages mainframe,
IBM i et 4GL : COBOL, JCL, PL/I, assembleur, REXX, Natural, RPG, CL, SAS,
Informix et Progress 4GL, ABAP, PL/SQL, PowerBuilder, Visual Basic 6 et FoxPro
([`src/legacy-languages.ts`](../src/legacy-languages.ts)). Un membre exporté
sans extension n'est pas reconnu : nommez-le `PAYROLL.cbl`, `PAYJOB.jcl`.
La liste AI-KIDO est plus limitée et
orientée documentation. Les valeurs exactes se trouvent dans
[`src/corpus-config.ts`](../src/corpus-config.ts).

Les deux modes respectent les `.gitignore` racine et imbriqués. Dépendances,
sorties de build, caches, répertoires de secrets et liens symboliques sont
exclus. Les exclusions intégrées ne peuvent pas être annulées par
un motif d'inclusion. Kimono ne recherche pas les secrets dans les contenus :
vérifier les fichiers du corpus avant l'indexation.

### Documents Office et PDF

| Format | Représentation recherchable |
| --- | --- |
| `.xlsx` | Une ligne de feuille remplie par ligne de texte, avec le nom de feuille et les adresses A1, par exemple `Coûts!A5=Budget \| B5=42`. Extraction des chaînes partagées, chaînes inline et valeurs enregistrées ; les formules sans résultat restent du texte de formule. |
| `.docx` | Paragraphes dans l'ordre du document, y compris le texte des cellules des tableaux. |
| `.pptx` | Paragraphes et cellules des tableaux dans l'ordre des diapositives, préfixés par `Slide N:`. Les notes du présentateur et le texte dans les images ne sont pas extraits. |
| `.pdf` | Texte extrait dans l'ordre de lecture par `pdftotext` de Poppler. |

Ces formats sont activés par défaut en RAG. En mode AI-KIDO, leur extraction
est activée explicitement dans la configuration `extensions` de l'hôte.
L'extraction Office s'exécute localement dans Node.js, sans exécuter de formule
ni de macro. Le PDF nécessite `pdftotext` dans le PATH du serveur. Docker inclut
Poppler ; pour un serveur natif ou un hôte d'extension, utiliser
`brew install poppler` sur macOS ou `sudo apt-get install poppler-utils` sur
Debian/Ubuntu. Les PDF numérisés nécessitent un OCR hors Kimono pour rechercher
leur contenu.

Les archives et le texte extrait sont bornés. `maxFileBytes` limite le document
source et son texte extrait ; les archives Office sont aussi limitées à 32 Mio
décompressés et 4 096 entrées. Les numéros de lignes désignent la représentation
extraite. Les snapshots figent ce texte sans modifier les originaux. Les
originaux Office/PDF sont exclus de la publication textuelle et de la
synchronisation distante AI-KIDO.

### Métadonnées lorsque le contenu est indisponible

En RAG, un fichier reste trouvable si son extension n'est pas prise en charge
ou si son contenu est binaire, trop volumineux, illisible ou impossible à
extraire. Kimono indexe le nom, le chemin relatif au ROOT, l'extension, la taille
et la date de dernière modification disponibles. Les résultats portent
`contentStatus: "metadata-only"` ; les lectures renvoient explicitement les
métadonnées et la raison, pas un faux contenu documentaire. Ces métadonnées sont
conservées dans les snapshots et indexées en recherche lexicale et sémantique.
Les valeurs système indisponibles sont signalées comme telles.

Les échecs de lecture du contenu sont tracés sur stderr et dans l'état du corpus
(`metadataOnly`, `skipped`, `skippedFiles`). Les chemins exclus, fichiers ignorés,
secrets et liens symboliques ne sont pas catalogués. `extensions` sélectionne
les contenus à lire ; `include`/`exclude` contrôle les chemins qui peuvent
apparaître. AI-KIDO conserve sa liste de fichiers plus restreinte.
Si un passage ne peut pas être vectorisé, `skippedChunks` le signale et la base
de l'index sémantique est marquée partielle ; la recherche lexicale et les
métadonnées restent disponibles.

L'indexation et la création des embeddings s'exécutent localement avec le moteur
lexical intégré et le modèle d'embeddings multilingue. Aucune API d'embeddings
externe n'est appelée. Le client de chat peut néanmoins transmettre les extraits
retournés par MCP au fournisseur de modèle qu'il utilise. L'indexation locale
ne garantit donc pas que toutes les données restent sur l'appareil.

## Modèles d'embedding et Auto

Le panneau utilise `aikido_models` sur le serveur effectif. `status` expose
politique demandée/active, composition du corpus, modèles manquants, révisions,
licences, tailles des téléchargements et RAM estimée. Aucun téléchargement implicite.

| Politique | Compromis d'indexation |
| --- | --- |
| `auto-balanced` | Recommandé pour les nouveaux ROOT gérés : code statique, documents multilingues E5 |
| `auto-speed` | Code et documents multilingues statiques rapides ; téléchargement plus volumineux |
| `code` | Modèle code statique pour tous les fichiers ; pertinence documentaire non garantie |
| `multilingual-fast` | Statique multilingue rapide pour tous les fichiers ; téléchargement ~531 Mo |
| `e5` | Modèle contextuel multilingue livré ; indexation plus lente, choix manuel conservé |

Les modèles statiques utilisent lookup/moyenne/L2 Model2Vec, sans transformer,
avec passages de 750 caractères et poids partagés, sans troncature des tokens.
La table multilingue FP32 occupe ~489 Mio hors tokenizer/index. La vitesse ne
garantit pas la pertinence ; quelques contrôles FR/EN ne constituent pas un
benchmark qualitatif. Auto suit la nature des contenus et vérifie les ressources,
sans seuil de taille universel prétendant choisir une meilleure qualité.

Après accord humain explicite sur provenance/révision/taille/licence, appeler
`aikido_models` avec `{"operation":"install","model":"code","confirmed":true}`
(ou `multilingual-fast`). Tailles exactes et SHA256 sont vérifiés avant installation
atomique. Aucun corpus n'est envoyé. Confirmer ensuite
`{"operation":"configure","policy":"auto-speed","confirmed":true}`.
Un modèle manquant est signalé, sans substitution silencieuse ; réappliquer après
installation. La configuration reconstruit en arrière-plan des générations isolées,
activées seulement après succès. Un échec conserve ancien choix et ancien index.
Les profils mixtes répartissent les fichiers et fusionnent par rang, jamais leurs
vecteurs. Les snapshots figent leur sélection ; aucun ancien index ne migre implicitement.

`KIMONO_MODELS_DIR` est un cache hôte hors ROOT (`~/.cache/kimono-models` par défaut).
Sous Docker, y monter un volume pour garder les modèles quand le conteneur est recréé
(`KIMONO_MODELS_VOLUME` avec Compose).
`KIMONO_EMBEDDING_POLICY` fixe la politique initiale ; le choix enregistré par ROOT
prime ensuite. Sans cette variable, les déploiements CLI/ONNX existants gardent E5.
Le profil Jina optionnel ci-dessous reste distinct, en attente, et n'est pas
nécessaire aux nouvelles politiques statiques.

## Résultats de recherche

Par défaut, la recherche renvoie un résultat compact : chemins, plages de lignes
et identifiant du snapshot, sans le contenu des fichiers. L'assistant peut
demander explicitement uniquement les lignes utiles. Cela évite de charger dans
la conversation le contenu sans rapport avec la recherche et peut réduire les
allers-retours lorsque les recherches et lectures sont regroupées.

Pour effectuer une recherche en plusieurs étapes de manière cohérente :

1. Démarrer un snapshot avec `aikido_snapshot` (`operation: "begin"`).
2. Rechercher dans ce snapshot avec `aikido_search` ; utiliser `text` pour les
   termes exacts ou `hybrid` pour combiner recherche lexicale et sémantique.
3. Lire les plages utiles en un appel `aikido_file`
   (`operation: "ranges"`).
4. Terminer le snapshot avec `aikido_snapshot` (`operation: "end"`).

Le snapshot maintient la recherche et les lectures sur le même corpus capturé.
Il n'est pas mis à jour quand les fichiers changent ; créer un nouveau snapshot
pour voir les modifications. La [référence de recherche](retrieval.fr.md)
détaille les requêtes, limites et paginations.

### Utilisation des tokens

Le benchmark actuel compare la recherche Copilot standard (`grep`, `glob`,
`view`) au RAG lexical local de Kimono, avec recherches groupées et lectures de
plages de lignes ciblées. Avec Gemini 3.8 Flash dans Copilot CLI 1.0.103, la
recherche dans le dépôt mesure 323 368 → 105 223 tokens d'entrée cumulée
(−67,5 %) et 111,212 → 79,077 secondes (−28,9 %). La préparation d'un plan
d'implémentation `maxDepth` mesure 454 796 → 130 244 tokens d'entrée cumulée
(−71,4 %) et 175,224 → 84,034 secondes (−52,0 %). Voir les
[résultats du benchmark](../benchmarks/results/current.md).

## Moteur d'embedding et mémoire

Par défaut, `KIMONO_SEMANTIC_DEVICE=auto` compare le CPU et chaque fournisseur
CUDA/CoreML disponible au premier usage du modèle par le serveur. Chaque test
s'exécute dans un processus séparé : même modèle local, échauffement avec des
lots courts et longs, puis trois essais identiques courts/longs. Le temps médian
de vectorisation le plus bas détermine le choix. Les processus de test se
terminent avant l'indexation et libèrent leurs sessions de modèle. Un test en
échec ou expiré est signalé explicitement et exclu ; si aucun ne réussit,
l'opération échoue. Chaque test dispose d'un délai maximal de 30 secondes.

Le choix et les mesures sont réutilisés en mémoire pour les opérations et les
snapshots suivants du même processus serveur Kimono. Redémarrer le serveur pour
refaire la mesure après un changement de matériel, de runtime ou de modèle au
même chemin. `aikido_index`, `aikido_embed`, les informations du modèle et le
statut partagé exposent `runtime.executionProvider`, `runtime.benchmarks` et les
paramètres workers/threads/lot. Le panneau affiche le fournisseur choisi et les
temps mesurés.

| Variable d'environnement | Défaut | Signification |
| --- | --- | --- |
| `KIMONO_SEMANTIC_DEVICE` | `auto` | Comparer puis sélectionner, ou imposer `cpu`, `cuda` ou `coreml`. |
| `KIMONO_SEMANTIC_PERSISTENT_WORKER` | `true` | Réutiliser le worker Rust, le modèle chargé et jusqu'à quatre générations d'index en mémoire. `false` restaure un processus par opération. |
| `KIMONO_SEMANTIC_CPU_PERCENT` | `80` | Budget CPU automatique par processus, 1–100 % des CPU disponibles, quotas visibles du conteneur compris. |
| `KIMONO_SEMANTIC_MEMORY_PERCENT` | `80` | Budget estimatif par processus, 1–100 % de la RAM actuellement disponible sur l'hôte/dans le conteneur. |
| `KIMONO_SEMANTIC_WORKERS` | `auto` | Sessions CPU : partie entière du budget CPU / threads, réduite selon la mémoire, minimum 1 et maximum 32. Une session pour les accélérateurs. |
| `KIMONO_SEMANTIC_THREADS` | `auto` | Un thread d'inférence pour privilégier les sessions indépendantes ; réglage explicite 1–32. |
| `KIMONO_SEMANTIC_BATCH` | `auto` | Passages par lot (1–256), selon la mémoire restant après estimation des sessions du modèle. |
| `KIMONO_CODE_PROFILE_ENABLED` | `false` | Activation explicite du profil code expérimental en attente. Laisser désactivé pour éviter un second index/modèle et du travail supplémentaire d'indexation/recherche. |
| `KIMONO_CODE_MODEL_DIR` | non défini | Répertoire ONNX local dédié au code, ignoré sauf si `KIMONO_CODE_PROFILE_ENABLED=true`. Aucun téléchargement implicite. |
| `KIMONO_SEMANTIC_QUERY_CONCURRENCY` | `4` | Requêtes de lecture (search, stats, embed, info, profile) servies en même temps par un worker, 1–64. Elles n'attendent jamais la maintenance de l'index, qui traite une requête à la fois. |
| `KIMONO_SEMANTIC_QUERY_SESSIONS` | `2` (`1` sur accélérateur) | Sessions ONNX réservées au calcul des vecteurs de requête, 1–64, au plus la concurrence des requêtes. Chacune ajoute une session du modèle en mémoire ; un modèle statique (Model2Vec) partage ses poids et l'ignore. |
| `KIMONO_SEMANTIC_QUEUE_LIMIT` | `64` | Requêtes acceptées par voie du worker (lecture, maintenance), en attente ou en cours, 1–4096 ; au-delà, la requête échoue (« queue is full »). |
| `KIMONO_SEARCH_BATCH_CONCURRENCY` | `4` | Requêtes d'un lot `aikido_search` `queries: [...]` exécutées en même temps, 1–20. |
| `KIMONO_GREP_CONCURRENCY` | nombre de CPU (au moins 2) | Processus `fgr` simultanés pour tout le serveur, partagés par tous les clients, sessions et lots, 1–256. |
| `KIMONO_FGR_CONCURRENCY` | `4` | Lots `fgr` d'une même requête littérale exécutés en même temps, 1–16 (dans la limite de `KIMONO_GREP_CONCURRENCY`). |
| `KIMONO_EXPAND_CONCURRENCY` | `8` | Recherches de voisins du graphe en parallèle pour `expand: "graph"`, 1–64. |

### Plusieurs agents sur un même serveur

Un serveur Kimono est conçu pour être interrogé par plusieurs agents et
utilisateurs à la fois (par exemple les sous-agents parallèles d'une session
liée). Chaque pool ci-dessus est partagé par tous les clients du serveur et a
une valeur par défaut bornée :

- chaque modèle a un worker natif persistant. Sa **voie de lecture** sert
  jusqu'à `KIMONO_SEMANTIC_QUERY_CONCURRENCY` lectures à la fois, sur leurs
  propres threads et sessions de requête, en lisant les index chauds sans les
  copier ; sa **voie de maintenance** exécute mises à jour, reconstructions,
  compactage et analyse de code une à une. Une recherche lancée pendant une mise
  à jour répond depuis la génération publiée sans attendre la mise à jour ;
- toutes les sessions partagent le pool global de threads d'ONNX Runtime
  (`KIMONO_SEMANTIC_THREADS`) : des requêtes simultanées ne multiplient pas les
  threads d'inférence ; le modèle chargé, son arène mémoire et les index chauds
  restent résidents pendant toute la vie du worker ;
- annuler une requête (annulation d'index, abandon du client) l'arrête au
  prochain point de contrôle sans redémarrer le worker : les autres requêtes et
  le modèle chargé sont conservés. Un dépassement de délai redémarre toujours le
  worker ;
- les recherches littérales sur un index à jour s'exécutent ensemble ; une mise
  à jour de l'index littéral le tient seule, et chaque processus `fgr` passe par
  `KIMONO_GREP_CONCURRENCY`.

Docker Compose transmet chacune de ces variables (valeur par défaut `auto`).
L'extension VS Code les expose sous `kimono.semanticQueryConcurrency`,
`kimono.semanticQuerySessions`, `kimono.semanticQueueLimit`,
`kimono.searchBatchConcurrency`, `kimono.grepConcurrency` et
`kimono.expandConcurrency`, où `0` garde la valeur par défaut.

Le profil code spécialisé est en attente d'une évaluation de pertinence et de
performance. La seule configuration du répertoire modèle ne le charge pas, ne
crée pas de second index et n'ajoute pas de travail à la recherche. Pour une
évaluation explicite, définir `KIMONO_CODE_PROFILE_ENABLED=true` et pointer
`KIMONO_CODE_MODEL_DIR` vers un bundle local pris en charge. Dans ce mode,
`aikido_index` maintient un index code distinct et la recherche sémantique
interroge les deux index sans mélanger leurs vecteurs. Un bundle natif peut
inclure un modèle local avec `--code-model`.

CUDA nécessite un runtime ONNX contenant ce fournisseur et des pilotes GPU
compatibles ; les bundles Linux/Windows standards contiennent un runtime CPU.
CoreML est testé lorsqu'il est disponible dans le runtime macOS, avec les unités
CPU/GPU activées. Si un fournisseur imposé ne peut pas être enregistré,
l'opération échoue au lieu de basculer silencieusement sur le CPU. Un fournisseur
enregistré et son chronométrage ne prouvent pas l'exécution matérielle sur GPU :
`gpuExecutionVerified` reste à `false`.

L'extension autonome expose `kimono.semanticDevice` ; Tatami Agent expose
`tatami.kimono.semanticDevice`. La valeur par défaut des deux est `auto`.

Les lots triés par longueur alternent travail court et long pour éviter une fin
d'indexation systématiquement plus lente. Une file de résultats bornée applique
une contre-pression et chaque lot vectorisé est inséré directement dans l'index
en mémoire, puis libéré : aucun fichier temporaire de vecteurs n'est écrit et le
disque ne grossit pas pendant l'embedding. La nouvelle génération est écrite une
seule fois à la fin puis publiée atomiquement ; l'ancienne n'est supprimée
qu'après succès. Le hachage du modèle et la sérialisation de l'état sont
effectués en flux, sans copie sérialisée complète. La progression native expose
`batchMs`, affiché comme durée du dernier lot.

Le dimensionnement est recalculé avant chaque opération native ; le cache du
fournisseur ne fige pas les budgets CPU/mémoire. Les valeurs workers/threads/lot
explicites restent possibles ; un nombre explicite de workers ou une taille
de lot qui ne tient pas dans le budget RAM estimé provoque une erreur, sans
réduction silencieuse. Un réglage CPU explicite peut dépasser le pourcentage
automatique. Le minimum est un CPU même si 80 % s'arrondit à zéro.
L'estimation des sessions inclut poids, tokenizer et marge ; celle des lots
inclut états cachés et attention à la limite de tokens du modèle.
`runtime.resources` expose CPU/RAM disponibles, pourcentages, budgets et mémoire
estimée des sessions/lots. Ces estimations ne sont ni des limites OS strictes,
ni une mesure de VRAM GPU : les autres allocations, l'index croissant et les
processus concurrents peuvent nécessiter davantage de mémoire. Les budgets
sont indépendants par processus, sans ordonnanceur commun à l'hôte.
Les workers ONNX ajoutent des sessions ; les workers statiques partagent les poids.
Le modèle reste chargé dans le worker persistant ; jusqu'à quatre générations
d'index récentes restent en mémoire. Leur éviction ou l'arrêt du serveur libère
ces ressources. La taille des index disque augmente avec le nombre de passages.
Définir `KIMONO_SEMANTIC_PERSISTENT_WORKER=false` pour restaurer l'ancien cycle
de vie des sous-processus.

Le statut de `aikido_index` expose séparément le cycle de vie du worker (`starting`,
`ready`, `error`, `restarting`, `stopped`) lorsqu'il existe dans ce processus.
La capture, l'immuabilité et le cycle de vie des snapshots ne changent pas.

La carte d'indexation des panneaux Kimono, Tatami Agent et Tatami Core propose
**Mettre à jour l'index** (incrémental si compatible) et **Reconstruire
entièrement**. La reconstruction demande confirmation et recalcule tous les
vecteurs sémantiques du ROOT connecté en arrière-plan, avec progression en
direct. Sur un serveur partagé, elle concerne tous les utilisateurs de
l'index. L'ancienne génération n'est remplacée qu'après réussite ; sources,
snapshots et index lexical ne sont pas supprimés. Les boutons sont désactivés
pendant l'indexation ou une action du panneau ; une reconstruction demandée au
démarrage du serveur attend la fin de son préchauffage.
Équivalent MCP : `aikido_index` avec
`{"operation":"rebuild","mode":"semantic","background":true}`. La reconstruction
exige le périmètre sémantique complet, sans `paths`. Consulter
`operation:"status"` pour la fin ou une erreur explicite. Déployer le MCP mis à
jour avec les panneaux.

La même carte propose aussi **Arrêter** et **Supprimer l'index**. Arrêter demande
l'annulation de l'indexation en cours ; l'action n'est pas destructive, sans
confirmation, et le statut reste suivi jusqu'à l'arrêt réel du worker. Supprimer
demande confirmation et retire tout l'index sémantique du ROOT connecté ; sources,
snapshots, index lexical et politique d'embedding sont conservés, et l'index est
reconstruit à la prochaine mise à jour. Sur un serveur partagé, les deux actions
concernent tous les utilisateurs de l'index. Équivalents MCP : `aikido_index` avec
`{"operation":"cancel","mode":"semantic"}` et
`{"operation":"reset","mode":"semantic"}` ; les deux répondent immédiatement et
n'acceptent donc pas `background`.

En mode RAG, les contenus `.php`, `.md` et `.txt` rejoignent tous l'index
sémantique multilingue par défaut ; le modèle code facultatif n'est pas
nécessaire. Les définitions PHP (méthodes de classe et traits compris) utilisent
Tree-sitter, comme C/C++, Go, Java, JavaScript, Python, Rust et TypeScript/TSX.
Une grammaire inconnue, une syntaxe invalide ou un fichier de plus de 1 Mio
utilise le découpage par lignes borné. Le `model.json` du modèle peut déclarer
`chunk_chars` (128 à 2048 caractères Unicode), avec 500 par défaut si absent :
le modèle E5 livré conserve donc sa taille actuelle. Cette limite dépend du
profil du modèle, pas de la taille du corpus ni du lot d'embedding. Les lignes
vides restent dans le passage si la place le permet. Les petits fragments
adjacents (moins de 40 % de la limite courante d'un côté ou de l'autre)
partagent un passage si l'ensemble tient dans cette limite ; les
définitions substantielles restent distinctes. Les fins composées uniquement
de délimiteurs sont regroupées ou accompagnées du contexte de la ligne
précédente si la place le permet, au lieu de vectoriser une accolade isolée.
Imports, commentaires, petites déclarations et fichiers de symboles ne sont
pas supprimés. L'ordre source et les lignes de début sont conservés ; la limite
de tokens propre au modèle reste appliquée par le tokenizer. Le plafond en
caractères ne garantit pas l'absence de troncature pour toute langue.
L'introspection expose `passageChars` et `smallFragmentChars` ; ces paramètres
entrent dans l'empreinte de l'index. Le changement de version du
chunker impose une vectorisation sémantique complète à la prochaine mise à
jour, avec conservation de l'ancienne génération jusqu'à publication réussie.

Le worker persistant publie le moteur choisi et ses budgets avant le traitement
des documents, pour les rendre visibles pendant l'indexation. Un échec de lot
est signalé avant la reprise passage par passage, qui peut réduire le débit.
Les tokens du panneau sont une estimation octets UTF-8 / 4, pas le résultat du
tokenizer. Le débit compte les passages, pas les fichiers ni les tokens ;
le temps restant extrapole le travail de vectorisation terminé. Beaucoup de
petits paragraphes ou définitions augmentent le nombre de passages sans
changer les tokens affichés. Pour diagnostiquer une lenteur, relever passages,
moteur, workers/threads/lot, budget mémoire et temps de lot ; utiliser Rust ne
suffit pas à accélérer l'inférence ONNX.

Une recherche sémantique interroge l'index persistant sans synchroniser la
source ni transmettre tous les documents au moteur natif. Utiliser
`aikido_index` pour mettre l'index à jour explicitement. Si le manifeste et le
profil du modèle sont complets et compatibles, une mise à jour transmet au
moteur natif uniquement les documents ajoutés/modifiés et les chemins de
suppression explicites. Un manifeste incomplet ou incompatible déclenche une
mise à jour complète. La validation de la source lit encore les documents pour
recalculer leurs empreintes de contenu. Un nouveau snapshot immuable sans
génération en cache est indexé une seule fois lors de sa première recherche
sémantique.

Les manifestes sans version des versions antérieures à v0.9 sont reconnus après
validation des chemins et empreintes, mais ne permettent pas le raccourci
incrémental. Une mise à jour complète migre vers l'empreinte modèle/chunker
courante et publie la nouvelle génération seulement après réussite, sans
supprimer l'ancienne au préalable. Un JSON invalide, un chemin dangereux ou un
champ de version malformé reste une erreur explicite. Un changement de version
du chunker impose une vectorisation complète unique.

La fraîcheur de l'index utilise un chemin rapide uniquement si le worktree Git
est propre et si HEAD, branche, empreinte de statut et configuration du corpus
correspondent à l'indexation. Sinon, Kimono refait un scan du contenu ; il ne
déduit pas son identité du seul `mtime`. Cette vérification est distincte de la
capture des snapshots, dont la matérialisation immuable et le cycle de vie ne
changent pas.

## Diagnostics en production : aucun historique interne de traces

Kimono n'installe pas d'exporteur de télémétrie, ne conserve pas de traces de
profilage/benchmark et ne crée pas de fichiers de logs.
`KIMONO_LOG_LEVEL=error` est la valeur par défaut, production comprise. Les
détails par fichier et les messages de démarrage nécessitent `debug` ; les
avertissements de contenu indisponible sont limités à 32 raisons distinctes par
processus serveur. Les chemins concernés et compteurs restent dans le statut
du corpus. Activer explicitement `KIMONO_LOG_LEVEL=debug` pour le développement
ou le diagnostic ; l'extension autonome expose `kimono.logLevel`.

La progression native est un pipe interne pour le panneau, pas un journal
persistant. En mode normal, ces événements ne sont pas retransmis sur stderr
du serveur. Les diagnostics natifs sont bornés par opération à 20 lignes de
4 096 caractères plus un résumé d'omission ; debug peut ajouter 20 lignes de
progression. Seule une fin de stderr de 64 K caractères est retenue en mémoire
pour les échecs. Les erreurs restent visibles ; stdout reste réservé aux
résultats MCP/CLI.

Le statut sémantique courant est remplacé atomiquement, au plus toutes les
500 ms pendant la progression, avec mises à jour forcées des phases/fins.
Aucun historique n'est ajouté. Index, snapshots et temporaires d'extraction sont des
données de fonctionnement, pas des
archives d'observabilité. Les temporaires de requête et d'extraction sont
nettoyés en fin normale ou sur erreur ; un arrêt forcé du processus ou de
la machine peut laisser du travail temporaire.

Le service Compose fourni utilise le pilote Docker `local` avec rotation
(`max-size: 5m`, `max-file: 2`), soit environ 10 Mo par conteneur avant
compression/surcharge du pilote, pas un log JSON illimité. Recréer les conteneurs
existants pour appliquer ce réglage. Docker, VS Code ou un autre hôte MCP gère
la conservation extérieure à Kimono ; `docker run` exige ses propres options.

Pour **zéro conservation de logs Docker**, utiliser une surcharge Compose
(Compose 2.24.4+) :

```yaml
services:
  kimono-mcp-server:
    logging: !override
      driver: none
```

Pour un **flux extérieur paramétrable**, remplacer ce bloc, par exemple :

```yaml
services:
  kimono-mcp-server:
    logging: !override
      driver: syslog
      options:
        syslog-address: "${KIMONO_SYSLOG_ADDRESS:?Définir un endpoint syslog extérieur}"
        syslog-format: rfc5424
        mode: non-blocking
        max-buffer-size: "1m"
        cache-disabled: "true"
```

L'opérateur fournit l'endpoint et applique la surcharge avec `docker compose
-f docker-compose.yml -f <surcharge>.yml up -d`. Aucune destination distante n'est
activée automatiquement. `non-blocking` borne le tampon et peut perdre des logs
si le collecteur ne suit pas ; `cache-disabled` désactive le cache local Docker
de double journalisation. Ne pas rediriger stderr vers un fichier sans rotation.

## Installer et connecter

### VS Code et IDE compatibles

Installer [Kimono RAG MCP depuis le Visual Studio
Marketplace](https://marketplace.visualstudio.com/items?itemName=ai-kido.kimono-rag-mcp),
ou télécharger le VSIX correspondant à la plateforme depuis les
[GitHub Releases](https://github.com/lcalmejane/kimono-mcp-server/releases).
L'extension nécessite VS Code 1.106 ou ultérieur et fournit un serveur MCP local
intégré. Les IDE basés sur VS Code peuvent aussi l'utiliser s'ils prennent en
charge les extensions du Visual Studio Marketplace ; la disponibilité dépend
des extensions et du Marketplace configuré par chaque IDE. Accorder la confiance
à l'espace de travail et activer les outils Kimono dans le client MCP.
**Kimono: Open Management Panel** permet de configurer le corpus et de suivre
l'index. Voir le [guide VS Code](../vscode/README.fr.md).

### Serveur Docker

Utiliser [Docker Compose](../README.fr.md#lancer-un-serveur-docker-compose-partagé)
ou l'image Docker publiée pour démarrer un serveur MCP HTTP authentifié. C'est
l'option recommandée lorsque plusieurs clients doivent partager le même corpus
et le même index.

L'image est publiée dans le
[GitHub Container Registry](https://github.com/lcalmejane/kimono-mcp-server/pkgs/container/kimono-mcp-server)
pour Linux AMD64 et ARM64. Le
[workflow de publication](../.github/workflows/publish-container.yml) s'exécute
à chaque tag `v*` et publie le tag de version ainsi que `latest`. Figer le tag
de version pour un déploiement stable ; `latest` suit la dernière version.

### GitHub Copilot cloud agent

GitHub Copilot cloud agent peut se connecter à un serveur MCP HTTP distant.
Pour utiliser l'image publiée, la déployer sur un hôte accessible par GitHub en
HTTPS, y monter ou synchroniser le dépôt à indexer, et définir `AIKIDO_ROOT`
sur ce checkout. L'image GHCR n'est pas un endpoint déjà démarré et un serveur
distant n'accède pas automatiquement à l'espace de travail temporaire de l'agent.

Dans le dépôt, ouvrir **Settings → Copilot → coding agent → MCP configuration**,
configurer l'endpoint HTTPS `/mcp` et enregistrer son jeton dans un secret
Agents nommé `COPILOT_MCP_AUTH_TOKEN` :

```json
{
  "mcpServers": {
    "kimono": {
      "type": "http",
      "url": "https://kimono.example.com/mcp",
      "headers": {
        "Authorization": "Bearer ${COPILOT_MCP_AUTH_TOKEN}"
      },
      "tools": ["aikido_snapshot", "aikido_search", "aikido_file", "aikido_structure", "aikido_index"]
    }
  }
}
```

La configuration MCP permet de n'activer que les outils utiles à l'agent.
L'endpoint doit être accessible depuis GitHub et protégé par HTTPS et
authentification ; Compose local écoute sur loopback et ne peut pas être utilisé
directement par l'agent cloud. Voir le
[guide GitHub de configuration MCP](https://docs.github.com/copilot/how-tos/copilot-on-github/customize-copilot/configure-mcp-servers).

### Serveur natif depuis les sources

Pour démarrer un serveur MCP stdio local sans Docker, compiler le serveur et
les moteurs natifs depuis les sources. Node.js 24 ou ultérieur et Rust/Cargo
sont requis pour les moteurs natifs. Cet exemple cible Linux x64 ; choisir la
cible et la bibliothèque ONNX indiquées dans le `manifest.json` du bundle :

```sh
npm ci
npm run build
npm run bundle:native -- --target linux-x64 --output native-bundles/linux-x64
export FGR_BIN="$PWD/native-bundles/linux-x64/bin/fgr"
export KIMONO_SEMANTIC_BIN="$PWD/native-bundles/linux-x64/bin/kimono-semantic"
export KIMONO_MODEL_DIR="$PWD/native-bundles/linux-x64/model"
export ORT_DYLIB_PATH="$PWD/native-bundles/linux-x64/lib/libonnxruntime.so"
AIKIDO_ROOT=/absolute/path/to/project \
KIMONO_CORPUS_MODE=rag \
node dist/cli.js serve
```

Configurer le client MCP pour lancer cette commande avec le même environnement.
Définir `KIMONO_CORPUS_MODE=aikido` pour une base AI-KIDO. Les intégrations
directes adaptées à certains outils CLI LLM sont prévues dans la roadmap ;
l'utilisation actuelle passe par un client compatible MCP.

## Configurer le corpus

Un hôte ou administrateur de confiance peut fournir un chemin JSON absolu avec
`KIMONO_CONFIG_FILE`, `--config` dans la CLI ou le paramètre VS Code
`kimono.configFile`. Les fichiers de configuration ne sont jamais découverts
automatiquement dans le projet. Redémarrer le serveur après une modification.

```json
{
  "mode": "rag",
  "extensions": [".md", ".ts", ".tsx", ".js", ".py", ".go", ".rs"],
  "include": ["src/**", "docs/**", "README.md"],
  "exclude": ["**/*.generated.*", "**/fixtures/**"],
  "maxFileBytes": 4194304,
  "maxFiles": 100000,
  "maxCorpusBytes": 1073741824
}
```

Tous les champs sont facultatifs. `extensions` remplace la liste d'extensions
par défaut ; `include` et `exclude` sont des motifs glob relatifs au ROOT. Les
règles d'exclusion, `.gitignore` et filtres de sécurité intégrés restent
applicables. Une configuration invalide renvoie une erreur au lieu d'être
ignorée.

Limites RAG par défaut : 4 Mio par fichier, 100 000 fichiers et 1 Gio par
corpus. Un snapshot peut contenir 256 Mio ; jusqu'à 8 snapshots partagent un
budget de 512 Mio et expirent après 15 minutes. Ce sont des limites de
protection, pas des garanties de performance. Les grands index sémantiques
nécessitent du disque, de la mémoire et du temps pour le premier calcul des
embeddings. Restreindre le corpus avant d'augmenter les limites.

## Dépannage

| Problème | Vérification |
| --- | --- |
| Aucun résultat | Vérifier le ROOT, le mode, la liste de fichiers, les règles `.gitignore`, motifs d'inclusion et limites de taille. |
| Erreur de point d'entrée AI-KIDO | Choisir RAG pour un projet courant ou ajouter le point d'entrée AI-KIDO au corpus. |
| Recherche sémantique indisponible | Interroger `aikido_index` avec `operation: "status"` et `mode: "semantic"` ; éviter de répéter à l'identique une recherche en échec. |
| Résultats anciens après modification | Ouvrir un nouveau snapshot ; les snapshots existants restent immuables. |
| Indexation lente ou gourmande en mémoire | Restreindre le corpus ou créer un snapshot ciblé avant d'augmenter les limites. |
| Extension impossible à démarrer | Accorder la confiance à l'espace de travail, consulter la sortie MCP de VS Code et vérifier que l'hôte possède un paquet compatible. |
| Le serveur distant utilise un autre corpus | Le ROOT, le mode et la politique sont configurés sur le serveur distant. |

### Sécurité et limites

Kimono indexe les fichiers autorisés par la politique du corpus ; il n'est ni
un bac à sable, ni un détecteur de secrets, ni un parseur de code, ni un système
de contrôle d'accès. Le client détermine les outils MCP activés et les extraits
envoyés à son fournisseur de modèle. Garder les fichiers de configuration privée
et les caches hors du dépôt.
