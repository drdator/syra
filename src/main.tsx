/**
 * Composition root. CONTRACT FILE: owned by the integrator.
 */
import { render } from 'solid-js/web';
import { createAppStore } from './app';
import { createEngine, nativeHost } from './engine';
import { App } from './ui/App';

const engine = createEngine();
const store = createAppStore(engine);

// A browser wants a click before it plays sound; the iOS app does not, so its sound is on from the start.
if (nativeHost()) void store.actions.startAudio();

render(() => <App store={store} />, document.getElementById('root')!);
