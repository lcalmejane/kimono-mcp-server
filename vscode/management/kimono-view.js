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
      graphTitle: "File graph",
      graphIntro: "Links between project files as agents read them with aikido_graph: files that point to the focused file (incoming) and files it cites (outgoing). Read-only.",
      graphQuery: "File or name", graphQueryHint: "(path relative to the ROOT for Focus; part of a name for Find)",
      graphDepth: "Depth", graphFiles: "Files", graphFocus: "Focus", graphFind: "Find", graphCurrent: "Current file", graphOpen: "Graph",
      graphLoading: "Reading the graph…", graphUnavailable: "Graph unavailable: this Kimono server does not provide aikido_graph. Update Kimono to use the file graph.",
      graphFocusTitle: "Focus:", graphSummary: "Files: {count} · depth {depth} · at most {maxFiles}", graphTruncated: "Truncated: raise the limits or focus a closer file.",
      graphCounts: "Outgoing: {links} · incoming: {backlinks} · broken: {broken}",
      graphIncoming: "Incoming", graphIncomingHint: "files that point to this one", graphOutgoing: "Outgoing", graphOutgoingHint: "files this one cites",
      graphReciprocal: "reciprocal", graphBroken: "Broken links", graphLevel: "level {rank}", graphNone: "None.",
      graphMatches: "Files matching “{query}” ({count})", graphNoMatch: "No file matches.", graphRaw: "Raw MCP response (aikido_graph)",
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
      graphTitle: "Graphe des fichiers",
      graphIntro: "Liens entre les fichiers du projet, tels que les agents les lisent avec aikido_graph : fichiers qui pointent vers le fichier central (précédences) et fichiers qu'il cite (suivants). Lecture seule.",
      graphQuery: "Fichier ou nom", graphQueryHint: "(chemin relatif au ROOT pour Centrer ; partie d'un nom pour Chercher)",
      graphDepth: "Profondeur", graphFiles: "Fichiers", graphFocus: "Centrer", graphFind: "Chercher", graphCurrent: "Fichier courant", graphOpen: "Graphe",
      graphLoading: "Lecture du graphe…", graphUnavailable: "Graphe indisponible : ce serveur Kimono ne fournit pas aikido_graph. Mettez Kimono à jour pour utiliser le graphe des fichiers.",
      graphFocusTitle: "Fichier central :", graphSummary: "Fichiers : {count} · profondeur {depth} · au plus {maxFiles}", graphTruncated: "Résultat tronqué : augmentez les limites ou centrez un fichier plus proche.",
      graphCounts: "Suivants : {links} · précédences : {backlinks} · cassés : {broken}",
      graphIncoming: "Précédences", graphIncomingHint: "fichiers qui pointent vers celui-ci", graphOutgoing: "Suivants", graphOutgoingHint: "fichiers cités par celui-ci",
      graphReciprocal: "réciproque", graphBroken: "Liens cassés", graphLevel: "niveau {rank}", graphNone: "Aucun.",
      graphMatches: "Fichiers correspondant à « {query} » ({count})", graphNoMatch: "Aucun fichier ne correspond.", graphRaw: "Réponse MCP brute (aikido_graph)",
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
    const submitRow = node("div", undefined, form, "kv-actions");
    const run = node("button", t("run"), submitRow);
    run.type = "submit";
    const searchMessage = node("p", "", searchCard, "kv-muted");
    node("p", t("searchNote"), searchCard, "kv-muted");
    const output = node("div", undefined, searchCard, "kv-output");
    output.setAttribute("role", "status");
    output.setAttribute("aria-live", "polite");
    const searchControls = [folderSelect, modes, limit, kind, repository, query, expected, run];

    function configureSearch({ folders: choices = [], kinds = false, available = true, reason } = {}) {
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
      setBusy(pending);
    }

    form.addEventListener("submit", event => {
      event.preventDefault();
      if (pending || !handlers.search) return;
      const values = expected.value.split(/[\n,]/).map(value => value.trim()).filter(Boolean);
      output.replaceChildren(node("p", t("searching"), undefined, "kv-muted"));
      handlers.search({ folder: folderSelect.value || undefined, input: { query: query.value, modes: modes.value.split("+"),
        limit: Number(limit.value), ...(kind.value ? { kind: kind.value } : {}),
        ...(repository.value ? { repository: repository.value } : {}), expected: values } });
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
        const details = node("details", undefined, output);
        node("summary", t("results", { mode: modeLabel(item.mode), count: item.count }), details);
        if (!item.results.length) node("p", t("noResults"), details);
        const list = node("ol", undefined, details);
        for (const hit of item.results) {
          const entry = node("li", undefined, list);
          const lines = hit.startLine ? (hit.endLine && hit.endLine !== hit.startLine ? `${hit.startLine}-${hit.endLine}` : String(hit.startLine)) : String(hit.line ?? "");
          node("strong", `${hit.path}:${lines}${hit.score === null || hit.score === undefined ? "" : ` · score ${hit.score}`}`, entry);
          if (hit.contentStatus === "metadata-only") node("span", ` · ${t("metadataOnly")}`, entry);
          if (handlers.graph) {
            const open = node("button", t("graphOpen"), entry, "secondary kv-link-button");
            open.type = "button";
            open.title = `${t("graphFocus")} · ${hit.path}`;
            open.disabled = pending;
            open.addEventListener("click", () => focusGraph(hit.path));
          }
        }
      }
      for (const item of value.runs.filter(entry => entry.ok && entry.payload !== undefined)) {
        const payload = node("details", undefined, output);
        node("summary", t("payload", { mode: modeLabel(item.mode), bytes: item.bytes }), payload);
        node("pre", JSON.stringify(item.payload), payload);
      }
      const report = { ...value, runs: value.runs.map(({ payload, ...entry }) => entry) };
      const raw = node("details", undefined, output);
      node("summary", t("raw"), raw);
      node("pre", JSON.stringify(report, null, 2), raw);
    }

    // File graph (aikido_graph focus and find): shown only when the host routes graph requests.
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
    Object.assign(graphQuery, { type: "search", required: true, maxLength: 1024, autocomplete: "off", spellcheck: false });
    const graphRow = node("div", undefined, graphForm, "kv-actions");
    const graphFocusButton = node("button", t("graphFocus"), graphRow);
    graphFocusButton.type = "submit";
    graphFocusButton.dataset.graph = "focus";
    const graphFindButton = node("button", t("graphFind"), graphRow, "secondary");
    graphFindButton.type = "submit";
    graphFindButton.dataset.graph = "find";
    const graphCurrentButton = node("button", t("graphCurrent"), graphRow, "secondary");
    graphCurrentButton.type = "button";
    graphCurrentButton.hidden = !options.graphCurrentFile;
    const graphMessage = node("p", "", graphCard, "kv-muted");
    graphMessage.hidden = true;
    const graphOutput = node("div", undefined, graphCard, "kv-output kv-graph");
    graphOutput.setAttribute("role", "status");
    graphOutput.setAttribute("aria-live", "polite");
    const graphControls = [graphFolder, graphDepth, graphFiles, graphQuery, graphFocusButton, graphFindButton, graphCurrentButton];

    function requestGraph(input) {
      if (pending || !handlers.graph) return;
      graphOutput.replaceChildren(node("p", t("graphLoading"), undefined, "kv-muted"));
      handlers.graph({ folder: graphFolder.value || folderSelect.value || undefined, input });
    }
    const focusInput = path => ({ operation: "focus", path, depth: Number(graphDepth.value), maxFiles: Number(graphFiles.value) });
    function focusGraph(path) {
      graphQuery.value = path;
      graphCard.scrollIntoView?.();
      requestGraph(focusInput(path));
    }
    graphForm.addEventListener("submit", event => {
      event.preventDefault();
      const value = graphQuery.value.trim();
      if (!value) return;
      requestGraph(event.submitter?.dataset.graph === "find" ? { operation: "find", query: value, limit: 20 } : focusInput(value));
    });
    graphCurrentButton.addEventListener("click", () => requestGraph({ operation: "focus", current: true,
      depth: Number(graphDepth.value), maxFiles: Number(graphFiles.value) }));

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
    function showGraph(value) {
      graphOutput.replaceChildren();
      if (!value) return;
      if (value.status === "unavailable") { node("p", t("graphUnavailable"), graphOutput, "kv-muted"); return; }
      if (value.operation === "find") {
        node("h3", t("graphMatches", { query: value.query, count: value.entries.length }), graphOutput);
        if (!value.entries.length) node("p", t("graphNoMatch"), graphOutput, "kv-muted");
        const list = node("ol", undefined, graphOutput);
        for (const entry of value.entries) graphFile(list, entry.path, entry.name !== entry.path.split("/").pop() ? entry.name : "");
      } else {
        const pivot = value.nodes.find(item => item.rank === 0);
        node("span", value.focus, node("h3", `${t("graphFocusTitle")} `, graphOutput), "kv-path");
        node("p", t("graphSummary", { count: value.nodes.length, depth: value.limits.depth, maxFiles: value.limits.maxFiles }), graphOutput, "kv-muted");
        if (value.truncated) node("p", t("graphTruncated"), graphOutput, "kv-muted");
        if (pivot) node("p", t("graphCounts", { links: pivot.links.length, backlinks: pivot.backlinks.length, broken: pivot.broken.length }), graphOutput);
        const columns = node("div", undefined, graphOutput, "kv-graph-columns");
        graphColumn(columns, t("graphIncoming"), t("graphIncomingHint"), value.nodes.filter(item => item.rank < 0), pivot);
        graphColumn(columns, t("graphOutgoing"), t("graphOutgoingHint"), value.nodes.filter(item => item.rank > 0), pivot);
        if (pivot?.broken.length) {
          const broken = node("section", undefined, graphOutput, "kv-graph-broken");
          node("h4", `${t("graphBroken")} (${pivot.broken.length})`, broken);
          const list = node("ul", undefined, broken);
          for (const target of pivot.broken) node("li", target, list);
        }
      }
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

  return { create, language, strings, translator };
}));
