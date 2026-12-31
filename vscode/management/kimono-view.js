// Kimono management panel view, shared verbatim by the standalone VS Code extension,
// Tatami Agent and the Tatami Core web UI so every mode shows the same panel.
// Canonical source: kimono-mcp-server/vscode/management/kimono-view.js — keep copies identical.
// Requires KimonoStatus (status-format.js) loaded first.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./status-format.js"));
  else root.KimonoView = factory(root.KimonoStatus);
}(typeof self !== "undefined" ? self : this, function (KimonoStatus) {
  "use strict";

  const strings = {
    en: {
      subtitleRag: "Local project RAG for your coding agents", subtitleAikido: "AI-KIDO knowledge base for your coding agents",
      modeRag: "RAG mode", modeAikido: "AI-KIDO mode",
      statusTitle: "Indexing status · live",
      statusIntro: "Files read, estimated tokens (UTF-8 bytes / 4) and embedded chunks versus totals, published in real time by the Kimono server. When available, worker lifecycle, warm indexes, embedding model, configured CPU budget and estimated memory are shown too. Lexical search works while the semantic index is being built.",
      noIndex: "No index yet. Kimono indexes automatically when an MCP client starts it, or start now.",
      startIndex: "Update index", rebuildIndex: "Rebuild entirely", rebuildHint: "Regenerate all semantic vectors. Sources and snapshots are unchanged; the previous generation is kept until success.", indexing: "Indexing…", refresh: "Refresh", progressOf: "{name} indexing progress",
      stopIndex: "Stop indexing", stopHint: "Interrupt the running indexation. The previous index is kept and a later update resumes from it.",
      resetIndex: "Delete semantic index", resetHint: "Delete every semantic vector generation. Sources, snapshots, text search and the chosen embedding policy are kept; the index is rebuilt on the next update.",
      searchTitle: "Test a search",
      searchIntro: "Query Kimono exactly as an agent would. All modes share one snapshot; latency is measured from {origin}. Nothing in your project is modified.",
      searchNote: "Enriched text splits phrases and uses the repository glossaries; exact text keeps the whole phrase. While the semantic index is being built, text search stays available and semantic search reports its state.",
      folder: "Folder", modes: "Modes", limit: "Results per mode", kind: "Knowledge type", repository: "Repository", allRepositories: "All repositories", rootRepository: "ROOT only", query: "Query",
      expected: "Expected documents", expectedHint: "(optional, comma-separated paths; folders end with /)", run: "Run search", searching: "Searching…",
      modeOptions: { "text+semantic": "Text and semantic (compare)", hybrid: "Hybrid", text: "Enriched text", literal: "Exact text",
        regex: "Regular expression", semantic: "Semantic", "literal+text+semantic": "All three" },
      kinds: { "": "All types", knowledge: "Knowledge", agent: "Agent", skill: "Skill", command: "Command", workflow: "Workflow" },
      modeLabels: { literal: "Exact text", text: "Enriched text", regex: "Regex", semantic: "Semantic", hybrid: "Hybrid" },
      snapshot: "Snapshot {version} · {documents} documents", performance: "Performance per mode",
      columns: ["Mode", "Status", "Latency", "Hits", "Documents", "MCP response", "Engine"], validationColumns: ["Recall", "Precision", "First relevant"],
      notReady: "Index preparing", partial: "Partial", ok: "OK", error: "Error", metadataOnly: "File metadata only",
      bytesTitle: "Exact compact MCP search response, without source text or automatic file reads",
      comparison: "Comparison", pair: "{modes}: {shared} shared documents · Jaccard {jaccard} · {top}", sameTop: "same top document", differentTop: "different top documents",
      only: "Only in {mode}: {paths}", fused: "Fused ranking (RRF)", fusedIntro: "Reciprocal rank fusion of successful modes: a document found by several modes ranks higher.",
      fusedValidation: "Recall {recall} · first relevant {first}", results: "Results · {mode} ({count})", noResults: "No results.", raw: "Full test report (JSON)", payload: "Raw MCP response · {mode} ({bytes} bytes, compact format sent to agents)",
      payloadPack: "Raw MCP response · {mode} ({bytes} bytes, pack format sent to agents)",
      graphTitle: "File graph",
      graphIntro: "Links between project files as agents read them with aikido_graph: centre a file on its incoming and outgoing links, find a file, measure the impact of a change, audit broken links, orphans and cycles, or look up a glossary concept. Read-only.",
      graphQuery: "File, name or term", graphQueryHint: "(file path for Focus and Impact; part of a name for Find; glossary term for Concept; optional folder for Broken links, Orphans and Cycles)",
      graphDepth: "Depth", graphFiles: "Files", graphFocus: "Focus", graphFind: "Find", graphCurrent: "Current file", graphOpen: "Graph",
      graphLoading: "Reading the graph…", graphUnavailable: "Graph unavailable: this Kimono server does not provide aikido_graph. Update Kimono to use the file graph.",
      graphFocusTitle: "Focus:", graphSummary: "Files: {count} · depth {depth} · at most {maxFiles}", graphTruncated: "Truncated: raise the limits or focus a closer file.",
      graphCounts: "Outgoing: {links} · incoming: {backlinks} · broken: {broken}",
      graphIncoming: "Incoming", graphIncomingHint: "files that point to this one", graphOutgoing: "Outgoing", graphOutgoingHint: "files this one cites",
      graphReciprocal: "reciprocal", graphBroken: "Broken links", graphLevel: "level {rank}", graphNone: "None.",
      graphMatches: "Files matching “{query}” ({count})", graphNoMatch: "No file matches.", graphMissing: "“{path}” is not in Kimono’s corpus for this folder (missing, excluded or not indexed yet).", graphMissingSuggestions: "Files with a close name:", graphRaw: "Raw MCP response (aikido_graph)",
      searchOptions: "Graph options",
      optionExpand: "Graph neighbours (expand)", optionExpandHint: "Lists the files linked to each result.",
      optionSnap: "Widen to the enclosing symbol (snap)", optionSnapHint: "Each hit covers the function, class or section that contains it.",
      optionPack: "One-call context (pack)", optionPackHint: "Symbols, signatures, callers, callees, neighbours and text in one response budget; not combined with neighbours or widening.",
      optionRerank: "Reranker", optionRerankHint: "Reorders text, semantic and hybrid results with the cross-encoder model, when it is installed.",
      rerankMissing: "Reranker not installed on this Kimono server: install the bge-reranker-v2-m3 model (aikido_models install) to use it.",
      rerankApplied: "Reranker · {mode}: applied in {ms} ms on {candidates} candidates; the first result comes from rank {rank}.",
      rerankKept: "Reranker · {mode}: not applied, original order kept ({reason}).", rerankUnused: "Reranker · {mode}: not used with this mode.",
      rerankStates: { "model-missing": "model not installed", timeout: "time budget exceeded", busy: "reranker busy", error: "reranker error", skipped: "too few candidates" },
      hitSymbols: "Symbols: {list}", hitNeighbors: "Graph neighbours ({count}):",
      packTitle: "One-call context · {mode} ({count} items)",
      packVia: { symbol: "Found by symbol name.", file: "Found by file path: its top-level symbols.", search: "Found by search." },
      packCalls: "Calls: {list}", packCalledBy: "Called by: {list}", packWeak: "name match only",
      packSymbolLines: "Symbol on lines {start}-{end}.", packTextLines: "Text shown: lines {start}-{end}.",
      packOthers: "Further hits ({count})", packNeighbors: "Neighbours of the item files", packLinks: "cites: {list}", packBacklinks: "cited by: {list}",
      packMore: "Ranges that did not fit ({count})", packMoreHint: "ready for one aikido_file ranges call", packTruncated: "Response budget reached: some content was left out.",
      graphSince: "Since (git revision)", graphSinceHint: "(optional, Impact only: branch, tag, commit or HEAD~n)",
      graphImpact: "Impact", graphConcept: "Concept", graphOrphans: "Orphans", graphCycles: "Cycles",
      graphNeedsValue: "Enter a file path, a name or a term first.", graphRoot: "the ROOT",
      graphMapLabel: "Neighbourhood map of {path}", graphMapMore: "+{count} more",
      graphMapHint: "Select a node to centre it; the lists below give every file.",
      graphMapLegend: "Arrow: link direction · double arrow: reciprocal link · dashed red: broken link.",
      graphExcluded: "Excluded targets", graphExcludedHint: "exist on disk but stay out of the corpus",
      graphReasons: { ignored: "ignored (.gitignore)", policy: "excluded by policy", hidden: "hidden", snapshot: "outside the snapshot" },
      impactTitle: "Impact of", impactSummary: "Dependents: {count} ({sure} sure) · depth {depth} · at most {maxFiles}",
      impactSince: "Changes since {since}", impactRevision: "commit {revision}",
      impactFiles: "Files", impactSymbols: "Symbols", impactEdges: "Links",
      changeAdded: "added: {list}", changeRemoved: "removed: {list}", changeModified: "modified: {list}", impactNoChange: "No change.",
      impactTests: "Tests reached", impactTestsHint: "what to run after the change", impactNoTests: "No test file reached.",
      impactDependents: "Dependents", impactDependentsHint: "files and symbols that depend on the target",
      impactWeak: "weak (name match)", impactVia: "via {edge}", impactMapLabel: "Impact map of {path}",
      impactMapLegend: "Columns: dependency level · arrow: depends on · dashed: weak dependency · accent border: test file.",
      brokenTitle: "Broken links under {root}", brokenSummary: "Files with broken links: {count}", brokenMissing: "missing: {list}", brokenExcluded: "excluded: {list}",
      brokenExcludedOnly: "Files whose unresolved links all point to excluded targets ({count})", brokenNone: "No broken link.",
      orphansTitle: "Orphan files under {root} ({total})", orphansHint: "Documents that nothing references; entry points, tests and configuration files are not counted.", orphansNone: "No orphan file.",
      cyclesTitle: "Dependency cycles under {root} ({total})", cyclesHint: "Import cycles between files, sure links only.", cyclesNone: "No cycle.",
      cycleSize: "Cycle of {size} files", cycleLoop: "Loop: {path}",
      graphListTruncated: "Truncated: raise the file limit or narrow the folder.",
      conceptTitle: "Concept “{query}”", conceptNone: "No glossary concept matches this term.",
      conceptHint: "Hints from name matching, not proof of an implementation.",
      conceptDefined: "Defined in", conceptRelations: { is_a: "parent or child concept", see_also: "see also" }, conceptVia: "via {via}",
      conceptSymbols: "Implementing symbols ({count})", conceptFiles: "Files ({count})",
      conceptMatch: { exact: "exact name", token: "part of the name" }, conceptScore: "score {score}",
      footer: "Kimono is part of the AI-KIDO toolset: Tatami Agent, Tatami IDE, Tatami Core and the AI-KIDO method.", website: "Discover ai-kido.fr",
    },
    fr: {
      subtitleRag: "RAG local du projet pour vos agents de code", subtitleAikido: "Base de connaissances AI-KIDO pour vos agents de code",
      modeRag: "mode RAG", modeAikido: "mode AI-KIDO",
      statusTitle: "État d'indexation · en direct",
      statusIntro: "Fichiers lus, tokens estimés (octets UTF-8 / 4) et passages vectorisés par rapport aux totaux, publiés en temps réel par le serveur Kimono. L'état du worker, les index gardés en mémoire, le modèle d'embedding, le budget CPU configuré et la mémoire estimée sont également affichés lorsqu'ils sont disponibles. La recherche lexicale fonctionne pendant la construction de l'index sémantique.",
      noIndex: "Pas encore d'index. Kimono indexe automatiquement quand un client MCP le démarre, ou lancez-le maintenant.",
      startIndex: "Mettre à jour l'index", rebuildIndex: "Reconstruire entièrement", rebuildHint: "Recalculer tous les vecteurs sémantiques. Sources et snapshots inchangés ; l'ancienne génération est conservée jusqu'à réussite.", indexing: "Indexation…", refresh: "Actualiser", progressOf: "Progression de l'indexation de {name}",
      stopIndex: "Arrêter l'indexation", stopHint: "Interrompt l'indexation en cours. L'index précédent est conservé et une mise à jour ultérieure repart de celui-ci.",
      resetIndex: "Supprimer l'index sémantique", resetHint: "Supprime toutes les générations de vecteurs sémantiques. Sources, snapshots, recherche textuelle et politique d'embedding choisie sont conservés ; l'index est reconstruit à la prochaine mise à jour.",
      searchTitle: "Tester une recherche",
      searchIntro: "Interrogez Kimono exactement comme un agent. Tous les modes partagent un même snapshot ; la latence est mesurée depuis {origin}. Aucun fichier du projet n'est modifié.",
      searchNote: "Le texte enrichi décompose les phrases et utilise les glossaires du dépôt ; le texte exact conserve la phrase entière. Pendant la construction de l'index sémantique, le texte reste disponible et la recherche sémantique indique son état.",
      folder: "Dossier", modes: "Modes", limit: "Résultats par mode", kind: "Type de connaissance", repository: "Dépôt", allRepositories: "Tous les dépôts", rootRepository: "ROOT seul", query: "Requête",
      expected: "Documents attendus", expectedHint: "(facultatif : chemins séparés par des virgules, dossier terminé par /)", run: "Lancer la recherche", searching: "Recherche en cours…",
      modeOptions: { "text+semantic": "Texte et sémantique (comparer)", hybrid: "Hybride", text: "Texte enrichi", literal: "Texte exact",
        regex: "Expression régulière", semantic: "Sémantique", "literal+text+semantic": "Les trois modes" },
      kinds: { "": "Tous les types", knowledge: "Connaissance", agent: "Agent", skill: "Skill", command: "Commande", workflow: "Workflow" },
      modeLabels: { literal: "Texte exact", text: "Texte enrichi", regex: "Regex", semantic: "Sémantique", hybrid: "Hybride" },
      snapshot: "Snapshot {version} · {documents} documents", performance: "Performance par mode",
      columns: ["Mode", "Statut", "Latence", "Passages", "Documents", "Réponse MCP", "Moteur"], validationColumns: ["Rappel", "Précision", "1er pertinent"],
      notReady: "Index en préparation", partial: "Partiel", ok: "OK", error: "Erreur", metadataOnly: "Métadonnées du fichier uniquement",
      bytesTitle: "Réponse MCP compacte exacte, sans texte source ni lecture automatique de fichiers",
      comparison: "Comparaison", pair: "{modes} : {shared} documents communs · Jaccard {jaccard} · {top}", sameTop: "même premier document", differentTop: "premiers documents différents",
      only: "Uniquement en {mode} : {paths}", fused: "Classement fusionné (RRF)", fusedIntro: "Fusion par rang réciproque des modes réussis : un document trouvé par plusieurs modes remonte.",
      fusedValidation: "Rappel {recall} · 1er pertinent {first}", results: "Résultats · {mode} ({count})", noResults: "Aucun résultat.", raw: "Rapport de test complet (JSON)", payload: "Réponse MCP brute · {mode} ({bytes} octets, format compact envoyé aux agents)",
      payloadPack: "Réponse MCP brute · {mode} ({bytes} octets, format pack envoyé aux agents)",
      graphTitle: "Graphe des fichiers",
      graphIntro: "Liens entre les fichiers du projet, tels que les agents les lisent avec aikido_graph : centrer un fichier sur ses précédences et ses suivants, chercher un fichier, mesurer l'impact d'une modification, auditer les liens cassés, les orphelins et les cycles, ou consulter un concept du glossaire. Lecture seule.",
      graphQuery: "Fichier, nom ou terme", graphQueryHint: "(chemin de fichier pour Centrer et Impact ; partie d'un nom pour Chercher ; terme du glossaire pour Concept ; dossier facultatif pour Liens cassés, Orphelins et Cycles)",
      graphDepth: "Profondeur", graphFiles: "Fichiers", graphFocus: "Centrer", graphFind: "Chercher", graphCurrent: "Fichier courant", graphOpen: "Graphe",
      graphLoading: "Lecture du graphe…", graphUnavailable: "Graphe indisponible : ce serveur Kimono ne fournit pas aikido_graph. Mettez Kimono à jour pour utiliser le graphe des fichiers.",
      graphFocusTitle: "Fichier central :", graphSummary: "Fichiers : {count} · profondeur {depth} · au plus {maxFiles}", graphTruncated: "Résultat tronqué : augmentez les limites ou centrez un fichier plus proche.",
      graphCounts: "Suivants : {links} · précédences : {backlinks} · cassés : {broken}",
      graphIncoming: "Précédences", graphIncomingHint: "fichiers qui pointent vers celui-ci", graphOutgoing: "Suivants", graphOutgoingHint: "fichiers cités par celui-ci",
      graphReciprocal: "réciproque", graphBroken: "Liens cassés", graphLevel: "niveau {rank}", graphNone: "Aucun.",
      graphMatches: "Fichiers correspondant à « {query} » ({count})", graphNoMatch: "Aucun fichier ne correspond.", graphMissing: "« {path} » n’est pas dans le corpus Kimono de ce dossier (absent, exclu ou pas encore indexé).", graphMissingSuggestions: "Fichiers au nom proche :", graphRaw: "Réponse MCP brute (aikido_graph)",
      searchOptions: "Options du graphe",
      optionExpand: "Voisins dans le graphe (expand)", optionExpandHint: "Liste les fichiers liés à chaque résultat.",
      optionSnap: "Élargir au symbole englobant (snap)", optionSnapHint: "Chaque passage couvre la fonction, la classe ou la section qui le contient.",
      optionPack: "Contexte en un appel (pack)", optionPackHint: "Symboles, signatures, appelants, appelés, voisins et texte dans un seul budget de réponse ; ne se combine ni aux voisins ni à l'élargissement.",
      optionRerank: "Reclassement (reranker)", optionRerankHint: "Reclasse les résultats texte, sémantiques et hybrides avec le modèle cross-encoder, s'il est installé.",
      rerankMissing: "Reranker non installé sur ce serveur Kimono : installez le modèle bge-reranker-v2-m3 (aikido_models install) pour l'utiliser.",
      rerankApplied: "Reranker · {mode} : appliqué en {ms} ms sur {candidates} candidats ; le premier résultat vient du rang {rank}.",
      rerankKept: "Reranker · {mode} : non appliqué, ordre d'origine conservé ({reason}).", rerankUnused: "Reranker · {mode} : non utilisé avec ce mode.",
      rerankStates: { "model-missing": "modèle non installé", timeout: "budget de temps dépassé", busy: "reranker occupé", error: "erreur du reranker", skipped: "trop peu de candidats" },
      hitSymbols: "Symboles : {list}", hitNeighbors: "Voisins dans le graphe ({count}) :",
      packTitle: "Contexte en un appel · {mode} ({count} éléments)",
      packVia: { symbol: "Trouvé par nom de symbole.", file: "Trouvé par chemin de fichier : ses symboles de premier niveau.", search: "Trouvé par recherche." },
      packCalls: "Appelle : {list}", packCalledBy: "Appelé par : {list}", packWeak: "correspondance de nom seulement",
      packSymbolLines: "Symbole sur les lignes {start}-{end}.", packTextLines: "Texte affiché : lignes {start}-{end}.",
      packOthers: "Autres résultats ({count})", packNeighbors: "Voisins des fichiers retenus", packLinks: "cite : {list}", packBacklinks: "cité par : {list}",
      packMore: "Plages non incluses ({count})", packMoreHint: "prêtes pour un appel aikido_file ranges", packTruncated: "Budget de réponse atteint : une partie du contenu a été retirée.",
      graphSince: "Depuis (révision Git)", graphSinceHint: "(facultatif, Impact seulement : branche, tag, commit ou HEAD~n)",
      graphImpact: "Impact", graphConcept: "Concept", graphOrphans: "Orphelins", graphCycles: "Cycles",
      graphNeedsValue: "Saisissez d'abord un chemin de fichier, un nom ou un terme.", graphRoot: "le ROOT",
      graphMapLabel: "Carte du voisinage de {path}", graphMapMore: "+{count} autres",
      graphMapHint: "Sélectionnez un nœud pour le centrer ; les listes ci-dessous donnent tous les fichiers.",
      graphMapLegend: "Flèche : sens du lien · double flèche : lien réciproque · rouge pointillé : lien cassé.",
      graphExcluded: "Cibles exclues", graphExcludedHint: "existent sur le disque mais restent hors du corpus",
      graphReasons: { ignored: "ignorée (.gitignore)", policy: "exclue par la politique", hidden: "cachée", snapshot: "hors du snapshot" },
      impactTitle: "Impact de", impactSummary: "Dépendants : {count} (dont {sure} sûrs) · profondeur {depth} · au plus {maxFiles}",
      impactSince: "Changements depuis {since}", impactRevision: "commit {revision}",
      impactFiles: "Fichiers", impactSymbols: "Symboles", impactEdges: "Liens",
      changeAdded: "ajoutés : {list}", changeRemoved: "supprimés : {list}", changeModified: "modifiés : {list}", impactNoChange: "Aucun changement.",
      impactTests: "Tests atteints", impactTestsHint: "à lancer après la modification", impactNoTests: "Aucun fichier de test atteint.",
      impactDependents: "Dépendants", impactDependentsHint: "fichiers et symboles qui dépendent de la cible",
      impactWeak: "faible (correspondance de nom)", impactVia: "via {edge}", impactMapLabel: "Carte d'impact de {path}",
      impactMapLegend: "Colonnes : niveau de dépendance · flèche : dépend de · pointillé : dépendance faible · bordure accentuée : fichier de test.",
      brokenTitle: "Liens cassés sous {root}", brokenSummary: "Fichiers avec des liens cassés : {count}", brokenMissing: "absents : {list}", brokenExcluded: "exclues : {list}",
      brokenExcludedOnly: "Fichiers dont les liens non résolus visent tous des cibles exclues ({count})", brokenNone: "Aucun lien cassé.",
      orphansTitle: "Fichiers orphelins sous {root} ({total})", orphansHint: "Documents que rien ne référence ; points d'entrée, tests et fichiers de configuration exceptés.", orphansNone: "Aucun fichier orphelin.",
      cyclesTitle: "Cycles de dépendances sous {root} ({total})", cyclesHint: "Cycles d'imports entre fichiers, liens sûrs seulement.", cyclesNone: "Aucun cycle.",
      cycleSize: "Cycle de {size} fichiers", cycleLoop: "Boucle : {path}",
      graphListTruncated: "Résultat tronqué : augmentez la limite de fichiers ou restreignez le dossier.",
      conceptTitle: "Concept « {query} »", conceptNone: "Aucun concept du glossaire ne correspond à ce terme.",
      conceptHint: "Indices issus des noms, pas une preuve d'implémentation.",
      conceptDefined: "Défini dans", conceptRelations: { is_a: "concept parent ou enfant", see_also: "voir aussi" }, conceptVia: "via {via}",
      conceptSymbols: "Symboles qui l'implémentent ({count})", conceptFiles: "Fichiers ({count})",
      conceptMatch: { exact: "nom exact", token: "partie du nom" }, conceptScore: "score {score}",
      footer: "Kimono fait partie des outils AI-KIDO : Tatami Agent, Tatami IDE, Tatami Core et la méthode AI-KIDO.", website: "Découvrir ai-kido.fr",
    },
  };
  const order = ["status", "models", "settings", "sharing", "server", "search", "graph", "governance"];

  function language(value) {
    const raw = value ?? (typeof document !== "undefined" ? document.documentElement.lang || navigator.language : "en");
    return String(raw).toLowerCase().startsWith("fr") ? "fr" : "en";
  }
  function translator(lang) {
    const table = strings[language(lang)];
    const t = (key, values) => String(table[key] ?? strings.en[key] ?? key)
      .replace(/\{(\w+)\}/g, (match, name) => values && name in values ? String(values[name]) : match);
    t.table = table;
    return t;
  }

  function node(tag, text, parent, className) {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    if (className) element.className = className;
    parent?.append(element);
    return element;
  }
  function option(value, label, parent) {
    const element = node("option", label, parent);
    element.value = value;
    return element;
  }
  function labelled(parent, id, text, control, hint) {
    const label = node("label", text, parent);
    label.htmlFor = id;
    if (hint) { label.append(" "); node("small", hint, label); }
    control.id = id;
    label.append(control);
    return control;
  }

  // Builds the canonical panel skeleton inside `root`. Sections appear in a fixed order;
  // a product only fills the sections it supports (settings, sharing, server, governance).
  function create(root, options = {}) {
    const lang = language(options.language);
    const t = translator(lang);
    const prefix = options.idPrefix ?? "kimono";
    const handlers = { start: options.onIndexStart, rebuild: options.onIndexRebuild, stop: options.onIndexStop, reset: options.onIndexReset,
      search: options.onSearch, graph: options.onGraph, refresh: options.onRefresh };
    let folders = [], pending = false, enabled = true, timer, fetcher, intervals = { activeMs: 1500, idleMs: 15000 };
    root.classList.add("kv");

    const header = node("header", undefined, root, "kv-header");
    if (options.icon) { const image = node("img", undefined, header); image.src = options.icon; image.alt = ""; }
    const heading = node("div", undefined, header);
    node(options.headingTag ?? "h1", options.title ?? "Kimono MCP", heading);
    const subtitle = node("span", "", heading, "kv-muted");
    const notice = node("div", "", root, "kv-notice"); notice.setAttribute("role", "status"); notice.setAttribute("aria-live", "polite");
    const failure = node("div", "", root, "kv-error"); failure.setAttribute("role", "alert");
    const slots = Object.fromEntries(order.map(name => [name, node("div", undefined, root, `kv-slot kv-slot-${name}`)]));
    const footer = node("p", `${t("footer")} `, root, "kv-muted kv-footer");
    const website = node("a", t("website"), footer);
    website.href = "https://ai-kido.fr";
    website.target = "_blank";
    website.rel = "noopener noreferrer";
    if (options.onWebsite) website.addEventListener("click", event => { event.preventDefault(); options.onWebsite(); });

    function setHeader({ corpusMode, version, context } = {}) {
      const aikido = corpusMode === "aikido";
      subtitle.textContent = [options.subtitle ?? t(aikido ? "subtitleAikido" : "subtitleRag"), t(aikido ? "modeAikido" : "modeRag"),
        context, version ? `v${version}` : undefined].filter(Boolean).join(" · ");
    }

    // Returns the body of a canonical section. `collapsible` renders a <details> card.
    function section(name, title, { intro, collapsible = false, open = false } = {}) {
      const slot = slots[name];
      if (!slot) throw new Error(`Unknown Kimono section: ${name}`);
      slot.replaceChildren();
      const card = node(collapsible ? "details" : "section", undefined, slot, "kv-card");
      const titleId = `${prefix}-${name}-title`;
      if (collapsible) { node("summary", title, card).id = titleId; card.open = open; }
      else node("h2", title, card).id = titleId;
      card.setAttribute("aria-labelledby", titleId);
      if (intro) node("p", intro, card, "kv-muted");
      return card;
    }

    const statusCard = section("status", t("statusTitle"), { intro: t("statusIntro") });
    const statusList = node("div", undefined, statusCard);
    const statusMessage = node("p", "", statusCard, "kv-muted");

    // Model metadata is requested only on demand, never by the index-status poller.
    const ml = (en, fr) => lang === "fr" ? fr : en;
    const modelsCard = section("models", ml("Embedding models", "Modèles d'embedding"), { collapsible: true });
    modelsCard.hidden = !options.onModelsRequest;
    node("p", ml("Manage the connected server, not this browser. Downloads never upload your corpus. Speed and memory estimates are not proof of retrieval quality.",
      "Gérez le serveur connecté, pas ce navigateur. Les téléchargements n'envoient jamais votre corpus. Vitesse et mémoire estimées ne prouvent pas la qualité de recherche."), modelsCard, "kv-muted");
    const modelFolder = labelled(modelsCard, `${prefix}-model-folder`, t("folder"), document.createElement("select"));
    const modelRefresh = node("button", t("refresh"), modelsCard);
    modelRefresh.type = "button";
    const modelOutput = node("div", undefined, modelsCard);
    modelOutput.setAttribute("role", "status"); modelOutput.setAttribute("aria-live", "polite");
    // modelDraft keeps the policy and custom models being chosen across periodic refreshes, until applied.
    let modelsAvailable = false, modelsTimer, modelDraft;
    function requestModels(input = { operation: "status" }) {
      if (!modelsAvailable || !options.onModelsRequest) return;
      if (pending) {
        if (input.operation === "status" && modelsCard.open) {
          clearTimeout(modelsTimer);
          modelsTimer = setTimeout(() => requestModels(), 3000);
        }
        return;
      }
      options.onModelsRequest(input, modelFolder.value || undefined);
    }
    modelsCard.addEventListener("toggle", () => {
      clearTimeout(modelsTimer);
      if (modelsCard.open) requestModels();
    });
    modelRefresh.addEventListener("click", () => requestModels());
    modelFolder.addEventListener("change", () => { modelDraft = undefined; modelOutput.replaceChildren(); requestModels(); });
    function configureModels({ folders: choices = [], available = true } = {}) {
      const previous = modelFolder.value;
      const signature = JSON.stringify(choices);
      if (modelFolder.dataset.choices !== signature) {
        modelFolder.replaceChildren(...choices.map(choice => option(choice.id, choice.name)));
        modelFolder.dataset.choices = signature;
        if (choices.some(choice => choice.id === previous)) modelFolder.value = previous;
        modelOutput.replaceChildren();
      }
      modelFolder.parentElement.hidden = choices.length < 2;
      modelsAvailable = available;
      modelRefresh.dataset.kvLocked = String(!available);
      modelFolder.dataset.kvLocked = String(!available);
      modelRefresh.disabled = !available;
      if (!available) modelOutput.replaceChildren(node("p", ml("Enable and connect Kimono to manage its models.", "Activez et connectez Kimono pour gérer ses modèles.")));
    }
    const mib = bytes => Number.isFinite(bytes) ? `${Math.round(bytes / 1048576)} MiB` : "—";
    function showModels(value) {
      clearTimeout(modelsTimer);
      // Never redraw under an open picker: the refresh would close it and lose the choice in progress.
      const editing = document.activeElement?.tagName === "SELECT" && modelOutput.contains(document.activeElement);
      if (value && editing) {
        if (modelsCard.open) modelsTimer = setTimeout(() => requestModels(), 3000);
        return;
      }
      modelOutput.replaceChildren();
      if (!value) return;
      if (Array.isArray(value.rerankers) && value.rerankers.length) setReranker(value.rerankers.some(model => model?.installed === true));
      const list = node("dl", undefined, modelOutput);
      const rows = [
        [ml("Requested policy", "Politique demandée"), value.requestedPolicy],
        [ml("Active policy", "Politique active"), value.activePolicy ?? ml("Not active yet", "Pas encore active")],
        [ml("Server reason", "Décision du serveur"), value.reason],
        [ml("Phase", "État"), value.phase],
        [ml("Corpus", "Corpus"), `${value.corpus?.codeFiles ?? "—"} code · ${value.corpus?.documentFiles ?? "—"} documents · ${mib(value.corpus?.bytes)}`],
        [ml("Required models", "Modèles requis"), (value.requiredModels ?? []).join(", ") || "—"],
        [ml("Missing downloads", "Téléchargements manquants"), (value.missingModels ?? []).join(", ") || "—"],
        [ml("Rebuild required", "Reconstruction nécessaire"), value.reconstructionRequired ? ml("Yes", "Oui") : ml("No", "Non")],
      ];
      for (const [label, text] of rows) { node("dt", label, list); node("dd", String(text ?? "—"), list); }
      if (value.error) node("p", value.error, modelOutput, "kv-error");
      const downloads = Array.isArray(value.downloads) ? value.downloads : [];
      const downloading = id => downloads.some(item => item?.model === id && (item.state === "downloading" || item.state === "verifying"));
      for (const item of downloads) {
        if (!item || typeof item.model !== "string") continue;
        const running = item.state === "downloading" || item.state === "verifying";
        const known = Number.isFinite(item.bytes) && Number.isFinite(item.totalBytes) && item.totalBytes > 0;
        const state = { downloading: ml("Downloading", "Téléchargement"), verifying: ml("Verifying checksum", "Vérification de l'empreinte"),
          done: ml("Downloaded", "Téléchargé"), error: ml("Failed", "Échec") }[item.state] ?? item.state;
        const block = node("div", undefined, modelOutput, "kv-folder");
        node("p", `${item.model} · ${state}${known ? ` · ${Math.floor(Math.min(1, item.bytes / item.totalBytes) * 100)}% · ${mib(item.bytes)} / ${mib(item.totalBytes)}` : ""}${running && item.file ? ` · ${item.file} (${item.fileIndex}/${item.fileCount})` : ""}`, block);
        if (known && item.state !== "error") {
          const bar = node("progress", undefined, block);
          bar.max = 1; bar.value = Math.min(1, item.bytes / item.totalBytes);
          bar.setAttribute("aria-label", `${ml("Download of", "Téléchargement de")} ${item.model}`);
        }
        if (item.state === "error" && item.error) node("p", String(item.error), block, "kv-error");
      }
      if (value.phase === "download-required" && (value.missingModels ?? []).some(id => id !== "e5")) node("p", ml(
        "Download each missing model separately, then apply the desired policy again to start rebuilding.",
        "Téléchargez chaque modèle manquant séparément, puis appliquez à nouveau la politique souhaitée pour lancer la reconstruction."), modelOutput, "kv-muted");
      if ((value.missingModels ?? []).includes("e5")) node("p", ml(
        "E5 is supplied only by the host bundle and cannot be downloaded here. Update the host bundle or choose another policy.",
        "E5 est fourni uniquement par l'hôte et ne peut pas être téléchargé ici. Mettez à jour le paquet de l'hôte ou choisissez une autre politique."), modelOutput, "kv-muted");
      for (const profile of value.profiles ?? []) node("p", `${profile.id}: ${profile.model} · ${profile.files} files`, modelOutput);
      const select = labelled(modelOutput, `${prefix}-policy`, ml("Desired policy", "Politique souhaitée"), document.createElement("select"));
      for (const [id, en, fr] of [
        ["auto-speed", "Auto speed (default)", "Auto vitesse (par défaut)"],
        ["auto-balanced", "Auto balanced", "Auto équilibré"],
        ["custom", "Custom · choose the code and documents models", "Personnalisée · choisir le modèle code et le modèle docs"],
        ["code", "Code · very fast", "Code · très rapide"],
        ["multilingual-fast", "Documents · multilingual fast (~531 MB download; table 489 MiB)", "Documents · multilingue rapide (~531 Mo à télécharger ; table 489 Mio)"],
        ["e5", "Documents · multilingual E5 (slower, existing model)", "Documents · multilingue E5 (plus lent, modèle existant)"],
      ]) option(id, ml(en, fr), select);
      select.value = modelDraft?.policy ?? value.requestedPolicy;
      // Custom policy: one picker per content type, filled from the server catalogue (suited models first).
      const customBox = node("div", undefined, modelOutput);
      const picker = (kind, label) => {
        const element = labelled(customBox, `${prefix}-custom-${kind}`, label, document.createElement("select"));
        // Servers before 0.9.9 send no `suited`: infer it from the historical ids instead of flagging every model.
        const suitedTo = model => model.suited ?? (model.id === "code" ? "code" : "documents");
        const suited = model => suitedTo(model) === "both" || suitedTo(model) === kind;
        for (const model of [...(value.models ?? []).filter(suited), ...(value.models ?? []).filter(model => !suited(model))]) {
          option(model.id, `${model.label ?? model.id}${model.installed ? "" : ` · ${ml("download", "à télécharger")} ${mib(model.downloadBytes)}`}${suited(model) ? "" : ` · ${ml("not tuned for", "non prévu pour")} ${kind}`}`, element);
        }
        element.value = modelDraft?.custom?.[kind] ?? value.custom?.[kind] ?? (kind === "code" ? "code" : "multilingual-fast");
        return element;
      };
      const codeModel = picker("code", ml("Code model", "Modèle pour le code"));
      const documentsModel = picker("documents", ml("Documents model", "Modèle pour les docs"));
      const toggleCustom = () => { customBox.hidden = select.value !== "custom"; };
      const keepDraft = () => {
        modelDraft = { policy: select.value, custom: { code: codeModel.value, documents: documentsModel.value } };
        toggleCustom();
      };
      for (const element of [select, codeModel, documentsModel]) element.addEventListener("change", keepDraft);
      toggleCustom();
      const apply = node("button", ml("Switch policy / rebuild…", "Changer de politique / reconstruire…"), modelOutput);
      apply.type = "button";
      apply.disabled = value.phase === "building";
      apply.dataset.kvLocked = String(apply.disabled);
      apply.addEventListener("click", () => { modelDraft = undefined; requestModels({ operation: "configure", policy: select.value,
        ...(select.value === "custom" ? { custom: { code: codeModel.value, documents: documentsModel.value } } : {}) }); });
      node("p", ml("A switch records the desired policy and schedules a safe rebuild. The previous generation remains active until success. Missing downloads require separate consent; no automatic fallback.",
        "Le changement enregistre la politique souhaitée et programme une reconstruction sûre. L'ancienne génération reste active jusqu'à réussite. Chaque téléchargement manquant exige un accord distinct ; aucun repli automatique."), modelOutput, "kv-muted");
      for (const model of value.models ?? []) {
        const detail = node("details", undefined, modelOutput);
        node("summary", `${model.label ?? model.id} · ${model.installed ? ml("installed", "installé") : ml("not installed", "non installé")} · ${mib(model.downloadBytes)}`, detail);
        node("p", `${ml("Source", "Source")}: ${model.repository}\nRevision: ${model.revision}\nLicense: ${model.license}`, detail, "kv-path");
        node("p", `${ml("Estimated model memory (not measured RSS)", "Mémoire modèle estimée (pas le RSS mesuré)")}: ${mib(model.estimatedMemoryBytes)} · ${model.backend} · ${model.dimensions} dimensions · ${model.chunkChars} chars/chunk`, detail);
        if (!model.installed && model.id !== "e5") {
          const busy = downloading(model.id);
          const download = node("button", busy ? ml("Downloading…", "Téléchargement en cours…") : ml("Download only…", "Télécharger uniquement…"), detail);
          download.type = "button";
          download.disabled = busy;
          download.dataset.kvLocked = String(busy);
          download.addEventListener("click", () => requestModels({ operation: "install", model: model.id }));
        }
      }
      setBusy(pending);
      // Another MCP process can own the transition. Keep a slow metadata-only
      // refresh while open even if this process reports ready/rebuild-required.
      if (modelsCard.open) modelsTimer = setTimeout(() => requestModels(),
        downloads.some(item => item?.state === "downloading" || item?.state === "verifying") ? 2000 : value.phase === "building" ? 3000 : 15000);
    }

    function renderStatus() {
      statusList.replaceChildren();
      for (const folder of folders) {
        const view = KimonoStatus.view(folder.status, lang);
        const block = node("div", undefined, statusList, "kv-folder");
        const title = node("h3", `${folder.name} `, block);
        node("span", view.summary, title, `kv-badge kv-phase-${view.phase}`);
        if (folder.root) node("div", folder.root, block, "kv-muted kv-path");
        const bar = node("progress", undefined, block);
        bar.max = 1;
        if (view.progress === null) bar.removeAttribute("value"); else bar.value = view.progress;
        bar.setAttribute("aria-label", t("progressOf", { name: folder.name }));
        if (view.lines.length) {
          const list = node("dl", undefined, block);
          for (const line of view.lines) { node("dt", line.label, list); node("dd", line.value, list); }
        } else node("p", t("noIndex"), block, "kv-muted");
        const actions = node("div", undefined, block, "kv-actions");
        if (handlers.start) {
          const start = node("button", view.active ? t("indexing") : t("startIndex"), actions);
          start.type = "button";
          start.dataset.kvLocked = String(view.active || !enabled || folder.canStart === false);
          start.disabled = pending || start.dataset.kvLocked === "true";
          start.addEventListener("click", () => { if (!start.disabled) handlers.start(folder.id); });
        }
        if (handlers.rebuild) {
          const rebuild = node("button", t("rebuildIndex"), actions, "secondary");
          rebuild.type = "button";
          rebuild.title = t("rebuildHint");
          rebuild.dataset.kvLocked = String(view.active || !enabled || folder.canStart === false);
          rebuild.disabled = pending || rebuild.dataset.kvLocked === "true";
          rebuild.addEventListener("click", () => { if (!rebuild.disabled) handlers.rebuild(folder.id); });
        }
        if (handlers.stop) {
          // Only meaningful while an indexation runs; stays enabled even then because `pending` ends once the background job is accepted.
          const stop = node("button", t("stopIndex"), actions, "secondary");
          stop.type = "button";
          stop.title = t("stopHint");
          stop.dataset.kvLocked = String(!view.active || !enabled);
          stop.disabled = pending || stop.dataset.kvLocked === "true";
          stop.addEventListener("click", () => { if (!stop.disabled) handlers.stop(folder.id); });
        }
        if (handlers.reset) {
          const reset = node("button", t("resetIndex"), actions, "secondary");
          reset.type = "button";
          reset.title = t("resetHint");
          reset.dataset.kvLocked = String(view.active || !enabled || folder.canStart === false);
          reset.disabled = pending || reset.dataset.kvLocked === "true";
          reset.addEventListener("click", () => { if (!reset.disabled) handlers.reset(folder.id); });
        }
        if (handlers.refresh) {
          const refresh = node("button", t("refresh"), actions, "secondary");
          refresh.type = "button";
          refresh.dataset.kvLocked = String(!enabled);
          refresh.disabled = pending || !enabled;
          refresh.addEventListener("click", () => { if (!pending) handlers.refresh(folder.id); });
        }
      }
    }

    function setStatus(next, message) {
      folders = Array.isArray(next) ? next : [];
      statusMessage.textContent = message ?? "";
      statusMessage.hidden = !message;
      renderStatus();
      if (fetcher) schedule();
    }

    // Polls `fetch` (resolving to folders) fast while indexing and slowly otherwise.
    function poll(fetch, { activeMs = 1500, idleMs = 15000 } = {}) {
      fetcher = fetch;
      intervals = { activeMs, idleMs };
      void tick();
    }
    async function tick() {
      clearTimeout(timer);
      if (!fetcher || !root.isConnected) return;
      try { setStatus(await fetcher()); }
      catch (error) { statusMessage.textContent = error.message; statusMessage.hidden = false; schedule(); }
    }
    function schedule() {
      clearTimeout(timer);
      if (!fetcher) return;
      const active = folders.some(folder => KimonoStatus.active(folder.status));
      timer = setTimeout(() => { if (root.isConnected) void tick(); }, active ? intervals.activeMs : intervals.idleMs);
    }

    const searchCard = section("search", t("searchTitle"), { intro: t("searchIntro", { origin: options.origin ?? "VS Code" }) });
    const form = node("form", undefined, searchCard);
    const grid = node("div", undefined, form, "kv-grid");
    const folderSelect = labelled(grid, `${prefix}-search-folder`, t("folder"), document.createElement("select"));
    const folderLabel = folderSelect.parentElement;
    const modes = labelled(grid, `${prefix}-search-modes`, t("modes"), document.createElement("select"));
    for (const [value, label] of Object.entries(t.table.modeOptions)) option(value, label, modes);
    const limit = labelled(grid, `${prefix}-search-limit`, t("limit"), document.createElement("select"));
    for (const value of ["5", "10", "20", "50"]) option(value, value, limit);
    limit.value = "10";
    const kind = labelled(grid, `${prefix}-search-kind`, t("kind"), document.createElement("select"));
    for (const [value, label] of Object.entries(t.table.kinds)) option(value, label, kind);
    const kindLabel = kind.parentElement;
    // Declared nested Git repositories of the selected folder (kimono.repositories); hidden when none.
    const repository = labelled(grid, `${prefix}-search-repository`, t("repository"), document.createElement("select"));
    const repositoryLabel = repository.parentElement;
    repositoryLabel.hidden = true;
    let folderChoices = [];
    function fillRepositories() {
      const declared = folderChoices.find(choice => choice.id === folderSelect.value)?.repositories ?? folderChoices[0]?.repositories ?? [];
      const previous = repository.value;
      repository.replaceChildren(option("", t("allRepositories")), option("root", t("rootRepository")),
        ...declared.map(item => option(item.name ?? item.path, item.name ? `${item.name} · ${item.path}` : item.path)));
      if ([...repository.options].some(item => item.value === previous)) repository.value = previous;
      repositoryLabel.hidden = declared.length === 0;
      if (!declared.length) repository.value = "";
    }
    folderSelect.addEventListener("change", fillRepositories);
    const query = labelled(form, `${prefix}-search-query`, t("query"), document.createElement("input"));
    Object.assign(query, { type: "search", required: true, maxLength: 8192, autocomplete: "off" });
    const expected = labelled(form, `${prefix}-search-expected`, t("expected"), document.createElement("input"), t("expectedHint"));
    Object.assign(expected, { type: "text", autocomplete: "off" });
    // Graph options of aikido_search: neighbours (expand), enclosing symbol (snap), one-call context (pack), reranker.
    const optionsBox = node("fieldset", undefined, form, "kv-options");
    node("legend", t("searchOptions"), optionsBox);
    const optionsGrid = node("div", undefined, optionsBox, "kv-grid");
    function checkbox(name, label, hint) {
      const wrapper = node("label", undefined, optionsGrid, "kv-check");
      const box = document.createElement("input");
      box.type = "checkbox";
      box.id = `${prefix}-search-${name}`;
      wrapper.append(box);
      const words = node("span", undefined, wrapper);
      node("span", label, words);
      node("small", hint, words);
      return box;
    }
    const expandBox = checkbox("expand", t("optionExpand"), t("optionExpandHint"));
    const snapBox = checkbox("snap", t("optionSnap"), t("optionSnapHint"));
    const packBox = checkbox("pack", t("optionPack"), t("optionPackHint"));
    const rerankBox = checkbox("rerank", t("optionRerank"), t("optionRerankHint"));
    const rerankNote = node("p", t("rerankMissing"), optionsBox, "kv-muted");
    rerankNote.hidden = true;
    // undefined: not known yet (Kimono says so in the first answer); false: the reranker model is not installed.
    let searchAvailable = true, rerankAvailable;
    function syncOptions() {
      if (packBox.checked) { expandBox.checked = false; snapBox.checked = false; }
      if (rerankAvailable === false) rerankBox.checked = false;
      expandBox.dataset.kvLocked = String(!searchAvailable || packBox.checked);
      snapBox.dataset.kvLocked = String(!searchAvailable || packBox.checked);
      packBox.dataset.kvLocked = String(!searchAvailable);
      rerankBox.dataset.kvLocked = String(!searchAvailable || rerankAvailable === false);
      rerankNote.hidden = rerankAvailable !== false;
      setBusy(pending);
    }
    packBox.addEventListener("change", syncOptions);
    function setReranker(available) {
      if (available === rerankAvailable) return;
      rerankAvailable = available;
      syncOptions();
    }
    const submitRow = node("div", undefined, form, "kv-actions");
    const run = node("button", t("run"), submitRow);
    run.type = "submit";
    const searchMessage = node("p", "", searchCard, "kv-muted");
    node("p", t("searchNote"), searchCard, "kv-muted");
    const output = node("div", undefined, searchCard, "kv-output");
    output.setAttribute("role", "status");
    output.setAttribute("aria-live", "polite");
    const searchControls = [folderSelect, modes, limit, kind, repository, query, expected, run];

    function configureSearch({ folders: choices = [], kinds = false, available = true, reason, reranker } = {}) {
      const previous = folderSelect.value;
      folderSelect.replaceChildren(...choices.map(choice => option(choice.id, choice.name)));
      if (choices.some(choice => choice.id === previous)) folderSelect.value = previous;
      folderLabel.hidden = choices.length < 2;
      folderChoices = choices;
      fillRepositories();
      kindLabel.hidden = !kinds;
      if (!kinds) kind.value = "";
      for (const control of searchControls) control.dataset.kvLocked = String(!available);
      searchMessage.textContent = available ? "" : reason ?? "";
      searchMessage.hidden = available || !reason;
      searchAvailable = available;
      if (typeof reranker === "boolean") rerankAvailable = reranker;
      syncOptions();
    }

    form.addEventListener("submit", event => {
      event.preventDefault();
      if (pending || !handlers.search) return;
      const values = expected.value.split(/[\n,]/).map(value => value.trim()).filter(Boolean);
      output.replaceChildren(node("p", t("searching"), undefined, "kv-muted"));
      handlers.search({ folder: folderSelect.value || undefined, input: { query: query.value, modes: modes.value.split("+"),
        limit: Number(limit.value), ...(kind.value ? { kind: kind.value } : {}),
        ...(repository.value ? { repository: repository.value } : {}), expected: values,
        ...(expandBox.checked ? { expand: true } : {}), ...(snapBox.checked ? { snap: true } : {}),
        ...(packBox.checked ? { pack: true } : {}), ...(rerankBox.checked ? { rerank: true } : {}) } });
    });

    const modeLabel = mode => t.table.modeLabels[mode] ?? mode;
    const percent = number => `${Math.round(number * 100)}${lang === "fr" ? " " : ""}%`;
    function showSearch(value) {
      output.replaceChildren();
      if (!value) return;
      node("p", t("snapshot", { version: value.snapshot?.version ?? "—", documents: value.snapshot?.documents ?? "—" }), output, "kv-muted");
      const withExpected = value.expected?.length > 0;
      const table = node("table", undefined, output);
      node("caption", t("performance"), table);
      const head = node("tr", undefined, node("thead", undefined, table));
      for (const title of [...t.table.columns, ...(withExpected ? t.table.validationColumns : [])]) node("th", title, head).scope = "col";
      const body = node("tbody", undefined, table);
      for (const item of value.runs) {
        const row = node("tr", undefined, body);
        node("th", modeLabel(item.mode), row).scope = "row";
        node("td", item.status === "not-ready" ? t("notReady") : item.status === "partial" ? t("partial") : item.ok ? t("ok") : t("error"), row);
        node("td", `${item.ms} ms`, row);
        node("td", item.ok ? `${item.count}${item.truncated ? "+" : ""}` : "—", row);
        node("td", item.ok ? String(item.documents.length) : "—", row);
        node("td", item.ok ? `${item.bytes} B` : "—", row).title = t("bytesTitle");
        node("td", item.ok ? [item.engine, item.model].filter(Boolean).join(" · ") : item.error, row);
        if (withExpected) {
          node("td", item.validation ? percent(item.validation.recall) : "—", row);
          node("td", item.validation ? percent(item.validation.precision) : "—", row);
          node("td", item.validation?.firstRelevantRank ? `#${item.validation.firstRelevantRank}` : "—", row);
        }
      }
      for (const item of value.runs) {
        if (item.rerank) {
          const line = item.rerank.status === "applied"
            ? t("rerankApplied", { mode: modeLabel(item.mode), ms: item.rerank.ms ?? "—", candidates: item.rerank.candidates ?? "—", rank: item.rerank.firstFromRank ?? "—" })
            : t("rerankKept", { mode: modeLabel(item.mode), reason: t.table.rerankStates[item.rerank.status] ?? item.rerank.status });
          const paragraph = node("p", line, output, "kv-muted");
          if (item.rerank.reason) paragraph.title = item.rerank.reason;
        } else if (value.options?.rerank && item.ok && !item.pack) node("p", t("rerankUnused", { mode: modeLabel(item.mode) }), output, "kv-muted");
      }
      if (value.runs.some(item => item.rerank?.status === "model-missing")) setReranker(false);
      else if (value.runs.some(item => item.rerank && item.rerank.status !== "model-missing")) setReranker(true);
      const comparison = value.comparison ?? { pairs: [], exclusive: {} };
      if (comparison.pairs.length) {
        node("h3", t("comparison"), output);
        const list = node("ul", undefined, output);
        for (const pair of comparison.pairs) {
          node("li", t("pair", { modes: pair.modes.map(modeLabel).join(" ↔ "), shared: pair.sharedCount, jaccard: percent(pair.jaccard),
            top: t(pair.topAgreement ? "sameTop" : "differentTop") }), list);
        }
        for (const [mode, paths] of Object.entries(comparison.exclusive ?? {})) {
          if (paths.length) node("li", t("only", { mode: modeLabel(mode), paths: paths.join(", ") }), list);
        }
      }
      if (comparison.fused) {
        const fused = node("details", undefined, output);
        node("summary", t("fused"), fused);
        node("p", t("fusedIntro"), fused, "kv-muted");
        const validation = comparison.fused.validation;
        if (validation) node("p", t("fusedValidation", { recall: percent(validation.recall), first: validation.firstRelevantRank ? `#${validation.firstRelevantRank}` : "—" }), fused);
        const ranking = node("ol", undefined, fused);
        for (const entry of comparison.fused.results) {
          node("li", `${entry.path} · ${Object.entries(entry.ranks).map(([mode, rank]) => `${modeLabel(mode)} #${rank}`).join(" · ")}`, ranking);
        }
      }
      for (const item of value.runs.filter(entry => entry.ok)) {
        if (item.pack) { showPack(item); continue; }
        const details = node("details", undefined, output);
        node("summary", t("results", { mode: modeLabel(item.mode), count: item.count }), details);
        if (!item.results.length) node("p", t("noResults"), details);
        const list = node("ol", undefined, details);
        for (const hit of item.results) {
          const entry = node("li", undefined, list);
          const lines = hit.startLine ? (hit.endLine && hit.endLine !== hit.startLine ? `${hit.startLine}-${hit.endLine}` : String(hit.startLine)) : String(hit.line ?? "");
          node("strong", `${hit.path}:${lines}${hit.score === null || hit.score === undefined ? "" : ` · score ${hit.score}`}`, entry);
          if (hit.contentStatus === "metadata-only") node("span", ` · ${t("metadataOnly")}`, entry);
          graphButton(entry, hit.path);
          if (hit.symbols?.length) node("div", t("hitSymbols", { list: hit.symbols.join(", ") }), entry, "kv-muted");
          if (hit.neighbors?.length) pathChips(entry, t("hitNeighbors", { count: hit.neighbors.length }), hit.neighbors);
        }
      }
      for (const item of value.runs.filter(entry => entry.ok && entry.payload !== undefined)) {
        const payload = node("details", undefined, output);
        node("summary", t(item.pack ? "payloadPack" : "payload", { mode: modeLabel(item.mode), bytes: item.bytes }), payload);
        node("pre", JSON.stringify(item.payload), payload);
      }
      const report = { ...value, runs: value.runs.map(({ payload, ...entry }) => entry) };
      const raw = node("details", undefined, output);
      node("summary", t("raw"), raw);
      node("pre", JSON.stringify(report, null, 2), raw);
    }

    function graphButton(parent, path) {
      if (!handlers.graph) return;
      const open = node("button", t("graphOpen"), parent, "secondary kv-link-button");
      open.type = "button";
      open.title = `${t("graphFocus")} · ${path}`;
      open.disabled = pending;
      open.addEventListener("click", () => focusGraph(path));
    }
    // A label and its paths, each a button that centres the file graph on it (plain text without graph).
    function pathChips(parent, label, paths) {
      const box = node("div", undefined, parent, "kv-chips");
      node("span", label, box, "kv-muted");
      for (const path of paths) {
        if (!handlers.graph) { node("span", path, box, "kv-path"); continue; }
        const chip = node("button", path, box, "kv-link-button kv-path");
        chip.type = "button";
        chip.title = `${t("graphFocus")} · ${path}`;
        chip.disabled = pending;
        chip.addEventListener("click", () => focusGraph(path));
      }
      return box;
    }
    const lineText = (start, end) => start ? (end && end !== start ? `${start}-${end}` : String(start)) : "";
    const callText = list => list.map(item => item.weak ? `${item.id} (${t("packWeak")})` : item.id).join(", ");
    // pack: what an agent receives in one call (items with symbol, signature, callers and callees, text; further hits; neighbours; leftovers).
    function showPack(item) {
      const pack = item.pack;
      const details = node("details", undefined, output, "kv-pack");
      details.open = true;
      node("summary", t("packTitle", { mode: modeLabel(item.mode), count: pack.items.length }), details);
      node("p", t.table.packVia[pack.via] ?? pack.via, details, "kv-muted");
      if (pack.truncated) node("p", t("packTruncated"), details, "kv-muted");
      if (!pack.items.length) node("p", t("noResults"), details);
      for (const entry of pack.items) {
        const block = node("div", undefined, details, "kv-pack-item");
        const title = node("h4", undefined, block);
        node("span", `${entry.path}:${lineText(entry.startLine, entry.endLine)}`, title, "kv-path");
        if (entry.symbol) node("span", ` · ${entry.symbol}${entry.kind ? ` (${entry.kind})` : ""}`, title);
        graphButton(title, entry.path);
        if (entry.signature) node("pre", entry.signature, block, "kv-signature");
        if (entry.symbolLines) node("p", t("packSymbolLines", { start: entry.symbolLines[0], end: entry.symbolLines[1] }), block, "kv-muted");
        if (entry.calls.length) node("p", t("packCalls", { list: callText(entry.calls) }), block, "kv-path");
        if (entry.calledBy.length) node("p", t("packCalledBy", { list: callText(entry.calledBy) }), block, "kv-path");
        if (entry.textLines) node("p", t("packTextLines", { start: entry.textLines[0], end: entry.textLines[1] }), block, "kv-muted");
        if (entry.text) node("pre", entry.text, block);
      }
      if (pack.others.length) {
        node("h4", t("packOthers", { count: pack.others.length }), details);
        const list = node("ol", undefined, details);
        for (const other of pack.others) {
          const row = node("li", undefined, list);
          node("span", `${other.path}${other.ranges.length ? `:${other.ranges.map(([start, end]) => lineText(start, end)).join(", ")}` : ""}`, row, "kv-path");
          graphButton(row, other.path);
        }
      }
      if (pack.neighbors.length) {
        node("h4", t("packNeighbors"), details);
        const list = node("ul", undefined, details);
        for (const neighbour of pack.neighbors) {
          const row = node("li", undefined, list);
          node("span", neighbour.path, row, "kv-path");
          if (neighbour.links.length) node("div", t("packLinks", { list: neighbour.links.join(", ") }), row, "kv-muted kv-path");
          if (neighbour.backlinks.length) node("div", t("packBacklinks", { list: neighbour.backlinks.join(", ") }), row, "kv-muted kv-path");
        }
      }
      if (pack.more.length) {
        const heading = node("h4", t("packMore", { count: pack.more.length }), details);
        heading.append(" ");
        node("small", `(${t("packMoreHint")})`, heading);
        const list = node("ul", undefined, details);
        for (const range of pack.more) node("li", `${range.path}:${lineText(range.startLine, range.endLine)}`, list, "kv-path");
      }
    }

    // File graph (aikido_graph: focus, find, impact, broken, orphans, cycles, concept): shown only when the host routes graph requests.
    const graphCard = section("graph", t("graphTitle"), { intro: t("graphIntro") });
    graphCard.hidden = !handlers.graph;
    const graphForm = node("form", undefined, graphCard);
    const graphGrid = node("div", undefined, graphForm, "kv-grid");
    const graphFolder = labelled(graphGrid, `${prefix}-graph-folder`, t("folder"), document.createElement("select"));
    const graphFolderLabel = graphFolder.parentElement;
    graphFolderLabel.hidden = true;
    const graphDepth = labelled(graphGrid, `${prefix}-graph-depth`, t("graphDepth"), document.createElement("select"));
    for (const value of ["1", "2"]) option(value, value, graphDepth);
    graphDepth.value = "2";
    const graphFiles = labelled(graphGrid, `${prefix}-graph-files`, t("graphFiles"), document.createElement("select"));
    for (const value of ["10", "25", "50"]) option(value, value, graphFiles);
    graphFiles.value = "50";
    const graphQuery = labelled(graphForm, `${prefix}-graph-query`, t("graphQuery"), document.createElement("input"), t("graphQueryHint"));
    Object.assign(graphQuery, { type: "search", maxLength: 1024, autocomplete: "off", spellcheck: false });
    const graphSince = labelled(graphForm, `${prefix}-graph-since`, t("graphSince"), document.createElement("input"), t("graphSinceHint"));
    Object.assign(graphSince, { type: "text", maxLength: 200, autocomplete: "off", spellcheck: false });
    const graphRow = node("div", undefined, graphForm, "kv-actions");
    // One submit button per aikido_graph operation; Focus first (Enter in the field centres the file).
    const graphButtons = [["focus", "graphFocus"], ["find", "graphFind"], ["impact", "graphImpact"], ["concept", "graphConcept"],
      ["broken", "graphBroken"], ["orphans", "graphOrphans"], ["cycles", "graphCycles"]].map(([operation, label], index) => {
      const button = node("button", t(label), graphRow, index ? "secondary" : undefined);
      button.type = "submit";
      button.dataset.graph = operation;
      return button;
    });
    const graphCurrentButton = node("button", t("graphCurrent"), graphRow, "secondary");
    graphCurrentButton.type = "button";
    graphCurrentButton.hidden = !options.graphCurrentFile;
    const graphMessage = node("p", "", graphCard, "kv-muted");
    graphMessage.hidden = true;
    const graphOutput = node("div", undefined, graphCard, "kv-output kv-graph");
    graphOutput.setAttribute("role", "status");
    graphOutput.setAttribute("aria-live", "polite");
    const graphControls = [graphFolder, graphDepth, graphFiles, graphQuery, graphSince, ...graphButtons, graphCurrentButton];

    function requestGraph(input) {
      if (pending || !handlers.graph) return;
      graphOutput.replaceChildren(node("p", t("graphLoading"), undefined, "kv-muted"));
      handlers.graph({ folder: graphFolder.value || folderSelect.value || undefined, input });
    }
    const limits = () => ({ depth: Number(graphDepth.value), maxFiles: Number(graphFiles.value) });
    const focusInput = path => ({ operation: "focus", path, ...limits() });
    function focusGraph(path) {
      graphQuery.value = path;
      graphCard.scrollIntoView?.();
      requestGraph(focusInput(path));
    }
    // The request of each operation, from the form; undefined when its required field is empty.
    function graphRequest(operation, value) {
      if (operation === "broken" || operation === "orphans" || operation === "cycles") {
        return { operation, ...(value ? { path: value } : {}), maxFiles: Number(graphFiles.value) };
      }
      if (!value) return undefined;
      if (operation === "find") return { operation, query: value, limit: 20 };
      if (operation === "concept") return { operation, query: value, depth: Number(graphDepth.value), maxFiles: Math.min(20, Number(graphFiles.value)) };
      if (operation === "impact") return { operation, path: value, ...limits(), ...(graphSince.value.trim() ? { since: graphSince.value.trim() } : {}) };
      return focusInput(value);
    }
    graphForm.addEventListener("submit", event => {
      event.preventDefault();
      const request = graphRequest(event.submitter?.dataset.graph ?? "focus", graphQuery.value.trim());
      if (request) requestGraph(request);
      else { graphOutput.replaceChildren(node("p", t("graphNeedsValue"), undefined, "kv-muted")); graphQuery.focus(); }
    });
    graphCurrentButton.addEventListener("click", () => requestGraph({ operation: "focus", current: true, ...limits() }));

    function configureGraph({ folders: choices = [], available = true, reason } = {}) {
      const previous = graphFolder.value;
      graphFolder.replaceChildren(...choices.map(choice => option(choice.id, choice.name)));
      if (choices.some(choice => choice.id === previous)) graphFolder.value = previous;
      graphFolderLabel.hidden = choices.length < 2;
      for (const control of graphControls) control.dataset.kvLocked = String(!available);
      graphMessage.textContent = available ? "" : reason ?? "";
      graphMessage.hidden = available || !reason;
      setBusy(pending);
    }

    function graphFile(parent, path, extra) {
      const item = node("li", undefined, parent);
      const open = node("button", path, item, "kv-link-button kv-path");
      open.type = "button";
      open.title = t("graphFocus");
      open.disabled = pending;
      open.addEventListener("click", () => focusGraph(path));
      if (extra) node("span", ` · ${extra}`, item, "kv-muted");
      return item;
    }
    function graphColumn(parent, title, hint, nodes, pivot) {
      const column = node("section", undefined, parent, "kv-graph-column");
      const heading = node("h4", title, column);
      heading.append(" ");
      node("small", `(${nodes.length}) · ${hint}`, heading);
      if (!nodes.length) { node("p", t("graphNone"), column, "kv-muted"); return; }
      const list = node("ul", undefined, column);
      for (const item of nodes) {
        const reciprocal = pivot && pivot.links.includes(item.path) && pivot.backlinks.includes(item.path);
        graphFile(list, item.path, [t("graphLevel", { rank: Math.abs(item.rank) }), reciprocal ? t("graphReciprocal") : ""].filter(Boolean).join(" · "));
      }
    }
    const reasonText = reason => t.table.graphReasons[reason] ?? reason;
    const excludedText = list => list.map(item => `${item.path} (${reasonText(item.reason)})`).join(", ");
    const rootText = root => root || t("graphRoot");
    function listSection(parent, title, hint, className) {
      const block = node("section", undefined, parent, className ?? "kv-graph-column");
      const heading = node("h4", title, block);
      if (hint) { heading.append(" "); node("small", `(${hint})`, heading); }
      return block;
    }

    // Plain SVG map (no dependency): layers laid out by layoutMap, nodes clickable to centre them; the lists stay below.
    const svgNamespace = "http://www.w3.org/2000/svg";
    function svg(tag, attributes, parent) {
      const element = document.createElementNS(svgNamespace, tag);
      for (const [name, value] of Object.entries(attributes ?? {})) element.setAttribute(name, String(value));
      parent?.append(element);
      return element;
    }
    function drawMap(map, label) {
      if (!map) return;
      const width = Math.round(Math.min(900, Math.max(300, graphOutput.clientWidth || 640)));
      const layout = layoutMap(map, width);
      const figure = node("figure", undefined, graphOutput, "kv-map-figure");
      const canvas = svg("svg", { class: "kv-map", viewBox: `0 0 ${layout.width} ${layout.height}`, width: layout.width, height: layout.height,
        role: "group", "aria-label": label }, figure);
      const defs = svg("defs", undefined, canvas);
      for (const [id, className] of [["arrow", "kv-map-arrow"], ["arrow-broken", "kv-map-arrow kv-map-arrow-broken"]]) {
        const marker = svg("marker", { id: `${prefix}-map-${id}`, viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 7, markerHeight: 7,
          orient: "auto-start-reverse", class: className }, defs);
        svg("path", { d: "M0,0 L10,5 L0,10 z" }, marker);
      }
      for (const heading of layout.headings) svg("text", { x: heading.x, y: heading.y, class: "kv-map-heading", "text-anchor": heading.anchor }, canvas).textContent = heading.text;
      for (const edge of layout.edges) {
        const broken = edge.kind === "broken";
        svg("path", { d: edge.d, class: `kv-map-edge kv-map-edge-${edge.kind}`,
          [edge.reversed ? "marker-start" : "marker-end"]: `url(#${prefix}-map-${broken ? "arrow-broken" : "arrow"})`,
          ...(edge.kind === "reciprocal" ? { [edge.reversed ? "marker-end" : "marker-start"]: `url(#${prefix}-map-arrow)` } : {}) }, canvas);
      }
      for (const item of layout.nodes) {
        const group = svg("g", { class: `kv-map-node kv-map-${item.kind}${item.weak ? " kv-map-weak" : ""}${item.test ? " kv-map-test" : ""}` }, canvas);
        svg("title", undefined, group).textContent = item.kind === "more" ? item.label : item.path;
        svg("rect", { x: item.x, y: item.y, width: item.w, height: item.h, rx: 6 }, group);
        svg("text", { x: item.x + 8, y: item.y + item.h / 2 + 4 }, group).textContent = item.label;
        if (item.clickable && handlers.graph) {
          group.setAttribute("tabindex", "0");
          group.setAttribute("role", "button");
          group.setAttribute("aria-label", `${t("graphFocus")} · ${item.path}`);
          group.addEventListener("click", () => { if (!pending) focusGraph(item.path); });
          group.addEventListener("keydown", event => {
            if ((event.key === "Enter" || event.key === " ") && !pending) { event.preventDefault(); focusGraph(item.path); }
          });
        }
      }
      if (map.legend) node("figcaption", t(map.legend), figure, "kv-muted");
    }
    // Template tokens: layoutMap receives the visible texts already translated.
    const mapTexts = { more: count => t("graphMapMore", { count }), heading: key => key.startsWith("level:") ? t("graphLevel", { rank: key.slice(6) }) : t(key) };

    function showFocus(value) {
      const pivot = value.nodes.find(item => item.rank === 0);
      node("span", value.focus, node("h3", `${t("graphFocusTitle")} `, graphOutput), "kv-path");
      if (value.missing) {
        node("p", t("graphMissing", { path: value.focus }), graphOutput);
        if (value.suggestions?.length) {
          node("p", t("graphMissingSuggestions"), graphOutput, "kv-muted");
          const list = node("ol", undefined, graphOutput);
          for (const entry of value.suggestions) graphFile(list, entry.path, entry.name !== entry.path.split("/").pop() ? entry.name : "");
        }
        return;
      }
      node("p", t("graphSummary", { count: value.nodes.length, depth: value.limits.depth, maxFiles: value.limits.maxFiles }), graphOutput, "kv-muted");
      if (value.truncated) node("p", t("graphTruncated"), graphOutput, "kv-muted");
      if (pivot) {
        node("p", t("graphCounts", { links: pivot.links.length, backlinks: pivot.backlinks.length, broken: pivot.broken.length }), graphOutput);
        drawMap(focusMap(value, mapTexts), t("graphMapLabel", { path: value.focus }));
        if (handlers.graph) node("p", t("graphMapHint"), graphOutput, "kv-muted");
      }
      const columns = node("div", undefined, graphOutput, "kv-graph-columns");
      const sides = focusColumns(value);
      graphColumn(columns, t("graphIncoming"), t("graphIncomingHint"), sides.incoming, pivot);
      graphColumn(columns, t("graphOutgoing"), t("graphOutgoingHint"), sides.outgoing, pivot);
      if (pivot?.broken.length) {
        const broken = node("section", undefined, graphOutput, "kv-graph-broken");
        node("h4", `${t("graphBroken")} (${pivot.broken.length})`, broken);
        const list = node("ul", undefined, broken);
        for (const target of pivot.broken) node("li", target, list, "kv-path");
      }
      if (pivot?.excluded?.length) {
        const excluded = listSection(graphOutput, `${t("graphExcluded")} (${pivot.excluded.length})`, t("graphExcludedHint"), "kv-graph-broken");
        const list = node("ul", undefined, excluded);
        for (const target of pivot.excluded) {
          const row = node("li", undefined, list);
          node("span", target.path, row, "kv-path");
          node("span", ` · ${reasonText(target.reason)}`, row, "kv-muted");
        }
      }
    }
    function changeLines(parent, title, set) {
      const rows = [["changeAdded", set.added], ["changeRemoved", set.removed], ["changeModified", set.modified ?? []]].filter(([, list]) => list.length);
      if (!rows.length) return;
      const block = node("div", undefined, parent);
      node("strong", title, block);
      for (const [key, list] of rows) node("div", t(key, { list: list.join(", ") }), block, "kv-path");
    }
    function showImpact(value) {
      node("span", value.target, node("h3", `${t("impactTitle")} `, graphOutput), "kv-path");
      node("p", t("impactSummary", { count: value.nodes.length, sure: value.sure, depth: value.limits.depth, maxFiles: value.limits.maxFiles }), graphOutput, "kv-muted");
      if (value.truncated) node("p", t("graphTruncated"), graphOutput, "kv-muted");
      if (value.since) {
        const changes = listSection(graphOutput, t("impactSince", { since: value.since }), value.revision ? t("impactRevision", { revision: value.revision.slice(0, 12) }) : "", "kv-graph-broken");
        const sets = value.changes;
        if (sets) {
          changeLines(changes, t("impactFiles"), sets.files);
          changeLines(changes, t("impactSymbols"), sets.symbols);
          changeLines(changes, t("impactEdges"), sets.edges);
        }
        if (!sets || ![sets.files, sets.symbols, sets.edges].some(set => set.added.length || set.removed.length || (set.modified ?? []).length)) node("p", t("impactNoChange"), changes, "kv-muted");
      }
      const tests = listSection(graphOutput, `${t("impactTests")} (${value.tests.length})`, t("impactTestsHint"), "kv-graph-broken");
      if (!value.tests.length) node("p", t("impactNoTests"), tests, "kv-muted");
      else {
        const list = node("ul", undefined, tests);
        for (const test of value.tests) graphFile(list, test.path, [t("graphLevel", { rank: test.depth }), test.weak ? t("impactWeak") : ""].filter(Boolean).join(" · "));
      }
      drawMap(impactMap(value, mapTexts), t("impactMapLabel", { path: value.target }));
      const dependents = listSection(graphOutput, `${t("impactDependents")} (${value.nodes.length})`, t("impactDependentsHint"));
      if (!value.nodes.length) node("p", t("graphNone"), dependents, "kv-muted");
      else {
        const list = node("ul", undefined, dependents);
        for (const item of value.nodes) {
          const row = graphFile(list, item.path, [item.symbol ? `#${item.symbol}` : "", t("graphLevel", { rank: item.depth }),
            item.edge ? t("impactVia", { edge: item.edge }) : "", item.to?.length ? `→ ${item.to.map(path => path.split("/").pop()).join(", ")}` : "",
            item.weak ? t("impactWeak") : ""].filter(Boolean).join(" · "));
          if (item.weak) row.classList.add("kv-weak");
        }
      }
    }
    function showBroken(value) {
      node("h3", t("brokenTitle", { root: rootText(value.root) }), graphOutput);
      if (value.truncated) node("p", t("graphListTruncated"), graphOutput, "kv-muted");
      const broken = listSection(graphOutput, t("brokenSummary", { count: value.nodes.length }), "", "kv-graph-broken");
      if (!value.nodes.length) node("p", t("brokenNone"), broken, "kv-muted");
      const list = node("ul", undefined, broken);
      for (const item of value.nodes) {
        const row = graphFile(list, item.path);
        node("div", t("brokenMissing", { list: item.broken.join(", ") }), row, "kv-path kv-broken-text");
        if (item.excluded.length) node("div", t("brokenExcluded", { list: excludedText(item.excluded) }), row, "kv-muted kv-path");
      }
      if (value.excluded.length) {
        const excluded = listSection(graphOutput, t("brokenExcludedOnly", { count: value.excluded.length }), t("graphExcludedHint"), "kv-graph-broken");
        const others = node("ul", undefined, excluded);
        for (const item of value.excluded) node("div", excludedText(item.excluded), graphFile(others, item.path), "kv-muted kv-path");
      }
    }
    function showOrphans(value) {
      node("h3", t("orphansTitle", { root: rootText(value.root), total: value.total }), graphOutput);
      node("p", t("orphansHint"), graphOutput, "kv-muted");
      if (value.truncated) node("p", t("graphListTruncated"), graphOutput, "kv-muted");
      if (!value.nodes.length) { node("p", t("orphansNone"), graphOutput, "kv-muted"); return; }
      const list = node("ul", undefined, graphOutput);
      for (const path of value.nodes) graphFile(list, path);
    }
    function showCycles(value) {
      node("h3", t("cyclesTitle", { root: rootText(value.root), total: value.total }), graphOutput);
      node("p", t("cyclesHint"), graphOutput, "kv-muted");
      if (value.truncated) node("p", t("graphListTruncated"), graphOutput, "kv-muted");
      if (!value.cycles.length) { node("p", t("cyclesNone"), graphOutput, "kv-muted"); return; }
      for (const cycle of value.cycles) {
        const block = listSection(graphOutput, t("cycleSize", { size: cycle.size }), "", "kv-graph-broken");
        const list = node("ul", undefined, block);
        for (const path of cycle.files) graphFile(list, path);
        if (cycle.path.length) node("p", t("cycleLoop", { path: cycle.path.join(" → ") }), block, "kv-muted kv-path");
      }
    }
    function showConcept(value) {
      node("h3", t("conceptTitle", { query: value.query }), graphOutput);
      if (!value.concepts.length) { node("p", t("conceptNone"), graphOutput, "kv-muted"); return; }
      node("p", t("conceptHint"), graphOutput, "kv-muted");
      if (value.truncated) node("p", t("graphListTruncated"), graphOutput, "kv-muted");
      for (const concept of value.concepts) {
        const block = node("section", undefined, graphOutput, "kv-graph-broken");
        const heading = node("h4", concept.term, block);
        if (concept.relation) {
          heading.append(" ");
          node("small", `(${[t.table.conceptRelations[concept.relation], concept.via ? t("conceptVia", { via: concept.via }) : ""].filter(Boolean).join(" · ")})`, heading);
        }
        if (concept.definition) node("p", concept.definition, block);
        if (concept.path) {
          const where = node("div", undefined, block, "kv-chips");
          node("span", t("conceptDefined"), where, "kv-muted");
          const open = node("button", `${concept.path}:${concept.line}`, where, "kv-link-button kv-path");
          open.type = "button";
          open.title = `${t("graphFocus")} · ${concept.path}`;
          open.disabled = pending;
          open.addEventListener("click", () => focusGraph(concept.path));
        }
      }
      const symbols = listSection(graphOutput, t("conceptSymbols", { count: value.symbols.length }));
      if (!value.symbols.length) node("p", t("graphNone"), symbols, "kv-muted");
      else {
        const list = node("ol", undefined, symbols);
        for (const symbol of value.symbols) {
          graphFile(list, `${symbol.path}`, [`${symbol.name}${symbol.kind ? ` (${symbol.kind})` : ""}${symbol.range ? ` · ${lineText(symbol.range.start, symbol.range.end)}` : ""}`,
            t.table.conceptMatch[symbol.match] ?? symbol.match, t("conceptScore", { score: symbol.score })].filter(Boolean).join(" · "));
        }
      }
      const files = listSection(graphOutput, t("conceptFiles", { count: value.files.length }));
      if (!value.files.length) node("p", t("graphNone"), files, "kv-muted");
      else {
        const list = node("ol", undefined, files);
        for (const file of value.files) graphFile(list, file.path, t("conceptScore", { score: file.score }));
      }
    }
    function showGraph(value) {
      graphOutput.replaceChildren();
      if (!value) return;
      if (value.status === "unavailable") { node("p", t("graphUnavailable"), graphOutput, "kv-muted"); return; }
      if (value.operation === "find") {
        node("h3", t("graphMatches", { query: value.query, count: value.entries.length }), graphOutput);
        if (!value.entries.length) node("p", t("graphNoMatch"), graphOutput, "kv-muted");
        const list = node("ol", undefined, graphOutput);
        for (const entry of value.entries) graphFile(list, entry.path, entry.name !== entry.path.split("/").pop() ? entry.name : "");
      } else if (value.operation === "impact") showImpact(value);
      else if (value.operation === "broken") showBroken(value);
      else if (value.operation === "orphans") showOrphans(value);
      else if (value.operation === "cycles") showCycles(value);
      else if (value.operation === "concept") showConcept(value);
      else showFocus(value);
      if (value.payload !== undefined) {
        const raw = node("details", undefined, graphOutput);
        node("summary", t("graphRaw"), raw);
        node("pre", JSON.stringify(value.payload, null, 2), raw);
      }
    }

    function setBusy(value) {
      pending = Boolean(value);
      root.querySelectorAll(".kv-slot-status button, .kv-slot-models button, .kv-slot-models select, .kv-slot-search button, .kv-slot-search input, .kv-slot-search select, .kv-slot-graph button, .kv-slot-graph input, .kv-slot-graph select").forEach(element => {
        element.disabled = pending || element.dataset.kvLocked === "true";
      });
    }
    function setEnabled(value) { enabled = Boolean(value); renderStatus(); }
    function setNotice(text) { notice.textContent = text ?? ""; if (text) failure.textContent = ""; }
    function setError(text) { failure.textContent = text ?? ""; if (text) notice.textContent = ""; }
    function focusSearch() { searchCard.scrollIntoView?.(); query.focus(); }
    function focusGraphSection() { graphCard.scrollIntoView?.(); graphQuery.focus(); }
    function dispose() { clearTimeout(timer); clearTimeout(modelsTimer); fetcher = undefined; }

    setHeader(options);
    return { t, language: lang, section, setHeader, setStatus, poll, refreshStatus: tick, configureSearch, showSearch,
      configureGraph, showGraph, focusGraph, focusGraphSection, configureModels, showModels, setBusy, setEnabled, setNotice, setError, focusSearch, dispose, get pending() { return pending; } };
  }

  // Neighbourhood and impact maps: pure data for the SVG of the file graph (tested without a DOM).
  const mapLimit = 10;
  const defaultMapTexts = { more: count => `+${count}`, heading: key => key };
  function capped(nodes, texts, key) {
    if (nodes.length <= mapLimit) return nodes;
    const kept = nodes.slice(0, mapLimit - 1);
    return [...kept, { id: `more:${key}`, path: "", kind: "more", label: texts.more(nodes.length - kept.length), clickable: false }];
  }
  /** Focus result → layers (incoming, pivot, outgoing with reciprocal and broken targets) and typed edges. */
  /**
   * Focus result → the incoming and outgoing lists. A reciprocal file has one rank but is both a link and a backlink of
   * the pivot: it is listed on both sides, so the lists match the pivot counts (links, backlinks).
   */
  function focusColumns(value) {
    const pivot = value?.nodes?.find(item => item.rank === 0);
    const nodes = value?.nodes ?? [];
    const direct = (item, paths) => item.rank !== 0 && (paths ?? []).includes(item.path);
    return { incoming: nodes.filter(item => item.rank < 0 || direct(item, pivot?.backlinks)),
      outgoing: nodes.filter(item => item.rank > 0 || direct(item, pivot?.links)) };
  }
  function focusMap(value, texts = defaultMapTexts) {
    const pivot = value?.nodes?.find(item => item.rank === 0);
    if (!pivot) return undefined;
    const incoming = pivot.backlinks.filter(path => !pivot.links.includes(path) && path !== pivot.path);
    const outgoing = pivot.links.filter(path => !pivot.backlinks.includes(path) && path !== pivot.path);
    const reciprocal = pivot.links.filter(path => pivot.backlinks.includes(path) && path !== pivot.path);
    const file = (path, kind) => ({ id: `${kind}:${path}`, path, kind, clickable: kind !== "broken" });
    const left = capped(incoming.map(path => file(path, "file")), texts, "in");
    const right = capped([...outgoing.map(path => file(path, "file")), ...reciprocal.map(path => file(path, "reciprocal")),
      ...pivot.broken.map(path => file(path, "broken"))], texts, "out");
    const centre = { id: `pivot:${pivot.path}`, path: pivot.path, kind: "pivot", clickable: false };
    const edges = [...left.filter(item => item.kind !== "more").map(item => ({ from: item.id, to: centre.id, kind: "link" })),
      ...right.filter(item => item.kind !== "more").map(item => ({ from: centre.id, to: item.id, kind: item.kind === "file" ? "link" : item.kind }))];
    return { layers: [{ heading: texts.heading("graphIncoming"), nodes: left }, { heading: "", nodes: [centre] },
      { heading: texts.heading("graphOutgoing"), nodes: right }], edges, legend: "graphMapLegend" };
  }
  /**
   * Impact result → files by dependency level (deepest first), then the target. Level 1 points at the target, a deeper
   * file at those it depends on (`to`); a file folded in « more » is reached through that node.
   */
  function impactMap(value, texts = defaultMapTexts) {
    if (!value?.target) return undefined;
    const target = value.target.split("#")[0];
    const tests = new Set((value.tests ?? []).map(item => item.path));
    const files = new Map();
    for (const item of [...(value.nodes ?? []), ...(value.tests ?? []).map(test => ({ path: test.path, depth: test.depth, weak: test.weak }))]) {
      if (!item.path || item.path === target) continue;
      const known = files.get(item.path);
      if (!known) files.set(item.path, { path: item.path, depth: item.depth, weak: item.weak === true, to: new Set(item.to ?? []) });
      else {
        if (item.depth < known.depth) { known.depth = item.depth; known.to = new Set(item.to ?? []); }
        else if (item.depth === known.depth) for (const path of item.to ?? []) known.to.add(path);
        known.weak = known.weak && item.weak === true;
      }
    }
    if (!files.size) return undefined;
    const depths = [...new Set([...files.values()].map(item => item.depth))].sort((a, b) => b - a);
    // Nearest level first: test files, then those a deeper file depends on (kept out of « more »), each level facing the one it points at.
    const pointed = new Set([...files.values()].flatMap(item => [...item.to]));
    const position = new Map();
    const facing = item => Math.min(...[...item.to].map(path => position.get(path) ?? Infinity));
    const sorted = new Map([...depths].reverse().map(depth => {
      const level = [...files.values()].filter(item => item.depth === depth).sort((a, b) => Number(tests.has(b.path)) - Number(tests.has(a.path))
        || Number(pointed.has(b.path)) - Number(pointed.has(a.path)) || facing(a) - facing(b) || a.path.localeCompare(b.path));
      level.forEach((item, index) => position.set(item.path, index));
      return [depth, level];
    }));
    const layers = depths.map(depth => ({ heading: texts.heading(`level:${depth}`), depth,
      nodes: capped(sorted.get(depth).map(item => ({ id: `file:${item.path}`, path: item.path, kind: "file", weak: item.weak, test: tests.has(item.path), clickable: true })), texts, `d${depth}`) }));
    const centre = { id: `pivot:${target}`, path: target, kind: "pivot", clickable: false };
    const nearest = Math.min(...depths);
    const drawn = new Map(layers.flatMap(layer => layer.nodes.filter(item => item.kind !== "more").map(item => [item.path, item.id])));
    const placeOf = path => path === target ? centre.id : drawn.get(path) ?? (files.has(path) ? `more:d${files.get(path).depth}` : undefined);
    const edges = layers.flatMap(layer => layer.nodes.filter(item => item.kind !== "more").flatMap(item => {
      const ends = layer.depth === nearest ? [centre.id] : [...new Set([...files.get(item.path).to].map(placeOf))].filter(Boolean);
      return ends.map(to => ({ from: item.id, to, kind: item.weak ? "weak" : "link" }));
    }));
    return { layers: [...layers, { heading: "", nodes: [centre] }], edges, legend: "impactMapLegend" };
  }
  // Fits a path in `chars` characters, keeping its end (the file name).
  const fitLabel = (path, chars) => path.length <= chars ? path : `…${path.slice(-(Math.max(4, chars) - 1))}`;
  /**
   * Positions for `map` in a `width` px wide SVG. Wide: one column per layer, edges left to right. Narrow (< 560 px):
   * layers stacked top to bottom, nodes in a grid, edges top to bottom. Edge paths are cubic curves between box sides.
   */
  function layoutMap(map, width) {
    const pad = 8, nodeHeight = 28, gap = 8, headingHeight = 20, charWidth = 7.4, clear = 3;
    const vertical = width < 560;
    const placed = new Map(), nodes = [], headings = [];
    let height = pad;
    if (!vertical) {
      const columns = map.layers.length, columnGap = 40;
      const columnWidth = (width - 2 * pad - (columns - 1) * columnGap) / columns;
      const rows = Math.max(...map.layers.map(layer => layer.nodes.length));
      const area = rows * nodeHeight + (rows - 1) * gap;
      map.layers.forEach((layer, index) => {
        const x = pad + index * (columnWidth + columnGap);
        if (layer.heading) headings.push({ x: x + columnWidth / 2, y: pad + 13, text: layer.heading, anchor: "middle" });
        const used = layer.nodes.length * nodeHeight + (layer.nodes.length - 1) * gap;
        layer.nodes.forEach((item, row) => {
          const box = { ...item, x, y: pad + headingHeight + (area - used) / 2 + row * (nodeHeight + gap), w: columnWidth, h: nodeHeight, layer: index };
          placed.set(item.id, box); nodes.push(box);
        });
      });
      height = pad + headingHeight + area + pad;
    } else {
      const minimum = 140;
      map.layers.forEach((layer, index) => {
        if (layer.heading) { headings.push({ x: pad, y: height + 13, text: layer.heading, anchor: "start" }); height += headingHeight; }
        const pivotOnly = layer.nodes.length === 1 && layer.nodes[0].kind === "pivot";
        const perRow = pivotOnly ? 1 : Math.max(1, Math.min(layer.nodes.length, Math.floor((width - 2 * pad + gap) / (minimum + gap))));
        const boxWidth = pivotOnly ? Math.min(width - 2 * pad, 300) : (width - 2 * pad - (perRow - 1) * gap) / perRow;
        layer.nodes.forEach((item, position) => {
          const row = Math.floor(position / perRow), column = position % perRow;
          const x = pivotOnly ? (width - boxWidth) / 2 : pad + column * (boxWidth + gap);
          const box = { ...item, x, y: height + row * (nodeHeight + gap), w: boxWidth, h: nodeHeight, layer: index };
          placed.set(item.id, box); nodes.push(box);
        });
        height += Math.ceil(layer.nodes.length / perRow) * (nodeHeight + gap) - gap + (index < map.layers.length - 1 ? 28 : 0);
      });
      height += pad;
    }
    for (const box of nodes) box.label = box.kind === "more" ? box.label : fitLabel(box.path, Math.floor((box.w - 16) / charWidth));
    const round = value => Math.round(value * 10) / 10;
    const edges = map.edges.map(edge => {
      const from = placed.get(edge.from), to = placed.get(edge.to);
      if (!from || !to) return undefined;
      const forward = from.layer <= to.layer;
      const [a, b] = forward ? [from, to] : [to, from];
      let d;
      if (!vertical) {
        const x1 = a.x + a.w + clear, y1 = a.y + a.h / 2, x2 = b.x - clear, y2 = b.y + b.h / 2, bend = (x2 - x1) / 2;
        d = `M${round(x1)},${round(y1)} C${round(x1 + bend)},${round(y1)} ${round(x2 - bend)},${round(y2)} ${round(x2)},${round(y2)}`;
      } else {
        const x1 = a.x + a.w / 2, y1 = a.y + a.h + clear, x2 = b.x + b.w / 2, y2 = b.y - clear, bend = (y2 - y1) / 2;
        d = `M${round(x1)},${round(y1)} C${round(x1)},${round(y1 + bend)} ${round(x2)},${round(y2 - bend)} ${round(x2)},${round(y2)}`;
      }
      // Paths always run from the earlier layer; an edge drawn backwards keeps its meaning through the markers.
      return { from: edge.from, to: edge.to, kind: edge.kind, d, reversed: !forward };
    }).filter(Boolean);
    return { width, height: Math.ceil(height), vertical, nodes, edges, headings };
  }

  return { create, focusColumns, focusMap, impactMap, language, layoutMap, strings, translator };
}));
