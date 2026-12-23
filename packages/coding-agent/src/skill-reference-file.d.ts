/**
 * A skill's reference file may be a script — the workflow and document skills
 * ship `.js` and `.py` ones — and `bundled-skills.generated.ts` imports every
 * skill file with `with { type: "file" }`. That import resolves to the file's
 * path, never to the module it contains: the script is materialized for the
 * user to read and run, not executed from the skills tree.
 *
 * TypeScript resolves the real `.js`/`.py` file and then asks for its types,
 * so the wildcards below are what make the asset import a string. Only
 * imports that resolve to an untyped script file use them; a package's `.js`
 * specifier with its own declarations resolves normally and keeps them.
 */
declare module "*.js" {
	const path: string;
	export default path;
}

declare module "*.py" {
	const path: string;
	export default path;
}
