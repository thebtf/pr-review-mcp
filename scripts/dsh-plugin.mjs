import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export const name = 'pr-review-skill';
export const inject = ['skills'];

export async function apply(ctx) {
  const skillDir = new URL('../skills/pr-review/', import.meta.url);
  const path = fileURLToPath(new URL('SKILL.md', skillDir));
  const markdown = await readFile(path, 'utf8');
  const frontmatter = /^---\r?\nname: ([a-z-]+)\r?\ndescription: ([^\r\n]+)\r?\n[\s\S]*?\r?\n---\r?\n([\s\S]*)$/.exec(markdown);
  if (!frontmatter) throw new Error('Invalid front matter in the bundled pr-review skill');
  const [, name, description, content] = frontmatter;
  ctx.skills.register({
    name,
    description: JSON.parse(description),
    content: content.trimStart(),
    path,
    source: 'runtime',
    resourceBase: { kind: 'directory', path: fileURLToPath(skillDir) },
  });
  ctx.provide('prReviewMcpEntry', fileURLToPath(new URL('../dist/index.js', import.meta.url)));
}
