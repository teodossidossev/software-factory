// Run by npm run test:browser before the browser tests (SF-091), which open the dashboard in the
// Chrome that the factory takes its dashboard pictures with. Without one they cannot run: the exit
// code and the marker tell that to a factory whose e2e_command this is.
import { chromePath } from '../dist/src/dashboard-screenshots.js';

try {
  await chromePath();
} catch (error) {
  process.stderr.write(`E2E-CANNOT-RUN: ${error.message}\n`);
  process.exit(127);
}
