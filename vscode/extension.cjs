"use strict";

const path = require("node:path");
const fs = require("node:fs/promises");
const { createHash } = require("node:crypto");
const { nativeEnvironment } = require("./native.cjs");
const { registerManagement } = require("./panel.cjs");
const { registerCollaborationCommands } = require("./collaboration.cjs");
const { discoverRepositories, mergeRepositories, installLauncher, syncMcpJson } = require("./host-config.cjs");

const providerId = "kimono.mcp";
const tokenKey = "kimono.remoteBearer";

function remoteUrl(value) {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash ||
      url.protocol !== "https:" && !(url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
    throw new Error("Kimono requires HTTPS (or loopback HTTP), without credentials, query or fragment.");
  }
  return url.href;
}

function register(vscode, context, native = nativeEnvironment) {
  if (!vscode.lm?.registerMcpServerDefinitionProvider) {
    throw new Error("Kimono MCP requires VS Code 1.106 or newer with MCP support.");
  }
  const changed = new vscode.EventEmitter();
  const version = context.extension.packageJSON.version;
  let definitions = new Map();
  let nativeAssets;
  // Mode par défaut d'un hôte (ex. image IDE de Tatami : KIMONO_DEFAULT_MODE=disabled) ; un réglage explicite l'emporte.
  const config = () => {
    const settings = vscode.workspace.getConfiguration("kimono");
    const fallback = ["embedded", "remote", "disabled"].includes(process.env.KIMONO_DEFAULT_MODE) ? process.env.KIMONO_DEFAULT_MODE : undefined;
    if (!fallback) return settings;
    const inspected = settings.inspect?.("mode");
    const explicit = inspected && [inspected.globalValue, inspected.workspaceValue, inspected.workspaceFolderValue].some(value => value !== undefined);
    return explicit ? settings : { ...settings, get: (key, value) => key === "mode" ? fallback : settings.get(key, value), inspect: key => settings.inspect?.(key) };
  };
  // Tool profile of the servers declared to agents (KIMONO_TOOLS, x-kimono-tools, .mcp.json written by Autoconfig).
  const toolsProfile = () => {
    const value = config().get("tools", "agent");
    if (!["agent", "full"].includes(value)) throw new Error("Kimono tools must be agent or full.");
    return value;
  };
  const nodeExecutable = () => path.join(context.extensionPath, "runtime", process.platform === "win32" ? "node.exe" : "node");
  const serverEntry = () => path.join(context.extensionPath, "server", "index.mjs");
  const storageFor = identity => path.join(context.globalStorageUri.fsPath, identity);
  const embeddedFolders = () => (vscode.workspace.workspaceFolders || []).filter(folder => folder.uri.scheme === "file").map(folder => {
    const configured = vscode.workspace.getConfiguration("kimono", folder.uri).get("root", "");
    const root = path.resolve(folder.uri.fsPath, configured);
    const identity = createHash("sha256").update(root).digest("hex").slice(0, 16);
    return { mode: "embedded", name: folder.name, uri: folder.uri, root, identity,
      statusFile: path.join(storageFor(identity), "semantic-status.json") };
  });
  // Declared repositories plus, unless disabled, the nested Git repositories found under ROOT.
  async function repositoriesFor(selected, root) {
    const folder = vscode.workspace.getConfiguration("kimono", selected.uri);
    const declared = folder.get("repositories", []);
    if (!Array.isArray(declared) || declared.length > 64 || !declared.every(item =>
      item && typeof item === "object" && !Array.isArray(item) && typeof item.path === "string")) {
      throw new Error("Kimono repositories must be an array of { path, name?, gitUrl?, branch? }.");
    }
    if (!folder.get("discoverRepositories", true)) return declared;
    return mergeRepositories(declared, await discoverRepositories(root));
  }
  // Repositories the server will index, each tagged "declared" (settings) or "discovered" (found under ROOT).
  async function indexedRepositories(selected) {
    const root = await fs.realpath(selected.root).catch(() => undefined);
    if (!root) return [];
    const declared = vscode.workspace.getConfiguration("kimono", selected.uri).get("repositories", []);
    const paths = new Set((Array.isArray(declared) ? declared : []).map(item => item.path));
    return (await repositoriesFor(selected, root).catch(() => []))
      .map(item => ({ path: item.path, source: paths.has(item.path) ? "declared" : "discovered" }));
  }
  // Points agent-host .mcp.json files at the version-free launcher (on activation, install and update).
  async function syncHosts(create = false) {
    if (!vscode.workspace.isTrusted || config().get("mode", "embedded") !== "embedded") return [];
    const launcher = await installLauncher(context.extensionPath, context.globalStorageUri.fsPath);
    if (!create && !config().get("syncMcpJson", true)) return [];
    // Autoconfig (not the silent activation sync) writes the profile where none is set; a profile chosen explicitly in
    // settings replaces the one already written.
    const tools = create ? toolsProfile() : undefined;
    const inspected = config().inspect?.("tools");
    const set = value => Boolean(value && [value.globalValue, value.workspaceValue, value.workspaceFolderValue].some(item => item !== undefined));
    const chosen = set(inspected);
    const modelSettings = { KIMONO_EMBEDDING_POLICY: ["embeddingPolicy", "auto-speed"] };
    if (config().get("embeddingPolicy", "auto-speed") === "custom") Object.assign(modelSettings, {
      KIMONO_EMBEDDING_CODE_MODEL: ["embeddingCodeModel", "code"], KIMONO_EMBEDDING_DOCUMENTS_MODEL: ["embeddingDocumentsModel", "multilingual-fast"] });
    const models = { KIMONO_MODELS_DIR: path.join(context.globalStorageUri.fsPath, "models"),
      ...Object.fromEntries(Object.entries(modelSettings).map(([key, [name, fallback]]) => [key, config().get(name, fallback)])) };
    const replaceModels = set(config().inspect?.("embeddingPolicy"));
    const results = [];
    for (const selected of embeddedFolders()) {
      const root = await fs.realpath(selected.root).catch(() => undefined);
      if (!root) continue;
      results.push(await syncMcpJson(root, launcher, await repositoriesFor(selected, root), { create, models, replaceModels, ...(create ? { tools, replaceTools: chosen } : {}) }));
    }
    return results;
  }
  // Autoconfig: persist the discovered repositories in each folder setting, then write .mcp.json.
  async function autoconfig() {
    if (!vscode.workspace.isTrusted) throw new Error("Kimono autoconfig requires a trusted workspace.");
    if (config().get("mode", "embedded") !== "embedded") throw new Error("Kimono autoconfig applies to embedded mode only.");
    let repositories = 0;
    for (const selected of embeddedFolders()) {
      const root = await fs.realpath(selected.root).catch(() => undefined);
      if (!root) continue;
      const folder = vscode.workspace.getConfiguration("kimono", selected.uri);
      const declared = folder.get("repositories", []);
      const merged = mergeRepositories(Array.isArray(declared) ? declared : [], await discoverRepositories(root));
      if (merged.length !== declared.length) await folder.update("repositories", merged, vscode.ConfigurationTarget.WorkspaceFolder);
      repositories += merged.length;
    }
    const results = await syncHosts(true);
    const failed = results.find(result => result.error);
    if (failed) throw new Error(failed.error);
    return { repositories, files: results.map(result => result.file) };
  }
  // Full, null-free launch spec shared by MCP definitions and the management panel's own client.
  async function embeddedLaunch(selected) {
    // Validate assets once per activation, before any bundled code is launched.
    nativeAssets ??= native(path.join(context.extensionPath, "native"));
    const environment = await nativeAssets;
    const root = await fs.realpath(selected.root);
    if (!(await fs.stat(root)).isDirectory()) throw new Error("Kimono ROOT must be an existing directory.");
    const storage = storageFor(selected.identity);
    await fs.mkdir(storage, { recursive: true, mode: 0o700 });
    const profile = config().get("gitProfileFile", "");
    if (profile && !path.isAbsolute(profile)) throw new Error("Kimono Git profile path must be absolute.");
    const configFile = config().get("configFile", "");
    if (configFile && !path.isAbsolute(configFile)) throw new Error("Kimono config path must be absolute.");
    const repositories = await repositoriesFor(selected, root);
    const corpusMode = config().get("corpusMode", "rag");
    if (!["aikido", "rag"].includes(corpusMode)) throw new Error("Kimono corpusMode must be aikido or rag.");
    const device = config().get("semanticDevice", "auto");
    const embeddingPolicy = config().get("embeddingPolicy", "auto-speed");
    const snapshotScope = config().get("snapshotScope", "prompt");
    if (!["prompt", "session", "call"].includes(snapshotScope)) throw new Error("Kimono snapshotScope must be prompt, session or call.");
    const snapshotIdleSeconds = config().get("snapshotIdleSeconds", 120);
    if (!Number.isInteger(snapshotIdleSeconds) || snapshotIdleSeconds < 1 || snapshotIdleSeconds > 3600) throw new Error("Invalid Kimono snapshotIdleSeconds setting.");
    if (!["auto-balanced", "auto-speed", "code", "multilingual-fast", "e5", "custom"].includes(embeddingPolicy)) throw new Error("Invalid Kimono embedding policy.");
    const models = ["code","multilingual-fast","e5","jina-code","bge-m3","nomic-v1.5","mxbai-large","e5-large","minilm"];
    const codeModel = config().get("embeddingCodeModel", "code"), documentsModel = config().get("embeddingDocumentsModel", "multilingual-fast");
    if (!models.includes(codeModel) || !models.includes(documentsModel)) throw new Error("Invalid Kimono custom embedding model.");
    if (!["auto", "cpu", "cuda", "coreml"].includes(device)) throw new Error("Kimono semanticDevice must be auto, cpu, cuda or coreml.");
    const semanticEnvironment = {};
    for (const [key, variable, fallback, minimum, maximum] of [
      ["semanticWorkers", "SEMANTIC_WORKERS", 0, 0, 32], ["semanticThreads", "SEMANTIC_THREADS", 0, 0, 32],
      ["semanticBatch", "SEMANTIC_BATCH", 0, 0, 256], ["semanticCpuPercent", "SEMANTIC_CPU_PERCENT", 80, 1, 100],
      ["semanticMemoryPercent", "SEMANTIC_MEMORY_PERCENT", 80, 1, 100],
      // Concurrency pools shared by every agent of this server (same variables and defaults as Docker).
      ["semanticQueryConcurrency", "SEMANTIC_QUERY_CONCURRENCY", 0, 0, 64],
      ["semanticQuerySessions", "SEMANTIC_QUERY_SESSIONS", 0, 0, 64],
      ["semanticQueueLimit", "SEMANTIC_QUEUE_LIMIT", 0, 0, 4096],
      ["searchBatchConcurrency", "SEARCH_BATCH_CONCURRENCY", 0, 0, 20],
      ["grepConcurrency", "GREP_CONCURRENCY", 0, 0, 256],
      ["expandConcurrency", "EXPAND_CONCURRENCY", 0, 0, 64],
    ]) {
      const value = config().get(key, fallback);
      if (!Number.isInteger(value) || value < minimum || value > maximum) throw new Error(`Invalid Kimono ${key} setting.`);
      semanticEnvironment[`KIMONO_${variable}`] = value === 0 ? "auto" : String(value);
    }
    const logLevel = config().get("logLevel", "error");
    if (!["error", "debug"].includes(logLevel)) throw new Error("Kimono logLevel must be error or debug.");
    const tools = toolsProfile();
    const watch = config().get("watch", true);
    if (typeof watch !== "boolean") throw new Error("Kimono watch must be true or false.");
    return {
      command: nodeExecutable(), args: [serverEntry(), "serve", "--root", selected.root], cwd: root,
      env: {
        ...environment,
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        HOME: storage, USERPROFILE: storage, TMPDIR: storage, TMP: storage, TEMP: storage,
        MCP_TRANSPORT: "stdio", AIKIDO_ROOT: root,
        KIMONO_CACHE_DIR: path.join(storage, "cache"),
        // Startup default only: the server's saved per-root policy takes precedence.
        KIMONO_EMBEDDING_POLICY: embeddingPolicy,
        KIMONO_SNAPSHOT_SCOPE: snapshotScope,
        KIMONO_SNAPSHOT_IDLE_MS: String(snapshotIdleSeconds * 1000),
        KIMONO_EMBEDDING_CODE_MODEL: codeModel,
        KIMONO_EMBEDDING_DOCUMENTS_MODEL: documentsModel,
        KIMONO_MODELS_DIR: path.join(context.globalStorageUri.fsPath, "models"),
        KIMONO_STATUS_FILE: selected.statusFile,
        KIMONO_CORPUS_MODE: corpusMode,
        KIMONO_SEMANTIC_DEVICE: device,
        ...semanticEnvironment,
        KIMONO_LOG_LEVEL: logLevel,
        // Agents get the retrieval profile by default; the panel client overrides it with full.
        KIMONO_TOOLS: tools,
        // The extension already follows file events: the graph is refreshed per changed file.
        KIMONO_WATCH: watch ? "true" : "false",
        ...(configFile ? { KIMONO_CONFIG_FILE: configFile } : {}),
        // Validated again by the server (ROOT-relative, no traversal, credential-free URLs).
        ...(repositories.length ? { KIMONO_REPOSITORIES: JSON.stringify(repositories) } : {}),
        ...(profile ? { KIMONO_GIT_PROFILE_FILE: profile } : {}),
      },
    };
  }
  const provider = {
    onDidChangeMcpServerDefinitions: changed.event,
    async provideMcpServerDefinitions(cancellation = { isCancellationRequested: false }) {
      definitions = new Map();
      if (!vscode.workspace.isTrusted || config().get("mode", "embedded") === "disabled") return [];
      if (config().get("mode", "embedded") === "remote") {
        const url = remoteUrl(config().get("url", ""));
        const server = new vscode.McpHttpServerDefinition("Kimono MCP", vscode.Uri.parse(url), {}, version);
        definitions.set(server, { mode: "remote", url });
        return [server];
      }
      const servers = embeddedFolders().map(selected => {
        const server = new vscode.McpStdioServerDefinition(`Kimono: ${selected.name} [${selected.identity.slice(0, 6)}]`,
          nodeExecutable(), [serverEntry(), "serve", "--root", selected.root], {}, version);
        definitions.set(server, selected);
        return server;
      });
      // Some agent hosts launch discovered definitions without invoking the resolver.
      return (await Promise.all(servers.map(server => provider.resolveMcpServerDefinition(server, cancellation))))
        .filter(server => server !== undefined);
    },
    async resolveMcpServerDefinition(server, cancellation) {
      const selected = definitions.get(server);
      if (cancellation.isCancellationRequested || !vscode.workspace.isTrusted || !selected ||
          selected.mode !== config().get("mode", "embedded")) return undefined;
      if (selected.mode === "remote") {
        if (selected.url !== remoteUrl(config().get("url", ""))) return undefined;
        const stored = await context.secrets.get(tokenKey);
        const secret = stored ? JSON.parse(stored) : undefined;
        if (secret && secret.url !== selected.url) {
          throw new Error("The Kimono endpoint changed. Set a token for this endpoint or clear the saved token.");
        }
        server.headers = { "x-kimono-tools": toolsProfile(), ...(secret ? { Authorization: `Bearer ${secret.token}` } : {}) };
      } else {
        const launch = await embeddedLaunch(selected);
        // VS Code merges env: explicitly remove inherited transport, profile and Node options.
        const allowed = new Set(Object.keys(launch.env).map(key => key.toUpperCase()));
        server.env = {
          ...Object.fromEntries(Object.keys(process.env).filter(key => !allowed.has(key.toUpperCase())).map(key => [key, null])),
          ...launch.env,
        };
        server.cwd = vscode.Uri.file(launch.cwd);
      }
      return cancellation.isCancellationRequested || !vscode.workspace.isTrusted ||
        definitions.get(server) !== selected ? undefined : server;
    },
  };
  const refresh = () => { definitions = new Map(); changed.fire(); };
  const syncSilently = () => syncHosts().then(results => results.filter(result => result.error)
    .forEach(result => vscode.window.showWarningMessage?.(`Kimono MCP: ${result.error}`)), () => {});
  syncSilently();
  const report = error => vscode.window.showErrorMessage(`Kimono MCP: ${error instanceof Error ? error.message : String(error)}`);
  const guarded = action => async (...args) => {
    try { return await action(...args); }
    catch (error) { report(error); throw error; }
  };
  const publicProvider = {
    ...provider,
    provideMcpServerDefinitions: guarded(provider.provideMcpServerDefinitions),
    resolveMcpServerDefinition: guarded(provider.resolveMcpServerDefinition),
  };
  /**
   * API d'intégration (version 1) pour les extensions qui consomment Kimono elles-mêmes (tatami-core-agent pour ses
   * tâches autonomes, tatami-agent) : la connexion MCP choisie ici, distante et partagée ou locale. Le jeton distant n'est
   * remis qu'à l'appel ; l'environnement local est complet (rien d'hérité du processus appelant).
   */
  const api = {
    version: 1,
    onDidChange: changed.event,
    mode: () => config().get("mode", "embedded"),
    async connection(root) {
      if (!vscode.workspace.isTrusted) return undefined;
      const mode = config().get("mode", "embedded");
      if (mode === "disabled") return undefined;
      if (mode === "remote") {
        const url = remoteUrl(config().get("url", ""));
        const stored = await context.secrets.get(tokenKey);
        const secret = stored ? JSON.parse(stored) : undefined;
        if (secret && secret.url !== url) throw new Error("The Kimono endpoint changed. Set a token for this endpoint or clear the saved token.");
        return { transport: "http", mode, url, headers: { "x-kimono-tools": toolsProfile(), ...(secret ? { Authorization: `Bearer ${secret.token}` } : {}) } };
      }
      const folders = embeddedFolders();
      const wanted = root ? await fs.realpath(root).catch(() => path.resolve(root)) : undefined;
      let selected = folders[0];
      if (wanted) {
        selected = undefined;
        for (const folder of folders) {
          const folderRoot = await fs.realpath(folder.uri.fsPath).catch(() => folder.uri.fsPath);
          if (folderRoot === wanted || (await fs.realpath(folder.root).catch(() => folder.root)) === wanted) { selected = folder; break; }
        }
      }
      if (!selected) return undefined;
      const launch = await embeddedLaunch(selected);
      return { transport: "stdio", mode, root: selected.root, command: launch.command, args: launch.args, cwd: launch.cwd, env: launch.env };
    },
  };
  const disposables = [
    changed, vscode.lm.registerMcpServerDefinitionProvider(providerId, publicProvider),
    vscode.workspace.onDidChangeConfiguration(event => { if (event.affectsConfiguration("kimono")) { refresh(); syncSilently(); } }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => { refresh(); syncSilently(); }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => { refresh(); syncSilently(); }),
    vscode.commands.registerCommand("kimono.autoconfig", guarded(async (options = {}) => {
      const result = await autoconfig();
      if (!options.quiet) vscode.window.showInformationMessage?.(
        `Kimono MCP: ${result.repositories} repositories declared; ${result.files.join(", ") || "no .mcp.json"} up to date.`);
      return result;
    })),
    context.secrets.onDidChange(event => { if (event.key === tokenKey) refresh(); }),
    vscode.commands.registerCommand("kimono.configure", () => vscode.commands.executeCommand("workbench.action.openSettings", `@ext:${context.extension.id}`)),
    vscode.commands.registerCommand("kimono.setToken", guarded(async () => {
      // Tokens are endpoint-scoped: changing the URL never reuses a credential.
      const url = remoteUrl(config().get("url", ""));
      const token = await vscode.window.showInputBox({ title: "Kimono remote bearer token", password: true, ignoreFocusOut: true });
      if (token === undefined) return;
      if (!token.trim() || /[\r\n]/.test(token)) throw new Error("Enter a nonempty bearer token without newlines, or use Clear Remote Bearer Token.");
      await context.secrets.store(tokenKey, JSON.stringify({ url, token }));
    })),
    vscode.commands.registerCommand("kimono.clearToken", guarded(() => context.secrets.delete(tokenKey))),
    ...(vscode.window?.createTreeView
      ? registerManagement(vscode, context, { config, embeddedFolders, embeddedLaunch, indexedRepositories, remoteUrl, tokenKey, version })
      : []),
  ];
  // Collaboration de connaissance (réplique distante ou projet Tatami Core) : connecteur propre à Kimono.
  if (vscode.window?.createOutputChannel) {
    const collaboration = registerCollaborationCommands(vscode, context, { api, config, showError: report });
    disposables.push(...collaboration.commands, collaboration.output);
  }
  disposables.api = api;
  return disposables;
}

function activate(context) {
  const vscode = require("vscode");
  const disposables = register(vscode, context);
  context.subscriptions.push(...disposables);
  return disposables.api;
}

module.exports = { activate, register, remoteUrl, providerId, tokenKey };
