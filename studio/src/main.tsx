import { createRoot } from 'react-dom/client';
import '@fontsource/cantarell/400.css';
import '@fontsource/cantarell/700.css';
import '@fontsource-variable/jetbrains-mono';
import { App } from './App';
import { applyTheme } from './theme';
import './styles.css';

applyTheme();
createRoot(document.getElementById('root')!).render(<App />);
