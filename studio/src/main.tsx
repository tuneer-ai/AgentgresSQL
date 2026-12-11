import { createRoot } from 'react-dom/client';
// the docs' type: DM Sans for text, DM Serif Display for the big headings, JetBrains Mono for code
import '@fontsource-variable/dm-sans';
import '@fontsource-variable/dm-sans/wght-italic.css';
import '@fontsource/dm-serif-display/400.css';
import '@fontsource-variable/jetbrains-mono';
import { App } from './App';
import { applyTheme } from './theme';
import './styles.css';

applyTheme();
createRoot(document.getElementById('root')!).render(<App />);
