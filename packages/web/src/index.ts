/**
 * Host entry of the MyWork UI package.
 *
 * The package's value today is its BROWSER half: `exports["./client"]` is a
 * classic script the page module system registers, and the `dsh.client`
 * declaration in `package.json` is what makes the client scan load it
 * (`packages/client/modules/src/index.ts`, `parseDshClient` + `clientExportOf`).
 * The host half exists because a profile row mounts a package, not a subpath:
 * the Loader resolves `exports["."]` and needs a plugin face there.
 * @module @dsh-mywork/web
 */

/** Plugin name: the bare package name the profile row must use. */
export const name = '@dsh-mywork/web'

/**
 * Mount the host half for one composition row.
 *
 * Deliberately empty. The board's host face — the projection and its HTTP/SSE
 * routes — lives in the controller, which owns the task graph it projects
 * (ADR-029); a second host service here would be a second source of truth for
 * the board. A row that mounts this package is valid and silent.
 */
export function apply(): void {}
