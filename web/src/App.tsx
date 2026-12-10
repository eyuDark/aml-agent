import { useEffect, useState } from 'react';
import QueuePage from './pages/Queue.js';
import CasePage from './pages/Case.js';
import PipelinePage from './pages/Pipeline.js';
import RulesPage from './pages/Rules.js';

type Route = { page: 'queue' } | { page: 'alert'; id: string } | { page: 'pipeline' } | { page: 'rules' };

function parseRoute(hash: string): Route {
  const parts = hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  if (parts[0] === 'alerts' && parts[1]) return { page: 'alert', id: parts[1] };
  if (parts[0] === 'pipeline') return { page: 'pipeline' };
  if (parts[0] === 'rules') return { page: 'rules' };
  return { page: 'queue' };
}

export default function App() {
  const [route, setRoute] = useState<Route>(() => parseRoute(window.location.hash));

  useEffect(() => {
    const onHashChange = () => setRoute(parseRoute(window.location.hash));
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  return (
    <div className="app">
      <header className="app-header">
        <div className="app-header-row">
          <div className="app-brand">
            <h1>AML Alert Review</h1>
            <nav aria-label="Main navigation">
              <a href="#/queue" className={route.page === 'queue' ? 'nav-link active' : 'nav-link'}>
                Queue
              </a>
              <a href="#/pipeline" className={route.page === 'pipeline' ? 'nav-link active' : 'nav-link'}>
                Pipeline
              </a>
              <a href="#/rules" className={route.page === 'rules' ? 'nav-link active' : 'nav-link'}>
                Rules
              </a>
            </nav>
          </div>
          <p className="demo-banner" role="status">
            Single-officer demo — no authentication
          </p>
        </div>
      </header>
      <main className="app-main">
        {route.page === 'queue' && <QueuePage />}
        {route.page === 'alert' && <CasePage id={route.id} />}
        {route.page === 'pipeline' && <PipelinePage />}
        {route.page === 'rules' && <RulesPage />}
      </main>
    </div>
  );
}
