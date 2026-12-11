/** Code graph (lot K3): entry point for the MCP surface (lot K4). */
export { CodeGraph, type CodeGraphOptions, type GraphChange, type GraphUpdate } from './code-graph.js';
export { ConceptIndex, conceptLimits, docComment, nameTokens, type ConceptMention, type Implementations, type ImplementationSymbol,
  type MentionOptions } from './concepts.js';
export { LinkIndex, type IndexedFile } from './link-index.js';
export { clampLimits, documentPredicate, excludedPath, extensionOf, hiddenPath, loadLinkRules, trimSlashes, type LinkRules } from './rules.js';
export { derivedSnapshot, SnapshotGraphs, snapshotListing, type GraphSnapshot, type SnapshotGraph, type SnapshotGraphsOptions } from './snapshot-graphs.js';
export { JsonAnalysisSource, listDirectory, type FileAnalysisSource, type FileListing } from './source.js';
export * from './types.js';
