// The same headless end-to-end tests as e2e-demo.mjs, in WebKit (Safari's engine). Run: npm run test:e2e:webkit
process.env.E2E_BROWSER = 'webkit';
await import('./e2e-demo.mjs');
