import { VaultError } from "./bitwarden-cli.js";
import { normalizeItemName } from "./vault-match.js";

/**
 * Which projects a login is used for, kept with the login itself as a plain
 * text custom field named "Projects" (comma-separated). It syncs to every
 * computer with the vault, and the user can read or change it in Bitwarden.
 */

export interface VaultField {
  name?: string | null;
  value?: string | null;
  type?: number;
}

export const PROJECTS_FIELD = "Projects";
const TEXT_FIELD = 0;
const MAX_PROJECT_LENGTH = 100;
const MAX_PROJECTS = 50;

/** Only a plain text field counts: a hidden one may hold a secret, so it is never read. */
const isProjectsField = (field: VaultField): boolean =>
  field.type === TEXT_FIELD && normalizeItemName(field.name ?? "") === normalizeItemName(PROJECTS_FIELD);

function unique(names: string[]): string[] {
  const seen = new Map(names.map(n => n.trim()).filter(Boolean).reverse().map(n => [normalizeItemName(n), n]));
  return [...seen.values()].reverse();
}

/** The project names saved with a login, in the order they were added. */
export function projectsOf(fields: VaultField[] | null | undefined): string[] {
  return unique((fields ?? []).filter(isProjectsField).flatMap(f => (f.value ?? "").split(/[,\n]/)));
}

/** A project name that can be stored in the list, or a clear reason it can't. */
export function checkProjectName(name: string): string {
  const value = name.trim();
  if (!value || value.length > MAX_PROJECT_LENGTH || /[,\x00-\x1f\x7f]/.test(value)) {
    throw new VaultError("bad_input", `give the project a name of 1-${MAX_PROJECT_LENGTH} characters without commas, like "lash-booking"`);
  }
  return value;
}

/** The project list after adding or removing one name. */
export function changeProjects(current: string[], project: string, remove: boolean): string[] {
  const key = normalizeItemName(project);
  const known = current.some(p => normalizeItemName(p) === key);
  if (remove) return known ? current.filter(p => normalizeItemName(p) !== key) : current;
  if (known) return current;
  if (current.length >= MAX_PROJECTS) throw new VaultError("bad_input", `this login already lists ${MAX_PROJECTS} projects; remove an old one first`);
  return [...current, project];
}

/** The login's custom fields with the project list replaced; every other field is left as it was. */
export function withProjects(fields: VaultField[] | null | undefined, projects: string[]): VaultField[] {
  const others = (fields ?? []).filter(f => !isProjectsField(f));
  return projects.length === 0 ? others : [...others, { name: PROJECTS_FIELD, value: projects.join(", "), type: TEXT_FIELD }];
}
