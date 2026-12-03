// The standalone binary carries what the npm package reads from disk next to its code. esbuild's `define` sets
// PORTLER_STANDALONE when scripts/build-binary.ts bundles Portler; in the npm package and a checkout it does not exist.
declare const PORTLER_STANDALONE: { version: string; presets: Record<string, string> } | undefined;

/** The version and built-in presets embedded in the standalone binary, or undefined when running from the npm package. */
export const standalone: { version: string; presets: Record<string, string> } | undefined =
  typeof PORTLER_STANDALONE === 'undefined' ? undefined : PORTLER_STANDALONE;
