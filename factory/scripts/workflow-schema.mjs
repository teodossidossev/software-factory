// npm run workflow-schema: writes workflows/workflow-v1.schema.json, the JSON Schema of a
// workflow file, from the runtime schema of the built sources (dist/src/workflow-schema.js; npm
// run workflow-schema builds first). Two-space indents and a final newline; the unit tests compare
// the file with the runtime schema byte for byte.
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { workflowJsonSchema } from '../dist/src/workflow-schema.js';

const TARGET = fileURLToPath(new URL('../workflows/workflow-v1.schema.json', import.meta.url));

writeFileSync(TARGET, `${JSON.stringify(workflowJsonSchema(), null, 2)}\n`);
