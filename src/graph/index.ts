/** Code graph (lot K3): entry point for the MCP surface (lot K4). */
export { CodeGraph, directoryId, qualifiedName, type CodeGraphOptions, type GraphChange, type GraphUpdate } from './code-graph.js';
export { ConceptIndex, conceptLimits, docComment, nameTokens, type ConceptMention, type Implementations, type ImplementationSymbol,
  type MentionOptions } from './concepts.js';
export { analysisSide, cycles, dependencyEdges, diffFile, entryPoint, fileOf, gitBlobId, graphSide, impactOf, members, orphans,
  removedUsers, reverseIndex, testFile, type Cycle, type EdgeKey, type FileChanges, type FileSide, type ImpactNode, type ImpactOptions,
  type ImpactResult, type ImpactSeed, type ImpactTest, type ImpactUser } from './impact.js';
export { withExclusions, type TargetProbe } from './excluded.js';
export { LinkIndex, type IndexedFile } from './link-index.js';
export { clampLimits, documentPredicate, excludedPath, extensionOf, hiddenPath, loadLinkRules, trimSlashes, unwatchedPath, type LinkRules } from './rules.js';
export { derivedSnapshot, SnapshotGraphs, snapshotListing, type GraphSnapshot, type SnapshotGraph, type SnapshotGraphsOptions } from './snapshot-graphs.js';
export { JsonAnalysisSource, listDirectory, type FileAnalysisSource, type FileListing, type FileSymbols } from './source.js';
export * from './types.js';
