import { requireTestContext } from './test-mode-policy.mjs';
import { installTestFetch } from './test-mode-fetch.mjs';

requireTestContext();
installTestFetch();
