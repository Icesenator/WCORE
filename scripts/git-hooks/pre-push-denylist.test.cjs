// Garde du lot 0 : le hook pre-push refuse les references qui ne sont pas des branches et tout
// commit que la liste de refus (hors depot) interdit. Les essais tournent sur un depot JETABLE
// (distant nu + clone dans un dossier temporaire) ; les marqueurs ci-dessous sont factices :
// aucune liste reelle de chemins ou de textes personnels n'est ecrite dans le depot public.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const HOOK = path.join(__dirname, "pre-push");
const EMPTY_CONFIG = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wcore-denylist-cfg-")), "gitconfig");
fs.writeFileSync(EMPTY_CONFIG, "");
test.after(() => fs.rmSync(path.dirname(EMPTY_CONFIG), { recursive: true, force: true }));

function git(cwd, args, extraEnv = {}) {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.invalid",
      GIT_CONFIG_GLOBAL: EMPTY_CONFIG, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
      ...extraEnv,
    },
  });
  return { code: res.status, out: `${res.stdout || ""}${res.stderr || ""}` };
}

function commit(cwd, file, text, message) {
  fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  fs.writeFileSync(path.join(cwd, file), text);
  assert.equal(git(cwd, ["add", file]).code, 0);
  assert.equal(git(cwd, ["commit", "-q", "-m", message || `add ${file}`]).code, 0);
}

function setup(t, { installHook = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wcore-denylist-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const remote = path.join(dir, "remote.git");
  const clone = path.join(dir, "clone");
  assert.equal(git(dir, ["init", "-q", "--bare", "-b", "master", remote]).code, 0);
  assert.equal(git(dir, ["init", "-q", "-b", "master", clone]).code, 0);
  assert.equal(git(clone, ["remote", "add", "origin", remote]).code, 0);
  commit(clone, "a.txt", "a");
  assert.equal(git(clone, ["push", "-q", "-u", "origin", "master"]).code, 0);
  if (installHook) {
    const target = path.join(clone, ".git", "hooks", "pre-push");
    fs.copyFileSync(HOOK, target);
    fs.chmodSync(target, 0o755);
  }
  const list = path.join(dir, "denylist");
  fs.writeFileSync(list, ["# marqueurs factices du test", "path:prive-factice/", "content:MARQUEUR-PERSONNEL-FACTICE", ""].join("\n"));
  return { dir, remote, clone, env: { WCORE_PUSH_DENYLIST: list }, list };
}

const remoteRefs = (remote) => git(remote, ["for-each-ref", "--format=%(refname)"]).out.trim().split("\n").filter(Boolean).sort();

test("une branche propre passe avec la liste de refus en place", (t) => {
  const { remote, clone, env } = setup(t);
  assert.equal(git(clone, ["checkout", "-q", "-b", "propre"]).code, 0);
  commit(clone, "b.txt", "rien de personnel");
  const res = git(clone, ["push", "origin", "propre"], env);
  assert.equal(res.code, 0, res.out);
  assert.deepEqual(remoteRefs(remote), ["refs/heads/master", "refs/heads/propre"]);
});

test("une branche propre poussee vers refs/tags/probe-v5 est REFUSEE", (t) => {
  const { remote, clone, env } = setup(t);
  assert.equal(git(clone, ["checkout", "-q", "-b", "propre"]).code, 0);
  commit(clone, "b.txt", "rien de personnel");
  const res = git(clone, ["push", "origin", "propre:refs/tags/probe-v5"], env);
  assert.notEqual(res.code, 0);
  assert.match(res.out, /n'est pas une branche/);
  assert.deepEqual(remoteRefs(remote), ["refs/heads/master"]);
});

test("une etiquette annotee sur un commit public, dont le message porte un marqueur factice, est REFUSEE", (t) => {
  const { remote, clone, env } = setup(t);
  assert.equal(git(clone, ["tag", "-a", "v-public", "-m", "MARQUEUR-PERSONNEL-FACTICE", "master"]).code, 0);
  const res = git(clone, ["push", "origin", "v-public"], env);
  assert.notEqual(res.code, 0);
  assert.match(res.out, /n'est pas une branche/);
  assert.deepEqual(remoteRefs(remote), ["refs/heads/master"]);
});

test("l'option --follow-tags qui emporterait une etiquette annotee fait REFUSER tout le push", (t) => {
  const { remote, clone, env } = setup(t);
  assert.equal(git(clone, ["checkout", "-q", "-b", "propre"]).code, 0);
  commit(clone, "b.txt", "rien de personnel");
  assert.equal(git(clone, ["tag", "-a", "v-suivie", "-m", "x"]).code, 0); // sur le commit de la branche poussee
  const res = git(clone, ["push", "--follow-tags", "origin", "propre"], env);
  assert.notEqual(res.code, 0);
  assert.match(res.out, /n'est pas une branche/);
  assert.deepEqual(remoteRefs(remote), ["refs/heads/master"]);
});

test("un chemin interdit par la liste est REFUSE et rien n'arrive au distant", (t) => {
  const { remote, clone, env } = setup(t);
  assert.equal(git(clone, ["checkout", "-q", "-b", "perso"]).code, 0);
  commit(clone, "prive-factice/notes.txt", "x");
  const res = git(clone, ["push", "origin", "perso"], env);
  assert.notEqual(res.code, 0);
  assert.match(res.out, /chemin interdit par la liste de refus/);
  assert.deepEqual(remoteRefs(remote), ["refs/heads/master"]);
});

test("un texte interdit dans le diff est REFUSE", (t) => {
  const { remote, clone, env } = setup(t);
  assert.equal(git(clone, ["checkout", "-q", "-b", "perso"]).code, 0);
  commit(clone, "c.txt", "ligne avec MARQUEUR-PERSONNEL-FACTICE dedans");
  const res = git(clone, ["push", "origin", "perso"], env);
  assert.notEqual(res.code, 0);
  assert.match(res.out, /texte interdit par la liste de refus/);
  assert.deepEqual(remoteRefs(remote), ["refs/heads/master"]);
});

test("un texte interdit dans le seul message de commit est REFUSE", (t) => {
  const { remote, clone, env } = setup(t);
  assert.equal(git(clone, ["checkout", "-q", "-b", "perso"]).code, 0);
  commit(clone, "d.txt", "propre", "message avec MARQUEUR-PERSONNEL-FACTICE");
  const res = git(clone, ["push", "origin", "perso"], env);
  assert.notEqual(res.code, 0);
  assert.deepEqual(remoteRefs(remote), ["refs/heads/master"]);
});

test("un marqueur cache dans un commit ancien de la branche est REFUSE (enumeration de tous les commits nouveaux)", (t) => {
  const { remote, clone, env } = setup(t);
  assert.equal(git(clone, ["checkout", "-q", "-b", "perso"]).code, 0);
  commit(clone, "c.txt", "MARQUEUR-PERSONNEL-FACTICE");
  commit(clone, "c.txt", "efface ensuite"); // le dernier etat est propre, l'historique non
  const res = git(clone, ["push", "origin", "perso"], env);
  assert.notEqual(res.code, 0);
  assert.deepEqual(remoteRefs(remote), ["refs/heads/master"]);
});

test("une liste de refus introuvable fait REFUSER le push (echec ferme)", (t) => {
  const { remote, clone, env } = setup(t);
  assert.equal(git(clone, ["checkout", "-q", "-b", "propre"]).code, 0);
  commit(clone, "b.txt", "propre");
  const res = git(clone, ["push", "origin", "propre"], { WCORE_PUSH_DENYLIST: path.join(path.dirname(env.WCORE_PUSH_DENYLIST), "absente") });
  assert.notEqual(res.code, 0);
  assert.match(res.out, /liste de refus introuvable/);
  assert.deepEqual(remoteRefs(remote), ["refs/heads/master"]);
});

function pushWithList(t, content) {
  const { remote, clone, env, list } = setup(t);
  fs.writeFileSync(list, content);
  assert.equal(git(clone, ["checkout", "-q", "-b", "perso"]).code, 0);
  commit(clone, "prive-factice/notes.txt", "MARQUEUR-PERSONNEL-FACTICE");
  return { remote, res: git(clone, ["push", "origin", "perso"], env) };
}

test("la valeur 'none' n'est plus une desactivation : c'est un fichier introuvable", (t) => {
  const { remote, clone } = setup(t);
  assert.equal(git(clone, ["checkout", "-q", "-b", "libre"]).code, 0);
  commit(clone, "prive-factice/x.txt", "MARQUEUR-PERSONNEL-FACTICE");
  const res = git(clone, ["push", "origin", "libre"], { WCORE_PUSH_DENYLIST: "none" });
  assert.notEqual(res.code, 0);
  assert.match(res.out, /liste de refus introuvable/);
  assert.deepEqual(remoteRefs(remote), ["refs/heads/master"]);
});

for (const [nom, contenu] of [["vide", ""], ["faite de commentaires seulement", "# rien\n\n"], ["sans aucune regle valide", "path:\ncontent:\nautre:x\n"]]) {
  test(`une liste ${nom} fait REFUSER le push`, (t) => {
    const { remote, res } = pushWithList(t, contenu);
    assert.notEqual(res.code, 0);
    assert.match(res.out, /aucune regle valide/);
    assert.deepEqual(remoteRefs(remote), ["refs/heads/master"]);
  });
}

test("une liste en fins de ligne CRLF fonctionne (regle chemin et regle texte)", (t) => {
  const a = pushWithList(t, "path:prive-factice/\r\ncontent:AUTRE\r\n");
  assert.notEqual(a.res.code, 0);
  assert.match(a.res.out, /chemin interdit/);
  const b = pushWithList(t, "content:MARQUEUR-PERSONNEL-FACTICE\r\n");
  assert.notEqual(b.res.code, 0);
  assert.match(b.res.out, /texte interdit|chemin interdit/);
});

test("la derniere regle, sans saut de ligne final, est appliquee", (t) => {
  const { remote, res } = pushWithList(t, "# commentaire\ncontent:MARQUEUR-PERSONNEL-FACTICE");
  assert.notEqual(res.code, 0);
  assert.match(res.out, /texte interdit/);
  assert.deepEqual(remoteRefs(remote), ["refs/heads/master"]);
});

test("temoin : sans le hook, la branche au chemin interdit et l'etiquette arriveraient au distant", (t) => {
  const { remote, clone, env } = setup(t, { installHook: false });
  assert.equal(git(clone, ["checkout", "-q", "-b", "perso"]).code, 0);
  commit(clone, "prive-factice/notes.txt", "x");
  assert.equal(git(clone, ["tag", "-a", "v-t", "-m", "x"]).code, 0);
  assert.equal(git(clone, ["push", "origin", "perso", "v-t"], env).code, 0);
  assert.deepEqual(remoteRefs(remote), ["refs/heads/master", "refs/heads/perso", "refs/tags/v-t"]);
});
