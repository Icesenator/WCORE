import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { TRANSLATIONS, fill, withCount } from "../lib/i18n";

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
  const isText = (node: ts.Node): boolean => ts.isCallExpression(node) && node.expression.getText() === "t";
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
    // Text kept in a state and displayed later: setError("Failed").
    if (ts.isCallExpression(node) && /^set[A-Z]/.test(node.expression.getText())) {
      const literals = (n: ts.Node): void => { if (ts.isStringLiteralLike(n) && /^[A-Z]/.test(n.text)) add(n, n.text); if (!isText(n)) ts.forEachChild(n, literals); };
      node.arguments.filter((arg) => !ts.isArrowFunction(arg)).forEach(literals);
    }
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
    assert.deepEqual([0, 1, 2].map((n) => withCount(chains.en, n)), ["0 active chains", "1 active chain", "2 active chains"]);
    // {pl} is the English mark (zero is plural), {s} the French one (zero is singular): never the other's.
    const swapped = Object.entries(TRANSLATIONS).filter(([, text]) => text.en.includes("{s}") || text.fr?.includes("{pl}")).map(([key]) => key);
    assert.deepEqual(swapped, []);
  });

  test("a value holding « $& » or « $$ » is written as it is", () => {
    for (const value of ["Réseau $&", "$$", "$'", "$1"]) {
      assert.equal(fill(TRANSLATIONS.customTokenFor!.en, { chain: value }), TRANSLATIONS.customTokenFor!.en.split("{chain}").join(value));
    }
    for (const name of COMPONENTS) assert.doesNotMatch(parse(name).text, /\.replace\(\s*["'`]\{/, `${name}: use fill()`);
  });

  test("a text translated when stored would keep the old language after a switch: only keys are stored", () => {
    for (const name of COMPONENTS) {
      const file = parse(name), stored: string[] = [];
      const inside = (node: ts.Node): boolean => (ts.isCallExpression(node) && ["t", "balanceUnreadableMessage", "withdrawBlockedMessage"].includes(node.expression.getText())) || (!ts.isFunctionLike(node) && node.getChildren().some(inside));
      const visit = (node: ts.Node): void => { if (ts.isCallExpression(node) && /^set[A-Z]/.test(node.expression.getText()) && node.arguments.some(inside)) stored.push(node.getText()); ts.forEachChild(node, visit); };
      visit(file);
      assert.deepEqual(stored, [], name);
    }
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
