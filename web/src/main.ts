import '@m3e/web/theme';
import '@m3e/web/button';
import '@m3e/web/icon-button';
import '@m3e/web/icon';
import '@m3e/web/card';
import '@m3e/web/chips';
import '@m3e/web/divider';
import '@m3e/web/switch';
import '@m3e/web/loading-indicator';
import '@m3e/web/segmented-button';
import '@m3e/web/heading';
import '@m3e/web/form-field';
import '@m3e/web/callout';
import '@m3e/web/slider';
import './styles.css';

import { mount } from 'svelte';
import App from './App.svelte';

mount(App, {
  target: document.getElementById('app')!,
});
