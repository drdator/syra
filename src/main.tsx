/**
 * Composition root. CONTRACT FILE: owned by the integrator.
 */
import { render } from 'solid-js/web';
import { createAppStore } from './app';
import { createEngine } from './engine';
import { App } from './ui/App';

const engine = createEngine();
const store = createAppStore(engine);

render(() => <App store={store} />, document.getElementById('root')!);
