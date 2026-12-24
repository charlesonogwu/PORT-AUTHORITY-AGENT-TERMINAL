import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PROJECTS_FIELD,
  changeProjects,
  checkProjectName,
  projectsOf,
  withProjects,
  type VaultField,
} from "../src/core/vault-projects.js";

// Bitwarden's custom field types.
const TEXT = 0;
const HIDDEN = 1;
const BOOLEAN = 2;
const LINKED = 3;

function projectsField(value: string | null | undefined, overrides: Partial<VaultField> = {}): VaultField {
  return { name: PROJECTS_FIELD, value, type: TEXT, ...overrides };
}

const badName = { name: "VaultError", code: "bad_input", message: /1-100 characters without commas/ };

// ── reading the list ────────────────────────────────────────────────────────

test("projectsOf returns an empty list for a login without custom fields", () => {
  for (const fields of [null, undefined, []]) assert.deepEqual(projectsOf(fields), []);
});

test("projectsOf returns an empty list when the Projects field holds no names", () => {
  for (const value of [null, undefined, "", "   ", " , ,\n, "]) {
    assert.deepEqual(projectsOf([projectsField(value)]), [], JSON.stringify(value));
  }
});

test("projectsOf splits on commas and new lines, trims names and drops blanks", () => {
  const fields = [projectsField("  demo-project , ,second-project\nThird Project\r\n,")];
  assert.deepEqual(projectsOf(fields), ["demo-project", "second-project", "Third Project"]);
});

test("projectsOf keeps the saved order instead of sorting", () => {
  assert.deepEqual(projectsOf([projectsField("zeta, alpha, mid")]), ["zeta", "alpha", "mid"]);
});

test("projectsOf finds the field whatever its case or spacing, but not by part of its name", () => {
  for (const name of ["projects", "PROJECTS", "  Projects  "]) {
    assert.deepEqual(projectsOf([projectsField("demo-project", { name })]), ["demo-project"], name);
  }
  for (const name of ["Project", "Old Projects", "Projects 2", "", null, undefined]) {
    assert.deepEqual(projectsOf([projectsField("demo-project", { name })]), [], String(name));
  }
});

test("projectsOf reads plain text fields only", () => {
  for (const type of [HIDDEN, BOOLEAN, LINKED, undefined]) {
    assert.deepEqual(projectsOf([projectsField("not-a-project", { type })]), [], String(type));
  }
});

test("projectsOf combines several Projects fields in order", () => {
  const fields = [
    projectsField("demo-project"),
    { name: "Note", value: "unrelated", type: TEXT },
    projectsField("second-project, third-project", { name: "projects" }),
  ];
  assert.deepEqual(projectsOf(fields), ["demo-project", "second-project", "third-project"]);
});

test("projectsOf lists a repeated name once, spelled as it was first written", () => {
  assert.deepEqual(projectsOf([projectsField("Demo-Project, demo-project, DEMO-PROJECT, other")]), ["Demo-Project", "other"]);
  assert.deepEqual(projectsOf([projectsField("Demo  App, demo app")]), ["Demo  App"]);
  assert.deepEqual(projectsOf([projectsField("Demo\u2019s App, demo's app")]), ["Demo\u2019s App"]);
});

// ── project names ───────────────────────────────────────────────────────────

test("checkProjectName trims the ends and keeps the rest as typed", () => {
  assert.equal(checkProjectName("demo-project"), "demo-project");
  assert.equal(checkProjectName("  Demo  Project \n"), "Demo  Project");
  assert.equal(checkProjectName("démo/проект #1 (v2)"), "démo/проект #1 (v2)");
});

test("checkProjectName refuses a blank name", () => {
  for (const name of ["", "   ", "\t\r\n"]) {
    assert.throws(() => checkProjectName(name), badName, JSON.stringify(name));
  }
});

test("checkProjectName allows 100 characters, not counting outer spaces, and refuses 101", () => {
  const longest = "x".repeat(100);
  assert.equal(checkProjectName(longest), longest);
  assert.equal(checkProjectName(`  ${longest}  `), longest);
  assert.throws(() => checkProjectName(`${longest}x`), badName);
});

test("checkProjectName refuses commas and control characters", () => {
  for (const name of [",", "a,b", "a\nb", "a\rb", "a\tb", "a\x00b", "a\x1fb", "a\x7fb"]) {
    assert.throws(() => checkProjectName(name), badName, JSON.stringify(name));
  }
});

// ── adding and removing ─────────────────────────────────────────────────────

test("changeProjects adds a new name at the end without touching the given list", () => {
  const current = ["zeta", "alpha"];
  assert.deepEqual(changeProjects(current, "Demo-Project", false), ["zeta", "alpha", "Demo-Project"]);
  assert.deepEqual(current, ["zeta", "alpha"]);
  assert.deepEqual(changeProjects([], "demo-project", false), ["demo-project"]);
});

test("changeProjects hands back the same list when there is nothing to change", () => {
  // The caller compares by identity to decide whether the login needs saving.
  const current = ["Demo Project", "other"];
  for (const known of ["Demo Project", "demo project", "  DEMO   PROJECT "]) {
    assert.equal(changeProjects(current, known, false), current, known);
  }
  assert.equal(changeProjects(current, "unknown", true), current);
  const none: string[] = [];
  assert.equal(changeProjects(none, "unknown", true), none);
});

test("changeProjects removes every spelling of a name and keeps the others in order", () => {
  const current = ["zeta", "Demo Project", "alpha", "demo  project"];
  assert.deepEqual(changeProjects(current, "DEMO PROJECT", true), ["zeta", "alpha"]);
  assert.deepEqual(current, ["zeta", "Demo Project", "alpha", "demo  project"]);
  assert.deepEqual(changeProjects(["demo-project"], "demo-project", true), []);
});

test("changeProjects never matches part of a name", () => {
  const current = ["demo-project"];
  assert.equal(changeProjects(current, "demo", true), current);
  assert.deepEqual(changeProjects(current, "demo", false), ["demo-project", "demo"]);
});

test("changeProjects stops at 50 projects but still accepts a known name or a removal", () => {
  const names = Array.from({ length: 50 }, (_, i) => `demo-${i + 1}`);
  assert.deepEqual(changeProjects(names.slice(0, 49), "demo-50", false), names);
  assert.throws(() => changeProjects(names, "demo-51", false), {
    name: "VaultError",
    code: "bad_input",
    message: /already lists 50 projects; remove an old one first/,
  });
  assert.equal(changeProjects(names, "DEMO-1", false), names);
  assert.deepEqual(changeProjects(names, "demo-1", true), names.slice(1));
});

// ── writing the list back ───────────────────────────────────────────────────

test("withProjects adds one plain text field to a login that has none", () => {
  for (const fields of [null, undefined, []]) {
    assert.deepEqual(withProjects(fields, ["demo-project", "Second Project"]), [
      { name: "Projects", value: "demo-project, Second Project", type: TEXT },
    ]);
  }
});

test("withProjects replaces the old list and leaves every other field as it was", () => {
  const pin = { name: "PIN", value: "0000", type: HIDDEN };
  const linked = { name: "Sign-in name", value: null, type: LINKED, linkedId: 100 };
  const unnamed = { name: null, value: "demo-project", type: TEXT };
  const fields: VaultField[] = [pin, projectsField("old-project", { name: "projects" }), linked, unnamed];
  const before = structuredClone(fields);

  const result = withProjects(fields, ["demo-project"]);
  assert.deepEqual(result, [
    { name: "PIN", value: "0000", type: HIDDEN },
    { name: "Sign-in name", value: null, type: LINKED, linkedId: 100 },
    { name: null, value: "demo-project", type: TEXT },
    { name: "Projects", value: "demo-project", type: TEXT },
  ]);
  assert.deepEqual(fields, before, "the given fields are not edited in place");
});

test("withProjects keeps a hidden field named Projects", () => {
  const hidden = projectsField("made-up-value", { type: HIDDEN });
  assert.deepEqual(withProjects([hidden, projectsField("old-project")], ["demo-project"]), [hidden, projectsField("demo-project")]);
  assert.deepEqual(withProjects([hidden], []), [hidden]);
});

test("withProjects folds several Projects fields into one", () => {
  const fields = [projectsField("one"), projectsField("two", { name: " PROJECTS " })];
  assert.deepEqual(withProjects(fields, projectsOf(fields)), [projectsField("one, two")]);
});

test("withProjects drops the field once the list is empty", () => {
  const note = { name: "Note", value: "unrelated", type: TEXT };
  assert.deepEqual(withProjects([projectsField("demo-project"), note], []), [note]);
  assert.deepEqual(withProjects([projectsField("demo-project")], []), []);
  assert.deepEqual(withProjects(null, []), []);
});

test("every accepted name reads back exactly as it was saved", () => {
  const names = ["demo-project", "Demo  App", "démo/проект #1", "x".repeat(100)].map(checkProjectName);
  assert.deepEqual(projectsOf(withProjects(null, names)), names);
});
