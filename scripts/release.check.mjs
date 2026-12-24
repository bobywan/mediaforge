import assert from "node:assert/strict";
import { test } from "node:test";
import { bumpOf, nextVersion, parseSubject, renderRelease } from "./lib/release.js";

test("parseSubject lit le type, la portée et la description", () => {
  assert.deepEqual(parseSubject("feat(admin): ajoute la case Principale"), {
    type: "feat",
    scope: "admin",
    breaking: false,
    description: "ajoute la case Principale",
  });
});

test("parseSubject reconnaît un changement cassant par ! ou par le corps", () => {
  assert.equal(parseSubject("fix!: change le format").breaking, true);
  assert.equal(parseSubject("fix: x", "BREAKING CHANGE: oui").breaking, true);
});

test("parseSubject laisse le type vide pour un message libre", () => {
  assert.equal(parseSubject("Update agent").type, null);
});

test("bumpOf : feat donne mineure, fix donne correctif, rien ne donne rien", () => {
  const commits = [
    { type: "feat", breaking: false },
    { type: "fix", breaking: false },
  ];
  assert.equal(bumpOf(commits), "minor");
  assert.equal(bumpOf([{ type: "fix", breaking: false }]), "patch");
  assert.equal(bumpOf([{ type: "docs", breaking: false }]), null);
});

test("bumpOf : un changement cassant donne une version majeure", () => {
  assert.equal(bumpOf([{ type: "feat", breaking: true }]), "major");
});

test("nextVersion remonte la bonne partie et remet le reste à zéro", () => {
  assert.equal(nextVersion("1.2.3", "major"), "2.0.0");
  assert.equal(nextVersion("1.2.3", "minor"), "1.3.0");
  assert.equal(nextVersion("1.2.3", "patch"), "1.2.4");
});

test("renderRelease range chaque commit dans sa section", () => {
  const notes = renderRelease({
    version: "1.0.0",
    date: "2026-12-24",
    commits: [
      { type: "fix", scope: null, description: "corrige le tri", hash: "abc1234", pr: null },
    ],
    compareUrl: "",
    repoUrl: "",
  });
  assert.match(notes, /^## \[1\.0\.0\] - 2026-12-24/);
  assert.match(notes, /### Corrections/);
  assert.match(notes, /- corrige le tri \(`abc1234`\)/);
});
