import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { TRANSLATIONS, withCount } from "../lib/i18n";

// Every component of the scan page. Each text the reader sees (or hears: title, aria-label, placeholder) goes through t().
const COMPONENTS = [
  "WalletContent", "WalletSelector", "ScanProgressBanner", "PostScanBanner", "PortfolioSummaryCard", "ValueDistribution",
  "ChainCard", "TokenTable", "AllTokensTable", "LastKnownChainNotice", "GmWithdrawButton", "LogoSpinner",
];
/** Names and symbols that read the same in both languages. */
const SAME = /^(?:CEX|DeFi|SCAM|RPC|CSV|Scan|Standard|Token|0x\.\.\.)$/;
const SPOKEN = new Set(["title", "aria-label", "placeholder", "alt"]);
const words = (s: string) => s.replace(/&\w+;/g, " ").trim().split(/\s+/).filter((w) => /[A-Za-z]{3,}/.test(w) && !SAME.test(w));

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const parse = (name: string) => ts.createSourceFile(`${name}.tsx`, readFileSync(resolve(WEB, `components/${name}.tsx`), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

/** Texts written directly in the JSX of a component, with their line. */
function hardCoded(file: ts.SourceFile): string[] {
  const found: string[] = [];
  // Constants of the file, so that a text given a name first is seen too.
  const constants = new Map<string, ts.Expression>();
  const collect = (node: ts.Node): void => { if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) constants.set(node.name.text, node.initializer); ts.forEachChild(node, collect); };
  collect(file);
  const isText = (node: ts.Node) => ts.isCallExpression(node) && node.expression.getText() === "t";
  const add = (node: ts.Node, text: string) => { if (words(text).length) found.push(`${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${text.trim().replace(/\s+/g, " ")}`); };
  // Inside a displayed expression: only the values it can produce, never arguments, comparisons or other attributes.
  const shown = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node)) return add(node, node.text);
    if (ts.isTemplateExpression(node)) { add(node, [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join(" ")); return node.templateSpans.forEach((s) => shown(s.expression)); }
    if (ts.isConditionalExpression(node)) { shown(node.whenTrue); return shown(node.whenFalse); }
    if (ts.isParenthesizedExpression(node)) return shown(node.expression);
    if (ts.isIdentifier(node)) { const value = constants.get(node.text); constants.delete(node.text); return value && shown(value); }
    if (ts.isBinaryExpression(node) && isText(node.left)) return; // t() always gives a text: what follows ?? is never shown
    if (ts.isBinaryExpression(node) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.PlusToken].includes(node.operatorToken.kind)) { shown(node.left); return shown(node.right); }
    visit(node);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node)) return add(node, node.text);
    if (ts.isJsxAttribute(node)) {
      const value = node.initializer;
      if (SPOKEN.has(node.name.getText()) && value) shown(ts.isJsxExpression(value) ? value.expression ?? value : value);
      return; // classes, handlers, keys: not read by anyone
    }
    if (ts.isJsxExpression(node)) return node.expression ? shown(node.expression) : undefined;
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

describe("scan page i18n", () => {
  for (const name of COMPONENTS) {
    test(`${name}: no text written directly in one language`, () => assert.deepEqual(hardCoded(parse(name)), []));
  }

  test("counts: number and plural mark, in both languages", () => {
    const chains = TRANSLATIONS.activeChains!;
    assert.deepEqual([0, 1, 2].map((n) => withCount(chains.fr, n)), ["0 chaîne active", "1 chaîne active", "2 chaînes actives"]);
    assert.deepEqual([1, 2].map((n) => withCount(chains.en, n)), ["1 active chain", "2 active chains"]);
  });

  test("each key used by the scan page exists in both languages", () => {
    const missing: string[] = ["scanChainChecks", "scanWalletsDone", "scanPreparing"].filter((key) => !TRANSLATIONS[key]?.fr); // scan-progress.ts
    for (const name of COMPONENTS) {
      for (const call of parse(name).text.matchAll(/\bt\(([^()]*)\)/g)) {
        for (const [, key] of call[1]!.matchAll(/"([A-Za-z0-9]+)"/g)) {
          const entry = TRANSLATIONS[key!];
          if (!entry?.en || !entry.fr) missing.push(`${name}: ${key}`);
        }
      }
    }
    assert.deepEqual(missing, []);
  });
});
