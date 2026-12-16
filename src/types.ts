export interface Annotation {
  id: string;
  resolved?: boolean;
  kind?: "highlight" | "edit" | "region";
  targetKind?: "html" | "pdf" | "latex";
  paraNum?: number | null;
  paraEnd?: number | null;
  page?: number | null;
  pageEnd?: number | null;
  pdfVersion?: string;
  repeated?: boolean;
  prefix?: string;
  suffix?: string;
  rects?: Array<[number, number, number, number]>;
  region?: [number, number, number, number];
  texFile?: string;
  texLine?: number;
  texEndLine?: number;
  quote?: string;
  replacement?: string;
  note?: string;
  color?: string;
  createdAt?: number;
  [key: string]: unknown;
}

export interface Proposal {
  id: string;
  title: string;
  file: string;
  original: string;
  replacement: string;
  annotationIds: string[];
  noteHash: string;
  documentId?: string;
  approvalHash?: string;
  page?: number;
  status: "pending" | "approved" | "accepted" | "rejected" | "superseded";
  previousId?: string;
  version?: number;
  summary?: string;
  comments: string[];
  createdAt: number;
}

export interface DraftMeta {
  title?: string;
  titleHtml?: string;
  originalTitle?: string;
  originalTitleHtml?: string;
  subtitle?: string;
  subtitleHtml?: string;
  originalSubtitle?: string;
  originalSubtitleHtml?: string;
  [key: string]: unknown;
}

export interface HeadingEdit {
  text?: string;
  html?: string;
  originalText?: string;
  originalHtml?: string;
  [key: string]: unknown;
}

export interface AddedSection {
  id: string;
  text?: string;
  html?: string;
  position?: "before" | "after";
  anchorKey?: string;
  anchorText?: string;
  [key: string]: unknown;
}

export interface BlockOp {
  paraNum?: number | null;
  deleted?: boolean;
  mergedInto?: string;
  originalText?: string;
  originalHtml?: string;
  text?: string;
  paragraphs?: string[];
  paragraphsHtml?: string[];
  [key: string]: unknown;
}

export interface InsertedParagraph {
  id: string;
  position?: "before" | "after";
  anchorKey?: string;
  anchorText?: string;
  text?: string;
  html?: string;
  [key: string]: unknown;
}

export interface TexPatch {
  id: string;
  file: string;
  startLine: number;
  endLine: number;
  original: string;
  replacement: string;
  createdAt?: number;
}

export interface DraftState {
  version: number;
  updatedAt: number;
  meta: DraftMeta;
  headings: Record<string, HeadingEdit>;
  sections: AddedSection[];
  blocks: Record<string, BlockOp>;
  inserts: InsertedParagraph[];
  snapshotParagraphs: string[];
  texPatches?: TexPatch[];
}

export interface ClaimEntry {
  id: string;
  claim: string;
  value: string;
  source: string;
  status: string;
  denominator?: string;
  baseline?: string;
  [key: string]: unknown;
}

export interface ClaimLedger {
  schema: string;
  claims: ClaimEntry[];
  [key: string]: unknown;
}

export interface VerifyCheckResult {
  name: string;
  ok: boolean;
  details: string;
  errors: string[];
  warnings: string[];
}

export interface VerifyReport {
  ok: boolean;
  dir: string;
  checks: VerifyCheckResult[];
}

export interface BakeResult {
  sourceDir: string;
  outDir: string;
  htmlPath: string;
  mdPath: string | null;
  applied: {
    meta: boolean;
    headings: number;
    sections: number;
    blocks: number;
    inserts: number;
    strippedStudioNodes: number;
  };
}

export type HistoryAuthor = "human" | "agent" | "system";

export type HistoryTrigger =
  | "initial"
  | "autosave"
  | "named"
  | "external-edit"
  | "restore"
  | "bake";

export interface HistorySummary {
  filesChanged: number;
  wordsAdded: number;
  wordsRemoved: number;
  annotationsCount: number;
}

export interface HistoryRevision {
  id: string;
  parentId: string | null;
  timestamp: number;
  author: HistoryAuthor;
  trigger: HistoryTrigger;
  label?: string;
  restoredFrom?: string;
  restoredFiles?: string[];
  texInputs?: string[];
  summary: HistorySummary;
  files: Record<string, string>;
  pdfBlob?: string;
}

export interface HistoryIndex {
  version: number;
  headId: string | null;
  revisions: HistoryRevision[];
}

export interface DiffOp {
  op: "equal" | "insert" | "delete";
  text: string;
}

export interface FileDiff {
  path: string;
  status: "added" | "removed" | "modified" | "unchanged";
  wordsAdded: number;
  wordsRemoved: number;
  ops: DiffOp[];
}

export interface RevisionDiff {
  fromId: string | null;
  toId: string;
  files: FileDiff[];
  summary: {
    filesChanged: number;
    wordsAdded: number;
    wordsRemoved: number;
  };
}

export interface SyncTexLocation {
  file: string;
  absFile: string;
  line: number;
  column: number;
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SyncTexBox {
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  file: string;
  line: number;
}

export interface LatexCompileResult {
  ok: boolean;
  engine: string;
  pdfPath: string | null;
  synctexPath: string | null;
  durationMs: number;
  errors: string[];
  warnings: string[];
  errorSummary: string;
  logPath: string | null;
}

export interface LatexBakeResult {
  sourceDir: string;
  outDir: string;
  texEntry: string;
  appliedPatches: number;
  compiledPdfPath: string | null;
}
