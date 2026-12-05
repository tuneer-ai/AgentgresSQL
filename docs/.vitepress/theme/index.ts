import DefaultTheme from 'vitepress/theme';
import type { Theme } from 'vitepress';
// Studio's (Pingu's) fonts: Cantarell for text, JetBrains Mono for code
import '@fontsource/cantarell/400.css';
import '@fontsource/cantarell/700.css';
import '@fontsource-variable/jetbrains-mono';
import './custom.css';
import HomePage from './HomePage.vue';

export default {
  extends: DefaultTheme,
  enhanceApp({ app }) { app.component('HomePage', HomePage); },
} satisfies Theme;
