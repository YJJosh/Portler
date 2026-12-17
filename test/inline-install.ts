/** The Dockerfile with each install step's script in the step itself, where the tests read it; the build gets it as a
 * secret (see "keeps the install script out of the step" in runtime.test.ts). */
export const inline = (build: { dockerfile: string; scripts: readonly { id: string; content: string }[] }): string =>
  build.dockerfile
    .split('\n')
    .map((line) => {
      const script = build.scripts.find((each) => line.includes(`id=${each.id},`));
      return script ? line.replace(`--mount=type=secret,id=${script.id},required=true `, '').replace(/\[[^\]]*\]$/, JSON.stringify(['sh', '-c', script.content.trimEnd()])) : line;
    })
    .join('\n');
