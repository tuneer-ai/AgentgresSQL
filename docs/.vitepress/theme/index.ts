import DefaultTheme from 'vitepress/theme';
import type { Theme } from 'vitepress';
// The Tuneer.AI type: DM Serif Display for headlines, DM Sans for text, JetBrains Mono for code and labels
import '@fontsource/dm-serif-display/400.css';
import '@fontsource/dm-serif-display/400-italic.css';
import '@fontsource-variable/dm-sans';
import '@fontsource-variable/dm-sans/wght-italic.css';
import '@fontsource-variable/jetbrains-mono';
import './custom.css';
import HomePage from './HomePage.vue';

export default {
  extends: DefaultTheme,
  enhanceApp({ app }) { app.component('HomePage', HomePage); },
} satisfies Theme;
