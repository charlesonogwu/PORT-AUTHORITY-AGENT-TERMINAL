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
export declare const PROJECTS_FIELD = "Projects";
/** The project names saved with a login, in the order they were added. */
export declare function projectsOf(fields: VaultField[] | null | undefined): string[];
/** A project name that can be stored in the list, or a clear reason it can't. */
export declare function checkProjectName(name: string): string;
/** The project list after adding or removing one name. */
export declare function changeProjects(current: string[], project: string, remove: boolean): string[];
/** The login's custom fields with the project list replaced; every other field is left as it was. */
export declare function withProjects(fields: VaultField[] | null | undefined, projects: string[]): VaultField[];
