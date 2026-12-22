/**
 * Where this computer keeps its vault session key between restarts.
 *
 *   - Windows: encrypted with DPAPI for the signed-in Windows user.
 *   - macOS:   the user's login Keychain.
 *   - Linux:   a file only this user can read (0600). On a headless box
 *              there is no unlocked keyring to lean on, so file permissions
 *              (plus disk encryption, where the machine has it) are the guard.
 *
 * Secrets are passed to helper programs on stdin, never on the command line.
 */
export type SecretStoreKind = "dpapi" | "keychain" | "file";
export interface SecretStore {
    readonly kind: SecretStoreKind;
    get(): Promise<string | undefined>;
    set(value: string): Promise<void>;
    clear(): Promise<void>;
}
export declare class SecretStoreError extends Error {
    constructor(message: string);
}
/** A file readable only by this user. */
export declare function fileSecretStore(path: string): SecretStore;
/** A file holding the value encrypted with Windows DPAPI for the current user. */
export declare function dpapiSecretStore(path: string): SecretStore;
/** A generic password in the macOS login Keychain. */
export declare function keychainSecretStore(service: string, account: string): SecretStore;
/** This computer's store. PORTPILOT_VAULT_STORE=file|dpapi|keychain overrides the platform default. */
export declare function defaultSecretStore(vaultDir: string): SecretStore;
