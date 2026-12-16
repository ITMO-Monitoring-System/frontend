import { installCameraSource } from './scene.mjs';

// Chrome may report a discarded tab as a new navigation when restoring it.
const key = 'lecture-demo-id';
const reload = document.wasDiscarded || performance.getEntriesByType('navigation')[0]?.type === 'reload';
if (!reload) sessionStorage.removeItem('lecture-demo-role');
const id = (reload && sessionStorage.getItem(key)) || crypto.randomUUID();
sessionStorage.setItem(key, id);
const api = location.origin + '/sandbox/' + id;
const events = api.replace(/^http:/, 'ws:');
globalThis.demoOrigins = { api, events, tracking: api + '/tracking', frames: events + '/tracking' };
installCameraSource();
await import('./main.jsx');
