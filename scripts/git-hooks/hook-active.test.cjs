// Garde du lot 0 : le hook pre-push doit etre ACTIF sur la machine du proprietaire. Git ignore
// sans bruit un hook absent ou perime ; ce test echoue alors, au lieu de laisser croire a une
// protection. Il ne s'applique qu'a un poste de travail (hors CI) : la CI n'installe pas de hook.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const SOURCE = path.join(__dirname, "pre-push");
const norm = (s) => s.replace(/\r\n/g, "\n");
const git = (...args) => spawnSync("git", args, { cwd: __dirname, encoding: "utf8" });

test("le hook pre-push installe est identique a celui du depot", { skip: process.env.CI ? "poste de travail uniquement" : false }, () => {
  const hooksPath = git("config", "--get", "core.hooksPath").stdout.trim();
  const common = git("rev-parse", "--path-format=absolute", "--git-common-dir").stdout.trim();
  const top = git("rev-parse", "--show-toplevel").stdout.trim();
  const dir = hooksPath ? path.resolve(top, hooksPath) : path.join(common, "hooks");
  const installed = path.join(dir, "pre-push");
  assert.ok(fs.existsSync(installed), `hook absent : ${installed} (cp scripts/git-hooks/pre-push "$(git rev-parse --git-common-dir)/hooks/pre-push")`);
  assert.equal(norm(fs.readFileSync(installed, "utf8")), norm(fs.readFileSync(SOURCE, "utf8")), `hook perime : ${installed} differe de scripts/git-hooks/pre-push`);
});

test("une liste de refus est en place hors du depot (ou desactivee explicitement)", { skip: process.env.CI ? "poste de travail uniquement" : false }, () => {
  const configured = process.env.WCORE_PUSH_DENYLIST || path.join(process.env.HOME || process.env.USERPROFILE || "", ".wcore-push-denylist");
  assert.ok(configured === "none" || fs.existsSync(configured), `liste de refus introuvable : ${configured}`);
  if (configured !== "none") {
    const repoRoot = path.resolve(__dirname, "..", "..");
    const rel = path.relative(repoRoot, configured);
    assert.ok(rel.startsWith("..") || path.isAbsolute(rel),"la liste de refus ne doit pas se trouver dans le depot public");
  }
});
