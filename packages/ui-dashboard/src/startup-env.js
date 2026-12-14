import { loadDotEnv } from '../../fit-agent/src/env.js';

// Both dashboard entry points import this module. ESM evaluates it once per process.
loadDotEnv();
