// npm run workflow-schema: writes workflows/workflow-v1.schema.json, the JSON Schema of a
// workflow file, and workflows/skill-sources-v1.schema.json, the JSON Schema of the skill sources'
// registry, from the runtime schemas of the built sources (dist/src/workflow-schema.js and
// dist/src/skill-source-registry.js; npm run workflow-schema builds first). Two-space indents and a
// final newline; the unit tests compare each file with its runtime schema byte for byte.
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { skillSourceJsonSchema } from '../dist/src/skill-source-registry.js';
import { workflowJsonSchema } from '../dist/src/workflow-schema.js';

const target = (name) => fileURLToPath(new URL(`../workflows/${name}`, import.meta.url));

writeFileSync(target('workflow-v1.schema.json'), `${JSON.stringify(workflowJsonSchema(), null, 2)}\n`);
writeFileSync(target('skill-sources-v1.schema.json'), `${JSON.stringify(skillSourceJsonSchema(), null, 2)}\n`);
