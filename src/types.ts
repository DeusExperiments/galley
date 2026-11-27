export interface Annotation {
  id: string;
  kind?: "highlight" | "edit";
  paraNum?: number | null;
  paraEnd?: number | null;
  quote?: string;
  replacement?: string;
  note?: string;
  color?: string;
  createdAt?: number;
  [key: string]: unknown;
}

export interface DraftMeta {
  title?: string;
  titleHtml?: string;
  originalTitle?: string;
  subtitle?: string;
  subtitleHtml?: string;
  originalSubtitle?: string;
  [key: string]: unknown;
}

export interface HeadingEdit {
  text?: string;
  html?: string;
  originalText?: string;
  [key: string]: unknown;
}

export interface AddedSection {
  id: string;
  text?: string;
  html?: string;
  position?: "before" | "after";
  anchorKey?: string;
  [key: string]: unknown;
}

export interface BlockOp {
  paraNum?: number | null;
  deleted?: boolean;
  mergedInto?: string;
  originalText?: string;
  text?: string;
  paragraphs?: string[];
  paragraphsHtml?: string[];
  [key: string]: unknown;
}

export interface InsertedParagraph {
  id: string;
  position?: "before" | "after";
  anchorKey?: string;
  text?: string;
  html?: string;
  [key: string]: unknown;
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
