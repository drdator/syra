/** Dev harness: mounts the UI on the fake store (open /ui-dev.html). */
import { render } from 'solid-js/web';
import { App } from '../App';
import { createFakeStore } from './fakeStore';

const params = new URLSearchParams(location.search);
const store = createFakeStore({ audioFails: params.has('audioFails') });
if (params.get('mode') === 'song') store.actions.setMode('song');

// Exposed for poking at state from the console.
(window as unknown as { syraStore: typeof store }).syraStore = store;

render(() => <App store={store} />, document.getElementById('root')!);
