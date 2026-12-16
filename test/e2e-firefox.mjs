// The same headless end-to-end tests as e2e-demo.mjs, in Firefox. Run: npm run test:e2e:firefox
process.env.E2E_BROWSER = 'firefox';
await import('./e2e-demo.mjs');
