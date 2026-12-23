import { createRoot } from 'react-dom/client';
import '@fontsource-variable/geist';
import '@fontsource-variable/jetbrains-mono';
import App from './App';
import { UsageProvider } from './components/UsageIndicator';
import { AuthGate } from './components/AuthGate';
import { BuildRestartNotice } from './components/BuildRestartNotice';
import { restoreTheme } from './components/ThemeSwitch';
import './style.css';

restoreTheme();
const buildId = document.querySelector<HTMLMetaElement>('meta[name="relay-build-id"]')?.content;
createRoot(document.getElementById('root')!).render(<>
  <AuthGate><UsageProvider><App /></UsageProvider></AuthGate>
  {buildId && <BuildRestartNotice buildId={buildId} />}
</>);
